use std::fs::{self, File};
use std::io::{self, Write};
use std::mem::{ManuallyDrop, size_of};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, AtomicU8, Ordering},
};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::{CloseHandle, E_FAIL, HANDLE, WAIT_FAILED, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::Endpoints::{
    IAudioEndpointVolume, IAudioEndpointVolumeCallback, IAudioEndpointVolumeCallback_Impl,
};
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::StructuredStorage::{
    PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0, PropVariantClear,
    PropVariantToStringAlloc,
};
use windows::Win32::System::Com::{
    BLOB, CLSCTX_ALL, CoCreateGuid, CoCreateInstance, CoTaskMemFree, IAgileObject,
    IAgileObject_Impl, STGM_READ,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
use windows::Win32::System::Threading::{
    CreateEventW, OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
};
use windows::Win32::System::Variant::VT_BLOB;
use windows::core::{
    Error, GUID, HRESULT, HSTRING, IUnknown, Interface, PCWSTR, PWSTR, Ref, implement,
};

use crate::{Apartment, Wire, Worker};

const RATE: u32 = 48_000;
const CHANNELS: u16 = 2;
const BYTES_PER_FRAME: u16 = 4;
const TICKS_PER_SEC: u64 = 10_000_000;

pub fn qpc_100ns() -> u64 {
    static FREQUENCY: OnceLock<i64> = OnceLock::new();
    let frequency = FREQUENCY.get_or_init(|| {
        let mut frequency = 0;
        let _ = unsafe { QueryPerformanceFrequency(&mut frequency) };
        frequency.max(1)
    });
    let mut ticks = 0;
    let _ = unsafe { QueryPerformanceCounter(&mut ticks) };
    (i128::from(ticks.max(0)) * i128::from(TICKS_PER_SEC) / i128::from(*frequency)) as u64
}

pub fn start(pid: u32, wire: Wire, active: Arc<AtomicBool>) -> Worker {
    Worker::spawn(move |stop| {
        if let Err(error) = capture(pid, &wire, &active, &stop) {
            if !stop.load(Ordering::Acquire) {
                wire.event(json!({
                    "type": "audio-status", "active": false,
                    "reason": format!("无法采集所选应用的声音。请核对 Windows 版本或改选声源。({error})"),
                }));
            }
        }
        active.store(false, Ordering::Release);
    })
}

fn capture(
    pid: u32,
    wire: &Wire,
    active: &AtomicBool,
    stop: &AtomicBool,
) -> windows::core::Result<()> {
    let _apartment = Apartment::open()?;
    let process = OwnedHandle(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid)? });
    let Some(client) = activate(pid, stop)? else {
        return Ok(());
    };
    let format = WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_PCM as u16,
        nChannels: CHANNELS,
        nSamplesPerSec: RATE,
        nAvgBytesPerSec: RATE * u32::from(BYTES_PER_FRAME),
        nBlockAlign: BYTES_PER_FRAME,
        wBitsPerSample: 16,
        cbSize: 0,
    };
    let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
        | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
        | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
        | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    unsafe {
        client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, &format, None)?;
    }
    let event = OwnedHandle(unsafe { CreateEventW(None, false, false, PCWSTR::null())? });
    unsafe {
        client.SetEventHandle(event.0)?;
    }
    let packets: IAudioCaptureClient = unsafe { client.GetService()? };
    unsafe {
        client.Start()?;
    }
    active.store(true, Ordering::Release);
    wire.event(json!({"type": "audio-status", "active": true, "pid": pid}));
    let result = read_packets(event.0, process.0, &packets, wire, stop);
    let _ = unsafe { client.Stop() };
    result
}

