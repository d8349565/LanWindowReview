#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod host_bridge;
mod win32;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use muda::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::WindowExtWindows;
use tao::window::{Icon as WindowIcon, WindowBuilder};
use tray_icon::{Icon as TrayIconImage, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use wry::http::{Response, header::CONTENT_TYPE};
use wry::{WebContext, WebViewBuilder};

use crate::host_bridge::{HostBridge, resolve_node_exe};
use crate::win32::{
    SingleInstance, apply_window_backdrop, attach_parent_console, bring_to_foreground,
    copy_to_clipboard, pick_folder, pick_video_file, reveal_in_explorer, show_error_box,
    system_uses_dark_theme,
};

const APP_NAME: &str = "局域网窗口共享";
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

const UI_HTML: &str = include_str!("../ui/index.html");
const LOGO_32: &[u8] = include_bytes!("../../assets/logo-32.png");
const LOGO_64: &[u8] = include_bytes!("../../assets/logo-64.png");
const LOGO_256: &[u8] = include_bytes!("../../assets/logo-256.png");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopPrefs {
    #[serde(default = "default_theme")]
    theme: String,
    #[serde(default = "default_true")]
    close_to_tray: bool,
    #[serde(default)]
    start_minimized: bool,
}

fn default_theme() -> String {
    "system".to_string()
}

fn default_true() -> bool {
    true
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            theme: default_theme(),
            close_to_tray: true,
            start_minimized: false,
        }
    }
}

impl DesktopPrefs {
    fn resolved_dark(&self) -> bool {
        match self.theme.as_str() {
            "dark" => true,
            "light" => false,
            _ => system_uses_dark_theme(),
        }
    }
}

#[derive(Debug)]
enum UserEvent {
    HostMessage(String),
    HostExited(String),
    Ipc(String),
    TrayShow,
    TrayStop,
    TrayQuit,
    ActivateFromOtherInstance,
    SystemThemeTick,
    ShowFallback,
    Toast { text: String, error: bool },
}

fn decode_png_rgba(bytes: &[u8]) -> (Vec<u8>, u32, u32) {
    let mut decoder = png::Decoder::new(bytes);
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().expect("invalid embedded PNG");
    let mut buf = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).expect("failed decoding PNG");
    buf.truncate(info.buffer_size());
    (buf, info.width, info.height)
}

fn resolve_app_root() -> PathBuf {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."));

    if exe_dir.join("host.mjs").is_file() {
        return exe_dir;
    }
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("host.mjs").is_file() {
            return cwd;
        }
    }
    let mut cursor = exe_dir.as_path();
    for _ in 0..4 {
        if let Some(parent) = cursor.parent() {
            if parent.join("host.mjs").is_file() {
                return parent.to_path_buf();
            }
            cursor = parent;
        }
    }
    exe_dir
}

fn runtime_data_dir(root: &Path) -> PathBuf {
    if let Ok(custom) = std::env::var("LAN_WINDOW_DATA") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("LanWindowReview");
        }
    }
    root.join("LanWindowReview")
}

fn prefs_path(data_dir: &Path) -> PathBuf {
    data_dir.join("desktop-ui.json")
}

fn load_prefs(data_dir: &Path) -> DesktopPrefs {
    fs::read_to_string(prefs_path(data_dir))
        .ok()
        .and_then(|raw| serde_json::from_str::<DesktopPrefs>(&raw).ok())
        .unwrap_or_default()
}

fn save_prefs(data_dir: &Path, prefs: &DesktopPrefs) {
    let _ = fs::create_dir_all(data_dir);
    if let Ok(text) = serde_json::to_string_pretty(prefs) {
        let _ = fs::write(prefs_path(data_dir), text);
    }
}

