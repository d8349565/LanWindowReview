use std::mem::ManuallyDrop;
use std::sync::mpsc;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows::Foundation::{TimeSpan, TypedEventHandler};
use windows::Graphics::Capture::{
    Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{E_FAIL, FreeLibrary, HANDLE, HMODULE, HWND, RECT};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN, D3D_DRIVER_TYPE_WARP,
};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, IDXGIAdapter, IDXGIDevice, IDXGIFactory1,
};
use windows::Win32::Graphics::Gdi::{MONITOR_DEFAULTTONEAREST, MonitorFromWindow};
use windows::Win32::Media::MediaFoundation::{
    IMFMediaBuffer, MF_E_NOTACCEPTING, MF_VERSION, MFCreateMemoryBuffer, MFShutdown, MFStartup,
};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::System::Threading::{
    GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_HIGHEST,
};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::core::{BOOL, Error, Interface, PCWSTR, Result, factory, s, w};

use crate::audio::qpc_100ns;
use crate::desktop::Target;
use crate::fmp4::{
    self, ParameterSets, RAW_FLAG_FULL_RANGE, RAW_FLAG_KEYFRAME, RAW_FLAG_NVENC,
    RAW_FLAG_STATIC_REFINE,
};
use crate::h264::{Encoder, Packet};
use crate::jpeg;
use crate::{Apartment, Wire, Worker};

const PIXEL_FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;
const CAPTURE_BUFFERS: i32 = 2;
const CONVERTER_RING_SLOTS: usize = 3;
const PREPARING_FPS: u32 = 5;
const FIRST_RESIZED_FRAME: Duration = Duration::from_millis(100);
const JPEG_RETRY: Duration = Duration::from_millis(300);
const STATIC_REFINE_DELAY: Duration = Duration::from_millis(160);
const H264_RAW: u32 = 1;
const H264_FMP4: u32 = 2;
const JPEG: u32 = 4;

pub struct Capture {
    worker: Worker,
    wake: mpsc::SyncSender<()>,
    pub state: Arc<CaptureState>,
}

pub struct CaptureState {
    target: Target,
    request_id: Option<String>,
    picture_announced: AtomicBool,
    pub width: AtomicU32,
    pub height: AtomicU32,
    pub actual_fps: AtomicU32,
    pub target_fps: AtomicU32,
    pub frames: AtomicU64,
    pub preparing_fps: AtomicU32,
    pub prepared_frames: AtomicU64,
    pub hardware: AtomicBool,
    pub closed: AtomicBool,
    pub cursor_captured: AtomicBool,
    keyframe: AtomicBool,
    jpeg_frame: AtomicBool,
    pub jpeg_preview: AtomicBool,
    formats: AtomicU32,
}

impl CaptureState {
    fn first_picture(&self, width: u32, height: u32, encoder: &str) -> Option<Value> {
        if self.picture_announced.load(Ordering::Acquire) {
            return None;
        }
        let request_id = self.request_id.as_ref()?;
        let target = self.target;
        let window_state = target.state();
        Some(json!({
            "type": "picture-ready", "requestId": request_id,
            "windowId": target.id.to_string(), "pid": target.pid,
            "windowState": window_state,
            "canControl": matches!(window_state, "ready" | "background") && target.allows_input(),
            "width": width, "height": height, "encoder": encoder,
            "cursorCaptured": self.cursor_captured.load(Ordering::Acquire),
        }))
    }

    fn set_cursor_captured(&self, value: bool) {
        if self.cursor_captured.swap(value, Ordering::AcqRel) != value {
            self.picture_announced.store(false, Ordering::Release);
        }
    }
}

fn formats(h264: bool, fmp4: bool, jpeg: bool) -> u32 {
    (u32::from(h264 || fmp4) * H264_RAW) | (u32::from(fmp4) * H264_FMP4) | (u32::from(jpeg) * JPEG)
}

struct RealtimeGuard {
    winmm: Option<(HMODULE, unsafe extern "system" fn(u32) -> u32)>,
    avrt: Option<(HMODULE, HANDLE, unsafe extern "system" fn(HANDLE) -> BOOL)>,
}

impl RealtimeGuard {
    fn enter() -> Self {
        let mut winmm = None;
        let mut avrt = None;
        unsafe {
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
            if let Ok(module) = LoadLibraryW(w!("winmm.dll")) {
                if let (Some(begin), Some(end)) = (
                    GetProcAddress(module, s!("timeBeginPeriod")),
                    GetProcAddress(module, s!("timeEndPeriod")),
                ) {
                    let begin: unsafe extern "system" fn(u32) -> u32 = std::mem::transmute(begin);
                    let end: unsafe extern "system" fn(u32) -> u32 = std::mem::transmute(end);
                    if begin(1) == 0 {
                        winmm = Some((module, end));
                    } else {
                        let _ = FreeLibrary(module);
                    }
                } else {
                    let _ = FreeLibrary(module);
                }
            }
            if let Ok(module) = LoadLibraryW(w!("avrt.dll")) {
                if let (Some(set_char), Some(revert)) = (
                    GetProcAddress(module, s!("AvSetMmThreadCharacteristicsW")),
                    GetProcAddress(module, s!("AvRevertMmThreadCharacteristics")),
                ) {
                    let set_char: unsafe extern "system" fn(PCWSTR, *mut u32) -> HANDLE =
                        std::mem::transmute(set_char);
                    let revert: unsafe extern "system" fn(HANDLE) -> BOOL =
                        std::mem::transmute(revert);
                    let mut task_index = 0u32;
                    let handle = set_char(w!("Games"), &mut task_index);
                    if !handle.is_invalid() && !handle.0.is_null() {
                        avrt = Some((module, handle, revert));
                    } else {
                        let _ = FreeLibrary(module);
                    }
                } else {
                    let _ = FreeLibrary(module);
                }
            }
        }
        Self { winmm, avrt }
    }
}

impl Drop for RealtimeGuard {
    fn drop(&mut self) {
        unsafe {
            if let Some((module, handle, revert)) = self.avrt.take() {
                let _ = revert(handle);
                let _ = FreeLibrary(module);
            }
            if let Some((module, end)) = self.winmm.take() {
                let _ = end(1);
                let _ = FreeLibrary(module);
            }
        }
    }
}

impl Capture {
    pub fn start(
        target: Target,
        request_id: Option<String>,
        fps: u32,
        h264: bool,
        fmp4: bool,
        jpeg: bool,
        wire: Wire,
    ) -> Self {
        let state = Arc::new(CaptureState {
            target,
            request_id,
            picture_announced: false.into(),
            width: 0.into(),
            height: 0.into(),
            actual_fps: 0.into(),
            target_fps: fps.into(),
            frames: 0.into(),
            preparing_fps: 0.into(),
            prepared_frames: 0.into(),
            hardware: false.into(),
            closed: false.into(),
            cursor_captured: false.into(),
            keyframe: true.into(),
            jpeg_frame: true.into(),
            jpeg_preview: false.into(),
            formats: formats(h264, fmp4, jpeg).into(),
        });
        let state_in_worker = state.clone();
        let (wake, frames_ready) = mpsc::sync_channel(1);
        let signal = wake.clone();
        let worker = Worker::spawn(move |stop| {
            if let Err(error) =
                capture(target, &state_in_worker, &wire, &stop, signal, frames_ready)
            {
                if !stop.load(Ordering::Acquire) {
                    let state = &state_in_worker;
                    state.width.store(0, Ordering::Release);
                    state.height.store(0, Ordering::Release);
                    state.actual_fps.store(0, Ordering::Release);
                    state.preparing_fps.store(0, Ordering::Release);
                    wire.event(json!({
                        "type": "error", "scope": "capture",
                        "message": format!("无法启动或继续所选窗口的视频采集。请检查图形会话和 Windows 媒体功能。({error})"),
                    }));
                }
            }
        });
        Self {
            worker,
            wake,
            state,
        }
    }

    pub fn set_fps(&self, fps: u32) {
        if self.state.target_fps.swap(fps, Ordering::AcqRel) != fps {
            self.request_picture();
        }
    }

    pub fn request_picture(&self) {
        self.state.keyframe.store(true, Ordering::Release);
        self.state.jpeg_frame.store(true, Ordering::Release);
        let _ = self.wake.try_send(());
    }

    pub fn set_formats(&self, h264: bool, fmp4: bool, jpeg: bool) -> bool {
        let next = formats(h264, fmp4, jpeg);
        let previous = self.state.formats.swap(next, Ordering::AcqRel);
        if previous != next {
            self.request_picture();
        }
        (previous == 0) != (next == 0)
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.worker.stop.store(true, Ordering::Release);
        let _ = self.wake.try_send(());
    }
}

struct MediaFoundation;
impl MediaFoundation {
    fn open() -> Result<Self> {
        unsafe {
            MFStartup(MF_VERSION, 0)?;
        }
        Ok(Self)
    }
}

