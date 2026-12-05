use std::collections::BTreeMap;
use std::mem::size_of;
use std::time::{Duration, Instant};

use serde::Deserialize;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, POINT, RECT};
use windows::Win32::Graphics::Dwm::{
    DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute,
};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TOKEN_MANDATORY_LABEL,
    TOKEN_QUERY, TokenIntegrityLevel,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetUserObjectInformationW,
    OpenInputDesktop, UOI_NAME,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::clipboard::{PendingPaste, paste_preserving, unicode_format};
use crate::window_identity::window_token;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Target {
    pub id: usize,
    pub pid: u32,
    thread: u32,
    input_allowed: bool,
    token: Option<usize>,
}

impl Target {
    pub fn authorize(id: &str, pid: u32) -> Option<Self> {
        let id = id.parse::<usize>().ok()?;
        let hwnd = HWND(id as *mut _);
        let mut actual_pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut actual_pid)) };
        if id == 0
            || thread == 0
            || pid != actual_pid
            || pid == std::process::id()
            || !eligible(hwnd)
        {
            return None;
        }
        Some(Self {
            id,
            pid,
            thread,
            input_allowed: accepts_integrity(pid),
            token: None,
        })
    }

    pub fn hwnd(self) -> HWND {
        HWND(self.id as *mut _)
    }

    pub fn thread_id(self) -> u32 {
        self.thread
    }

    pub fn with_window_token(self, token: usize) -> Option<Self> {
        let marked = Self {
            token: Some(token),
            ..self
        };
        marked.is_current().then_some(marked)
    }

    pub fn is_current(self) -> bool {
        let mut pid = 0;
        let hwnd = self.hwnd();
        let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        thread == self.thread
            && pid == self.pid
            && self
                .token
                .is_none_or(|token| window_token(hwnd) == Some(token))
    }

    pub fn state(self) -> &'static str {
        let hwnd = self.hwnd();
        if !self.is_current() {
            return "closed";
        }
        if !desktop_available() {
            return "locked";
        }
        if unsafe { IsIconic(hwnd).as_bool() } {
            return "minimized";
        }
        if !eligible(hwnd) || unsafe { GetForegroundWindow() } != hwnd {
            return "background";
        }
        "ready"
    }

    pub fn allows_input(self) -> bool {
        self.input_allowed
            && eligible(self.hwnd())
            && unsafe { IsWindowEnabled(self.hwnd()).as_bool() }
    }

    pub fn input_focus(self) -> Option<HWND> {
        let hwnd = self.hwnd();
        if !self.input_allowed || unsafe { GetForegroundWindow() } != hwnd {
            return None;
        }
        let mut pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid != self.pid || thread != self.thread {
            return None;
        }
        let mut info = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        unsafe { GetGUIThreadInfo(thread, &mut info) }.ok()?;
        let focus = info.hwndFocus;
        self.contains_window(focus).then_some(focus)
    }

    pub fn contains_window(self, child: HWND) -> bool {
        let mut pid = 0;
        !child.0.is_null()
            && unsafe { GetAncestor(child, GA_ROOT) } == self.hwnd()
            && unsafe { GetWindowThreadProcessId(child, Some(&mut pid)) } != 0
            && pid == self.pid
    }

    pub fn bounds(self) -> Option<RECT> {
        let hwnd = self.hwnd();
        let mut rect = RECT::default();
        unsafe {
            if DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut rect as *mut RECT).cast(),
                size_of::<RECT>() as u32,
            )
            .is_err()
            {
                GetWindowRect(hwnd, &mut rect).ok()?;
            }
        }
        (rect.right > rect.left && rect.bottom > rect.top).then_some(rect)
    }

    fn point_in_frame(
        self,
        x: f64,
        y: f64,
        width: Option<u32>,
        height: Option<u32>,
    ) -> Option<POINT> {
        if !(0.0..1.0).contains(&x) || !(0.0..1.0).contains(&y) {
            return None;
        }
        let rect = self.bounds()?;
        let rect_width = rect.right.checked_sub(rect.left)?.max(0) as u32;
        let rect_height = rect.bottom.checked_sub(rect.top)?.max(0) as u32;
        if rect_width == 0
            || rect_height == 0
            || width.is_some_and(|w| w.abs_diff(rect_width) > 2)
            || height.is_some_and(|h| h.abs_diff(rect_height) > 2)
        {
            return None;
        }
        Some(POINT {
            x: rect.left + (rect_width as f64 * x) as i32,
            y: rect.top + (rect_height as f64 * y) as i32,
        })
    }

    fn point(self, x: f64, y: f64, width: Option<u32>, height: Option<u32>) -> Option<POINT> {
        let point = self.point_in_frame(x, y, width, height)?;
        self.contains_window(unsafe { WindowFromPoint(point) })
            .then_some(point)
    }

    fn explicit_point(
        self,
        x: f64,
        y: f64,
        width: Option<u32>,
        height: Option<u32>,
    ) -> Result<POINT, &'static str> {
        if !self.allows_input() {
            return Err("Windows 不允许控制这个窗口。请检查窗口权限。");
        }
        let state = self.state();
        if !matches!(state, "ready" | "background") {
            return Err("当前 Windows 窗口无法操作。请检查最小化和锁屏状态。");
        }
        self.point_in_frame(x, y, width, height)
            .ok_or("画面尺寸已变化，请等画面更新后再点。")?;
        if state == "background" {
            let _ = unsafe { SetForegroundWindow(self.hwnd()) };
            if self.state() == "background" {
                let _ = unsafe {
                    SetWindowPos(
                        self.hwnd(),
                        Some(HWND_TOP),
                        0,
                        0,
                        0,
                        0,
                        SWP_ASYNCWINDOWPOS
                            | SWP_NOMOVE
                            | SWP_NOSIZE
                            | SWP_NOACTIVATE
                            | SWP_NOOWNERZORDER
                            | SWP_NOSENDCHANGING,
                    )
                };
            }
        }
        let deadline = Instant::now() + Duration::from_millis(72);
        loop {
            if !matches!(self.state(), "ready" | "background") || !self.allows_input() {
                break;
            }
            if let Some(point) = self.point(x, y, width, height) {
                return Ok(point);
            }
            if state == "ready" || Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(8));
        }
        Err("手机所点的位置仍被其他窗口遮挡。没有点击其他窗口。")
    }

    pub fn restore(self) -> Result<(), &'static str> {
        if !self.allows_input() || self.state() != "minimized" {
            return Err("Windows 当前无法恢复已授权窗口。");
        }
        if !unsafe { ShowWindowAsync(self.hwnd(), SW_RESTORE) }.as_bool() {
            return Err("Windows 未接受恢复窗口。");
        }
        Ok(())
    }
}

