mod attachment;
mod audio;
mod capture;
mod clipboard;
mod desktop;
mod editing;
mod fmp4;
mod h264;
mod jpeg;
mod nvenc;
mod window_fit;
mod window_identity;

use std::collections::VecDeque;
use std::env;
use std::io::{self, BufRead, BufWriter, Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{
    Arc, Condvar, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};

use attachment::{AttachmentKind, Attachments};
use audio::Muter;
use capture::Capture;
use desktop::{Action, Edge, HeldInput, Target};
use editing::Editor;
use window_fit::{FitResult, WindowFit};
use window_identity::WindowProof;

const MAX_COMMAND_BYTES: usize = 128 * 1024;
const VIDEO_MP4: u8 = 2;
const AUDIO_PCM: u8 = 3;
const VIDEO_JPEG: u8 = 5;
const VIDEO_RAW: u8 = 6;
const JSON: u8 = 1;
const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone)]
struct Wire(Arc<Output>);

#[derive(Default)]
struct Output {
    queue: Mutex<Queue>,
    changed: Condvar,
}

#[derive(Default)]
struct Queue {
    control: VecDeque<Vec<u8>>,
    media: VecDeque<Media>,
    dead: bool,
}

enum Media {
    Audio(Vec<u8>),
    Jpeg(Vec<u8>),
    Video {
        initialization: Option<(Value, Vec<u8>)>,
        mp4: Option<Vec<u8>>,
        raw: Vec<u8>,
    },
}

impl Wire {
    fn open() -> Self {
        let output = Arc::new(Output::default());
        let writer = output.clone();
        thread::spawn(move || write_messages(&writer));
        Self(output)
    }

    fn event(&self, event: Value) {
        if let Ok(bytes) = serde_json::to_vec(&event) {
            let mut queue = self.0.queue.lock().unwrap();
            if queue.dead {
                return;
            }
            queue.push_control(bytes);
            self.0.changed.notify_one();
        }
    }

    fn media(&self, packet: Media, first_picture: Option<Value>) -> bool {
        let first_picture = first_picture.and_then(|event| serde_json::to_vec(&event).ok());
        let mut queue = self.0.queue.lock().unwrap();
        if matches!(&packet, Media::Jpeg(_)) {
            queue
                .media
                .retain(|packet| !matches!(packet, Media::Jpeg(_)));
        }
        if queue.dead || queue.media.len() >= 5 {
            return false;
        }
        if let Some(ready) = first_picture {
            queue.push_control(ready);
        }
        queue.media.push_back(packet);
        self.0.changed.notify_one();
        true
    }

    fn video(
        &self,
        initialization: Option<(Value, Vec<u8>)>,
        mp4: Option<Vec<u8>>,
        raw: Vec<u8>,
        first_picture: Option<Value>,
    ) -> bool {
        self.media(
            Media::Video {
                initialization,
                mp4,
                raw,
            },
            first_picture,
        )
    }

    fn audio(&self, data: Vec<u8>) {
        let _ = self.media(Media::Audio(data), None);
    }

    fn jpeg(&self, data: Vec<u8>, first_picture: Option<Value>) -> bool {
        self.media(Media::Jpeg(data), first_picture)
    }

    fn discard_audio(&self) {
        self.0
            .queue
            .lock()
            .unwrap()
            .media
            .retain(|packet| !matches!(packet, Media::Audio(_)));
    }

    fn discard_media(&self) {
        self.0.queue.lock().unwrap().media.clear();
    }

    fn disconnected(&self) -> bool {
        self.0.queue.lock().unwrap().dead
    }
}

impl Queue {
    fn push_control(&mut self, bytes: Vec<u8>) {
        if self.control.len() == 256 {
            self.control.pop_front();
        }
        self.control.push_back(bytes);
    }
}