impl Drop for MediaFoundation {
    fn drop(&mut self) {
        let _ = unsafe { MFShutdown() };
    }
}

fn capture(
    target: Target,
    state: &Arc<CaptureState>,
    wire: &Wire,
    stop: &AtomicBool,
    wake: mpsc::SyncSender<()>,
    frames_ready: mpsc::Receiver<()>,
) -> Result<()> {
    let _realtime = RealtimeGuard::enter();
    let _apartment = Apartment::open()?;
    if !GraphicsCaptureSession::IsSupported()? {
        return Err(Error::new(
            E_FAIL,
            "Windows Graphics Capture is unavailable in this desktop session",
        ));
    }
    let d3d = D3d::open_for(Some(target.hwnd()))?;
    let interop: IGraphicsCaptureItemInterop =
        factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
    if !target.is_current() {
        return Err(Error::new(E_FAIL, "所选窗口在采集开始前已关闭或重建。"));
    }
    let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(target.hwnd())? };
    if !target.is_current() {
        return Err(Error::new(E_FAIL, "所选窗口在采集开始前已关闭或重建。"));
    }
    let mut size = item.Size()?;
    if size.Width < 1 || size.Height < 1 {
        return Err(Error::new(
            E_FAIL,
            "The selected window has no visible pixel area",
        ));
    }
    let signal = wake.clone();
    let closed_state = state.clone();
    let item_token = item.Closed(&TypedEventHandler::new(move |_, _| {
        closed_state.closed.store(true, Ordering::Release);
        let _ = signal.try_send(());
        Ok(())
    }))?;

    let preparing = state.formats.load(Ordering::Acquire) == 0;
    let source_fps = if preparing {
        PREPARING_FPS
    } else {
        state.target_fps.load(Ordering::Acquire)
    };
    let (mut pool, mut session, mut frame_token, cursor_captured, mut running) =
        create_source(&d3d, &item, size, wake.clone(), source_fps, preparing)?;
    state.set_cursor_captured(cursor_captured);
    state.preparing_fps.store(
        if preparing && running { source_fps } else { 0 },
        Ordering::Release,
    );

    let mut foundation = None::<MediaFoundation>;
    let mut pipeline = None::<Pipeline>;
    let result = (|| -> Result<()> {
        let mut fps = source_fps;
        let mut formats = 0;
        let mut image_pipeline = None::<JpegPipeline>;
        let mut last_frame = None::<Direct3D11CaptureFrame>;
        let mut frame_pending = false;
        let mut jpeg_pending = false;
        let mut jpeg_started = None::<Instant>;
        let mut jpeg_retry = None::<Instant>;
        let mut measurement = Instant::now();
        let mut sent_at_measurement = 0;
        let mut refresh_window = Instant::now() - Duration::from_secs(1);
        let mut window_state = "ready";
        let mut force_software = false;
        let mut progress = Instant::now();
        let mut failed_configuration = None;
        let mut resized_without_frame = None::<Instant>;
        while !stop.load(Ordering::Acquire) && !state.closed.load(Ordering::Acquire) {
            let requested = state.formats.load(Ordering::Acquire);
            let preparing = requested == 0;
            let h264_enabled = requested & (H264_RAW | H264_FMP4) != 0;
            let fmp4_enabled = requested & H264_FMP4 != 0;
            let jpeg_enabled = requested & JPEG != 0;
            if formats != requested {
                if formats == 0 && fps == PREPARING_FPS {
                    window_state = target.state();
                    refresh_window = Instant::now();
                    if window_state == "closed" {
                        state.closed.store(true, Ordering::Release);
                        break;
                    }
                    let same_size = target.bounds().is_some_and(|bounds| {
                        (bounds.right - bounds.left).abs_diff(size.Width) <= 2
                            && (bounds.bottom - bounds.top).abs_diff(size.Height) <= 2
                    });
                    if !matches!(window_state, "ready" | "background") || !same_size {
                        if last_frame.is_some() && !same_size {
                            resized_without_frame = Some(Instant::now());
                        }
                        close_frame(last_frame.take());
                    }
                }
                if !h264_enabled {
                    // The asynchronous encoder can still own surfaces on the capture device.
                    // A transport change stops submissions without shutting it down mid-capture.
                    frame_pending = false;
                    failed_configuration = None;
                } else if formats & (H264_RAW | H264_FMP4) == 0 {
                    if let Some(active) = &mut pipeline {
                        active.resume();
                    }
                    frame_pending = last_frame.is_some();
                } else if fmp4_enabled && formats & H264_FMP4 == 0 {
                    // An MSE client joined an already running raw H.264 stream: emit stream init + IDR.
                    if let Some(active) = &mut pipeline {
                        active.reset_fmp4();
                    }
                }
                if !jpeg_enabled {
                    image_pipeline = None;
                    jpeg_pending = false;
                    jpeg_started = None;
                    jpeg_retry = None;
                } else if formats & JPEG == 0 || !h264_enabled {
                    jpeg_pending = last_frame.is_some();
                    jpeg_retry = None;
                }
                formats = requested;
            }
            let target_fps = state.target_fps.load(Ordering::Acquire);
            let jpeg_fps = target_fps.min(jpeg::MAX_FPS);
            let jpeg_interval = Duration::from_secs_f64(1.0 / f64::from(jpeg_fps));
            let desired = if preparing {
                PREPARING_FPS
            } else if h264_enabled {
                target_fps
            } else {
                jpeg_fps
            };
            if fps != desired {
                fps = desired;
                let throttled = update_interval(&session, fps).is_ok();
                if !preparing && !running {
                    session.StartCapture()?;
                    running = true;
                } else if preparing && !throttled && running {
                    // Older Windows builds cannot throttle an active WGC session.
                    close_frame(last_frame.take());
                    close_source(&pool, &session, frame_token);
                    let (next_pool, next_session, token, cursor, started) =
                        create_source(&d3d, &item, size, wake.clone(), fps, true)?;
                    (pool, session, frame_token, running) =
                        (next_pool, next_session, token, started);
                    state.set_cursor_captured(cursor);
                }
                state.preparing_fps.store(
                    if preparing && running { fps } else { 0 },
                    Ordering::Release,
                );
                frame_pending = h264_enabled && last_frame.is_some();
                // Seamless NVENC FPS reconfigure avoids clearing reported size or dropping frames.
                if !h264_enabled
                    || !pipeline
                        .as_mut()
                        .is_some_and(|active| active.same_size(size) && active.try_set_fps(fps))
                {
                    state.width.store(0, Ordering::Release);
                    state.height.store(0, Ordering::Release);
                }
            }
            if refresh_window.elapsed() >= Duration::from_millis(150) {
                refresh_window = Instant::now();
                window_state = target.state();
                if window_state == "closed" {
                    state.closed.store(true, Ordering::Release);
                    break;
                }
            }

            let mut wait = if let Some(pipe) = pipeline.as_ref().filter(|_| h264_enabled) {
                pipe.wait_for_work(frame_pending, state.keyframe.load(Ordering::Acquire))
            } else if h264_enabled
                && frame_pending
                && failed_configuration != Some((size.Width, size.Height, fps))
            {
                Duration::ZERO
            } else {
                Duration::from_millis(45)
            };
            if jpeg_enabled
                && matches!(window_state, "ready" | "background")
                && last_frame.is_some()
                && (jpeg_pending || state.jpeg_frame.load(Ordering::Acquire))
            {
                let until_jpeg = jpeg_started.map_or(Duration::ZERO, |last| {
                    jpeg_interval.saturating_sub(last.elapsed())
                });
                let until_retry = jpeg_retry.map_or(Duration::ZERO, |retry| {
                    retry.saturating_duration_since(Instant::now())
                });
                wait = wait.min(until_jpeg.max(until_retry));
            }
            let received_frame = frames_ready.recv_timeout(wait).is_ok();
            if stop.load(Ordering::Acquire) || state.closed.load(Ordering::Acquire) {
                break;
            }
            if received_frame && matches!(window_state, "ready" | "background") {
                for _ in 0..CAPTURE_BUFFERS {
                    let Ok(frame) = pool.TryGetNextFrame() else {
                        break;
                    };
                    close_frame(last_frame.replace(frame));
                    if preparing {
                        state.prepared_frames.fetch_add(1, Ordering::Relaxed);
                    }
                    frame_pending = h264_enabled;
                    jpeg_pending = jpeg_enabled;
                }
                if last_frame.is_some() {
                    resized_without_frame = None;
                }
            }
            if !matches!(window_state, "ready" | "background") {
                close_frame(last_frame.take());
                frame_pending = false;
                jpeg_pending = false;
            }

            if let Some(frame) = &last_frame {
                let content = frame.ContentSize()?;
                if content.Width != size.Width || content.Height != size.Height {
                    close_frame(last_frame.take());
                    frame_pending = false;
                    jpeg_pending = false;
                    if content.Width > 0 && content.Height > 0 {
                        size = content;
                        pool.Recreate(&d3d.winrt, PIXEL_FORMAT, CAPTURE_BUFFERS, size)?;
                        // Recreate can already have queued the first frame at the new size.
                        last_frame = pool.TryGetNextFrame().ok();
                        resized_without_frame = last_frame.is_none().then(Instant::now);
                        frame_pending = h264_enabled && last_frame.is_some();
                        jpeg_pending = jpeg_enabled && last_frame.is_some();
                        image_pipeline = None;
                        jpeg_retry = None;
                        state.width.store(0, Ordering::Release);
                        state.height.store(0, Ordering::Release);
                    }
                }
            }

            if resized_without_frame.is_some_and(|since| since.elapsed() >= FIRST_RESIZED_FRAME)
                && matches!(target.state(), "ready" | "background")
            {
                // Recreate discards the resize notification. A static window may not repaint
                // again, so restart capture for the same item once to obtain its new image.
                resized_without_frame = None;
                close_source(&pool, &session, frame_token);
                let (new_pool, new_session, new_token, cursor_captured, started) =
                    create_source(&d3d, &item, size, wake.clone(), fps, preparing)?;
                (pool, session, frame_token, running) = (new_pool, new_session, new_token, started);
                state.preparing_fps.store(
                    if preparing && running { fps } else { 0 },
                    Ordering::Release,
                );
                state.set_cursor_captured(cursor_captured);
            }

            let jpeg_due = jpeg_enabled
                && jpeg_retry.is_none_or(|retry| Instant::now() >= retry)
                && matches!(window_state, "ready" | "background")
                && (jpeg_pending || state.jpeg_frame.load(Ordering::Acquire))
                && jpeg_started.is_none_or(|last| last.elapsed() >= jpeg_interval)
                && last_frame.is_some();
            if h264_enabled
                && pipeline
                    .as_mut()
                    .is_some_and(|active| !active.matches_or_reconfigure(size, fps))
            {
                pipeline = None;
            }
            // A peer can display the first JPEG during WebRTC negotiation. Publish it before
            // cold Media Foundation initialization, then give the active H.264 stream priority.
            let preview_first = jpeg_due && pipeline.is_none() && image_pipeline.is_none();
            if h264_enabled
                && !preview_first
                && pipeline.is_none()
                && frame_pending
                && failed_configuration != Some((size.Width, size.Height, fps))
            {
                let initialized = if foundation.is_some() {
                    Ok(())
                } else {
                    MediaFoundation::open().map(|mf| foundation = Some(mf))
                };
                match initialized
                    .and_then(|()| Pipeline::open(&d3d, size, fps, force_software, Some(wake.clone())))
                {
                    Ok(new_pipeline) => {
                        failed_configuration = None;
                        progress = Instant::now();
                        state.keyframe.store(true, Ordering::Release);
                        pipeline = Some(new_pipeline);
                    }
                    Err(error) => {
                        failed_configuration = Some((size.Width, size.Height, fps));
                        wire.event(json!({
                            "type": "error", "scope": "h264",
                            "message": format!("Windows 无法编码此窗口的 H.264 画面。兼容画面仍可使用。({error})"),
                        }));
                    }
                }
            }

            if h264_enabled
                && state.formats.load(Ordering::Acquire) & (H264_RAW | H264_FMP4) != 0
                && let Some(active) = &mut pipeline
            {
                let can_publish = matches!(window_state, "ready" | "background");
                let result = active.step(
                    last_frame.as_ref().filter(|_| frame_pending),
                    can_publish,
                    fmp4_enabled,
                    state,
                    wire,
                );
                match result {
                    Ok(outcome) => {
                        if outcome.consumed {
                            frame_pending = false;
                        }
                        if outcome.emitted != 0 {
                            progress = Instant::now();
                            state.height.store(active.height, Ordering::Release);
                            state.width.store(active.width, Ordering::Release);
                            state
                                .hardware
                                .store(active.encoder.hardware(), Ordering::Release);
                            state.jpeg_preview.store(false, Ordering::Release);
                            state.frames.fetch_add(outcome.emitted, Ordering::AcqRel);
                        }
                        let needs_first_input = active.mux.origin.is_none()
                            && frame_pending
                            && !active.encoder.can_accept();
                        if active.encoder.hardware()
                            && (active.in_flight != 0 || needs_first_input)
                            && progress.elapsed() > Duration::from_secs(2)
                        {
                            force_software = true;
                            pipeline = None;
                            frame_pending = last_frame.is_some();
                            state.width.store(0, Ordering::Release);
                            state.height.store(0, Ordering::Release);
                            wire.event(json!({
                                "type": "encoder-status", "hardware": false,
                                "reason": "硬件编码器未返回画面，正在切换至 Windows 软件编码。",
                            }));
                        }
                    }
                    Err(error) if active.encoder.hardware() => {
                        force_software = true;
                        pipeline = None;
                        frame_pending = last_frame.is_some();
                        state.width.store(0, Ordering::Release);
                        state.height.store(0, Ordering::Release);
                        wire.event(json!({
                            "type": "encoder-status", "hardware": false,
                            "reason": format!("硬件编码无法继续，正在切换至 Windows 软件编码。({error})"),
                        }));
                    }
                    Err(error) => {
                        pipeline = None;
                        failed_configuration = Some((size.Width, size.Height, fps));
                        wire.event(json!({
                            "type": "error", "scope": "h264",
                            "message": format!("H.264 编码已停止。兼容画面仍可使用。({error})"),
                        }));
                    }
                }
            }
            if jpeg_due && let Some(frame) = &last_frame {
                state.jpeg_frame.store(false, Ordering::Release);
                jpeg_started = Some(Instant::now());
                let result = (|| {
                    if image_pipeline.is_none() {
                        image_pipeline = Some(JpegPipeline::open(&d3d, size)?);
                    }
                    image_pipeline
                        .as_mut()
                        .unwrap()
                        .encode(&d3d, frame, jpeg_pending)
                })();
                jpeg_pending = false;
                match result {
                    Ok(bytes) => {
                        jpeg_retry = None;
                        let width = size.Width as u32;
                        let height = size.Height as u32;
                        if wire.jpeg(bytes, state.first_picture(width, height, "jpeg")) {
                            state.picture_announced.store(true, Ordering::Release);
                            if !h264_enabled
                                || pipeline.is_none()
                                || state.width.load(Ordering::Acquire) == 0
                            {
                                state.height.store(height, Ordering::Release);
                                state.width.store(width, Ordering::Release);
                                state.jpeg_preview.store(true, Ordering::Release);
                                state.frames.fetch_add(1, Ordering::AcqRel);
                            }
                        } else {
                            state.jpeg_frame.store(true, Ordering::Release);
                        }
                    }
                    Err(error) => {
                        if jpeg_retry.is_none() {
                            wire.event(json!({
                                "type": "error", "scope": "jpeg",
                                "message": format!("Windows 兼容画面暂未生成，正在恢复。({error})"),
                            }));
                        }
                        jpeg_retry = Some(Instant::now() + JPEG_RETRY);
                        image_pipeline = None;
                        state.jpeg_frame.store(true, Ordering::Release);
                    }
                }
            }
            if measurement.elapsed() >= Duration::from_secs(1) {
                let count = state.frames.load(Ordering::Acquire);
                let rate = ((count - sent_at_measurement) as f64
                    / measurement.elapsed().as_secs_f64())
                .round() as u32;
                state.actual_fps.store(rate, Ordering::Release);
                sent_at_measurement = count;
                measurement = Instant::now();
            }
        }
        close_frame(last_frame.take());
        Ok(())
    })();

    close_source(&pool, &session, frame_token);
    let _ = item.RemoveClosed(item_token);
    drop(pipeline);
    drop(foundation);
    result
}