fn run_verify(root: &Path) -> i32 {
    println!("Lan Window Review {APP_VERSION}");
    let Some(node) = resolve_node_exe(root) else {
        eprintln!("Node.js executable not found.");
        return 1;
    };
    println!("Node.js {}", node.display());
    for (exe, args) in [
        (node.clone(), vec!["--version".to_string()]),
        (
            node.clone(),
            vec!["--check".to_string(), root.join("host.mjs").display().to_string()],
        ),
    ] {
        match Command::new(&exe).args(&args).status() {
            Ok(s) if s.success() => {}
            _ => return 1,
        }
    }
    for native in ["lan-window-media.exe", "lan-window-rtc.exe"] {
        let bin = root.join("bin").join(native);
        let fallback = root
            .join("dist")
            .join(format!("LanWindowReview-{APP_VERSION}"))
            .join("bin")
            .join(native);
        let path = if bin.is_file() { bin } else { fallback };
        match Command::new(&path).arg("--version").status() {
            Ok(s) if s.success() => {}
            _ => {
                eprintln!("Native check failed for {}", path.display());
                return 1;
            }
        }
    }
    0
}

fn push_to_webview(webview: &wry::WebView, event_payload: &Value) {
    if let Ok(serialized) = serde_json::to_string(event_payload) {
        let script = format!("window.__onDesktopEvent && window.__onDesktopEvent({serialized});");
        let _ = webview.evaluate_script(&script);
    }
}

