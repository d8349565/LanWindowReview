use std::collections::VecDeque;
use std::mem::ManuallyDrop;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use windows::Win32::Foundation::{E_FAIL, E_NOTIMPL, VARIANT_TRUE};
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Variant::{
    VARENUM, VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_BOOL, VT_UI4,
};
use windows::core::{Error, GUID, Interface, Result};

use crate::fmp4::{ParameterSets, read_header};
use crate::nvenc::NvencEncoder;

pub struct Packet {
    pub ticks: u64,
    pub bytes: Vec<u8>,
    pub avg_qp: u32,
    pub encode_us: u32,
}

pub enum Encoder {
    Nvenc(NvencState),
    Mf(MfEncoder),
}

pub struct NvencState {
    inner: NvencEncoder,
    pending: Option<Packet>,
}

struct MfEventPump {
    stop: Arc<AtomicBool>,
    events: Arc<Mutex<VecDeque<Result<u32>>>>,
    thread: Option<JoinHandle<()>>,
}

struct SendEventGenerator(IMFMediaEventGenerator);
unsafe impl Send for SendEventGenerator {}

impl MfEventPump {
    fn spawn(source: IMFMediaEventGenerator, wake: mpsc::SyncSender<()>) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let stop_flag = stop.clone();
        let queue = events.clone();
        let generator = SendEventGenerator(source);
        let thread = thread::spawn(move || {
            let source = generator;
            while !stop_flag.load(Ordering::Acquire) {
                let next = unsafe { source.0.GetEvent(MEDIA_EVENT_GENERATOR_GET_EVENT_FLAGS(0)) };
                match next {
                    Ok(event) => {
                        let item = unsafe {
                            event
                                .GetStatus()
                                .and_then(|hr| hr.ok())
                                .and_then(|()| event.GetType())
                        };
                        let failed = item.is_err();
                        queue.lock().unwrap().push_back(item);
                        let _ = wake.try_send(());
                        if failed {
                            break;
                        }
                    }
                    Err(error) if error.code() == MF_E_SHUTDOWN => break,
                    Err(error) => {
                        if !stop_flag.load(Ordering::Acquire) {
                            queue.lock().unwrap().push_back(Err(error));
                            let _ = wake.try_send(());
                        }
                        break;
                    }
                }
            }
        });
        Self {
            stop,
            events,
            thread: Some(thread),
        }
    }

    fn drain(&self) -> Vec<Result<u32>> {
        self.events.lock().unwrap().drain(..).collect()
    }
}

pub struct MfEncoder {
    transform: IMFTransform,
    event_pump: Option<MfEventPump>,
    codec: Option<ICodecAPI>,
    manager: Option<IMFDXGIDeviceManager>,
    input_stream: u32,
    output_stream: u32,
    input_credits: u32,
    buffer_size: u32,
    output: MFT_OUTPUT_STREAM_INFO,
    stream_time: u64,
    duration: i64,
    submitted_at: VecDeque<Instant>,
}

impl Encoder {
    pub fn open(
        device: &ID3D11Device,
        width: u32,
        height: u32,
        fps: u32,
        software_only: bool,
        stream_time: u64,
        wake: Option<mpsc::SyncSender<()>>,
    ) -> Result<Self> {
        if !software_only {
            if let Ok(inner) = NvencEncoder::open(device, width, height, fps) {
                return Ok(Self::Nvenc(NvencState {
                    inner,
                    pending: None,
                }));
            }
        }
        Ok(Self::Mf(MfEncoder::open(
            device,
            width,
            height,
            fps,
            software_only,
            stream_time,
            wake,
        )?))
    }

    pub fn hardware(&self) -> bool {
        match self {
            Self::Nvenc(_) => true,
            Self::Mf(mf) => mf.manager.is_some(),
        }
    }

    pub fn is_nvenc(&self) -> bool {
        matches!(self, Self::Nvenc(_))
    }

    pub fn reconfigure_fps(&mut self, fps: u32) -> bool {
        match self {
            Self::Nvenc(nv) => nv.inner.reconfigure_fps(fps).is_ok(),
            Self::Mf(_) => false,
        }
    }

