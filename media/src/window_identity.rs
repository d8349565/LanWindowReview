use std::collections::HashMap;
use std::fmt::Write;

use serde::{Deserialize, Serialize};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_INVALID_PARAMETER, FILETIME, HANDLE, HWND, LPARAM, WAIT_OBJECT_0,
};
use windows::Win32::Security::Cryptography::{BCRYPT_SHA256_ALG_HANDLE, BCryptHash};
use windows::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE, QueryFullProcessImageNameW, WaitForSingleObject,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetPropW, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, SetPropW,
};
use windows::core::{BOOL, HRESULT, PCWSTR, PWSTR, w};

use crate::desktop::{Target, desktop_available, eligible};

const TOKEN_PROPERTY: PCWSTR = w!("LanWindowReview.Window.8D5C8F95-7F62-4DF3-90F3-AD9EED900C8A");
const MAX_EXACT_CAPTION: usize = 4096;
const TARGET_UNAVAILABLE: &str = "窗口已关闭或和所选窗口不一致，请刷新后重新选择。";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowChoice {
    id: String,
    pid: u32,
    title: String,
    class_name: String,
    app_key: Option<String>,
    caption_key: Option<String>,
    caption_distinct: bool,
    caption_is_app_name: bool,
    process_started: Option<String>,
    thread_id: u32,
    window_token: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowProof {
    pub window_token: Option<String>,
    pub process_started: Option<String>,
    pub thread_id: Option<u32>,
    pub app_key: Option<String>,
    pub class_name: Option<String>,
    pub caption_key: Option<String>,
    previous_pid: Option<u32>,
    previous_process_started: Option<String>,
}

#[derive(Default)]
struct ProcessIdentity {
    app_key: Option<String>,
    started: Option<String>,
    main_caption: Option<String>,
}

struct Caption {
    title: String,
    key: Option<String>,
    distinct: bool,
    normalized: Option<String>,
}

pub fn window_token(hwnd: HWND) -> Option<usize> {
    let token = unsafe { GetPropW(hwnd, TOKEN_PROPERTY) }.0 as usize;
    (token != 0).then_some(token)
}

fn read_token(value: &str) -> Option<usize> {
    if value.len() != 16 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    usize::from_str_radix(value, 16)
        .ok()
        .filter(|token| *token != 0)
}

fn class_name(hwnd: HWND) -> Option<String> {
    let mut buffer = [0_u16; 256];
    let count = unsafe { GetClassNameW(hwnd, &mut buffer) };
    (count > 0).then(|| String::from_utf16_lossy(&buffer[..count as usize]))
}

pub fn verify_target(
    id: &str,
    pid: u32,
    proof: &WindowProof,
    exclude_pid: Option<u32>,
) -> Result<Target, &'static str> {
    if !desktop_available() {
        return Err("Windows 已锁屏或正在显示系统提示，请解锁后再选择窗口。");
    }
    let target = Target::authorize(id, pid)
        .filter(|_| Some(pid) != exclude_pid)
        .ok_or(TARGET_UNAVAILABLE)?;

    if proof
        .thread_id
        .is_some_and(|thread| thread != target.thread_id())
    {
        return Err(TARGET_UNAVAILABLE);
    }
    if let Some(token) = &proof.window_token {
        return read_token(token)
            .and_then(|token| target.with_window_token(token))
            .ok_or(TARGET_UNAVAILABLE);
    }
    if proof.process_started.is_some() || proof.app_key.is_some() {
        let process = process_identity(pid);
        if proof
            .process_started
            .as_ref()
            .is_some_and(|value| process.started.as_ref() != Some(value))
            || proof
                .app_key
                .as_ref()
                .is_some_and(|value| process.app_key.as_ref() != Some(value))
        {
            return Err(TARGET_UNAVAILABLE);
        }
    }
    if proof
        .class_name
        .as_ref()
        .is_some_and(|value| class_name(target.hwnd()).as_ref() != Some(value))
        || proof.caption_key.as_ref().is_some_and(|value| {
            caption(target.hwnd())
                .and_then(|caption| caption.key)
                .as_ref()
                != Some(value)
        })
        || !target.is_current()
    {
        return Err(TARGET_UNAVAILABLE);
    }
    Ok(target)
}