fn main() {
    let root = resolve_app_root();
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--verify" || a == "-Verify") {
        attach_parent_console();
        std::process::exit(run_verify(&root));
    }
    let force_minimized = args.iter().any(|a| a == "--minimized");

    let Some(instance) = SingleInstance::acquire() else {
        return;
    };

    let data_dir = runtime_data_dir(&root);
    let _ = fs::create_dir_all(&data_dir);
    let mut prefs = load_prefs(&data_dir);
    let start_hidden = force_minimized || prefs.start_minimized;

    let Some(node_exe) = resolve_node_exe(&root) else {
        show_error_box(
            APP_NAME,
            "未找到 Node.js 22+ 运行环境（bin\\node.exe 或系统 PATH）。请使用完整发行包运行。",
        );
        return;
    };

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    // Watch single-instance activation events from second launches
    let instance_arc = Arc::new(instance);
    {
        let inst = Arc::clone(&instance_arc);
        let p = proxy.clone();
        thread::spawn(move || loop {
            thread::sleep(Duration::from_millis(160));
            if inst.poll_activation() {
                let _ = p.send_event(UserEvent::ActivateFromOtherInstance);
            }
        });
    }

    // Watch Windows system theme changes when theme == "system"
    {
        let p = proxy.clone();
        thread::spawn(move || loop {
            thread::sleep(Duration::from_millis(1500));
            let _ = p.send_event(UserEvent::SystemThemeTick);
        });
    }

    // Build window icon (64px) and tray icon (32px) from embedded PNG assets
    let (win_rgba, win_w, win_h) = decode_png_rgba(LOGO_64);
    let win_icon = WindowIcon::from_rgba(win_rgba, win_w, win_h).expect("window icon");

    let (tray_rgba, tray_w, tray_h) = decode_png_rgba(LOGO_32);
    let tray_icon_img = TrayIconImage::from_rgba(tray_rgba, tray_w, tray_h).expect("tray icon");

    let window = WindowBuilder::new()
        .with_title(APP_NAME)
        .with_inner_size(LogicalSize::new(980.0, 660.0))
        .with_min_inner_size(LogicalSize::new(760.0, 520.0))
        .with_window_icon(Some(win_icon))
        .with_visible(false)
        .build(&event_loop)
        .expect("failed to create main window");

    let hwnd_raw = window.hwnd();
    let mut current_dark = prefs.resolved_dark();
    let mica_enabled = apply_window_backdrop(hwnd_raw, current_dark);

    // Build System Tray & native context menu
    let menu = Menu::new();
    let item_open = MenuItem::new("打开主界面", true, None);
    let item_stop = MenuItem::new("结束共享", false, None);
    let item_quit = MenuItem::new("退出程序", true, None);
    let _ = menu.append(&item_open);
    let _ = menu.append(&item_stop);
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&item_quit);

    let open_id = item_open.id().clone();
    let stop_id = item_stop.id().clone();
    let quit_id = item_quit.id().clone();

    let mut tray = TrayIconBuilder::new()
        .with_tooltip(APP_NAME)
        .with_icon(tray_icon_img)
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .build()
        .ok();

    {
        let p = proxy.clone();
        TrayIconEvent::set_event_handler(Some(move |event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                let _ = p.send_event(UserEvent::TrayShow);
            }
            _ => {}
        }));
    }
    {
        let p = proxy.clone();
        MenuEvent::set_event_handler(Some(move |event: MenuEvent| {
            if event.id == open_id {
                let _ = p.send_event(UserEvent::TrayShow);
            } else if event.id == stop_id {
                let _ = p.send_event(UserEvent::TrayStop);
            } else if event.id == quit_id {
                let _ = p.send_event(UserEvent::TrayQuit);
            }
        }));
    }

    // Build WebView2 hosted inside our Windows 11 Mica frame
    let webview_dir = data_dir.join("webview2");
    let _ = fs::create_dir_all(&webview_dir);
    let mut web_context = WebContext::new(Some(webview_dir));

    let ipc_proxy = proxy.clone();
    let webview = WebViewBuilder::with_web_context(&mut web_context)
        .with_transparent(mica_enabled)
        .with_background_color(if mica_enabled {
            (0, 0, 0, 0)
        } else if current_dark {
            (32, 32, 32, 255)
        } else {
            (243, 243, 243, 255)
        })
        .with_custom_protocol("lanapp".into(), |_id, req| {
            let path = req.uri().path();
            match path {
                "/logo-64.png" => Response::builder()
                    .header(CONTENT_TYPE, "image/png")
                    .body(LOGO_64.to_vec().into())
                    .unwrap(),
                "/logo-256.png" => Response::builder()
                    .header(CONTENT_TYPE, "image/png")
                    .body(LOGO_256.to_vec().into())
                    .unwrap(),
                _ => Response::builder()
                    .header(CONTENT_TYPE, "text/html; charset=utf-8")
                    .body(UI_HTML.as_bytes().to_vec().into())
                    .unwrap(),
            }
        })
        .with_url("lanapp://localhost/")
        .with_ipc_handler(move |req| {
            let _ = ipc_proxy.send_event(UserEvent::Ipc(req.body().to_string()));
        })
        .build(&window)
        .unwrap_or_else(|err| {
            show_error_box(
                APP_NAME,
                &format!("无法初始化 Microsoft Edge WebView2 运行时，请先安装或修复 Edge WebView2 Runtime。\n\n详细信息：{err}"),
            );
            std::process::exit(1);
        });

    // Start fallback timer to ensure window becomes visible if not start_minimized
    if !start_hidden {
        let p = proxy.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(650));
            let _ = p.send_event(UserEvent::ShowFallback);
        });
    }

    // Start host.mjs child bridge
    let host_msg_proxy = proxy.clone();
    let host_exit_proxy = proxy.clone();
    let bridge = Arc::new(HostBridge::new(
        root.clone(),
        node_exe,
        move |line| {
            let _ = host_msg_proxy.send_event(UserEvent::HostMessage(line));
        },
        move |reason| {
            let _ = host_exit_proxy.send_event(UserEvent::HostExited(reason));
        },
    ));

    let ui_ready = Arc::new(Mutex::new(false));
    let mut queued_host_messages: Vec<Value> = Vec::new();
    let mut initial_shown = start_hidden;
    let mut quitting = false;
    let panel_pid = std::process::id();

    let start_host_and_resume = move |bridge: &Arc<HostBridge>, p: &tao::event_loop::EventLoopProxy<UserEvent>| {
        if let Err(err) = bridge.ensure_started() {
            let _ = p.send_event(UserEvent::HostExited(err));
            return;
        }
        let _ = bridge.send(&json!({ "type": "resume", "panelPid": panel_pid }));
    };

    start_host_and_resume(&bridge, &proxy);

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if prefs.close_to_tray && !quitting {
                    window.set_visible(false);
                } else {
                    quitting = true;
                    tray.take();
                    bridge.shutdown();
                    let _ = &instance_arc;
                    *control_flow = ControlFlow::Exit;
                }
            }
            Event::UserEvent(user_event) => match user_event {
                UserEvent::ShowFallback => {
                    if !initial_shown {
                        initial_shown = true;
                        window.set_visible(true);
                        bring_to_foreground(hwnd_raw);
                    }
                }
                UserEvent::TrayShow => {
                    initial_shown = true;
                    window.set_visible(true);
                    window.set_minimized(false);
                    bring_to_foreground(hwnd_raw);
                    let _ = window.set_focus();
                }
                UserEvent::ActivateFromOtherInstance => {
                    initial_shown = true;
                    window.set_visible(true);
                    window.set_minimized(false);
                    bring_to_foreground(hwnd_raw);
                    let _ = window.set_focus();
                    start_host_and_resume(&bridge, &proxy);
                }
                UserEvent::TrayStop => {
                    let _ = bridge.send(&json!({ "type": "stop" }));
                }
                UserEvent::TrayQuit => {
                    quitting = true;
                    tray.take();
                    bridge.shutdown();
                    *control_flow = ControlFlow::Exit;
                }
                UserEvent::SystemThemeTick => {
                    if prefs.theme == "system" {
                        let next_dark = system_uses_dark_theme();
                        if next_dark != current_dark {
                            current_dark = next_dark;
                            apply_window_backdrop(hwnd_raw, current_dark);
                            if *ui_ready.lock().unwrap() {
                                push_to_webview(
                                    &webview,
                                    &json!({ "type": "ui-theme", "dark": current_dark, "prefs": prefs }),
                                );
                            }
                        }
                    }
                }
                UserEvent::Toast { text, error } => {
                    if *ui_ready.lock().unwrap() {
                        push_to_webview(&webview, &json!({ "type": "ui-toast", "message": text, "error": error }));
                    }
                }
                UserEvent::HostExited(reason) => {
                    item_stop.set_enabled(false);
                    if let Some(t) = tray.as_ref() {
                        let _ = t.set_tooltip(Some(APP_NAME));
                    }
                    let msg = json!({ "type": "host-exited", "message": reason });
                    if *ui_ready.lock().unwrap() {
                        push_to_webview(&webview, &msg);
                    } else {
                        queued_host_messages.push(msg);
                    }
                }
                UserEvent::HostMessage(raw) => {
                    if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                        if parsed.get("type").and_then(Value::as_str) == Some("state") {
                            let sharing = parsed.get("sharing").and_then(Value::as_bool).unwrap_or(false);
                            item_stop.set_enabled(sharing);
                            if let Some(t) = tray.as_ref() {
                                let tip = if sharing {
                                    let title = parsed.get("selected").and_then(Value::as_str).unwrap_or("");
                                    if title.is_empty() {
                                        format!("{APP_NAME} · 正在共享")
                                    } else {
                                        format!("{APP_NAME} · 正在共享：{title}")
                                    }
                                } else {
                                    APP_NAME.to_string()
                                };
                                let _ = t.set_tooltip(Some(tip));
                            }
                        }
                        if *ui_ready.lock().unwrap() {
                            push_to_webview(&webview, &parsed);
                        } else {
                            queued_host_messages.push(parsed);
                        }
                    }
                }
                UserEvent::Ipc(raw) => {
                    let Ok(msg) = serde_json::from_str::<Value>(&raw) else {
                        return;
                    };
                    let kind = msg.get("kind").and_then(Value::as_str).unwrap_or("");
                    match kind {
                        "ui-ready" => {
                            *ui_ready.lock().unwrap() = true;
                            push_to_webview(
                                &webview,
                                &json!({
                                    "type": "ui-init",
                                    "version": APP_VERSION,
                                    "dark": current_dark,
                                    "mica": mica_enabled,
                                    "prefs": prefs,
                                    "panelPid": panel_pid,
                                }),
                            );
                            for buffered in queued_host_messages.drain(..) {
                                push_to_webview(&webview, &buffered);
                            }
                            if !initial_shown {
                                initial_shown = true;
                                window.set_visible(true);
                                bring_to_foreground(hwnd_raw);
                            }
                        }
                        "host" => {
                            if let Some(mut payload) = msg.get("payload").cloned() {
                                if let Some(obj) = payload.as_object_mut() {
                                    let cmd_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
                                    if matches!(cmd_type, "start" | "resume") {
                                        obj.insert("panelPid".to_string(), json!(panel_pid));
                                    }
                                }
                                if let Err(err) = bridge.send(&payload) {
                                    push_to_webview(
                                        &webview,
                                        &json!({ "type": "ui-toast", "message": err, "error": true }),
                                    );
                                }
                            }
                        }
                        "retry-host" => {
                            start_host_and_resume(&bridge, &proxy);
                        }
                        "copy" => {
                            if let Some(text) = msg.get("text").and_then(Value::as_str) {
                                match copy_to_clipboard(text) {
                                    Ok(()) => push_to_webview(
                                        &webview,
                                        &json!({ "type": "ui-toast", "message": "已复制连接地址。", "error": false }),
                                    ),
                                    Err(e) => push_to_webview(
                                        &webview,
                                        &json!({ "type": "ui-toast", "message": e, "error": true }),
                                    ),
                                }
                            }
                        }
                        "reveal-cert" => {
                            if let Some(p) = msg.get("path").and_then(Value::as_str) {
                                if let Err(e) = reveal_in_explorer(Path::new(p)) {
                                    push_to_webview(
                                        &webview,
                                        &json!({ "type": "ui-toast", "message": e, "error": true }),
                                    );
                                }
                            }
                        }
                        "pick-video" => {
                            let b = Arc::clone(&bridge);
                            let p = proxy.clone();
                            thread::spawn(move || {
                                if let Some(path) = pick_video_file(hwnd_raw) {
                                    if let Err(err) = b.send(&json!({ "type": "add-grant", "kind": "file", "path": path })) {
                                        let _ = p.send_event(UserEvent::Toast { text: err, error: true });
                                    }
                                }
                            });
                        }
                        "pick-folder" => {
                            let b = Arc::clone(&bridge);
                            let p = proxy.clone();
                            thread::spawn(move || {
                                if let Some(path) = pick_folder(hwnd_raw) {
                                    if let Err(err) = b.send(&json!({ "type": "add-grant", "kind": "directory", "path": path })) {
                                        let _ = p.send_event(UserEvent::Toast { text: err, error: true });
                                    }
                                }
                            });
                        }
                        "set-prefs" => {
                            if let Some(patch) = msg.get("prefs") {
                                if let Some(t) = patch.get("theme").and_then(Value::as_str) {
                                    if matches!(t, "system" | "dark" | "light") {
                                        prefs.theme = t.to_string();
                                    }
                                }
                                if let Some(v) = patch.get("closeToTray").and_then(Value::as_bool) {
                                    prefs.close_to_tray = v;
                                }
                                if let Some(v) = patch.get("startMinimized").and_then(Value::as_bool) {
                                    prefs.start_minimized = v;
                                }
                                save_prefs(&data_dir, &prefs);
                                let next_dark = prefs.resolved_dark();
                                if next_dark != current_dark {
                                    current_dark = next_dark;
                                    apply_window_backdrop(hwnd_raw, current_dark);
                                }
                                push_to_webview(
                                    &webview,
                                    &json!({ "type": "ui-theme", "dark": current_dark, "prefs": prefs }),
                                );
                            }
                        }
                        "minimize-to-tray" => {
                            window.set_visible(false);
                        }
                        "quit" => {
                            quitting = true;
                            tray.take();
                            bridge.shutdown();
                            *control_flow = ControlFlow::Exit;
                        }
                        _ => {}
                    }
                }
            },
            _ => {}
        }
    });
}