    pub fn can_accept(&self) -> bool {
        match self {
            Self::Nvenc(nv) => nv.pending.is_none(),
            Self::Mf(mf) => mf.event_pump.is_none() || mf.input_credits > 0,
        }
    }

    pub fn header(&self) -> ParameterSets {
        match self {
            Self::Nvenc(nv) => nv.inner.header(),
            Self::Mf(mf) => mf.header(),
        }
    }

    pub fn wrap_texture(&self, texture: &ID3D11Texture2D, length: u32) -> Result<IMFMediaBuffer> {
        unsafe {
            let buffer = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, texture, 0, false)?;
            buffer.SetCurrentLength(length)?;
            Ok(buffer)
        }
    }

    pub fn submit_texture(
        &mut self,
        texture: &ID3D11Texture2D,
        timestamp: u64,
        keyframe: bool,
        started: Instant,
    ) -> Result<()> {
        match self {
            Self::Nvenc(nv) => {
                let frame = nv.inner.encode_texture(texture, timestamp, keyframe)?;
                let encode_us = started.elapsed().as_micros().min(u128::from(u32::MAX)) as u32;
                if !frame.bytes.is_empty() {
                    nv.pending = Some(Packet {
                        ticks: frame.ticks,
                        bytes: frame.bytes,
                        avg_qp: frame.avg_qp,
                        encode_us,
                    });
                }
                Ok(())
            }
            Self::Mf(mf) => {
                let length = mf.buffer_size;
                let buffer = unsafe {
                    let buffer =
                        MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, texture, 0, false)?;
                    buffer.SetCurrentLength(length)?;
                    buffer
                };
                mf.submit(&buffer, timestamp, keyframe, started)
            }
        }
    }

    pub fn submit(
        &mut self,
        buffer: &IMFMediaBuffer,
        timestamp: u64,
        keyframe: bool,
        started: Instant,
    ) -> Result<()> {
        match self {
            Self::Nvenc(_) => Err(Error::new(
                E_FAIL,
                "NVENC requires Direct3D 11 texture submission",
            )),
            Self::Mf(mf) => mf.submit(buffer, timestamp, keyframe, started),
        }
    }

    pub fn packets(&mut self) -> Result<Vec<Packet>> {
        match self {
            Self::Nvenc(nv) => Ok(nv.pending.take().into_iter().collect()),
            Self::Mf(mf) => mf.packets(),
        }
    }
}

impl MfEncoder {
    fn open(
        device: &ID3D11Device,
        width: u32,
        height: u32,
        fps: u32,
        software_only: bool,
        stream_time: u64,
        wake: Option<mpsc::SyncSender<()>>,
    ) -> Result<Self> {
        let mut error = Error::new(
            E_FAIL,
            "Windows Media Foundation does not expose an H.264 encoder",
        );
        for hardware in [true, false] {
            if hardware && software_only {
                continue;
            }
            let flags = if hardware {
                MFT_ENUM_FLAG_HARDWARE
            } else {
                MFT_ENUM_FLAG_SYNCMFT
            };
            let choices = match transforms(flags | MFT_ENUM_FLAG_SORTANDFILTER) {
                Ok(choices) => choices,
                Err(cause) => {
                    error = cause;
                    continue;
                }
            };
            for choice in choices {
                let opened = unsafe {
                    choice
                        .ActivateObject::<IMFTransform>()
                        .and_then(|transform| {
                            Self::configure(
                                transform,
                                device,
                                (width, height),
                                fps,
                                hardware,
                                stream_time,
                                wake.clone(),
                            )
                        })
                };
                match opened {
                    Ok(encoder) => return Ok(encoder),
                    Err(cause) => {
                        error = cause;
                        let _ = unsafe { choice.ShutdownObject() };
                    }
                }
            }
        }
        Err(error)
    }