fn create_source(
    d3d: &D3d,
    item: &GraphicsCaptureItem,
    size: SizeInt32,
    wake: mpsc::SyncSender<()>,
    fps: u32,
    preparing: bool,
) -> Result<(
    Direct3D11CaptureFramePool,
    GraphicsCaptureSession,
    i64,
    bool,
    bool,
)> {
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &d3d.winrt,
        PIXEL_FORMAT,
        CAPTURE_BUFFERS,
        size,
    )?;
    let token = pool.FrameArrived(&TypedEventHandler::new(move |_, _| {
        let _ = wake.try_send(());
        Ok(())
    }))?;
    let session = pool.CreateCaptureSession(item)?;
    let _ = session.SetIsBorderRequired(false);
    let cursor_captured = session.SetIsCursorCaptureEnabled(false).is_err()
        && session.IsCursorCaptureEnabled().unwrap_or(true);
    let throttled = update_interval(&session, fps).is_ok();
    let running = !preparing || throttled;
    if running {
        session.StartCapture()?;
    }
    Ok((pool, session, token, cursor_captured, running))
}

fn update_interval(session: &GraphicsCaptureSession, fps: u32) -> Result<()> {
    session.SetMinUpdateInterval(TimeSpan {
        Duration: 10_000_000 / i64::from(fps),
    })
}