fn read_packets(
    event: HANDLE,
    process: HANDLE,
    packets: &IAudioCaptureClient,
    wire: &Wire,
    stop: &AtomicBool,
) -> windows::core::Result<()> {
    const SILENCE_TICKS: u64 = 200_000;
    const SILENCE_BYTES: usize = RATE as usize / 50 * BYTES_PER_FRAME as usize;
    let mut next_time = qpc_100ns().saturating_sub(SILENCE_TICKS * 3);
    while !stop.load(Ordering::Acquire) {
        if unsafe { WaitForSingleObject(process, 0) } == WAIT_OBJECT_0 {
            return Err(Error::new(E_FAIL, "所选声音进程已退出"));
        }
        let wait = unsafe { WaitForSingleObject(event, 20) };
        if wait == WAIT_FAILED {
            return Err(Error::from_thread());
        }
        if wait == WAIT_OBJECT_0 {
            while unsafe { packets.GetNextPacketSize()? } != 0 {
                let (mut data, mut frames, mut flags, mut timestamp) =
                    (std::ptr::null_mut(), 0, 0, 0);
                unsafe {
                    packets.GetBuffer(
                        &mut data,
                        &mut frames,
                        &mut flags,
                        None,
                        Some(&mut timestamp),
                    )?;
                }
                if flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32 != 0 || timestamp == 0 {
                    timestamp = next_time;
                }
                let duration = u64::from(frames) * TICKS_PER_SEC / u64::from(RATE);
                let count = (frames as usize) * usize::from(BYTES_PER_FRAME);
                let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null();
                // Discard packets already covered by silence while the source was idle.
                let skip = next_time.saturating_sub(timestamp) * u64::from(RATE) / TICKS_PER_SEC;
                if skip < u64::from(frames) {
                    let skip_bytes = skip as usize * usize::from(BYTES_PER_FRAME);
                    let stamp = timestamp + skip * TICKS_PER_SEC / u64::from(RATE);
                    let mut payload = Vec::with_capacity(8 + count - skip_bytes);
                    payload.extend_from_slice(&stamp.to_le_bytes());
                    if silent {
                        payload.resize(8 + count - skip_bytes, 0);
                    } else {
                        payload.extend_from_slice(unsafe {
                            std::slice::from_raw_parts(data.add(skip_bytes), count - skip_bytes)
                        });
                    }
                    wire.audio(payload);
                    next_time = timestamp + duration;
                }
                unsafe {
                    packets.ReleaseBuffer(frames)?;
                }
            }
        }
        // Keep the remote decoder clock running while the selected application is silent.
        let now = qpc_100ns();
        if now.saturating_sub(next_time) >= SILENCE_TICKS * 3 {
            next_time = next_time.max(now.saturating_sub(SILENCE_TICKS * 3));
            let mut payload = vec![0; 8 + SILENCE_BYTES];
            payload[..8].copy_from_slice(&next_time.to_le_bytes());
            wire.audio(payload);
            next_time += SILENCE_TICKS;
        }
    }
    Ok(())
}

#[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
struct Activation {
    done: SyncSender<()>,
    _params: Box<AUDIOCLIENT_ACTIVATION_PARAMS>,
    _property: Box<PROPVARIANT>,
}

impl IAgileObject_Impl for Activation_Impl {}

impl IActivateAudioInterfaceCompletionHandler_Impl for Activation_Impl {
    fn ActivateCompleted(
        &self,
        _operation: Ref<IActivateAudioInterfaceAsyncOperation>,
    ) -> windows::core::Result<()> {
        let _ = self.done.try_send(());
        Ok(())
    }
}

fn activate(pid: u32, stop: &AtomicBool) -> windows::core::Result<Option<IAudioClient>> {
    let mut params = Box::new(AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: pid,
                ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
            },
        },
    });
    let property = Box::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                Anonymous: PROPVARIANT_0_0_0 {
                    blob: BLOB {
                        cbSize: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                        pBlobData: std::ptr::from_mut(params.as_mut()).cast(),
                    },
                },
                ..Default::default()
            }),
        },
    });
    let property_pointer = std::ptr::from_ref(property.as_ref());
    let (done, wait) = mpsc::sync_channel(1);
    let handler: IActivateAudioInterfaceCompletionHandler = Activation {
        done,
        _params: params,
        _property: property,
    }
    .into();
    let operation = unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(property_pointer),
            &handler,
        )?
    };
    let deadline = Instant::now() + Duration::from_secs(3);
    while !stop.load(Ordering::Acquire) {
        match wait.recv_timeout(Duration::from_millis(30)) {
            Ok(()) => {
                let (mut code, mut object) = (HRESULT(0), None::<IUnknown>);
                unsafe {
                    operation.GetActivateResult(&mut code, &mut object)?;
                }
                code.ok()?;
                return Ok(Some(
                    object
                        .ok_or_else(|| Error::from_hresult(HRESULT(0x80004005_u32 as i32)))?
                        .cast()?,
                ));
            }
            Err(_) if Instant::now() >= deadline => {
                return Err(Error::new(
                    HRESULT(0x800705B4_u32 as i32),
                    "WASAPI activation timed out",
                ));
            }
            Err(_) => {}
        }
    }
    Ok(None)
}

struct OwnedHandle(HANDLE);
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

pub fn list_devices() -> windows::core::Result<Vec<Value>> {
    let enumerator = enumerator()?;
    let default = default_device(&enumerator);
    unsafe {
        let devices = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
        let mut result = Vec::new();
        for index in 0..devices.GetCount()? {
            let device = devices.Item(index)?;
            let id = device_id(&device)?;
            let name = device_name(&device).unwrap_or_else(|_| "Windows 播放设备".into());
            result
                .push(json!({"id": id, "name": name, "isDefault": default.as_ref() == Some(&id)}));
        }
        Ok(result)
    }
}