pub fn remember_window(
    id: &str,
    pid: u32,
    token: &str,
    proof: &WindowProof,
    exclude_pid: Option<u32>,
) -> Result<Option<String>, &'static str> {
    let proposed = read_token(token).ok_or("窗口记忆标记无效。")?;
    let target = verify_target(id, pid, proof, exclude_pid)?;
    if proof.previous_pid.is_some() || proof.previous_process_started.is_some() {
        let known_exited = proof
            .previous_pid
            .zip(
                proof
                    .previous_process_started
                    .as_deref()
                    .and_then(|started| started.parse::<u64>().ok()),
            )
            .is_some_and(|(pid, started)| previous_process_exited(pid, started));
        if !known_exited {
            return Err("无法确认上次共享的应用已退出，请选择要共享的窗口。");
        }
    }
    let hwnd = target.hwnd();
    if let Some(existing) = window_token(hwnd) {
        return if target.with_window_token(existing).is_some() {
            Ok(Some(format!("{existing:016x}")))
        } else {
            Err(TARGET_UNAVAILABLE)
        };
    }
    if proof.window_token.is_some() || !target.is_current() || !desktop_available() {
        return Err(TARGET_UNAVAILABLE);
    }
    // The property stores a number, not a pointer to memory or an open kernel handle.
    let mark = unsafe { SetPropW(hwnd, TOKEN_PROPERTY, Some(HANDLE(proposed as *mut _))) };
    if !target.is_current() {
        return Err(TARGET_UNAVAILABLE);
    }
    if mark.is_err() {
        // UIPI can prevent marking an elevated application that the user can still share.
        return Ok(None);
    }
    target
        .with_window_token(proposed)
        .map(|_| Some(format!("{proposed:016x}")))
        .ok_or(TARGET_UNAVAILABLE)
}

pub fn list_windows(exclude_pid: Option<u32>) -> Vec<WindowChoice> {
    struct Enumeration {
        windows: Vec<WindowChoice>,
        processes: HashMap<u32, ProcessIdentity>,
        exclude_pid: Option<u32>,
    }
    unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
        let list = unsafe { &mut *(data.0 as *mut Enumeration) };
        let mut pid = 0;
        let thread_id = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if thread_id == 0
            || pid == std::process::id()
            || Some(pid) == list.exclude_pid
            || !eligible(hwnd)
        {
            return BOOL(1);
        }
        let class_name = class_name(hwnd).unwrap_or_default();
        let Some(caption) = caption(hwnd) else {
            return BOOL(1);
        };
        let process = list
            .processes
            .entry(pid)
            .or_insert_with(|| process_identity(pid));
        let token = window_token(hwnd).map(|token| format!("{token:016x}"));
        let mut final_pid = 0;
        if unsafe { GetWindowThreadProcessId(hwnd, Some(&mut final_pid)) } == thread_id
            && final_pid == pid
        {
            let assess_caption = !class_name.is_empty() && class_name != "ConsoleWindowClass";
            list.windows.push(WindowChoice {
                id: (hwnd.0 as usize).to_string(),
                pid,
                title: caption.title,
                app_key: process.app_key.clone(),
                caption_key: caption.key,
                caption_distinct: assess_caption && caption.distinct,
                caption_is_app_name: assess_caption
                    && caption.normalized.is_some()
                    && caption.normalized == process.main_caption,
                class_name,
                process_started: process.started.clone(),
                thread_id,
                window_token: token,
            });
        }
        BOOL(1)
    }

    let mut list = Enumeration {
        windows: Vec::new(),
        processes: HashMap::new(),
        exclude_pid,
    };
    let _ = unsafe {
        EnumWindows(
            Some(collect),
            LPARAM(&mut list as *mut Enumeration as isize),
        )
    };
    list.windows
}

fn caption(hwnd: HWND) -> Option<Caption> {
    let capacity =
        (unsafe { GetWindowTextLengthW(hwnd) }.max(0) as usize).min(MAX_EXACT_CAPTION) + 2;
    let mut raw = vec![0; capacity.max(512)];
    let length = unsafe { GetWindowTextW(hwnd, &mut raw) }.max(0) as usize;
    let title = String::from_utf16_lossy(&raw[..length.min(511)]);
    if title.trim().is_empty() {
        return None;
    }
    let exact = (length <= MAX_EXACT_CAPTION && length + 1 < raw.len()).then_some(&raw[..length]);
    let key = exact.and_then(|text| hash_utf16(b"caption\0", text.iter().copied()));
    let full_title = exact
        .filter(|_| key.is_some())
        .and_then(|text| String::from_utf16(text).ok());
    let distinct = full_title.as_deref().is_some_and(distinct_caption);
    let normalized = full_title
        .filter(|_| length <= 255)
        .map(|text| text.trim().to_lowercase());
    Some(Caption {
        title,
        key,
        distinct,
        normalized,
    })
}

fn distinct_caption(title: &str) -> bool {
    let separators = [" - ", " — ", " – ", " | ", " · "];
    let Some(split) = separators
        .iter()
        .filter_map(|separator| title.find(separator))
        .min()
    else {
        return false;
    };
    let context = title[..split].trim().to_lowercase();
    context.chars().filter(|ch| ch.is_alphanumeric()).count() >= 3
        && ![
            "untitled",
            "new tab",
            "new window",
            "start page",
            "about:blank",
            "welcome",
            "home",
            "无标题",
            "未命名",
            "新标签",
            "新建",
            "开始",
            "主页",
            "欢迎",
        ]
        .iter()
        .any(|generic| context.starts_with(generic))
}