    fn configure(
        transform: IMFTransform,
        device: &ID3D11Device,
        (width, height): (u32, u32),
        fps: u32,
        hardware: bool,
        stream_time: u64,
        wake: Option<mpsc::SyncSender<()>>,
    ) -> Result<Self> {
        unsafe {
            let mut manager = None;
            let mut event_source = None::<IMFMediaEventGenerator>;
            if hardware {
                let attrs = transform.GetAttributes()?;
                attrs.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)?;
                if attrs.GetUINT32(&MF_SA_D3D11_AWARE).unwrap_or(0) == 0 {
                    return Err(Error::new(
                        E_FAIL,
                        "Hardware H.264 encoder has no Direct3D 11 input",
                    ));
                }
                let _ = attrs.SetUINT32(&MF_LOW_LATENCY, 1);
                let mut token = 0;
                MFCreateDXGIDeviceManager(&mut token, &mut manager)?;
                let dxgi_manager = manager
                    .as_ref()
                    .ok_or_else(|| Error::from_hresult(E_FAIL))?;
                dxgi_manager.ResetDevice(device, token)?;
                transform
                    .ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, dxgi_manager.as_raw() as usize)?;
                event_source = Some(transform.cast()?);
            }
            let codec = transform.cast::<ICodecAPI>().ok();
            // High-clarity Gigabit LAN bitrate target: 1080p60 -> ~30 Mbps, 4K60 -> 80 Mbps.
            let bitrate = (u64::from(width) * u64::from(height) * u64::from(fps) / 4)
                .clamp(6_000_000, 80_000_000) as u32;
            let max_bitrate = ((u64::from(bitrate) * 3) / 2).clamp(12_000_000, 120_000_000) as u32;
            let vbv = ((u64::from(max_bitrate) * 2) / u64::from(fps.max(15)))
                .clamp(250_000, 8_000_000) as u32;
            if let Some(codec) = &codec {
                set_bool(codec, &CODECAPI_AVLowLatencyMode);
                set_bool(codec, &CODECAPI_AVEncCommonLowLatency);
                set_number(
                    codec,
                    &CODECAPI_AVEncCommonRateControlMode,
                    eAVEncCommonRateControlMode_PeakConstrainedVBR.0 as u32,
                );
                set_number(codec, &CODECAPI_AVEncCommonMeanBitRate, bitrate);
                set_number(codec, &CODECAPI_AVEncCommonMaxBitRate, max_bitrate);
                set_number(codec, &CODECAPI_AVEncCommonBufferSize, vbv);
                set_number(codec, &CODECAPI_AVEncMPVGOPSize, fps.saturating_mul(10));
                set_number(codec, &CODECAPI_AVEncMPVDefaultBPictureCount, 0);
                set_number(codec, &CODECAPI_AVEncVideoMaxNumRefFrame, 1);
                set_number(codec, &CODECAPI_AVEncCommonQualityVsSpeed, 30);
            }

            let (mut input_stream, mut output_stream) = ([0], [0]);
            if let Err(error) = transform.GetStreamIDs(&mut input_stream, &mut output_stream) {
                if error.code() != E_NOTIMPL {
                    return Err(error);
                }
            }
            let (input_stream, output_stream) = (input_stream[0], output_stream[0]);
            let output_type = video_type(MFVideoFormat_H264, width, height, fps)?;
            output_type.SetUINT32(&MF_MT_AVG_BITRATE, bitrate)?;
            // Prefer High Profile (CABAC + 8x8 DCT) for crisp text/UI, gracefully falling back.
            let mut set_ok = Err(Error::from_hresult(E_FAIL));
            for profile in [
                eAVEncH264VProfile_High.0 as u32,
                eAVEncH264VProfile_Main.0 as u32,
                eAVEncH264VProfile_ConstrainedBase.0 as u32,
                eAVEncH264VProfile_Base.0 as u32,
            ] {
                output_type.SetUINT32(&MF_MT_MPEG2_PROFILE, profile)?;
                set_ok = transform.SetOutputType(output_stream, &output_type, 0);
                if set_ok.is_ok() {
                    break;
                }
            }
            set_ok?;