fn close_source(pool: &Direct3D11CaptureFramePool, session: &GraphicsCaptureSession, token: i64) {
    let _ = session.Close();
    let _ = pool.RemoveFrameArrived(token);
    let _ = pool.Close();
}

fn close_frame(frame: Option<Direct3D11CaptureFrame>) {
    if let Some(frame) = frame {
        let _ = frame.Close();
    }
}

struct Step {
    consumed: bool,
    emitted: u64,
}

struct Pipeline {
    input: SizeInt32,
    width: u32,
    height: u32,
    fps: u32,
    interval: u64,
    last_submit: u64,
    resume_time: u64,
    // Keep encoder before converter so NVENC unregisters surfaces cleanly before Drop.
    encoder: Encoder,
    converter: Converter,
    mux: Mux,
    previous_surface: Option<ID3D11Texture2D>,
    previous_image: Option<IMFMediaBuffer>,
    in_flight: u32,
    last_motion_at: Option<Instant>,
    last_avg_qp: u32,
    static_refined: bool,
    pending_refine: bool,
}

impl Pipeline {
    fn open(
        d3d: &D3d,
        size: SizeInt32,
        fps: u32,
        force_software: bool,
        wake: Option<mpsc::SyncSender<()>>,
    ) -> Result<Self> {
        let width = (size.Width as u32 + 1) & !1;
        let height = (size.Height as u32 + 1) & !1;
        if width > 8192 || height > 8192 {
            return Err(Error::new(
                E_FAIL,
                "The selected window exceeds the H.264 frame limits",
            ));
        }
        let converter = Converter::open(d3d, size, width, height, fps)?;
        let encoder = Encoder::open(
            &d3d.device,
            width,
            height,
            fps,
            force_software,
            qpc_100ns(),
            wake,
        )?;
        let mux = Mux::new(encoder.header());
        Ok(Self {
            input: size,
            width,
            height,
            fps,
            interval: 10_000_000 / u64::from(fps),
            last_submit: 0,
            resume_time: 0,
            encoder,
            converter,
            mux,
            previous_surface: None,
            previous_image: None,
            in_flight: 0,
            last_motion_at: None,
            last_avg_qp: 0,
            static_refined: true,
            pending_refine: false,
        })
    }

    fn same_size(&self, size: SizeInt32) -> bool {
        self.input.Width == size.Width && self.input.Height == size.Height
    }

    fn try_set_fps(&mut self, fps: u32) -> bool {
        if self.fps == fps {
            return true;
        }
        if self.encoder.reconfigure_fps(fps) {
            self.fps = fps;
            self.interval = 10_000_000 / u64::from(fps);
            true
        } else {
            false
        }
    }

    fn matches_or_reconfigure(&mut self, size: SizeInt32, fps: u32) -> bool {
        self.same_size(size) && self.try_set_fps(fps)
    }

    fn resume(&mut self) {
        self.resume_time = qpc_100ns();
        self.last_submit = 0;
        self.previous_surface = None;
        self.previous_image = None;
        self.last_motion_at = None;
        self.static_refined = true;
        self.pending_refine = false;
        self.mux = Mux::new(self.encoder.header());
    }

    fn reset_fmp4(&mut self) {
        self.mux.fmp4_announced = false;
        self.mux.need_idr = true;
    }

    fn has_cached(&self) -> bool {
        self.previous_surface.is_some() || self.previous_image.is_some()
    }

    fn refine_due_in(&self) -> Option<Duration> {
        if self.static_refined || self.last_avg_qp <= 17 || !self.has_cached() {
            return None;
        }
        let since = self.last_motion_at?;
        Some(STATIC_REFINE_DELAY.saturating_sub(since.elapsed()))
    }

    fn wait_for_work(&self, frame_pending: bool, keyframe: bool) -> Duration {
        let use_cached = keyframe && self.has_cached();
        if self.in_flight != 0 || !self.encoder.can_accept() && (frame_pending || use_cached) {
            // Event pump wakes immediately on MF hardware events; 10ms is only a safety ceiling.
            return Duration::from_millis(10);
        }
        if use_cached || keyframe && frame_pending {
            return Duration::ZERO;
        }
        if frame_pending {
            // Event-driven: never hold a newly arrived frame unnecessarily.
            // Only cap bursts above target_fps (e.g. 144Hz monitors when target is 60fps).
            let min_gap = self.interval * 80 / 100;
            let elapsed = qpc_100ns().saturating_sub(self.last_submit);
            if self.last_submit == 0 || elapsed >= min_gap {
                return Duration::ZERO;
            }
            let remaining = min_gap.saturating_sub(elapsed);
            return Duration::from_nanos(remaining.saturating_mul(100))
                .min(Duration::from_millis(20));
        }
        if let Some(until_refine) = self.refine_due_in() {
            return until_refine.min(Duration::from_millis(45));
        }
        Duration::from_millis(45)
    }

    fn step(
        &mut self,
        frame: Option<&Direct3D11CaptureFrame>,
        can_publish: bool,
        fmp4_enabled: bool,
        state: &CaptureState,
        wire: &Wire,
    ) -> Result<Step> {
        let mut step = Step {
            consumed: false,
            emitted: 0,
        };
        let packets = self.encoder.packets()?;
        self.in_flight = self.in_flight.saturating_sub(packets.len() as u32);
        if can_publish {
            for packet in packets
                .into_iter()
                .filter(|packet| packet.ticks >= self.resume_time)
            {
                let refine = self.pending_refine;
                self.pending_refine = false;
                if packet.avg_qp > 0 {
                    self.last_avg_qp = packet.avg_qp;
                }
                if self.mux.publish(
                    packet,
                    &self.encoder,
                    (self.width, self.height),
                    self.fps,
                    fmp4_enabled,
                    refine,
                    state,
                    wire,
                ) {
                    step.emitted += 1;
                }
            }
        } else {
            // Frames encoded before a desktop switch must not become part of the resumed GOP.
            if !packets.is_empty() {
                self.mux.need_idr = true;
                state.keyframe.store(true, Ordering::Release);
            }
            return Ok(step);
        }
        if !self.encoder.can_accept() {
            return Ok(step);
        }
        let now = qpc_100ns();
        let timestamp = match frame {
            Some(frame) => {
                let time = frame.SystemRelativeTime()?.Duration;
                if time <= 0 {
                    now
                } else {
                    (time as u64).min(now)
                }
            }
            None => now,
        };
        let force = state.keyframe.load(Ordering::Acquire)
            || self.mux.need_idr && timestamp.saturating_sub(self.last_submit) >= 5_000_000;
        let refine_now = !force
            && frame.is_none()
            && self.refine_due_in().is_some_and(|d| d.is_zero());
        let min_gap = self.interval * 80 / 100;
        let throttled =
            self.last_submit != 0 && now.saturating_sub(self.last_submit) < min_gap;
        if !force && !refine_now && (frame.is_none() || throttled) {
            return Ok(step);
        }

        let started = Instant::now();
        let key = state.keyframe.swap(false, Ordering::AcqRel) || force;
        let sample_time = (if frame.is_none() { now } else { timestamp }).max(self.resume_time);

        let submit_result = if self.encoder.hardware() {
            let surface = match frame {
                Some(frame) => {
                    let surface = frame.Surface()?;
                    let access: IDirect3DDxgiInterfaceAccess = surface.cast()?;
                    let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
                    step.consumed = true;
                    self.converter.surface(&texture)?
                }
                None => {
                    let Some(previous) = &self.previous_surface else {
                        return Ok(step);
                    };
                    previous.clone()
                }
            };
            let res = self
                .encoder
                .submit_texture(&surface, sample_time, key, started);
            if res.is_ok() {
                self.previous_surface = Some(surface);
            }
            res
        } else {
            let image = match frame {
                Some(frame) => {
                    let surface = frame.Surface()?;
                    let access: IDirect3DDxgiInterfaceAccess = surface.cast()?;
                    let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
                    step.consumed = true;
                    self.converter.buffer(&texture, &self.encoder)?
                }
                None => {
                    let Some(previous_image) = &self.previous_image else {
                        return Ok(step);
                    };
                    previous_image.clone()
                }
            };
            let res = self.encoder.submit(&image, sample_time, key, started);
            if res.is_ok() {
                self.previous_image = Some(image);
            }
            res
        };

        match submit_result {
            Ok(()) => {
                self.in_flight = self.in_flight.saturating_add(1);
                self.last_submit = now;
                if refine_now {
                    self.static_refined = true;
                    self.pending_refine = true;
                } else if frame.is_some() {
                    self.last_motion_at = Some(Instant::now());
                    self.static_refined = false;
                    self.pending_refine = false;
                }
            }
            Err(error) if error.code() == MF_E_NOTACCEPTING => {
                if key {
                    state.keyframe.store(true, Ordering::Release);
                }
            }
            Err(error) => return Err(error),
        }
        let packets = self.encoder.packets()?;
        self.in_flight = self.in_flight.saturating_sub(packets.len() as u32);
        for packet in packets
            .into_iter()
            .filter(|packet| packet.ticks >= self.resume_time)
        {
            let refine = self.pending_refine;
            self.pending_refine = false;
            if packet.avg_qp > 0 {
                self.last_avg_qp = packet.avg_qp;
            }
            if self.mux.publish(
                packet,
                &self.encoder,
                (self.width, self.height),
                self.fps,
                fmp4_enabled,
                refine,
                state,
                wire,
            ) {
                step.emitted += 1;
            }
        }
        Ok(step)
    }
}