fn process_identity(pid: u32) -> ProcessIdentity {
    let Ok(process) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
    else {
        return ProcessIdentity::default();
    };
    let started = process_birth(process).map(|created| created.to_string());
    let executable = executable_path(process);
    let app_key = application_key(process, executable.as_deref());
    let main_caption = executable
        .as_deref()
        .and_then(main_app_name)
        .map(str::to_owned);
    let _ = unsafe { CloseHandle(process) };
    ProcessIdentity {
        started,
        app_key,
        main_caption,
    }
}

fn process_birth(process: HANDLE) -> Option<u64> {
    let (mut created, mut exited, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) }.ok()?;
    Some((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}

fn previous_process_exited(pid: u32, birth: u64) -> bool {
    if pid == 0 || birth == 0 {
        return false;
    }
    let process = match unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            false,
            pid,
        )
    } {
        Ok(process) => process,
        Err(error) => return error.code() == HRESULT::from_win32(ERROR_INVALID_PARAMETER.0),
    };
    let exited = process_birth(process).is_some_and(|current| {
        current != birth || unsafe { WaitForSingleObject(process, 0) } == WAIT_OBJECT_0
    });
    let _ = unsafe { CloseHandle(process) };
    exited
}

fn application_key(process: HANDLE, executable: Option<&str>) -> Option<String> {
    let mut package = [0_u16; 256];
    let mut length = package.len() as u32;
    let code = unsafe {
        GetApplicationUserModelId(process, &mut length, Some(PWSTR(package.as_mut_ptr())))
    };
    if code.0 == 0 && length > 1 && length as usize <= package.len() {
        return hash_utf16(b"package\0", package[..length as usize - 1].iter().copied());
    }

    let executable = executable?;
    if is_shared_host(
        executable
            .rsplit(['\\', '/'])
            .next()?
            .strip_suffix(".exe")?,
    ) {
        return None;
    }
    hash_utf16(b"executable\0", executable.encode_utf16())
}

fn executable_path(process: HANDLE) -> Option<String> {
    let mut executable = [0_u16; 1024];
    let mut length = executable.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(executable.as_mut_ptr()),
            &mut length,
        )
    }
    .ok()?;
    Some(
        String::from_utf16(&executable[..length as usize])
            .ok()?
            .to_lowercase(),
    )
}

fn is_shared_host(stem: &str) -> bool {
    // These shared host processes cannot prove which application window they represent.
    matches!(
        stem,
        "applicationframehost" | "wwahost" | "rundll32" | "dllhost" | "msedgewebview2"
    )
}

fn main_app_name(executable: &str) -> Option<&str> {
    let stem = executable
        .rsplit(['\\', '/'])
        .next()?
        .strip_suffix(".exe")?;
    if stem.chars().filter(|ch| ch.is_alphanumeric()).count() < 3
        || is_shared_host(stem)
        || matches!(
            stem,
            "app"
                | "host"
                | "window"
                | "main"
                | "untitled"
                | "new tab"
                | "无标题"
                | "未命名"
                | "新标签"
                | "新建"
                | "开始"
                | "cmd"
                | "conhost"
                | "openconsole"
                | "powershell"
                | "pwsh"
                | "windowsterminal"
                | "explorer"
                | "chrome"
                | "msedge"
                | "firefox"
                | "brave"
                | "opera"
                | "vivaldi"
        )
    {
        return None;
    }
    Some(stem)
}

fn hash_utf16(prefix: &[u8], units: impl Iterator<Item = u16>) -> Option<String> {
    let mut bytes = prefix.to_vec();
    bytes.extend(units.flat_map(u16::to_le_bytes));
    let mut hash = [0_u8; 32];
    if unsafe { BCryptHash(BCRYPT_SHA256_ALG_HANDLE, None, &bytes, &mut hash) }.is_err() {
        return None;
    }
    let mut encoded = String::with_capacity(64);
    for byte in hash {
        write!(encoded, "{byte:02x}").ok()?;
    }
    Some(encoded)
}

#[cfg(test)]
mod tests {
    use super::main_app_name;

    #[test]
    fn main_caption_uses_the_specific_executable() {
        assert_eq!(main_app_name("c:/apps/codex.exe"), Some("codex"));
        assert_eq!(main_app_name("c:/system/powershell.exe"), None);
        assert_eq!(main_app_name("c:/system/applicationframehost.exe"), None);
        assert_eq!(main_app_name("c:/apps/chrome.exe"), None);
        assert_eq!(main_app_name("c:/apps/untitled.exe"), None);
    }
}