fn accepts_integrity(pid: u32) -> bool {
    let Ok(process) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
    else {
        return false;
    };
    let target = integrity_of(process);
    let _ = unsafe { CloseHandle(process) };
    target
        .zip(integrity_of(unsafe { GetCurrentProcess() }))
        .is_some_and(|(target, here)| target <= here)
}

fn integrity_of(process: HANDLE) -> Option<u32> {
    let mut token = HANDLE::default();
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }.ok()?;
    let result = (|| {
        let mut buffer = [0_usize; 32];
        let mut size = 0;
        unsafe {
            GetTokenInformation(
                token,
                TokenIntegrityLevel,
                Some(buffer.as_mut_ptr().cast()),
                size_of::<[usize; 32]>() as u32,
                &mut size,
            )
            .ok()?;
            if (size as usize) < size_of::<TOKEN_MANDATORY_LABEL>() {
                return None;
            }
            let sid = (*(buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()))
                .Label
                .Sid;
            let count = GetSidSubAuthorityCount(sid)
                .as_ref()
                .copied()?
                .checked_sub(1)?;
            GetSidSubAuthority(sid, u32::from(count)).as_ref().copied()
        }
    })();
    let _ = unsafe { CloseHandle(token) };
    result
}

pub fn eligible(hwnd: HWND) -> bool {
    if hwnd.0.is_null() || !unsafe { IsWindowVisible(hwnd).as_bool() } {
        return false;
    }
    unsafe {
        if GetAncestor(hwnd, GA_ROOT) != hwnd || hwnd == GetShellWindow() {
            return false;
        }
    }
    let mut cloaked = 0_u32;
    let result = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
    };
    result.is_err() || cloaked == 0
}