fn write_messages(output: &Output) {
    let stdout = io::stdout();
    let mut stream = BufWriter::with_capacity(64 * 1024, stdout.lock());
    loop {
        let (control, media) = {
            let queue = output.queue.lock().unwrap();
            let mut queue = output
                .changed
                .wait_while(queue, |queue| {
                    queue.control.is_empty() && queue.media.is_empty()
                })
                .unwrap();
            if let Some(control) = queue.control.pop_front() {
                (Some(control), None)
            } else {
                (None, queue.media.pop_front())
            }
        };
        let result = if let Some(bytes) = control {
            framed(&mut stream, JSON, &bytes)
        } else {
            match media {
                Some(Media::Audio(data)) => framed(&mut stream, AUDIO_PCM, &data),
                Some(Media::Jpeg(data)) => framed(&mut stream, VIDEO_JPEG, &data),
                Some(Media::Video {
                    initialization,
                    mp4,
                    raw,
                }) => (|| {
                    if let Some((event, init)) = initialization {
                        framed(&mut stream, JSON, &serde_json::to_vec(&event)?)?;
                        framed(&mut stream, VIDEO_MP4, &init)?;
                    }
                    framed(&mut stream, VIDEO_RAW, &raw)?;
                    if let Some(mp4) = mp4 {
                        framed(&mut stream, VIDEO_MP4, &mp4)?;
                    }
                    Ok(())
                })(),
                None => Ok(()),
            }
        };
        if result.and_then(|()| stream.flush()).is_err() {
            output.queue.lock().unwrap().dead = true;
            return;
        }
    }
}

fn framed(stream: &mut impl Write, kind: u8, data: &[u8]) -> io::Result<()> {
    let length = u32::try_from(data.len()).map_err(io::Error::other)?;
    let mut header = [kind; 5];
    header[1..].copy_from_slice(&length.to_le_bytes());
    stream.write_all(&header)?;
    stream.write_all(data)
}