            let input_type = video_type(MFVideoFormat_NV12, width, height, fps)?;
            input_type.SetUINT32(&MF_MT_DEFAULT_STRIDE, width)?;
            input_type.SetUINT32(&MF_MT_SAMPLE_SIZE, width * height * 3 / 2)?;
            transform.SetInputType(input_stream, &input_type, 0)?;
            if let Some(codec) = &codec {
                set_number(codec, &CODECAPI_AVEncCommonMeanBitRate, bitrate);
                set_number(codec, &CODECAPI_AVEncCommonMaxBitRate, max_bitrate);
            }
            let output = transform.GetOutputStreamInfo(output_stream)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;

            let event_pump = event_source.map(|source| {
                let (fallback_tx, _) = mpsc::sync_channel(1);
                MfEventPump::spawn(source, wake.unwrap_or(fallback_tx))
            });

            Ok(Self {
                transform,
                event_pump,
                codec,
                manager,
                input_stream,
                output_stream,
                output,
                stream_time,
                input_credits: 0,
                buffer_size: (width * height * 3 / 2).max(256 * 1024),
                duration: 10_000_000_i64 / i64::from(fps),
                submitted_at: VecDeque::new(),
            })
        }
    }

    fn header(&self) -> ParameterSets {
        unsafe {
            let mut result = ParameterSets::default();
            if let Ok(format) = self.transform.GetOutputCurrentType(self.output_stream) {
                if let Ok(length) = format.GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER) {
                    if (1..=128 * 1024).contains(&length) {
                        let mut blob = vec![0; length as usize];
                        if format
                            .GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut blob, None)
                            .is_ok()
                        {
                            result = read_header(&blob);
                        }
                    }
                }
            }
            result
        }
    }

    fn submit(
        &mut self,
        buffer: &IMFMediaBuffer,
        timestamp: u64,
        keyframe: bool,
        started: Instant,
    ) -> Result<()> {
        unsafe {
            if keyframe {
                if let Some(codec) = &self.codec {
                    set_number(codec, &CODECAPI_AVEncVideoForceKeyFrame, 1);
                }
            }
            let sample = MFCreateSample()?;
            sample.AddBuffer(buffer)?;
            sample.SetSampleTime(
                timestamp
                    .saturating_sub(self.stream_time)
                    .min(i64::MAX as u64) as i64,
            )?;
            sample.SetSampleDuration(self.duration)?;
            let result = self.transform.ProcessInput(self.input_stream, &sample, 0);
            if result.is_ok() {
                self.submitted_at.push_back(started);
                if self.submitted_at.len() > 8 {
                    self.submitted_at.pop_front();
                }
            }
            if self.event_pump.is_some() {
                self.input_credits = self.input_credits.saturating_sub(1);
            }
            result
        }
    }

    fn packets(&mut self) -> Result<Vec<Packet>> {
        let mut packets = Vec::new();
        if let Some(pump) = &self.event_pump {
            for event in pump.drain() {
                match event? {
                    value if value == METransformNeedInput.0 as u32 => {
                        self.input_credits = self.input_credits.saturating_add(1);
                    }
                    value if value == METransformHaveOutput.0 as u32 => {
                        packets.extend(self.read_packet()?);
                    }
                    _ => {}
                }
            }
        } else {
            while let Some(packet) = self.read_packet()? {
                packets.push(packet);
            }
        }
        Ok(packets)
    }

    fn read_packet(&mut self) -> Result<Option<Packet>> {
        unsafe {
            let may_provide =
                MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0 | MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0;
            let sample = if self.output.dwFlags & may_provide as u32 == 0 {
                let sample = MFCreateSample()?;
                let buffer = MFCreateAlignedMemoryBuffer(
                    self.buffer_size.max(self.output.cbSize),
                    self.output.cbAlignment.saturating_sub(1),
                )?;
                sample.AddBuffer(&buffer)?;
                Some(sample)
            } else {
                None
            };
            let mut slots = [MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: self.output_stream,
                pSample: ManuallyDrop::new(sample),
                ..Default::default()
            }];
            let mut flags = 0;
            let result = self.transform.ProcessOutput(0, &mut slots, &mut flags);
            let out = ManuallyDrop::take(&mut slots[0].pSample);
            drop(ManuallyDrop::take(&mut slots[0].pEvents));
            if let Err(error) = result {
                return match error.code() {
                    MF_E_TRANSFORM_NEED_MORE_INPUT => Ok(None),
                    MF_E_TRANSFORM_STREAM_CHANGE => {
                        let updated = self
                            .transform
                            .GetOutputAvailableType(self.output_stream, 0)?;
                        self.transform
                            .SetOutputType(self.output_stream, &updated, 0)?;
                        self.output = self.transform.GetOutputStreamInfo(self.output_stream)?;
                        Ok(None)
                    }
                    _ => Err(error),
                };
            }
            let Some(sample) = out else {
                return Ok(None);
            };
            let encode_us = self
                .submitted_at
                .pop_front()
                .map_or(0, |t| t.elapsed().as_micros().min(u128::from(u32::MAX)) as u32);
            let ticks = self.stream_time + sample.GetSampleTime()?.max(0) as u64;
            let buffer = sample.ConvertToContiguousBuffer()?;
            let (mut data, mut length) = (std::ptr::null_mut(), 0);
            buffer.Lock(&mut data, None, Some(&mut length))?;
            let bytes = if length == 0 || data.is_null() {
                Vec::new()
            } else {
                std::slice::from_raw_parts(data, length as usize).to_vec()
            };
            buffer.Unlock()?;
            Ok((!bytes.is_empty()).then_some(Packet {
                ticks,
                bytes,
                avg_qp: 0,
                encode_us,
            }))
        }
    }
}