pub fn desktop_available() -> bool {
    let Ok(desktop) =
        (unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) })
    else {
        return false;
    };
    let mut name = [0_u16; 128];
    let queried = unsafe {
        GetUserObjectInformationW(
            HANDLE(desktop.0),
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            size_of::<[u16; 128]>() as u32,
            None,
        )
    };
    let _ = unsafe { CloseDesktop(desktop) };
    let length = name
        .iter()
        .position(|character| *character == 0)
        .unwrap_or(name.len());
    queried.is_ok() && String::from_utf16_lossy(&name[..length]).eq_ignore_ascii_case("default")
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    Pointer {
        action: Edge,
        x: f64,
        y: f64,
        button: Option<i32>,
        #[serde(alias = "videoWidth")]
        width: Option<u32>,
        #[serde(alias = "videoHeight")]
        height: Option<u32>,
    },
    Tap {
        x: f64,
        y: f64,
        width: u32,
        height: u32,
        button: Option<i32>,
        #[serde(rename = "wantEdit")]
        want_edit: Option<bool>,
    },
    Edit {
        token: String,
        action: EditAction,
        text: Option<String>,
    },
    Restore,
    FitWindow {
        width: u32,
        height: u32,
    },
    RestoreWindowFit,
    Scroll {
        x: f64,
        y: f64,
        #[serde(rename = "deltaX")]
        delta_x: f64,
        #[serde(rename = "deltaY")]
        delta_y: f64,
        #[serde(alias = "videoWidth")]
        width: Option<u32>,
        #[serde(alias = "videoHeight")]
        height: Option<u32>,
    },
    Key {
        action: Edge,
        code: String,
        #[serde(default)]
        repeat: bool,
    },
    Text {
        text: String,
    },
    Paste {
        text: String,
    },
    ReleaseAll,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Edge {
    Down,
    Up,
    Move,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EditAction {
    Text,
    Backspace,
    Delete,
    Newline,
    Multiline,
    Submit,
}

#[derive(Clone, Copy)]
pub enum Newline {
    None,
    WindowsEdit,
    Clipboard,
}

impl Newline {
    pub fn available(self) -> bool {
        !matches!(self, Self::None)
    }
}

pub fn inline_edit(
    target: Target,
    focus: HWND,
    action: EditAction,
    text: Option<String>,
    newline: Newline,
    can_submit: bool,
    password: bool,
    still_authorized: impl Fn() -> bool,
) -> Result<(), &'static str> {
    let mut events = Vec::new();
    let authorized =
        || target.state() == "ready" && target.input_focus() == Some(focus) && still_authorized();
    match action {
        EditAction::Text => {
            let text = text.ok_or("请输入文字。")?;
            validate_text(&text)?;
            if text
                .chars()
                .any(|ch| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
            {
                return Err("换行需要单独操作，其他控制字符不能写入。");
            }
            for unit in text.encode_utf16() {
                events.push(keyboard(0, unit, false, false, true));
                events.push(keyboard(0, unit, false, true, true));
            }
        }
        EditAction::Newline | EditAction::Multiline if newline.available() && !password => {
            let text = match action {
                EditAction::Newline => "\n".to_owned(),
                _ => {
                    let text = text.ok_or("请输入多行文字。")?;
                    validate_text(&text)?;
                    let text = text.replace("\r\n", "\n");
                    if text.split('\n').count() > 128
                        || !text.contains('\n')
                        || text.chars().any(|ch| {
                            ch != '\n' && (ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
                        })
                    {
                        return Err("多行文字超过限制，或含有无效控制字符。");
                    }
                    text
                }
            };
            match newline {
                Newline::None => unreachable!(),
                Newline::WindowsEdit => {
                    for unit in text
                        .encode_utf16()
                        .map(|unit| if unit == 10 { 13 } else { unit })
                    {
                        events.push(keyboard(0, unit, false, false, true));
                        events.push(keyboard(0, unit, false, true, true));
                    }
                }
                Newline::Clipboard => {
                    // A literal clipboard line break invokes no Return-key event.
                    return paste_preserving(
                        &[unicode_format(&text)],
                        Duration::from_millis(360),
                        || authorized() && paste_keys_idle(),
                        dispatch_paste_keys,
                    );
                }
            }
        }
        EditAction::Newline | EditAction::Multiline => {
            return Err("此输入框不支持从共享页面安全换行，仍可继续输入文字。");
        }
        EditAction::Submit if can_submit && !password && !is_pressed(VK_RETURN) => {
            events.push(keyboard(VK_RETURN.0, 0, false, false, false));
            events.push(keyboard(VK_RETURN.0, 0, false, true, false));
        }
        EditAction::Submit => return Err("当前输入框未确认可发送。请核对 Windows 应用。"),
        EditAction::Backspace | EditAction::Delete => {
            let key = if action == EditAction::Backspace {
                VK_BACK
            } else {
                VK_DELETE
            };
            if is_pressed(key) {
                return Err("请先松开 Windows 上按住的键。");
            }
            let extended = key == VK_DELETE;
            events.push(keyboard(key.0, 0, extended, false, false));
            events.push(keyboard(key.0, 0, extended, true, false));
        }
    }
    if [VK_CONTROL, VK_SHIFT, VK_MENU, VK_LWIN, VK_RWIN]
        .into_iter()
        .any(is_pressed)
    {
        return Err("请先松开 Windows 上的修饰键。");
    }
    if !authorized() {
        return Err("Windows 输入焦点已变化，请重新点选画面里的输入框。");
    }
    let count = unsafe { SendInput(&events, size_of::<INPUT>() as i32) } as usize;
    if count == events.len() {
        return Ok(());
    }
    if count % 2 == 1 {
        if let Some(up) = events.get(count) {
            let _ = send(std::slice::from_ref(up));
        }
    }
    Err("Windows 未完整接收输入，请先核对目标输入框。")
}

#[derive(Default)]
pub struct HeldInput {
    keys: BTreeMap<String, (u16, bool)>,
    buttons: [bool; 3],
    wheel_x: f64,
    wheel_y: f64,
    pending_release: bool,
}

impl HeldInput {
    pub fn tap(
        &mut self,
        target: Target,
        x: f64,
        y: f64,
        width: u32,
        height: u32,
        button: i32,
    ) -> Result<POINT, &'static str> {
        let index = match button {
            0 => 0,
            2 => 2,
            _ => return Err("此次点击只支持鼠标左键和右键。"),
        };
        self.release();
        if self.pending_release
            || [VK_LBUTTON, VK_MBUTTON, VK_RBUTTON]
                .into_iter()
                .any(is_pressed)
        {
            return Err("请先松开本机鼠标，再点击共享画面。");
        }
        let point = target.explicit_point(x, y, Some(width), Some(height))?;
        let move_to = absolute_movement(point).ok_or("此位置不在有效屏幕内。")?;
        let events = [
            move_to,
            mouse(button_down(index), 0),
            mouse(button_up(index), 0),
        ];
        let count = unsafe { SendInput(&events, size_of::<INPUT>() as i32) } as usize;
        if count == 2 {
            self.buttons[index] = true;
            self.release();
        }
        if count != events.len() {
            return Err("Windows 未接受此点击。");
        }
        Ok(point)
    }

    pub fn apply(&mut self, target: Option<Target>, action: Action) -> Result<(), &'static str> {
        if matches!(action, Action::ReleaseAll) {
            self.release();
            return Ok(());
        }
        self.retry_release();
        if self.pending_release {
            return Err("请稍后重试，Windows 正在释放按住的按键。");
        }
        let Some(target) = target else {
            return Err("请先在 Windows 上选择要控制的窗口。");
        };
        let explicit_pointer = matches!(
            &action,
            Action::Pointer {
                action: Edge::Down,
                ..
            }
        );
        if !target.allows_input() {
            self.release();
            return Err("Windows 不允许控制这个窗口。请检查窗口权限。");
        }
        let state = target.state();
        if !explicit_pointer && state != "ready" {
            self.release();
            return Err(match state {
                "background" => "先在共享画面轻点一下，再滚动或移动鼠标。",
                "minimized" => "请先在手机上点「恢复窗口」。",
                "locked" => "Windows 已锁屏，请解锁后再操作。",
                _ => "这个 Windows 窗口已不可用。",
            });
        }
        match action {
            Action::Pointer {
                action,
                x,
                y,
                button,
                width,
                height,
            } => {
                let click_button = button.filter(|button| (0..3).contains(button));
                if action != Edge::Move && click_button.is_none() {
                    return Err("不支持此鼠标按钮。");
                }
                let point = if action == Edge::Down {
                    if [VK_LBUTTON, VK_MBUTTON, VK_RBUTTON]
                        .into_iter()
                        .enumerate()
                        .any(|(index, key)| !self.buttons[index] && is_pressed(key))
                    {
                        return Err("请先松开本机鼠标，再点击共享画面。");
                    }
                    match target.explicit_point(x, y, width, height) {
                        Ok(point) => Some(point),
                        Err(cause) => {
                            self.release();
                            return Err(cause);
                        }
                    }
                } else {
                    target.point(x, y, width, height)
                };
                let Some(point) = point.and_then(absolute_movement) else {
                    self.release();
                    return Err("没有命中当前共享窗口。");
                };
                if action == Edge::Move {
                    return send(&[point]);
                }
                let Some(button) = click_button else {
                    return Err("不支持此鼠标按钮。");
                };
                let index = button as usize;
                let down = action == Edge::Down;
                if self.buttons[index] == down {
                    return Ok(());
                }
                let event = if down {
                    button_down(index)
                } else {
                    button_up(index)
                };
                if let Err(error) = send(&[point, mouse(event, 0)]) {
                    if !down {
                        self.release();
                    }
                    return Err(error);
                }
                self.buttons[index] = down;
                Ok(())
            }
            Action::Scroll {
                x,
                y,
                delta_x,
                delta_y,
                width,
                height,
            } => {
                let Some(point) = target
                    .point(x, y, width, height)
                    .and_then(absolute_movement)
                else {
                    self.release();
                    return Err("没有命中当前共享窗口。");
                };
                if !delta_x.is_finite() || !delta_y.is_finite() {
                    return Err("滚动量无效。");
                }
                self.wheel_x += delta_x.clamp(-1200.0, 1200.0);
                self.wheel_y += delta_y.clamp(-1200.0, 1200.0);
                let x_steps = (self.wheel_x / 25.0) as i32;
                let y_steps = (self.wheel_y / 25.0) as i32;
                self.wheel_x -= f64::from(x_steps) * 25.0;
                self.wheel_y -= f64::from(y_steps) * 25.0;
                let mut events = vec![point];
                if x_steps != 0 {
                    events.push(mouse(MOUSEEVENTF_HWHEEL, 30 * x_steps));
                }
                if y_steps != 0 {
                    events.push(mouse(MOUSEEVENTF_WHEEL, -30 * y_steps));
                }
                send(&events)
            }
            Action::Key {
                action,
                code,
                repeat,
            } => {
                let Some((virtual_key, extended)) = virtual_key(&code) else {
                    return Err("此按键未开放远程控制。");
                };
                if action == Edge::Move {
                    return Err("键盘操作无效。");
                }
                let down = action == Edge::Down;
                let held = self.keys.contains_key(&code);
                if (!down && !held) || (down && held && !repeat) {
                    return Ok(());
                }
                if down && !self.safe_shortcut(virtual_key) {
                    self.release();
                    return Err("此快捷键可能切换或关闭共享窗口。");
                }
                send(&[keyboard(virtual_key, 0, extended, !down, false)])?;
                if down {
                    self.keys.insert(code, (virtual_key, extended));
                } else {
                    self.keys.remove(&code);
                }
                Ok(())
            }
            Action::Text { text } => {
                validate_text(&text)?;
                if has_line_break(&text) {
                    return Err("多行草稿请使用「粘贴多行」。这次没有写入。");
                }
                if self.modifier(VK_CONTROL, VK_LCONTROL, VK_RCONTROL)
                    || self.modifier(VK_MENU, VK_LMENU, VK_RMENU)
                    || [VK_LWIN, VK_RWIN].into_iter().any(is_pressed)
                {
                    return Err("请先松开本机或远端的 Ctrl、Alt 和 Windows 按键。");
                }
                // VK_PACKET types text without invoking an Enter keyboard shortcut or changing the clipboard.
                let focus = target
                    .input_focus()
                    .ok_or("请先点选已共享窗口里的输入框。")?;
                let mut events = Vec::new();
                for unit in text.encode_utf16() {
                    events.push(keyboard(0, unit, false, false, true));
                    events.push(keyboard(0, unit, false, true, true));
                }
                if target.state() != "ready" || target.input_focus() != Some(focus) {
                    return Err("Windows 输入焦点已变化，请重新点选画面里的输入框。");
                }
                send(&events)
            }
            Action::Paste { text } => {
                validate_text(&text)?;
                if !has_line_break(&text) {
                    return Err("单行草稿请使用「写入窗口」。这次没有写入。");
                }
                let focus = target
                    .input_focus()
                    .ok_or("请先点选已共享窗口里的输入框。")?;
                if !self.paste_keys_available() {
                    return Err("请先松开本机和远端的按键或鼠标。剪贴板未改变。");
                }
                let paste = PendingPaste::write(&text, || {
                    target.input_focus() == Some(focus) && self.paste_keys_available()
                })?;
                if !paste.is_current() {
                    return Err("Windows 剪贴板已被其他程序改动，未执行粘贴。浏览器草稿已保留。");
                }
                if target.state() != "ready"
                    || target.input_focus() != Some(focus)
                    || !self.paste_keys_available()
                {
                    return Err("草稿已写入 Windows 剪贴板。窗口焦点或按键状态变化，未执行粘贴。");
                }
                self.paste_keypress()
            }
            Action::ReleaseAll => Ok(()),
            Action::Tap { .. }
            | Action::Edit { .. }
            | Action::Restore
            | Action::FitWindow { .. }
            | Action::RestoreWindowFit => Err("此项输入需要 Windows 焦点确认。"),
        }
    }

    pub fn release(&mut self) {
        self.wheel_x = 0.0;
        self.wheel_y = 0.0;
        self.pending_release = !self.keys.is_empty() || self.buttons.iter().any(|down| *down);
        self.retry_release();
    }

    pub fn release_for_layout(&mut self) -> Result<(), &'static str> {
        self.release();
        if self.pending_release
            || [VK_LBUTTON, VK_MBUTTON, VK_RBUTTON]
                .into_iter()
                .any(is_pressed)
        {
            return Err("请先松开鼠标，再调整窗口布局。");
        }
        Ok(())
    }

    pub fn retry_release(&mut self) {
        if !self.pending_release || !desktop_available() {
            return;
        }
        self.keys.retain(|_, (key, extended)| {
            send(&[keyboard(*key, 0, *extended, true, false)]).is_err()
        });
        for (index, down) in self.buttons.iter_mut().enumerate() {
            if *down && send(&[mouse(button_up(index), 0)]).is_ok() {
                *down = false;
            }
        }
        self.pending_release = !self.keys.is_empty() || self.buttons.iter().any(|down| *down);
    }

    fn modifier(&self, generic: VIRTUAL_KEY, left: VIRTUAL_KEY, right: VIRTUAL_KEY) -> bool {
        is_pressed(generic)
            || self
                .keys
                .values()
                .any(|(key, _)| *key == left.0 || *key == right.0)
    }

    pub fn paste_keys_available(&self) -> bool {
        self.keys.is_empty() && self.buttons.iter().all(|down| !down) && paste_keys_idle()
    }

    fn paste_keypress(&mut self) -> Result<(), &'static str> {
        let events = paste_key_events();
        let count = unsafe { SendInput(&events, size_of::<INPUT>() as i32) } as usize;
        if count == events.len() {
            return Ok(());
        }
        let releases = match count {
            1 | 3 => &events[3..],
            2 => &events[2..],
            _ => &events[4..],
        };
        if !releases.is_empty() {
            let released = unsafe { SendInput(releases, size_of::<INPUT>() as i32) } as usize;
            for release in releases.iter().skip(released) {
                let key = unsafe { release.Anonymous.ki.wVk };
                let code = if key == VK_V { "KeyV" } else { "ControlLeft" };
                self.keys.insert(code.into(), (key.0, false));
            }
            self.pending_release = !self.keys.is_empty();
        }
        Err("草稿已写入 Windows 剪贴板。Windows 未完整接收粘贴按键，请先核对目标输入框。")
    }

    fn safe_shortcut(&self, key: u16) -> bool {
        if is_pressed(VK_LWIN) || is_pressed(VK_RWIN) {
            return false;
        }
        if self.modifier(VK_MENU, VK_LMENU, VK_RMENU)
            && [VK_TAB.0, VK_ESCAPE.0, VK_F4.0, VK_SPACE.0].contains(&key)
        {
            return false;
        }
        !(key == VK_ESCAPE.0 && self.modifier(VK_CONTROL, VK_LCONTROL, VK_RCONTROL))
    }
}