fn enumerator() -> windows::core::Result<IMMDeviceEnumerator> {
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
}

fn default_device(enumerator: &IMMDeviceEnumerator) -> Option<String> {
    let device = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia) }.ok()?;
    device_id(&device).ok()
}

fn device_id(device: &IMMDevice) -> windows::core::Result<String> {
    task_string(unsafe { device.GetId()? })
}

fn device_name(device: &IMMDevice) -> windows::core::Result<String> {
    unsafe {
        let store = device.OpenPropertyStore(STGM_READ)?;
        let mut value = store.GetValue(&PKEY_Device_FriendlyName)?;
        let result = PropVariantToStringAlloc(&value).and_then(task_string);
        let _ = PropVariantClear(&mut value);
        result
    }
}

fn task_string(text: PWSTR) -> windows::core::Result<String> {
    let result = unsafe { text.to_string() }
        .map_err(|_| Error::from_hresult(HRESULT(0x80004005_u32 as i32)));
    unsafe {
        CoTaskMemFree(Some(text.0.cast()));
    }
    result
}

const VOLUME_CHANGED: u8 = 1;
const MUTE_CHANGED: u8 = 2;

#[implement(IAudioEndpointVolumeCallback, IAgileObject)]
struct ChangeListener {
    context: GUID,
    changes: Arc<AtomicU8>,
}

impl IAgileObject_Impl for ChangeListener_Impl {}