struct Mux {
    parameters: ParameterSets,
    origin: Option<u64>,
    fmp4_announced: bool,
    previous_ticks: u64,
    sequence: u32,
    need_idr: bool,
}

impl Mux {
    fn new(parameters: ParameterSets) -> Self {
        Self {
            parameters,
            origin: None,
            fmp4_announced: false,
            previous_ticks: 0,
            sequence: 1,
            need_idr: true,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn publish(
        &mut self,
        packet: Packet,
        encoder: &Encoder,
        (width, height): (u32, u32),
        fps: u32,
        fmp4_enabled: bool,
        static_refine: bool,
        status: &CaptureState,
        wire: &Wire,
    ) -> bool {
        let nalus = fmp4::nalu_list(&packet.bytes);
        let keyframe = nalus
            .iter()
            .any(|nalu| nalu.first().is_some_and(|kind| kind & 31 == 5));
        let has_image = nalus
            .iter()
            .any(|nalu| nalu.first().is_some_and(|kind| matches!(kind & 31, 1..=5)));
        if self.parameters.mime().is_none() {
            let header = encoder.header();
            if !header.sps.is_empty() {
                self.parameters.sps = header.sps;
            }
            if !header.pps.is_empty() {
                self.parameters.pps = header.pps;
            }
        }
        self.parameters.update(&nalus);
        if !has_image || self.need_idr && !keyframe {
            return false;
        }
        let Some(mime) = self.parameters.mime() else {
            return false;
        };
        let timestamp = packet.ticks.max(self.previous_ticks.saturating_add(1));
        let origin = self.origin.unwrap_or(timestamp);
        let mut flags = RAW_FLAG_FULL_RANGE;
        if keyframe {
            flags |= RAW_FLAG_KEYFRAME;
        }
        if static_refine {
            flags |= RAW_FLAG_STATIC_REFINE;
        }
        if encoder.is_nvenc() {
            flags |= RAW_FLAG_NVENC;
        }
        let raw = fmp4::raw_h264(
            timestamp,
            packet.encode_us,
            width,
            height,
            flags,
            &nalus,
            &self.parameters,
            keyframe,
        );
        let mp4 = fmp4_enabled
            .then(|| fmp4::fragment(self.sequence, timestamp - origin, fps, &nalus, keyframe));
        let stream = (fmp4_enabled && !self.fmp4_announced).then(|| {
            let event = json!({"type": "stream", "mime": mime, "origin100ns": origin, "width": width, "height": height});
            (event, fmp4::initialization(width, height, &self.parameters))
        });
        let encoder_kind = if encoder.hardware() {
            "hardware"
        } else {
            "software"
        };
        if wire.video(
            stream,
            mp4,
            raw,
            status.first_picture(width, height, encoder_kind),
        ) {
            status.picture_announced.store(true, Ordering::Release);
            self.sequence = self.sequence.wrapping_add(1).max(1);
            self.origin = Some(origin);
            if fmp4_enabled {
                self.fmp4_announced = true;
            }
            self.previous_ticks = timestamp;
            self.need_idr = false;
            true
        } else {
            self.need_idr = true;
            status.keyframe.store(true, Ordering::Release);
            false
        }
    }
}

struct D3d {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    winrt: IDirect3DDevice,
}

impl D3d {
    #[cfg(test)]
    fn open() -> Result<Self> {
        Self::open_for(None)
    }

    fn open_for(hwnd: Option<HWND>) -> Result<Self> {
        let preferred = select_hardware_adapter(hwnd);
        let mut last_error = Error::from_hresult(E_FAIL);
        let mut attempts: Vec<(Option<IDXGIAdapter>, _, _)> = Vec::new();
        if let Some(adapter) = preferred {
            attempts.push((
                Some(adapter),
                D3D_DRIVER_TYPE_UNKNOWN,
                D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            ));
        }
        attempts.extend([
            (
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            ),
            (
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            ),
            (None, D3D_DRIVER_TYPE_WARP, D3D11_CREATE_DEVICE_BGRA_SUPPORT),
        ]);

        for (adapter, driver, flags) in attempts {
            let (mut device, mut context) = (None, None);
            let result = unsafe {
                D3D11CreateDevice(
                    adapter.as_ref(),
                    driver,
                    HMODULE::default(),
                    flags,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
            };
            match result {
                Ok(()) => {
                    let device: ID3D11Device = device.ok_or_else(|| Error::from_hresult(E_FAIL))?;
                    let context: ID3D11DeviceContext =
                        context.ok_or_else(|| Error::from_hresult(E_FAIL))?;
                    let dxgi: IDXGIDevice = device.cast()?;
                    let winrt = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? }.cast()?;
                    let threads: ID3D11Multithread = context.cast().or_else(|_| device.cast())?;
                    unsafe {
                        let _ = threads.SetMultithreadProtected(true);
                    }
                    return Ok(Self {
                        device,
                        context,
                        winrt,
                    });
                }
                Err(error) => last_error = error,
            }
        }
        Err(last_error)
    }
}

fn select_hardware_adapter(hwnd: Option<HWND>) -> Option<IDXGIAdapter> {
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
        let target_monitor = hwnd.map(|h| MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST));
        let mut monitor_match: Option<IDXGIAdapter> = None;
        let mut best_vram: Option<(usize, IDXGIAdapter)> = None;
        let mut index = 0u32;
        while let Ok(adapter) = factory.EnumAdapters1(index) {
            index += 1;
            let Ok(desc) = adapter.GetDesc1() else {
                continue;
            };
            if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                continue;
            }
            let base: IDXGIAdapter = match adapter.cast() {
                Ok(a) => a,
                Err(_) => continue,
            };
            let vram = desc.DedicatedVideoMemory;
            if vram > best_vram.as_ref().map_or(0, |(v, _)| *v) {
                best_vram = Some((vram, base.clone()));
            }
            if let Some(monitor) = target_monitor {
                if !monitor.is_invalid() {
                    let mut out_idx = 0u32;
                    while let Ok(output) = adapter.EnumOutputs(out_idx) {
                        out_idx += 1;
                        if let Ok(out_desc) = output.GetDesc() {
                            if out_desc.Monitor == monitor && vram > 0 {
                                monitor_match = Some(base.clone());
                                break;
                            }
                        }
                    }
                }
            }
        }
        monitor_match.or_else(|| best_vram.map(|(_, a)| a))
    }
}

struct JpegPipeline {
    encoder: jpeg::Encoder,
    input: (u32, u32),
    output: (u32, u32),
    scaler: Option<Converter>,
    readback: Option<ID3D11Texture2D>,
}

impl JpegPipeline {
    fn open(d3d: &D3d, size: SizeInt32) -> Result<Self> {
        let input = (size.Width as u32, size.Height as u32);
        let output = jpeg::dimensions(input.0, input.1);
        let scaler = if output == input {
            None
        } else {
            Converter::open_for(
                d3d,
                size,
                output.0,
                output.1,
                jpeg::MAX_FPS,
                DXGI_FORMAT_B8G8R8A8_UNORM,
            )
            .ok()
        };
        Ok(Self {
            encoder: jpeg::Encoder::open()?,
            input,
            output,
            scaler,
            readback: None,
        })
    }

    fn encode(
        &mut self,
        d3d: &D3d,
        frame: &Direct3D11CaptureFrame,
        fresh: bool,
    ) -> Result<Vec<u8>> {
        let surface = frame.Surface()?;
        let access: IDirect3DDxgiInterfaceAccess = surface.cast()?;
        let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
        let now = qpc_100ns();
        let timestamp = if fresh {
            let ticks = frame.SystemRelativeTime()?.Duration;
            if ticks > 0 {
                (ticks as u64).min(now)
            } else {
                now
            }
        } else {
            now
        };
        self.encode_texture(d3d, &texture, timestamp)
    }