fn is_pressed(key: VIRTUAL_KEY) -> bool {
    unsafe { GetAsyncKeyState(i32::from(key.0)) < 0 }
}

fn validate_text(text: &str) -> Result<(), &'static str> {
    if text.is_empty() || text.contains('\0') || text.encode_utf16().count() > 8_000 {
        return Err("输入文字为空、太长或含有无效字符。");
    }
    Ok(())
}

fn has_line_break(text: &str) -> bool {
    text.contains(['\r', '\n'])
}

fn paste_key_events() -> [INPUT; 4] {
    [
        keyboard(VK_LCONTROL.0, 0, false, false, false),
        keyboard(VK_V.0, 0, false, false, false),
        keyboard(VK_V.0, 0, false, true, false),
        keyboard(VK_LCONTROL.0, 0, false, true, false),
    ]
}

pub fn paste_keys_idle() -> bool {
    ![
        VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN, VK_V, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON,
    ]
    .into_iter()
    .any(is_pressed)
}

pub fn dispatch_paste_keys() -> Result<(), &'static str> {
    if !paste_keys_idle() {
        return Err("Windows 上还有按键或鼠标按住，未执行粘贴。");
    }
    let events = paste_key_events();
    let count = unsafe { SendInput(&events, size_of::<INPUT>() as i32) } as usize;
    if count == events.len() {
        return Ok(());
    }
    let mut undone = match count {
        1 | 3 => &events[3..],
        2 => &events[2..],
        _ => &events[4..],
    };
    for _ in 0..3 {
        if undone.is_empty() {
            break;
        }
        let released = unsafe { SendInput(undone, size_of::<INPUT>() as i32) } as usize;
        undone = &undone[released..];
    }
    Err("Windows 未完整接收粘贴按键，请核对目标。")
}