impl IAudioEndpointVolumeCallback_Impl for ChangeListener_Impl {
    fn OnNotify(
        &self,
        notification: *mut AUDIO_VOLUME_NOTIFICATION_DATA,
    ) -> windows::core::Result<()> {
        if let Some(value) =
            unsafe { notification.as_ref() }.filter(|value| value.guidEventContext != self.context)
        {
            let changed = if value.bMuted.as_bool() {
                VOLUME_CHANGED
            } else {
                MUTE_CHANGED
            };
            self.changes.fetch_or(changed, Ordering::AcqRel);
        }
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
struct Recovery {
    device_id: String,
    volume: f32,
}

struct Lease {
    id: String,
    changed_mute: bool,
    default_device_id: Option<String>,
    endpoint: IAudioEndpointVolume,
    callback: IAudioEndpointVolumeCallback,
    context: GUID,
    changes: Arc<AtomicU8>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        let _ = unsafe { self.endpoint.UnregisterControlChangeNotify(&self.callback) };
    }
}

pub struct Muter {
    path: PathBuf,
    lease: Option<Lease>,
    last_poll: Instant,
}

impl Muter {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            lease: None,
            last_poll: Instant::now(),
        }
    }

    pub fn recovery_available(&self) -> bool {
        self.lease.is_none() && self.path.is_file()
    }

    pub fn status(&self, reason: Option<String>) -> Value {
        json!({
            "type": "mute-status", "muted": self.lease.is_some(),
            "deviceId": self.lease.as_ref().map(|lease| &lease.id),
            "reason": reason, "recoveryAvailable": self.recovery_available(),
        })
    }

    pub fn set(
        &mut self,
        enabled: bool,
        device_id: Option<&str>,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if !enabled {
            return self.release();
        }
        let id = device_id.ok_or("请先选择要静音的 Windows 播放设备。")?;
        if self.lease.as_ref().is_some_and(|lease| lease.id == id) {
            return Ok(());
        }
        self.release()?;
        if self.path.is_file() {
            return Err("有一次待恢复的本机静音，请先在主机上处理。".into());
        }

        let enumerator = enumerator()?;
        let device = unsafe { enumerator.GetDevice(&HSTRING::from(id))? };
        if unsafe { device.GetState()? } != DEVICE_STATE_ACTIVE {
            return Err("选择的 Windows 播放设备已离线。".into());
        }
        let endpoint: IAudioEndpointVolume = unsafe { device.Activate(CLSCTX_ALL, None)? };
        let context = unsafe { CoCreateGuid()? };
        let changes = Arc::new(AtomicU8::new(0));
        let callback: IAudioEndpointVolumeCallback = ChangeListener {
            context,
            changes: changes.clone(),
        }
        .into();
        let original_volume = unsafe { endpoint.GetMasterVolumeLevelScalar()? };
        let changed_mute = !unsafe { endpoint.GetMute()? }.as_bool();
        unsafe {
            endpoint.RegisterControlChangeNotify(&callback)?;
        }
        let lease = Lease {
            id: id.to_owned(),
            default_device_id: default_device(&enumerator),
            changed_mute,
            endpoint,
            callback,
            context,
            changes,
        };
        if changed_mute {
            self.write_record(&Recovery {
                device_id: id.to_owned(),
                volume: original_volume,
            })?;
            if lease.changes.load(Ordering::Acquire) != 0 {
                remove_record(&self.path)?;
                return Err("检测到本机调整了音量，已保留本机设置。".into());
            }
            if let Err(error) = unsafe { lease.endpoint.SetMute(true, &lease.context) } {
                if unsafe { lease.endpoint.GetMute() }.is_ok_and(|value| !value.as_bool()) {
                    remove_record(&self.path)?;
                }
                return Err(error.into());
            }
        }
        self.lease = Some(lease);
        Ok(())
    }

    pub fn poll(&mut self) -> Option<Value> {
        let lease = self.lease.as_ref()?;
        let changed_by_user = lease.changes.load(Ordering::Acquire) != 0;
        let reason = if changed_by_user {
            Some("检测到本机手动调整音量或静音，已交还本机控制。")
        } else if self.last_poll.elapsed() >= Duration::from_secs(1) {
            self.last_poll = Instant::now();
            let changed = enumerator().ok().is_none_or(|enumerator| {
                default_device(&enumerator) != lease.default_device_id
                    || !unsafe { enumerator.GetDevice(&HSTRING::from(&lease.id)) }
                        .and_then(|device| unsafe { device.GetState() })
                        .is_ok_and(|state| state == DEVICE_STATE_ACTIVE)
            });
            changed.then_some("Windows 播放设备已变化，请重新选择需要静音的设备。")
        } else {
            None
        }?;
        let detail = self
            .release()
            .err()
            .map_or_else(|| reason.into(), |error| format!("{reason} ({error})"));
        let mut status = self.status(Some(detail));
        status["changedByUser"] = json!(changed_by_user);
        status["deviceChanged"] = json!(!changed_by_user);
        Some(status)
    }

    pub fn release(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        let Some(lease) = self.lease.take() else {
            return Ok(());
        };
        if lease.changed_mute {
            if lease.changes.load(Ordering::Acquire) & MUTE_CHANGED == 0
                && unsafe { lease.endpoint.GetMute()? }.as_bool()
                && lease.changes.load(Ordering::Acquire) & MUTE_CHANGED == 0
            {
                unsafe {
                    lease.endpoint.SetMute(false, &lease.context)?;
                }
            }
            remove_record(&self.path)?;
        }
        Ok(())
    }

    pub fn recover(&mut self) -> Result<Option<String>, Box<dyn std::error::Error>> {
        if self.lease.is_some() {
            return Err("请先关闭远程播放，再恢复上次的静音。".into());
        }
        let metadata = match fs::metadata(&self.path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        if metadata.len() > 16_384 {
            return Err("音量恢复记录无效。".into());
        }
        let record: Recovery = serde_json::from_reader(File::open(&self.path)?)?;
        let device = unsafe { enumerator()?.GetDevice(&HSTRING::from(&record.device_id))? };
        let endpoint: IAudioEndpointVolume = unsafe { device.Activate(CLSCTX_ALL, None)? };
        let restored = unsafe { endpoint.GetMute()? }.as_bool()
            && same_volume(
                unsafe { endpoint.GetMasterVolumeLevelScalar()? },
                record.volume,
            );
        if restored {
            unsafe {
                endpoint.SetMute(false, &CoCreateGuid()?)?;
            }
        }
        remove_record(&self.path)?;
        Ok(Some(
            if restored {
                "已恢复上次接管前的扬声器静音状态。"
            } else {
                "播放设备已由本机调整，已保留当前设置。"
            }
            .into(),
        ))
    }

    fn write_record(&self, record: &Recovery) -> Result<(), Box<dyn std::error::Error>> {
        if let Some(parent) = self
            .path
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
        {
            fs::create_dir_all(parent)?;
        }
        let record_bytes = serde_json::to_vec(record)?;
        let mut file = File::create_new(&self.path)?;
        if let Err(error) = file.write_all(&record_bytes).and_then(|()| file.sync_all()) {
            drop(file);
            let _ = remove_record(&self.path);
            return Err(error.into());
        }
        Ok(())
    }
}

impl Drop for Muter {
    fn drop(&mut self) {
        let _ = self.release();
    }
}

fn same_volume(first: f32, second: f32) -> bool {
    (first - second).abs() < 0.0001
}

fn remove_record(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        otherwise => otherwise,
    }
}