    fn encode_texture(
        &mut self,
        d3d: &D3d,
        input: &ID3D11Texture2D,
        timestamp: u64,
    ) -> Result<Vec<u8>> {
        let resized = self
            .scaler
            .as_mut()
            .and_then(|scaler| scaler.surface(input).ok());
        if self.scaler.is_some() && resized.is_none() {
            self.scaler = None;
            self.readback = None;
        }
        let (surface, size) = if let Some(scaled) = &resized {
            (scaled, self.output)
        } else {
            (input, self.input)
        };
        if self.readback.is_none() {
            self.readback = Some(create_texture(
                &d3d.device,
                size.0,
                size.1,
                DXGI_FORMAT_B8G8R8A8_UNORM,
                true,
            )?);
        }
        let staging = self.readback.as_ref().unwrap();
        let rectangle = D3D11_BOX {
            left: 0,
            top: 0,
            front: 0,
            right: size.0,
            bottom: size.1,
            back: 1,
        };
        let jpeg = unsafe {
            d3d.context
                .CopySubresourceRegion(staging, 0, 0, 0, 0, surface, 0, Some(&rectangle));
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            d3d.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let result = if mapped.pData.is_null() || mapped.RowPitch < size.0 * 4 {
                Err(Error::new(
                    E_FAIL,
                    "JPEG staging texture has invalid pixels",
                ))
            } else {
                let length = mapped.RowPitch as usize * size.1 as usize;
                let pixels = std::slice::from_raw_parts(mapped.pData.cast(), length);
                self.encoder
                    .encode(pixels, mapped.RowPitch, size, self.output)
            };
            d3d.context.Unmap(staging, 0);
            result?
        };
        let mut payload = Vec::with_capacity(16 + jpeg.len());
        payload.extend_from_slice(&timestamp.to_le_bytes());
        payload.extend_from_slice(&self.input.0.to_le_bytes());
        payload.extend_from_slice(&self.input.1.to_le_bytes());
        payload.extend_from_slice(&jpeg);
        Ok(payload)
    }
}

struct Converter {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    video_device: ID3D11VideoDevice,
    video_context: ID3D11VideoContext,
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    width: u32,
    height: u32,
    input_width: u32,
    input_height: u32,
    ring: Vec<(ID3D11Texture2D, ID3D11VideoProcessorOutputView)>,
    ring_index: usize,
    staging: Option<ID3D11Texture2D>,
    compatible_input: Option<(ID3D11Texture2D, ID3D11VideoProcessorInputView)>,
}

impl Converter {
    fn open(d3d: &D3d, size: SizeInt32, width: u32, height: u32, fps: u32) -> Result<Self> {
        Self::open_for(d3d, size, width, height, fps, DXGI_FORMAT_NV12)
    }

    fn open_for(
        d3d: &D3d,
        size: SizeInt32,
        width: u32,
        height: u32,
        fps: u32,
        format: DXGI_FORMAT,
    ) -> Result<Self> {
        let video_device: ID3D11VideoDevice = d3d.device.cast()?;
        let video_context: ID3D11VideoContext = d3d.context.cast()?;
        let rate = DXGI_RATIONAL {
            Numerator: fps,
            Denominator: 1,
        };
        let description = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
            InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            InputFrameRate: rate,
            InputWidth: size.Width as u32,
            InputHeight: size.Height as u32,
            OutputFrameRate: rate,
            OutputWidth: width,
            OutputHeight: height,
            Usage: D3D11_VIDEO_USAGE_OPTIMAL_QUALITY,
        };
        unsafe {
            let enumerator = video_device.CreateVideoProcessorEnumerator(&description)?;
            let processor = video_device.CreateVideoProcessor(&enumerator, 0)?;
            let source = RECT {
                left: 0,
                top: 0,
                right: size.Width,
                bottom: size.Height,
            };
            let output = RECT {
                left: 0,
                top: 0,
                right: width as i32,
                bottom: height as i32,
            };
            video_context.VideoProcessorSetStreamFrameFormat(
                &processor,
                0,
                D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            );
            video_context.VideoProcessorSetStreamSourceRect(&processor, 0, true, Some(&source));
            video_context.VideoProcessorSetStreamDestRect(&processor, 0, true, Some(&output));
            video_context.VideoProcessorSetOutputTargetRect(&processor, true, Some(&output));
            video_context.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
            if let Ok(color) = video_context.cast::<ID3D11VideoContext1>() {
                color.VideoProcessorSetStreamColorSpace1(
                    &processor,
                    0,
                    DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                );
                color.VideoProcessorSetOutputColorSpace1(
                    &processor,
                    if format == DXGI_FORMAT_NV12 {
                        DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P709
                    } else {
                        DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709
                    },
                );
            }
            let out_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                ..Default::default()
            };
            let mut ring = Vec::with_capacity(CONVERTER_RING_SLOTS);
            for _ in 0..CONVERTER_RING_SLOTS {
                let surface = create_texture(&d3d.device, width, height, format, false)?;
                let mut view = None;
                video_device.CreateVideoProcessorOutputView(
                    &surface,
                    &enumerator,
                    &out_desc,
                    Some(&mut view),
                )?;
                let view = view.ok_or_else(|| Error::from_hresult(E_FAIL))?;
                ring.push((surface, view));
            }
            Ok(Self {
                device: d3d.device.clone(),
                context: d3d.context.clone(),
                video_device,
                video_context,
                enumerator,
                processor,
                width,
                height,
                input_width: size.Width as u32,
                input_height: size.Height as u32,
                ring,
                ring_index: 0,
                staging: None,
                compatible_input: None,
            })
        }
    }

    fn buffer(&mut self, input: &ID3D11Texture2D, encoder: &Encoder) -> Result<IMFMediaBuffer> {
        let surface = self.surface(input)?;
        let length = self.width * self.height * 3 / 2;
        if encoder.hardware() {
            return encoder.wrap_texture(&surface, length);
        }
        self.readback(&surface, length)
    }

    fn surface(&mut self, input: &ID3D11Texture2D) -> Result<ID3D11Texture2D> {
        let input_view = self.input_view(input)?;
        let slot = self.ring_index;
        self.ring_index = (self.ring_index + 1) % self.ring.len();
        let (surface, output) = &self.ring[slot];
        let surface = surface.clone();
        let output = output.clone();
        let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: BOOL(1),
            pInputSurface: ManuallyDrop::new(Some(input_view)),
            ..Default::default()
        };
        let result = unsafe {
            self.video_context.VideoProcessorBlt(
                &self.processor,
                &output,
                0,
                std::slice::from_ref(&stream),
            )
        };
        unsafe {
            ManuallyDrop::drop(&mut stream.pInputSurface);
        }
        result?;
        Ok(surface)
    }

    fn input_view(&mut self, input: &ID3D11Texture2D) -> Result<ID3D11VideoProcessorInputView> {
        let description = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
            ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
            ..Default::default()
        };
        let mut view = None;
        if self.compatible_input.is_none() {
            if unsafe {
                self.video_device.CreateVideoProcessorInputView(
                    input,
                    &self.enumerator,
                    &description,
                    Some(&mut view),
                )
            }
            .is_ok()
            {
                return view.ok_or_else(|| Error::from_hresult(E_FAIL));
            }
            let target = self.texture(
                self.input_width,
                self.input_height,
                DXGI_FORMAT_B8G8R8A8_UNORM,
                false,
            )?;
            unsafe {
                self.video_device.CreateVideoProcessorInputView(
                    &target,
                    &self.enumerator,
                    &description,
                    Some(&mut view),
                )?;
            }
            let cached_view = view.ok_or_else(|| Error::from_hresult(E_FAIL))?;
            self.compatible_input = Some((target, cached_view));
        }
        let (target, cached_view) = self
            .compatible_input
            .as_ref()
            .ok_or_else(|| Error::from_hresult(E_FAIL))?;
        let region = D3D11_BOX {
            left: 0,
            top: 0,
            front: 0,
            right: self.input_width,
            bottom: self.input_height,
            back: 1,
        };
        unsafe {
            self.context
                .CopySubresourceRegion(target, 0, 0, 0, 0, input, 0, Some(&region));
        }
        Ok(cached_view.clone())
    }

    fn readback(&mut self, surface: &ID3D11Texture2D, length: u32) -> Result<IMFMediaBuffer> {
        if self.staging.is_none() {
            self.staging = Some(self.texture(self.width, self.height, DXGI_FORMAT_NV12, true)?);
        }
        let staging = self
            .staging
            .as_ref()
            .ok_or_else(|| Error::from_hresult(E_FAIL))?;
        let buffer = unsafe { MFCreateMemoryBuffer(length)? };
        let mut data = std::ptr::null_mut();
        unsafe {
            buffer.Lock(&mut data, None, None)?;
            self.context.CopyResource(staging, surface);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            let result = self
                .context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped));
            if result.is_ok() {
                let rows = self.height as usize * 3 / 2;
                let width = self.width as usize;
                let src: *const u8 = mapped.pData.cast();
                for row in 0..rows {
                    std::ptr::copy_nonoverlapping(
                        src.add(row * mapped.RowPitch as usize),
                        data.add(row * width),
                        width,
                    );
                }
                self.context.Unmap(staging, 0);
            }
            buffer.Unlock()?;
            result?;
            buffer.SetCurrentLength(length)?;
        }
        Ok(buffer)
    }

    fn texture(
        &self,
        width: u32,
        height: u32,
        format: DXGI_FORMAT,
        staging: bool,
    ) -> Result<ID3D11Texture2D> {
        create_texture(&self.device, width, height, format, staging)
    }
}