#[cfg(test)]
#[test]
fn paste_uses_only_ctrl_v_and_reverse_releases() {
    let pairs = paste_key_events().map(|event| {
        let key = unsafe { event.Anonymous.ki };
        (key.wVk, key.dwFlags)
    });
    assert_eq!(
        pairs,
        [
            (VK_LCONTROL, KEYBD_EVENT_FLAGS(0)),
            (VK_V, KEYBD_EVENT_FLAGS(0)),
            (VK_V, KEYEVENTF_KEYUP),
            (VK_LCONTROL, KEYEVENTF_KEYUP),
        ]
    );
    assert!(has_line_break("中文🙂\n"));
    assert!(has_line_break("中文\r"));
    assert!(!has_line_break("中文🙂"));
}

fn send(events: &[INPUT]) -> Result<(), &'static str> {
    if events.is_empty() {
        return Ok(());
    }
    let count = unsafe { SendInput(events, size_of::<INPUT>() as i32) };
    if count as usize != events.len() {
        return Err(if count > 0 {
            "Windows 只接受了部分输入，请核对目标窗口里的内容。"
        } else {
            "Windows 未接受输入。请核对窗口权限和桌面状态。"
        });
    }
    Ok(())
}

fn keyboard(key: u16, scan: u16, extended: bool, up: bool, unicode: bool) -> INPUT {
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    if unicode {
        flags |= KEYEVENTF_UNICODE;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(key),
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn mouse(flags: MOUSE_EVENT_FLAGS, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                mouseData: data as u32,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn button_down(index: usize) -> MOUSE_EVENT_FLAGS {
    [
        MOUSEEVENTF_LEFTDOWN,
        MOUSEEVENTF_MIDDLEDOWN,
        MOUSEEVENTF_RIGHTDOWN,
    ][index]
}

fn button_up(index: usize) -> MOUSE_EVENT_FLAGS {
    [
        MOUSEEVENTF_LEFTUP,
        MOUSEEVENTF_MIDDLEUP,
        MOUSEEVENTF_RIGHTUP,
    ][index]
}

fn absolute_movement(point: POINT) -> Option<INPUT> {
    let (left, top, width, height) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    };
    if width <= 0
        || height <= 0
        || point.x < left
        || point.y < top
        || point.x >= left + width
        || point.y >= top + height
    {
        return None;
    }
    let normalize = |difference: i32, extent: i32| {
        ((i64::from(difference) * 65_536 + 32_768) / i64::from(extent)) as i32
    };
    Some(INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: normalize(point.x - left, width),
                dy: normalize(point.y - top, height),
                dwFlags: MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE,
                ..Default::default()
            },
        },
    })
}