impl Drop for MfEncoder {
    fn drop(&mut self) {
        if let Some(pump) = &self.event_pump {
            pump.stop.store(true, Ordering::Release);
        }
        unsafe {
            let _ = self
                .transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            let _ = self
                .transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            if let Ok(shutdown) = self.transform.cast::<IMFShutdown>() {
                let _ = shutdown.Shutdown();
            }
        }
        if let Some(mut pump) = self.event_pump.take() {
            if let Some(thread) = pump.thread.take() {
                let _ = thread.join();
            }
        }
    }
}

fn transforms(flags: MFT_ENUM_FLAG) -> Result<Vec<IMFActivate>> {
    let input = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_NV12,
    };
    let output = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_H264,
    };
    let (mut pointer, mut count) = (std::ptr::null_mut(), 0_u32);
    unsafe {
        MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            flags,
            Some(&input),
            Some(&output),
            &mut pointer,
            &mut count,
        )?;
        let result = (0..count as usize)
            .filter_map(|index| pointer.add(index).read())
            .collect();
        CoTaskMemFree(Some(pointer.cast()));
        Ok(result)
    }
}

fn video_type(subtype: GUID, width: u32, height: u32, fps: u32) -> Result<IMFMediaType> {
    unsafe {
        let format = MFCreateMediaType()?;
        format.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        format.SetGUID(&MF_MT_SUBTYPE, &subtype)?;
        format.SetUINT64(
            &MF_MT_FRAME_SIZE,
            (u64::from(width) << 32) | u64::from(height),
        )?;
        format.SetUINT64(&MF_MT_FRAME_RATE, (u64::from(fps) << 32) | 1)?;
        format.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1_u64 << 32) | 1)?;
        format.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        format.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32)?;
        format.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32)?;
        format.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32)?;
        format.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_0_255.0 as u32)?;
        Ok(format)
    }
}

fn set_bool(codec: &ICodecAPI, id: &GUID) {
    set_value(
        codec,
        id,
        VT_BOOL,
        VARIANT_0_0_0 {
            boolVal: VARIANT_TRUE,
        },
    );
}

fn set_number(codec: &ICodecAPI, id: &GUID, value: u32) {
    set_value(codec, id, VT_UI4, VARIANT_0_0_0 { ulVal: value });
}

fn set_value(codec: &ICodecAPI, id: &GUID, vt: VARENUM, value: VARIANT_0_0_0) {
    let variant = VARIANT {
        Anonymous: VARIANT_0 {
            Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                vt,
                Anonymous: value,
                ..Default::default()
            }),
        },
    };
    let _ = unsafe { codec.SetValue(id, &variant) };
}