fn create_texture(
    device: &ID3D11Device,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
    staging: bool,
) -> Result<ID3D11Texture2D> {
    let description = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: format,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: if staging {
            D3D11_USAGE_STAGING
        } else {
            D3D11_USAGE_DEFAULT
        },
        BindFlags: if staging {
            0
        } else {
            D3D11_BIND_RENDER_TARGET.0 as u32
        },
        CPUAccessFlags: if staging {
            D3D11_CPU_ACCESS_READ.0 as u32
        } else {
            0
        },
        ..Default::default()
    };
    let mut texture = None;
    unsafe {
        device.CreateTexture2D(&description, None, Some(&mut texture))?;
    }
    texture.ok_or_else(|| Error::from_hresult(E_FAIL))
}
#[cfg(test)]
mod verification {
    use std::io::Write;
    use std::path::PathBuf;

    use super::*;

    const WIDTH: u32 = 320;
    const HEIGHT: u32 = 180;
    const FPS: u32 = 30;
    const FRAMES: usize = 12;

    #[test]
    #[ignore = "requires Windows Direct3D and an empty scratch output directory"]
    fn encodes_generated_jpeg() -> std::result::Result<(), Box<dyn std::error::Error>> {
        let directory = PathBuf::from(
            std::env::var_os("LAN_WINDOW_VERIFY_DIR")
                .ok_or("Set LAN_WINDOW_VERIFY_DIR to an empty scratch directory")?,
        );
        let (width, height) = (1920_u32, 1080_u32);
        let _apartment = Apartment::open()?;
        let d3d = D3d::open()?;
        let mut pipeline = JpegPipeline::open(
            &d3d,
            SizeInt32 {
                Width: width as i32,
                Height: height as i32,
            },
        )?;
        let input = create_texture(
            &d3d.device,
            width,
            height,
            DXGI_FORMAT_B8G8R8A8_UNORM,
            false,
        )?;
        let mut pixels = vec![0; (width * height * 4) as usize];
        for (index, pixel) in pixels.chunks_exact_mut(4).enumerate() {
            let row = index / width as usize;
            let cell = (index % width as usize) / 84 + row / 84;
            pixel.copy_from_slice(if cell.is_multiple_of(2) {
                &[218, 116, 30, 255]
            } else {
                &[26, 147, 223, 255]
            });
        }
        unsafe {
            d3d.context
                .UpdateSubresource(&input, 0, None, pixels.as_ptr().cast(), width * 4, 0);
        }
        let packet = pipeline.encode_texture(&d3d, &input, qpc_100ns())?;
        assert_eq!(&packet[8..12], &width.to_le_bytes());
        assert_eq!(&packet[12..16], &height.to_le_bytes());
        assert_eq!(pipeline.output, (1920, 1080));
        assert_eq!(&packet[16..18], &[0xff, 0xd8]);
        assert_eq!(&packet[packet.len() - 2..], &[0xff, 0xd9]);
        std::fs::File::create_new(directory.join("generated.jpg"))?.write_all(&packet[16..])?;
        println!(
            "WIC encoded {}×{} into {}×{} JPEG, GPU scaling {}, {} source bytes.",
            width,
            height,
            pipeline.output.0,
            pipeline.output.1,
            pipeline.scaler.is_some(),
            packet.len() - 16
        );
        Ok(())
    }

    // The diagnostic exercises the Direct3D conversion and Media Foundation encoder on
    // generated pixels. It never opens a desktop capture session, a window or an audio device.
    #[test]
    #[ignore = "requires Windows Direct3D and Media Foundation, and a scratch output directory"]
    fn encodes_generated_frames() -> std::result::Result<(), Box<dyn std::error::Error>> {
        let directory = PathBuf::from(
            std::env::var_os("LAN_WINDOW_VERIFY_DIR")
                .ok_or("Set LAN_WINDOW_VERIFY_DIR to an empty scratch directory")?,
        );
        let _apartment = Apartment::open()?;
        let _foundation = MediaFoundation::open()?;
        let d3d = D3d::open()?;
        let (hardware, mut parameters, packets) = encode(&d3d, false).or_else(|error| {
            eprintln!("Primary encode attempt failed: {error}; checking software encoder");
            encode(&d3d, true)
        })?;
        let mut file = std::fs::File::create_new(directory.join("generated.mp4"))?;
        let mut elementary = std::fs::File::create_new(directory.join("generated.h264"))?;
        let origin = packets[0].ticks;
        for (index, packet) in packets.iter().enumerate() {
            let nalus = fmp4::nalu_list(&packet.bytes);
            parameters.update(&nalus);
            let idr = nalus
                .iter()
                .any(|nalu| nalu.first().is_some_and(|kind| kind & 31 == 5));
            if index == 0 {
                assert!(idr, "First Access Unit must be an IDR");
                assert!(
                    parameters.mime().is_some(),
                    "H.264 sequence headers missing"
                );
                file.write_all(&fmp4::initialization(WIDTH, HEIGHT, &parameters))?;
            }
            file.write_all(&fmp4::fragment(
                index as u32 + 1,
                packet.ticks.saturating_sub(origin),
                FPS,
                &nalus,
                idr,
            ))?;
            elementary.write_all(&fmp4::annex_b(packet.ticks, &nalus, &parameters, idr)[8..])?;
        }
        println!(
            "Media Foundation encoded {FRAMES} generated frames using {}; {}",
            if hardware { "hardware" } else { "software" },
            parameters.mime().unwrap()
        );
        Ok(())
    }

    fn encode(d3d: &D3d, software_only: bool) -> Result<(bool, ParameterSets, Vec<Packet>)> {
        let mut pipeline = Pipeline::open(
            d3d,
            SizeInt32 {
                Width: WIDTH as i32,
                Height: HEIGHT as i32,
            },
            FPS,
            software_only,
            None,
        )?;
        let input = pipeline
            .converter
            .texture(WIDTH, HEIGHT, DXGI_FORMAT_B8G8R8A8_UNORM, false)?;
        let start = qpc_100ns();
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut submitted = 0;
        let mut packets = Vec::new();
        let mut pixels = vec![0; (WIDTH * HEIGHT * 4) as usize];
        while packets.len() < FRAMES && Instant::now() < deadline {
            packets.extend(pipeline.encoder.packets()?);
            if submitted < FRAMES && pipeline.encoder.can_accept() {
                for (index, pixel) in pixels.chunks_exact_mut(4).enumerate() {
                    let block = (index % WIDTH as usize + submitted * 3) / 40;
                    pixel.copy_from_slice(
                        if (block + index / WIDTH as usize / 30).is_multiple_of(2) {
                            &[208, 98, 33, 255]
                        } else {
                            &[28, 154, 228, 255]
                        },
                    );
                }
                unsafe {
                    d3d.context.UpdateSubresource(
                        &input,
                        0,
                        None,
                        pixels.as_ptr().cast(),
                        WIDTH * 4,
                        0,
                    );
                }
                let started = Instant::now();
                let ts = start + submitted as u64 * 10_000_000 / u64::from(FPS);
                if pipeline.encoder.hardware() {
                    let surface = pipeline.converter.surface(&input)?;
                    pipeline
                        .encoder
                        .submit_texture(&surface, ts, submitted == 0, started)?;
                } else {
                    let sample = pipeline.converter.buffer(&input, &pipeline.encoder)?;
                    pipeline
                        .encoder
                        .submit(&sample, ts, submitted == 0, started)?;
                }
                submitted += 1;
            } else {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
        if packets.len() != FRAMES {
            return Err(Error::new(
                E_FAIL,
                format!("Encoder produced {} of {FRAMES} frames", packets.len()),
            ));
        }
        Ok((
            pipeline.encoder.hardware(),
            pipeline.encoder.header(),
            packets,
        ))
    }

    #[test]
    #[ignore = "requires an interactive Windows session and shows a small non-activating test rectangle"]
    fn captures_its_own_window() -> std::result::Result<(), Box<dyn std::error::Error>> {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, DispatchMessageW, GetForegroundWindow, MSG, PM_REMOVE,
            PeekMessageW, SW_SHOWNOACTIVATE, ShowWindow, WINDOW_STYLE, WS_DISABLED,
            WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
        };
        use windows::core::w;

        if !crate::desktop::desktop_available() {
            return Err(
                "No unlocked Windows input desktop is available to the test process".into(),
            );
        }
        let _apartment = Apartment::open()?;
        let _foundation = MediaFoundation::open()?;
        let d3d = D3d::open()?;

        struct TestWindow(HWND);
        impl Drop for TestWindow {
            fn drop(&mut self) {
                let _ = unsafe { DestroyWindow(self.0) };
            }
        }
        let window = TestWindow(unsafe {
            // The built-in STATIC class paints SS_WHITERECT and accepts no input.
            const SS_WHITERECT: WINDOW_STYLE = WINDOW_STYLE(6);
            CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!("Capture verification"),
                WS_POPUP | WS_DISABLED | SS_WHITERECT,
                12,
                12,
                WIDTH as i32,
                HEIGHT as i32,
                None,
                None,
                None,
                None,
            )?
        });
        let _ = unsafe { ShowWindow(window.0, SW_SHOWNOACTIVATE) };
        let pump = || {
            let mut message = MSG::default();
            // Dispatch only messages for the HWND that this test owns.
            while unsafe { PeekMessageW(&mut message, Some(window.0), 0, 0, PM_REMOVE).as_bool() } {
                let _ = unsafe { DispatchMessageW(&message) };
            }
            assert_ne!(unsafe { GetForegroundWindow() }, window.0);
        };
        pump();

        let interop: IGraphicsCaptureItemInterop =
            factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(window.0)? };
        let (wake, _frames_ready) = mpsc::sync_channel(1);
        let (pool, session, token, cursor_captured, running) =
            create_source(&d3d, &item, item.Size()?, wake, FPS, false)?;
        assert!(running);
        assert!(!cursor_captured);
        assert!(!session.IsCursorCaptureEnabled()?);