struct Worker {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Worker {
    fn spawn(run: impl FnOnce(Arc<AtomicBool>) + Send + 'static) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let signal = stop.clone();
        let thread = thread::spawn(move || run(signal));
        Self {
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

struct Apartment;
impl Apartment {
    fn open() -> windows::core::Result<Self> {
        unsafe {
            RoInitialize(RO_INIT_MULTITHREADED)?;
        }
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            RoUninitialize();
        }
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
enum Command {
    List {
        exclude_pid: Option<u32>,
    },
    RememberWindow {
        request_id: String,
        window_id: String,
        pid: u32,
        token: String,
        exclude_pid: Option<u32>,
        #[serde(flatten)]
        proof: WindowProof,
    },
    Start {
        request_id: Option<String>,
        window_id: String,
        pid: u32,
        fps: u32,
        h264: Option<bool>,
        fmp4: Option<bool>,
        jpeg: Option<bool>,
        exclude_pid: Option<u32>,
        #[serde(flatten)]
        proof: WindowProof,
    },
    Stop,
    Fps {
        fps: u32,
    },
    Keyframe,
    VideoFormats {
        h264: bool,
        fmp4: Option<bool>,
        jpeg: bool,
    },
    Input {
        id: Option<Value>,
        input: Action,
    },
    ReleaseAll,
    RestoreWindowFit,
    Audio {
        enabled: bool,
        pid: Option<u32>,
        window_id: Option<String>,
    },
    Mute {
        enabled: bool,
        device_id: Option<String>,
    },
    Recover,
    ProbeFile {
        id: Value,
        path: PathBuf,
    },
    PasteAttachment {
        id: String,
        path: PathBuf,
        window_id: String,
        pid: u32,
        kind: Option<AttachmentKind>,
    },
    Heartbeat,
    Shutdown,
}

fn receive_commands(sender: mpsc::SyncSender<Result<Command, String>>) {
    let input = io::stdin();
    let mut input = input.lock();
    let mut line = Vec::new();
    loop {
        line.clear();
        match Read::by_ref(&mut input)
            .take((MAX_COMMAND_BYTES + 1) as u64)
            .read_until(b'\n', &mut line)
        {
            Ok(0) => return,
            Ok(bytes) if bytes > MAX_COMMAND_BYTES => {
                let _ = sender.send(Err("Windows 媒体指令超过长度上限。".into()));
                return;
            }
            Ok(_) => {
                let command = serde_json::from_slice::<Command>(&line)
                    .map_err(|error| format!("Windows 媒体指令格式不正确。({error})"));
                if sender.send(command).is_err() {
                    return;
                }
            }
            Err(_) => return,
        }
    }
}

struct HostMedia {
    wire: Wire,
    target: Option<Target>,
    capture: Option<Capture>,
    audio: Option<Worker>,
    audio_active: Arc<AtomicBool>,
    input: HeldInput,
    attachments: Attachments,
    editor: Editor,
    window_fit: WindowFit,
    muter: Muter,
    last_command: Instant,
    last_report: Instant,
    last_status: Option<Value>,
    inactive_state: &'static str,
    file_probes: mpsc::SyncSender<(Value, PathBuf)>,
}

impl HostMedia {
    fn run(mut self) {
        self.wire
            .event(json!({"type": "ready", "version": env!("CARGO_PKG_VERSION")}));
        self.wire.event(self.muter.status(None));
        let (sender, commands) = mpsc::sync_channel(64);
        thread::spawn(move || receive_commands(sender));
        loop {
            match commands.recv_timeout(Duration::from_millis(125)) {
                Ok(Ok(Command::Shutdown)) | Err(RecvTimeoutError::Disconnected) => break,
                Ok(Ok(command)) => {
                    self.last_command = Instant::now();
                    self.execute(command);
                }
                Ok(Err(error)) => self.error("command", error),
                Err(RecvTimeoutError::Timeout) => {}
            }
            if self.wire.disconnected() {
                break;
            }
            self.refresh();
        }
        self.stop(None);
        clipboard::wait_for_temporary_restore(Duration::from_millis(2300));
    }

    fn execute(&mut self, command: Command) {
        match command {
            Command::List { exclude_pid } => {
                let devices = audio::list_devices().unwrap_or_else(|error| {
                    self.error("device", format!("无法列出 Windows 播放设备。({error})"));
                    Vec::new()
                });
                let mut windows = if desktop::desktop_available() {
                    window_identity::list_windows(exclude_pid)
                } else {
                    Vec::new()
                };
                if !desktop::desktop_available() {
                    windows.clear();
                }
                self.wire
                    .event(json!({"type": "choices", "windows": windows, "devices": devices}));
            }
            Command::RememberWindow {
                request_id,
                window_id,
                pid,
                token,
                exclude_pid,
                proof,
            } => {
                let result =
                    window_identity::remember_window(&window_id, pid, &token, &proof, exclude_pid);
                let (ok, window_token, reason) = match result {
                    Ok(token) => (true, token, None),
                    Err(reason) => (false, None, Some(reason)),
                };
                self.wire.event(json!({
                    "type": "window-remembered", "requestId": request_id, "windowId": window_id,
                    "pid": pid, "ok": ok, "windowToken": window_token, "reason": reason,
                }));
            }
            Command::Start {
                request_id,
                window_id,
                pid,
                fps,
                h264,
                fmp4,
                jpeg,
                exclude_pid,
                proof,
            } => {
                if !valid_fps(fps) {
                    self.capture_started(
                        request_id.as_deref(),
                        &window_id,
                        pid,
                        Err("支持的帧率为 15、30 或 60。"),
                    );
                    return;
                }
                let target =
                    match window_identity::verify_target(&window_id, pid, &proof, exclude_pid) {
                        Ok(target) => target,
                        Err(reason) => {
                            self.capture_started(
                                request_id.as_deref(),
                                &window_id,
                                pid,
                                Err(reason),
                            );
                            return;
                        }
                    };
                if self.target.is_some() {
                    self.stop(None);
                }
                self.target = Some(target);
                let h264 = h264.unwrap_or(true);
                let fmp4 = fmp4.unwrap_or(h264);
                let jpeg = jpeg.unwrap_or(false);
                if h264 || fmp4 || jpeg {
                    self.editor.set_target(Some(target));
                }
                // The single stdout writer finishes any packet already in flight before this
                // marker. stop() has joined the old workers and discarded queued old packets.
                self.capture_started(request_id.as_deref(), &window_id, pid, Ok(()));
                self.capture = Some(Capture::start(
                    target,
                    request_id,
                    fps,
                    h264,
                    fmp4,
                    jpeg,
                    self.wire.clone(),
                ));
                self.last_status = None;
                self.report();
            }
            Command::Stop => self.stop(None),
            Command::Fps { fps } => {
                if valid_fps(fps) {
                    if let Some(capture) = &self.capture {
                        capture.set_fps(fps);
                    }
                } else {
                    self.error("capture", "支持的帧率为 15、30 或 60。");
                }
            }
            Command::Keyframe => {
                if let Some(capture) = &self.capture {
                    capture.request_picture();
                }
            }
            Command::VideoFormats { h264, fmp4, jpeg } => {
                let fmp4 = fmp4.unwrap_or(h264);
                if self
                    .capture
                    .as_ref()
                    .is_some_and(|capture| capture.set_formats(h264, fmp4, jpeg))
                {
                    self.editor
                        .set_target(self.target.filter(|_| h264 || fmp4 || jpeg));
                }
            }
            Command::Input { id, input } => self.handle_input(id, input),
            Command::ReleaseAll => {
                self.editor.invalidate();
                self.attachments.cancel();
                self.input.release();
            }
            Command::RestoreWindowFit => {
                if self.window_fit.active() {
                    self.editor.invalidate();
                    if let Err(reason) = self
                        .input
                        .release_for_layout()
                        .and_then(|()| self.window_fit.restore())
                    {
                        self.error("window-fit", reason);
                    }
                    self.report();
                }
            }
            Command::Audio {
                enabled,
                pid,
                window_id,
            } => {
                if enabled {
                    let Some(target) = self.target else {
                        self.wire.event(json!({"type": "audio-status", "active": false, "reason": "请先在 Windows 上选择要共享的窗口。"}));
                        return;
                    };
                    let pid = pid.unwrap_or(target.pid);
                    if pid == 0
                        || window_id
                            .as_deref()
                            .is_some_and(|id| Target::authorize(id, pid).is_none())
                    {
                        self.wire.event(json!({"type": "audio-status", "active": false, "reason": "声源窗口已关闭，请在主机上重新选择。"}));
                        return;
                    }
                    if self.audio.is_some() {
                        self.stop_audio(false);
                    }
                    self.audio = Some(audio::start(
                        pid,
                        self.wire.clone(),
                        self.audio_active.clone(),
                    ));
                } else {
                    self.stop_audio(true);
                }
            }
            Command::Mute { enabled, device_id } => {
                let reason = if enabled && !self.audio_active.load(Ordering::Acquire) {
                    Some("请先确认远端音轨已经可以播放。".into())
                } else {
                    self.muter
                        .set(enabled, device_id.as_deref())
                        .err()
                        .map(|error| error.to_string())
                };
                self.wire.event(self.muter.status(reason));
            }
            Command::Recover => {
                let reason = match self.muter.recover() {
                    Ok(reason) => reason,
                    Err(error) => Some(format!("暂未恢复上次静音设置。({error})")),
                };
                self.wire.event(self.muter.status(reason));
            }
            Command::ProbeFile { id, path } => {
                if self.file_probes.try_send((id.clone(), path)).is_err() {
                    self.wire
                        .event(json!({"type": "file-probe", "id": id, "ready": false}));
                }
            }
            Command::PasteAttachment {
                id,
                path,
                window_id,
                pid,
                kind,
            } => {
                let target = self.target.filter(|target| {
                    self.has_picture()
                        && target.id.to_string() == window_id
                        && target.pid == pid
                        && target.state() == "ready"
                        && target.allows_input()
                });
                if let Some(target) = target
                    && let Some(focus) = target.input_focus()
                    && self.input.paste_keys_available()
                {
                    self.attachments
                        .send(&self.wire, id, path, kind, target, focus);
                } else {
                    attachment::report(
                        &self.wire,
                        id,
                        Err("请点选已共享的 Windows 窗口，并松开按键后重试附件。"),
                        false,
                    );
                }
            }
            Command::Heartbeat | Command::Shutdown => {}
        }
    }

    fn handle_input(&mut self, id: Option<Value>, input: Action) {
        if matches!(
            &input,
            Action::ReleaseAll
                | Action::Tap { .. }
                | Action::Pointer {
                    action: Edge::Down,
                    ..
                }
                | Action::FitWindow { .. }
                | Action::Restore
                | Action::RestoreWindowFit
        ) {
            self.attachments.cancel();
        }
        let target = self.target.filter(|_| self.has_picture());
        let result = match input {
            Action::FitWindow { width, height } => {
                self.editor.invalidate();
                let result = self.input.release_for_layout().and_then(|()| {
                    let target = self.target.ok_or("当前没有已授权的 Windows 窗口。")?;
                    self.window_fit.fit(target, (width, height))
                });
                self.fit_reply(id, result);
                return;
            }
            Action::RestoreWindowFit => {
                self.editor.invalidate();
                let result = self.input.release_for_layout().and_then(|()| {
                    let target = self.target.ok_or("当前没有已授权的 Windows 窗口。")?;
                    self.window_fit.restore_for(target)
                });
                self.fit_reply(id, result);
                return;
            }
            Action::Tap {
                x,
                y,
                width,
                height,
                button,
                want_edit,
            } => {
                let button = button.unwrap_or(0);
                self.editor.invalidate();
                let result = target
                    .ok_or("共享画面还未准备好。")
                    .and_then(|target| self.input.tap(target, x, y, width, height, button));
                if let Some(id) = id {
                    if let Ok(point) = result {
                        if let Some(target) =
                            target.filter(|_| button == 0 && want_edit != Some(false))
                        {
                            self.editor.tap(&self.wire, id, target, point);
                        } else {
                            editing::no_text_tap(&self.wire, id, Ok(()));
                        }
                    } else {
                        editing::no_text_tap(&self.wire, id, result.map(|_| ()));
                    }
                }
                return;
            }
            Action::Edit {
                token,
                action,
                text,
            } => {
                if let Some(id) = id {
                    if target
                        .is_some_and(|target| target.state() == "ready" && target.allows_input())
                    {
                        self.editor.edit(&self.wire, id, token, action, text);
                    } else {
                        self.editor.invalidate();
                        self.wire
                            .event(json!({"type": "input-result", "id": id, "ok": false,
                            "reason": "Windows 输入焦点已变化，请重新点选输入框。"}));
                    }
                }
                return;
            }
            Action::Restore => {
                self.editor.invalidate();
                self.input.release();
                self.target
                    .ok_or("当前没有已授权的 Windows 窗口。")
                    .and_then(Target::restore)
            }
            action => {
                if matches!(
                    &action,
                    Action::ReleaseAll
                        | Action::Pointer {
                            action: Edge::Down,
                            ..
                        }
                ) {
                    self.editor.invalidate();
                }
                self.input.apply(target, action)
            }
        };
        if let Some(id) = id {
            self.wire.event(json!({"type": "input-result", "id": id, "ok": result.is_ok(), "reason": result.err()}));
        }
    }

    fn refresh(&mut self) {
        self.editor.poll(&self.wire);
        self.input.retry_release();
        if let Some(event) = self.muter.poll() {
            self.wire.event(event);
        }
        if self
            .audio
            .as_ref()
            .and_then(|audio| audio.thread.as_ref())
            .is_some_and(JoinHandle::is_finished)
        {
            self.stop_audio(false);
        }
        if self.target.is_some() && self.last_command.elapsed() >= TIMEOUT {
            self.stop(Some("disconnected"));
            self.error("heartbeat", "浏览会话已失联，已释放控制与本机声音设置。");
        }
        if self.last_report.elapsed() >= Duration::from_millis(250) {
            self.report();
        }
    }

    fn fit_reply(&mut self, id: Option<Value>, result: Result<FitResult, &'static str>) {
        self.report();
        let Some(id) = id else {
            return;
        };
        let fit_active = self.window_fit.active();
        let event = match result {
            Ok(result) => json!({
                "type": "input-result", "id": id, "ok": true,
                "reason": result.reason, "fitActive": fit_active,
                "fit": {"applied": result.applied, "width": result.width, "height": result.height},
            }),
            Err(reason) => json!({
                "type": "input-result", "id": id, "ok": false,
                "reason": reason, "fitActive": fit_active,
            }),
        };
        self.wire.event(event);
    }

    fn report(&mut self) {
        self.last_report = Instant::now();
        self.window_fit.observe();
        let state = self.target.map_or(self.inactive_state, Target::state);
        if state != "ready" || !self.has_picture() {
            self.attachments.cancel();
            self.input.release();
            if self.editor.token.is_some() {
                self.editor.invalidate();
            }
        }
        if self.target.is_some()
            && (state == "closed"
                || self
                    .capture
                    .as_ref()
                    .is_some_and(|capture| capture.state.closed.load(Ordering::Acquire)))
        {
            self.stop(Some("closed"));
            return;
        }
        let (width, height, fps, target_fps, frames, encoder) =
            self.capture
                .as_ref()
                .map_or((0, 0, 0, 0, 0, None), |capture| {
                    let media = &capture.state;
                    let width = media.width.load(Ordering::Acquire);
                    (
                        width,
                        media.height.load(Ordering::Acquire),
                        media.actual_fps.load(Ordering::Acquire),
                        media.target_fps.load(Ordering::Acquire),
                        media.frames.load(Ordering::Acquire),
                        (width != 0).then(|| {
                            if media.jpeg_preview.load(Ordering::Acquire) {
                                "jpeg"
                            } else if media.hardware.load(Ordering::Acquire) {
                                "hardware"
                            } else {
                                "software"
                            }
                        }),
                    )
                });
        self.status(json!({
            "type": "status", "windowState": state,
            "canControl": matches!(state, "ready" | "background") && width != 0 && height != 0
                && self.target.is_some_and(Target::allows_input),
            "windowId": self.target.map(|target| target.id.to_string()), "pid": self.target.map(|target| target.pid),
            "editableRegions": &self.editor.regions, "editToken": &self.editor.token,
            "fitActive": self.window_fit.active(),
            "cursorCaptured": self.capture.as_ref().is_some_and(|capture| capture.state.cursor_captured.load(Ordering::Acquire)),
            "preparingFps": self.capture.as_ref().map_or(0, |capture| capture.state.preparing_fps.load(Ordering::Acquire)),
            "preparedFrames": self.capture.as_ref().map_or(0, |capture| capture.state.prepared_frames.load(Ordering::Relaxed)),
            "width": width, "height": height, "fps": fps, "targetFps": target_fps, "frames": frames, "encoder": encoder,
        }));
    }

    fn has_picture(&self) -> bool {
        self.capture.as_ref().is_some_and(|capture| {
            !capture.state.closed.load(Ordering::Acquire)
                && capture.state.width.load(Ordering::Acquire) > 0
        })
    }

    fn stop_audio(&mut self, send_audio_state: bool) {
        let mute_failure = self
            .muter
            .release()
            .err()
            .map(|error| format!("本机设备暂未恢复。({error})"));
        self.wire.event(self.muter.status(mute_failure));
        self.audio = None;
        self.audio_active.store(false, Ordering::Release);
        self.wire.discard_audio();
        if send_audio_state {
            self.wire
                .event(json!({"type": "audio-status", "active": false}));
        }
    }

    fn stop(&mut self, window_state: Option<&'static str>) {
        let previous = self.target;
        self.attachments.cancel();
        self.editor.set_target(None);
        self.input.release();
        self.stop_audio(true);
        self.capture = None;
        if self.window_fit.active() {
            if self.input.release_for_layout().is_ok() {
                if let Err(reason) = self.window_fit.restore() {
                    self.error("window-fit", reason);
                }
            }
            self.window_fit.forget();
        }
        self.target = None;
        self.inactive_state = window_state.unwrap_or("idle");
        self.wire.discard_media();
        self.status(json!({
            "type": "status", "windowState": self.inactive_state, "canControl": false,
            "windowId": previous.map(|target| target.id.to_string()), "pid": previous.map(|target| target.pid),
            "editableRegions": [], "editToken": null, "fitActive": false, "cursorCaptured": false,
            "width": 0, "height": 0, "fps": 0, "targetFps": 0, "frames": 0, "encoder": null,
        }));
    }

    fn status(&mut self, event: Value) {
        if self.last_status.as_ref() != Some(&event) {
            self.wire.event(event.clone());
            self.last_status = Some(event);
        }
    }

    fn error(&self, scope: &str, message: impl Into<String>) {
        self.wire
            .event(json!({"type": "error", "scope": scope, "message": message.into()}));
    }

    fn capture_started(
        &self,
        request_id: Option<&str>,
        window_id: &str,
        pid: u32,
        result: Result<(), &'static str>,
    ) {
        if let Some(request_id) = request_id {
            self.wire.event(json!({
                "type": "capture-started", "requestId": request_id, "windowId": window_id,
                "pid": pid, "ok": result.is_ok(), "reason": result.err(),
            }));
        } else if let Err(message) = result {
            self.error("capture", message);
        }
    }
}

fn valid_fps(fps: u32) -> bool {
    [15, 30, 60].contains(&fps)
}

fn file_probe_worker(wire: Wire) -> mpsc::SyncSender<(Value, PathBuf)> {
    const FILE_SHARE_READ: u32 = 0x1;
    const FILE_SHARE_DELETE: u32 = 0x4;
    let (requests, receiver) = mpsc::sync_channel(64);
    thread::spawn(move || {
        for (id, path) in receiver {
            let ready = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
                .open(path)
                .and_then(|file| file.metadata())
                .is_ok_and(|metadata| metadata.is_file());
            wire.event(json!({"type": "file-probe", "id": id, "ready": ready}));
        }
    });
    requests
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args_os().skip(1);
    let path = match args
        .next()
        .as_deref()
        .and_then(|argument| argument.to_str())
    {
        Some("--version") => {
            println!("lan-window-media {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        Some("--mute-state") => PathBuf::from(args.next().ok_or("缺少 --mute-state 路径。")?),
        None => env::current_dir()?.join(".lan-window-mute-recovery.json"),
        Some(_) => return Err("不支持的 Windows 媒体进程参数。".into()),
    };
    let _apartment = Apartment::open()?;
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let wire = Wire::open();
    let attachment_root = path
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .join("attachments");
    HostMedia {
        wire: wire.clone(),
        target: None,
        capture: None,
        audio: None,
        audio_active: Arc::new(false.into()),
        input: HeldInput::default(),
        attachments: Attachments::open(attachment_root, wire.clone()),
        editor: Editor::open(),
        window_fit: WindowFit::default(),
        muter: Muter::new(path),
        last_command: Instant::now(),
        last_report: Instant::now(),
        last_status: None,
        inactive_state: "idle",
        file_probes: file_probe_worker(wire),
    }
    .run();
    Ok(())
}