fn virtual_key(code: &str) -> Option<(u16, bool)> {
    let bytes = code.as_bytes();
    if let [b'K', b'e', b'y', letter @ b'A'..=b'Z'] = bytes {
        return Some((u16::from(*letter), false));
    }
    if let [b'D', b'i', b'g', b'i', b't', digit @ b'0'..=b'9'] = bytes {
        return Some((u16::from(*digit), false));
    }
    if let Some(number) = code
        .strip_prefix('F')
        .and_then(|digit| digit.parse::<u16>().ok())
        .filter(|number| (1..=12).contains(number))
    {
        return Some((VK_F1.0 + number - 1, false));
    }
    if let [b'N', b'u', b'm', b'p', b'a', b'd', digit @ b'0'..=b'9'] = bytes {
        return Some((VK_NUMPAD0.0 + u16::from(*digit - b'0'), false));
    }
    let key = match code {
        "Backspace" => VK_BACK,
        "Tab" => VK_TAB,
        "Enter" | "NumpadEnter" => VK_RETURN,
        "ShiftLeft" => VK_LSHIFT,
        "ShiftRight" => VK_RSHIFT,
        "ControlLeft" => VK_LCONTROL,
        "ControlRight" => VK_RCONTROL,
        "AltLeft" => VK_LMENU,
        "AltRight" => VK_RMENU,
        "Escape" => VK_ESCAPE,
        "Space" => VK_SPACE,
        "PageUp" => VK_PRIOR,
        "PageDown" => VK_NEXT,
        "End" => VK_END,
        "Home" => VK_HOME,
        "ArrowLeft" => VK_LEFT,
        "ArrowUp" => VK_UP,
        "ArrowRight" => VK_RIGHT,
        "ArrowDown" => VK_DOWN,
        "Insert" => VK_INSERT,
        "Delete" => VK_DELETE,
        "Semicolon" => VK_OEM_1,
        "Equal" => VK_OEM_PLUS,
        "Comma" => VK_OEM_COMMA,
        "Minus" => VK_OEM_MINUS,
        "Period" => VK_OEM_PERIOD,
        "Slash" => VK_OEM_2,
        "Backquote" => VK_OEM_3,
        "BracketLeft" => VK_OEM_4,
        "Backslash" => VK_OEM_5,
        "BracketRight" => VK_OEM_6,
        "Quote" => VK_OEM_7,
        "NumpadDivide" => VK_DIVIDE,
        "NumpadMultiply" => VK_MULTIPLY,
        "NumpadSubtract" => VK_SUBTRACT,
        "NumpadAdd" => VK_ADD,
        "NumpadDecimal" => VK_DECIMAL,
        _ => return None,
    };
    let extended = matches!(
        code,
        "ControlRight"
            | "AltRight"
            | "NumpadEnter"
            | "NumpadDivide"
            | "PageUp"
            | "PageDown"
            | "End"
            | "Home"
            | "ArrowLeft"
            | "ArrowUp"
            | "ArrowRight"
            | "ArrowDown"
            | "Insert"
            | "Delete"
    );
    Some((key.0, extended))
}