        let deadline = Instant::now() + Duration::from_secs(5);
        let frame = loop {
            pump();
            if let Ok(frame) = pool.TryGetNextFrame() {
                break frame;
            }
            if Instant::now() >= deadline {
                return Err(
                    "Windows Graphics Capture did not provide a frame for the owned test window"
                        .into(),
                );
            }
            std::thread::sleep(Duration::from_millis(5));
        };

        let size = frame.ContentSize()?;
        let surface = frame.Surface()?;
        let access: IDirect3DDxgiInterfaceAccess = surface.cast()?;
        let input: ID3D11Texture2D = unsafe { access.GetInterface()? };
        let mut pipeline = Pipeline::open(&d3d, size, FPS, false, None)?;
        let hw_surface = pipeline.encoder.hardware().then(|| pipeline.converter.surface(&input)).transpose()?;
        let sw_image = (!pipeline.encoder.hardware()).then(|| pipeline.converter.buffer(&input, &pipeline.encoder)).transpose()?;
        frame.Close()?;
        close_source(&pool, &session, token);
        drop(window);

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut submitted = 0;
        let first = loop {
            if let Some(packet) = pipeline.encoder.packets()?.into_iter().next() {
                break packet;
            }
            if Instant::now() >= deadline {
                return Err("No H.264 access unit from the Windows Graphics Capture frame".into());
            }
            if submitted < 3 && pipeline.encoder.can_accept() {
                let started = Instant::now();
                if let Some(surface) = &hw_surface {
                    pipeline
                        .encoder
                        .submit_texture(surface, qpc_100ns(), submitted == 0, started)?;
                } else if let Some(image) = &sw_image {
                    pipeline
                        .encoder
                        .submit(image, qpc_100ns(), submitted == 0, started)?;
                }
                submitted += 1;
            } else {
                std::thread::sleep(Duration::from_millis(5));
            }
        };
        let nalus = fmp4::nalu_list(&first.bytes);
        let mut headers = pipeline.encoder.header();
        headers.update(&nalus);
        assert!(
            nalus
                .iter()
                .any(|nalu| nalu.first().is_some_and(|kind| kind & 31 == 5))
        );
        let codec = headers
            .mime()
            .ok_or("No valid H.264 configuration after WGC")?;
        println!(
            "Windows Graphics Capture returned {}×{} from its own non-activating window. {} encoder, {codec} and {} bytes of IDR.",
            size.Width,
            size.Height,
            if pipeline.encoder.hardware() {
                "Hardware"
            } else {
                "Software"
            },
            first.bytes.len(),
        );
        Ok(())
    }

    #[test]
    #[ignore = "benchmarks 1080p and 4K GPU conversion + NVENC ULL on textured frames"]
    fn benchmark_1080p_and_4k_pipeline() -> std::result::Result<(), Box<dyn std::error::Error>> {
        let _realtime = RealtimeGuard::enter();
        let _apartment = Apartment::open()?;
        let _foundation = MediaFoundation::open()?;
        let d3d = D3d::open()?;

        for (label, width, height) in [("1080p60", 1920_u32, 1080_u32), ("4K60", 3840_u32, 2160_u32)] {
            let mut pipeline = Pipeline::open(
                &d3d,
                SizeInt32 {
                    Width: width as i32,
                    Height: height as i32,
                },
                60,
                false,
                None,
            )?;
            assert!(pipeline.encoder.hardware(), "expected hardware encoder");
            let input = create_texture(
                &d3d.device,
                width,
                height,
                DXGI_FORMAT_B8G8R8A8_UNORM,
                false,
            )?;
            // Synthesize high-contrast fine-detail desktop-like pattern (simulating dark IDE + thin text).
            let mut pixels = vec![0u8; (width * height * 4) as usize];
            for y in 0..height as usize {
                for x in 0..width as usize {
                    let idx = (y * width as usize + x) * 4;
                    let stripe = ((x / 2 + y / 16) % 7 == 0) && (y % 16 < 10);
                    let border = x % 240 == 0 || y % 120 == 0;
                    if stripe {
                        pixels[idx..idx + 4].copy_from_slice(&[240, 210, 120, 255]);
                    } else if border {
                        pixels[idx..idx + 4].copy_from_slice(&[90, 220, 160, 255]);
                    } else {
                        pixels[idx..idx + 4].copy_from_slice(&[28, 25, 21, 255]);
                    }
                }
            }
            unsafe {
                d3d.context
                    .UpdateSubresource(&input, 0, None, pixels.as_ptr().cast(), width * 4, 0);
            }

            let mut convert_times_us = Vec::new();
            let mut encode_times_us = Vec::new();
            let mut sizes = Vec::new();
            let mut qps = Vec::new();
            let start_qpc = qpc_100ns();
            for frame_no in 0..40_u64 {
                // Shift 2 rows of pixels each frame to trigger real motion encoding.
                let row_offset = ((frame_no as usize * 17) % (height as usize - 16)) * width as usize * 4;
                let patch = vec![((frame_no * 31) & 0xff) as u8; width as usize * 4 * 8];
                let box_region = D3D11_BOX {
                    left: 0,
                    top: (row_offset / (width as usize * 4)) as u32,
                    front: 0,
                    right: width,
                    bottom: (row_offset / (width as usize * 4)) as u32 + 8,
                    back: 1,
                };
                unsafe {
                    d3d.context.UpdateSubresource(
                        &input,
                        0,
                        Some(&box_region),
                        patch.as_ptr().cast(),
                        width * 4,
                        0,
                    );
                }
                let t0 = Instant::now();
                let surface = pipeline.converter.surface(&input)?;
                let conv_us = t0.elapsed().as_micros();
                pipeline.encoder.submit_texture(
                    &surface,
                    start_qpc + frame_no * 166_667,
                    frame_no == 0,
                    t0,
                )?;
                let pkts = pipeline.encoder.packets()?;
                let total_us = t0.elapsed().as_micros();
                let pkt = pkts.into_iter().next().ok_or("missing encoded packet")?;
                convert_times_us.push(conv_us);
                encode_times_us.push(total_us);
                sizes.push(pkt.bytes.len());
                qps.push(pkt.avg_qp);
            }
            let mut steady = encode_times_us[2..].to_vec();
            steady.sort_unstable();
            let mut steady_conv = convert_times_us[2..].to_vec();
            steady_conv.sort_unstable();
            let median = steady[steady.len() / 2];
            let median_conv = steady_conv[steady_conv.len() / 2];
            let p95 = steady[(steady.len() * 95) / 100];
            let avg_size = sizes[2..].iter().sum::<usize>() / (sizes.len() - 2);
            let avg_qp = qps[2..].iter().sum::<u32>() / (qps.len() - 2) as u32;
            let header = pipeline.encoder.header();
            let mime = header.mime().unwrap_or_default();
            println!(
                "{label}: nvenc={}, mime={mime}, IDR={}B ({:.2}ms), steady median={:.2}ms (conv={:.2}ms), p95={:.2}ms, avg_frame={}B (~{:.1} Mbps @60fps), avgQP={avg_qp}",
                pipeline.encoder.is_nvenc(),
                sizes[0],
                encode_times_us[0] as f64 / 1000.0,
                median as f64 / 1000.0,
                median_conv as f64 / 1000.0,
                p95 as f64 / 1000.0,
                avg_size,
                (avg_size as f64 * 8.0 * 60.0) / 1_000_000.0,
            );
            assert!(mime.contains("avc1.64"), "expected High profile, got {mime}");
            assert!(median < 6_000, "{label} median convert+encode exceeded 6ms: {median}us");
        }
        Ok(())
    }
}
