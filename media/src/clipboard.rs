use std::mem::size_of_val;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{
    ERROR_SUCCESS, GetLastError, GlobalFree, HANDLE, HGLOBAL, HWND, SetLastError,
};
use windows::Win32::Graphics::Gdi::{DeleteEnhMetaFile, DeleteObject, HENHMETAFILE, HGDIOBJ};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
    GetClipboardFormatNameW, GetClipboardOwner, GetClipboardSequenceNumber, OpenClipboard,
    RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{
    GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
};
use windows::Win32::System::Ole::{CF_UNICODETEXT, CLIPBOARD_FORMAT, OleDuplicateData};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, HWND_MESSAGE, WINDOW_EX_STYLE, WINDOW_STYLE,
};
use windows::core::w;

const SNAPSHOT_MAX: usize = 128 * 1024 * 1024;
const PRESERVE_FAILED: &str = "无法安全保留 Windows 剪贴板的现有格式。本次未粘贴。";
const FOCUS_CHANGED: &str = "Windows 焦点、按键或控制权已变化。本次未粘贴。";
static TEMPORARY_PASTE: Mutex<()> = Mutex::new(());

pub fn unicode_format(text: &str) -> (u32, Vec<u8>) {
    (
        u32::from(CF_UNICODETEXT.0),
        clipboard_unicode(text)
            .into_iter()
            .flat_map(u16::to_le_bytes)
            .collect(),
    )
}

pub fn paste_preserving(
    formats: &[(u32, Vec<u8>)],
    hold: Duration,
    authorized: impl Fn() -> bool,
    dispatch: impl FnOnce() -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let _exclusive = TEMPORARY_PASTE
        .try_lock()
        .map_err(|_| "上一次粘贴还在结束，请稍后再试。")?;
    if !authorized() {
        return Err(FOCUS_CHANGED);
    }
    let owner = ClipboardOwner::open()?;
    let exclusion_format =
        unsafe { RegisterClipboardFormatW(w!("ExcludeClipboardContentFromMonitorProcessing")) };
    if exclusion_format == 0 {
        return Err("Windows 无法为临时剪贴板内容设置隐私标记。");
    }
    let mut temporary = Vec::with_capacity(formats.len() + 1);
    temporary.push((exclusion_format, ClipboardMemory::new(&[0_u32])?));
    for (format, bytes) in formats {
        temporary.push((*format, ClipboardMemory::new(bytes)?));
    }

    let mut clipboard = OpenClipboardGuard::open(owner.0)?;
    let mut previous = snapshot()?;
    if !authorized() {
        return Err(FOCUS_CHANGED);
    }
    unsafe { EmptyClipboard() }.map_err(|_| "Windows 无法准备临时剪贴板。")?;
    for (format, memory) in &mut temporary {
        if memory.set(*format).is_err() {
            return if restore_formats(&mut previous).is_ok() {
                Err("Windows 无法写入临时粘贴内容。剪贴板已恢复。")
            } else {
                Err("Windows 无法完整恢复剪贴板。未派发粘贴按键。")
            };
        }
    }
    if clipboard.close().is_err() {
        let _ = restore_formats(&mut previous);
        return Err("Windows 无法释放临时剪贴板。未派发粘贴按键。");
    }
    let sequence = unsafe { GetClipboardSequenceNumber() };
    let attempted = authorized() && still_owned(owner.0, sequence);
    let result = if attempted {
        dispatch()
    } else {
        Err(FOCUS_CHANGED)
    };
    if attempted {
        std::thread::sleep(hold);
    }
    restore_previous(owner.0, sequence, &mut previous)?;
    result
}

pub fn wait_for_temporary_restore(grace: Duration) {
    let until = Instant::now() + grace;
    while TEMPORARY_PASTE.try_lock().is_err() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(25));
    }
}

fn still_owned(owner: HWND, sequence: u32) -> bool {
    unsafe {
        GetClipboardOwner().is_ok_and(|current| current == owner)
            && GetClipboardSequenceNumber() == sequence
    }
}

fn restore_previous(
    owner: HWND,
    sequence: u32,
    previous: &mut [SavedFormat],
) -> Result<(), &'static str> {
    let until = Instant::now() + Duration::from_millis(1350);
    while still_owned(owner, sequence) {
        if let Ok(mut guard) = OpenClipboardGuard::open(owner) {
            if still_owned(owner, sequence) {
                restore_formats(previous)
                    .map_err(|_| "粘贴操作已结束，Windows 未能完整恢复旧剪贴板。")?;
            }
            return guard.close();
        }
        if Instant::now() >= until {
            return Err("粘贴操作已结束。原剪贴板仍被占用，暂未能恢复。");
        }
        std::thread::sleep(Duration::from_millis(60));
    }
    // The user or another application copied something newer.
    Ok(())
}

fn restore_formats(previous: &mut [SavedFormat]) -> windows::core::Result<()> {
    unsafe {
        EmptyClipboard()?;
    }
    for saved in previous {
        saved.set()?;
    }
    Ok(())
}

fn snapshot() -> Result<Vec<SavedFormat>, &'static str> {
    let mut formats = Vec::new();
    let mut format = 0;
    let mut budget = SNAPSHOT_MAX;
    loop {
        unsafe {
            SetLastError(ERROR_SUCCESS);
        }
        format = unsafe { EnumClipboardFormats(format) };
        if format == 0 {
            if unsafe { GetLastError() } != ERROR_SUCCESS {
                return Err(PRESERVE_FAILED);
            }
            return Ok(formats);
        }
        if formats.len() == 48 || !can_duplicate(format) {
            return Err(PRESERVE_FAILED);
        }
        let original = unsafe { GetClipboardData(format) }.map_err(|_| PRESERVE_FAILED)?;
        let data = if matches!(format, 2 | 9 | 14) {
            let copy = unsafe {
                OleDuplicateData(original, CLIPBOARD_FORMAT(format as u16), GMEM_MOVEABLE)
            };
            if copy.0.is_null() {
                return Err(PRESERVE_FAILED);
            }
            ClipboardStorage::Graphic(copy)
        } else {
            let length = unsafe { GlobalSize(HGLOBAL(original.0)) };
            if length == 0 || length > budget {
                return Err(PRESERVE_FAILED);
            }
            budget -= length;
            let pointer = unsafe { GlobalLock(HGLOBAL(original.0)) };
            if pointer.is_null() {
                return Err(PRESERVE_FAILED);
            }
            let copy = ClipboardMemory::new(unsafe {
                std::slice::from_raw_parts(pointer.cast::<u8>(), length)
            });
            let _ = unsafe { GlobalUnlock(HGLOBAL(original.0)) };
            ClipboardStorage::Global(copy?)
        };
        formats.push(SavedFormat { format, data });
    }
}

fn can_duplicate(format: u32) -> bool {
    if matches!(format, 1..=2 | 4..=17) {
        return true;
    }
    if !(0xc000..=0xffff).contains(&format) {
        return false;
    }
    let mut buffer = [0u16; 256];
    let size = unsafe { GetClipboardFormatNameW(format, &mut buffer) };
    if size <= 0 {
        return false;
    }
    let name = String::from_utf16_lossy(&buffer[..size as usize]).to_ascii_lowercase();
    // Virtual files and private OLE data may depend on their original owner or IDataObject.
    !matches!(
        name.as_str(),
        "ole private data"
            | "dataobject"
            | "embed source"
            | "embedded object"
            | "link source"
            | "filecontents"
            | "filegroupdescriptor"
            | "filegroupdescriptorw"
    )
}

struct SavedFormat {
    format: u32,
    data: ClipboardStorage,
}

enum ClipboardStorage {
    Global(ClipboardMemory),
    Graphic(HANDLE),
}

impl SavedFormat {
    fn set(&mut self) -> windows::core::Result<()> {
        match &mut self.data {
            ClipboardStorage::Global(memory) => memory.set(self.format),
            ClipboardStorage::Graphic(handle) => {
                unsafe {
                    SetClipboardData(self.format, Some(*handle))?;
                }
                *handle = HANDLE::default();
                Ok(())
            }
        }
    }
}

impl Drop for SavedFormat {
    fn drop(&mut self) {
        if let ClipboardStorage::Graphic(handle) = &self.data
            && !handle.0.is_null()
        {
            unsafe {
                if self.format == 14 {
                    let _ = DeleteEnhMetaFile(Some(HENHMETAFILE(handle.0)));
                } else {
                    let _ = DeleteObject(HGDIOBJ(handle.0));
                }
            }
        }
    }
}

pub struct PendingPaste {
    owner: ClipboardOwner,
    sequence: u32,
}

impl PendingPaste {
    pub fn write(text: &str, focus_is_valid: impl FnOnce() -> bool) -> Result<Self, &'static str> {
        let owner = ClipboardOwner::open()?;
        let exclusion_format =
            unsafe { RegisterClipboardFormatW(w!("ExcludeClipboardContentFromMonitorProcessing")) };
        if exclusion_format == 0 {
            return Err("Windows 无法为剪贴板设置隐私标记。浏览器草稿已保留。");
        }
        let united = clipboard_unicode(text);
        let mut data = ClipboardMemory::new(&united)?;
        let mut privacy = ClipboardMemory::new(&[0_u32])?;
        let mut clipboard = OpenClipboardGuard::open(owner.0)?;

        if !focus_is_valid() {
            return Err("Windows 焦点或按键状态已变化，整段草稿未写入剪贴板。");
        }
        unsafe { EmptyClipboard() }.map_err(|_| "Windows 无法准备剪贴板。浏览器草稿已保留。")?;
        privacy
            .set(exclusion_format)
            .and_then(|()| data.set(u32::from(CF_UNICODETEXT.0)))
            .map_err(|_| "Windows 剪贴板已清空，未能写入草稿。浏览器草稿已保留。")?;
        clipboard.close()?;
        let sequence = unsafe { GetClipboardSequenceNumber() };
        Ok(Self { owner, sequence })
    }

    pub fn is_current(&self) -> bool {
        unsafe {
            GetClipboardOwner().is_ok_and(|owner| owner == self.owner.0)
                && GetClipboardSequenceNumber() == self.sequence
        }
    }
}

struct ClipboardOwner(HWND);

impl ClipboardOwner {
    fn open() -> Result<Self, &'static str> {
        // A message-only window owns the formats without taking focus from the shared window.
        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!("LAN Window Clipboard"),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                Some(HWND_MESSAGE),
                None,
                None,
                None,
            )
        }
        .map_err(|_| "Windows 无法准备粘贴操作。浏览器草稿已保留。")?;
        Ok(Self(hwnd))
    }
}

impl Drop for ClipboardOwner {
    fn drop(&mut self) {
        let _ = unsafe { DestroyWindow(self.0) };
    }
}

struct OpenClipboardGuard(bool);

impl OpenClipboardGuard {
    fn open(owner: HWND) -> Result<Self, &'static str> {
        unsafe { OpenClipboard(Some(owner)) }
            .map_err(|_| "Windows 剪贴板正被其他程序占用。草稿仍在，请稍后再试。")?;
        Ok(Self(true))
    }

    fn close(&mut self) -> Result<(), &'static str> {
        unsafe { CloseClipboard() }
            .map_err(|_| "Windows 未能释放剪贴板。草稿仍在，未执行粘贴。")?;
        self.0 = false;
        Ok(())
    }
}

impl Drop for OpenClipboardGuard {
    fn drop(&mut self) {
        if self.0 {
            let _ = unsafe { CloseClipboard() };
        }
    }
}

struct ClipboardMemory(HGLOBAL);

impl ClipboardMemory {
    fn new<T: Copy>(content: &[T]) -> Result<Self, &'static str> {
        let bytes = size_of_val(content);
        let memory = Self(
            unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes) }
                .map_err(|_| "Windows 无法分配剪贴板内存。浏览器草稿已保留。")?,
        );
        let destination = unsafe { GlobalLock(memory.0) };
        if destination.is_null() {
            return Err("Windows 无法准备剪贴板内存。浏览器草稿已保留。");
        }
        unsafe {
            std::ptr::copy_nonoverlapping(content.as_ptr().cast::<u8>(), destination.cast(), bytes);
            // GlobalUnlock may return zero after successfully releasing the last lock.
            let _ = GlobalUnlock(memory.0);
        }
        Ok(memory)
    }

    fn set(&mut self, format: u32) -> windows::core::Result<()> {
        unsafe {
            SetClipboardData(format, Some(HANDLE(self.0.0)))?;
        }
        self.0 = HGLOBAL::default();
        Ok(())
    }
}

impl Drop for ClipboardMemory {
    fn drop(&mut self) {
        if !self.0.0.is_null() {
            let _ = unsafe { GlobalFree(Some(self.0)) };
        }
    }
}

fn clipboard_unicode(text: &str) -> Vec<u16> {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\r\n")
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_clipboard_keeps_unicode_empty_lines_and_trailing_line_break() {
        let text = "中文🙂\n\n第二行👩‍💻\r\n最后\r";
        let data = clipboard_unicode(text);
        assert_eq!(data.last(), Some(&0));
        assert_eq!(
            String::from_utf16(&data[..data.len() - 1]).unwrap(),
            "中文🙂\r\n\r\n第二行👩‍💻\r\n最后\r\n",
        );
    }

    #[test]
    #[ignore = "Run only this test in its own process. It creates a private, non-interactive window station."]
    fn isolated_clipboard_pastes_multiline_into_owned_edit()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::mem::size_of_val;
        use windows::Win32::Foundation::{HANDLE, LPARAM, WPARAM};
        use windows::Win32::System::DataExchange::{GetClipboardData, IsClipboardFormatAvailable};
        use windows::Win32::System::StationsAndDesktops::{
            CreateDesktopW, CreateWindowStationW, DESKTOP_CONTROL_FLAGS, GetProcessWindowStation,
            GetUserObjectInformationW, SetProcessWindowStation, SetThreadDesktop, UOI_NAME,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowTextW, SendMessageW, WINSTA_ALL_ACCESS, WM_PASTE, WS_POPUP,
        };
        use windows::core::{HSTRING, PCWSTR};

        let name = format!("LANClipboardVerification-{}", std::process::id());
        let station = unsafe {
            CreateWindowStationW(&HSTRING::from(&name), 0, WINSTA_ALL_ACCESS as u32, None)?
        };
        unsafe {
            SetProcessWindowStation(station)?;
        }
        let current = unsafe { GetProcessWindowStation()? };
        let mut station_name = [0_u16; 160];
        unsafe {
            GetUserObjectInformationW(
                HANDLE(current.0),
                UOI_NAME,
                Some(station_name.as_mut_ptr().cast()),
                size_of_val(&station_name) as u32,
                None,
            )?;
        }
        let end = station_name
            .iter()
            .position(|value| *value == 0)
            .unwrap_or(station_name.len());
        assert_eq!(String::from_utf16(&station_name[..end])?, name);
        let desktop = unsafe {
            CreateDesktopW(
                w!("Verification"),
                PCWSTR::null(),
                None,
                DESKTOP_CONTROL_FLAGS(0),
                0x01ff,
                None,
            )?
        };
        unsafe {
            SetThreadDesktop(desktop)?;
        }

        let original = "中文🙂\n\n第二行👩‍💻\n";
        let expected = "中文🙂\r\n\r\n第二行👩‍💻\r\n";
        let paste = PendingPaste::write(original, || true)?;
        assert!(paste.is_current());
        assert!(PendingPaste::write("改变的文本\n", || false).is_err());
        assert!(paste.is_current());

        let mut open = OpenClipboardGuard::open(paste.owner.0)?;
        let format =
            unsafe { RegisterClipboardFormatW(w!("ExcludeClipboardContentFromMonitorProcessing")) };
        assert_ne!(format, 0);
        unsafe {
            IsClipboardFormatAvailable(format)?;
        }
        let handle = unsafe { GetClipboardData(u32::from(CF_UNICODETEXT.0))? };
        let contents = unsafe { GlobalLock(HGLOBAL(handle.0)) };
        assert!(!contents.is_null());
        let text = unsafe {
            let source = std::slice::from_raw_parts(
                contents.cast::<u16>(),
                expected.encode_utf16().count() + 1,
            );
            assert_eq!(source.last(), Some(&0));
            let result = String::from_utf16(&source[..source.len() - 1]);
            let _ = GlobalUnlock(HGLOBAL(handle.0));
            result?
        };
        assert_eq!(text, expected);
        open.close()?;

        const ES_MULTILINE: WINDOW_STYLE = WINDOW_STYLE(0x0004);
        let edit = ClipboardOwner(unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("EDIT"),
                w!(""),
                WS_POPUP | ES_MULTILINE,
                0,
                0,
                200,
                120,
                None,
                None,
                None,
                None,
            )?
        });
        unsafe {
            SendMessageW(edit.0, WM_PASTE, Some(WPARAM(0)), Some(LPARAM(0)));
        }
        let mut result = [0_u16; 128];
        let length = unsafe { GetWindowTextW(edit.0, &mut result) } as usize;
        assert_eq!(String::from_utf16(&result[..length])?, expected);

        let literal = unicode_format("续行\r\n🙂");
        paste_preserving(
            &[literal],
            Duration::ZERO,
            || true,
            || {
                unsafe {
                    SendMessageW(edit.0, WM_PASTE, Some(WPARAM(0)), Some(LPARAM(0)));
                }
                Ok(())
            },
        )?;
        let length = unsafe { GetWindowTextW(edit.0, &mut result) } as usize;
        assert!(String::from_utf16(&result[..length])?.contains("续行\r\n🙂"));

        let owned_path = std::path::Path::new(r"C:\LAN-Verification\owned-只读.txt");
        let format = 15;
        let payload = crate::attachment::drop_files(owned_path)?;
        paste_preserving(
            &[(format, payload.clone())],
            Duration::ZERO,
            || true,
            || {
                let _guard = OpenClipboardGuard::open(edit.0)?;
                let handle = unsafe { GetClipboardData(format) }
                    .map_err(|_| "fixture file list was unavailable")?;
                let data = unsafe { GlobalLock(HGLOBAL(handle.0)) };
                if data.is_null() {
                    return Err("fixture file list was not readable");
                }
                let body = unsafe { std::slice::from_raw_parts(data.cast::<u8>(), payload.len()) };
                assert_eq!(body, payload);
                let _ = unsafe { GlobalUnlock(HGLOBAL(handle.0)) };
                Ok(())
            },
        )?;
        let mut guard = OpenClipboardGuard::open(edit.0)?;
        let previous = unsafe { GetClipboardData(u32::from(CF_UNICODETEXT.0))? };
        let data = unsafe { GlobalLock(HGLOBAL(previous.0)) };
        assert!(!data.is_null());
        let restored = unsafe {
            std::slice::from_raw_parts(data.cast::<u16>(), expected.encode_utf16().count() + 1)
        };
        assert_eq!(restored, clipboard_unicode(expected));
        let _ = unsafe { GlobalUnlock(HGLOBAL(previous.0)) };
        guard.close()?;

        paste_preserving(
            &[unicode_format("temporary")],
            Duration::ZERO,
            || true,
            || {
                let _another_copy = OpenClipboardGuard::open(edit.0)?;
                let mut text = ClipboardMemory::new(&clipboard_unicode("newer local copy"))?;
                unsafe { EmptyClipboard() }.map_err(|_| "fixture could not replace clipboard")?;
                text.set(u32::from(CF_UNICODETEXT.0))
                    .map_err(|_| "fixture could not set newer data")
            },
        )?;
        let _guard = OpenClipboardGuard::open(edit.0)?;
        let newer = unsafe { GetClipboardData(u32::from(CF_UNICODETEXT.0))? };
        let data = unsafe { GlobalLock(HGLOBAL(newer.0)) };
        assert!(!data.is_null());
        let expected_newer = clipboard_unicode("newer local copy");
        let contents =
            unsafe { std::slice::from_raw_parts(data.cast::<u16>(), expected_newer.len()) };
        assert_eq!(contents, expected_newer);
        let _ = unsafe { GlobalUnlock(HGLOBAL(newer.0)) };
        println!(
            "Private window station checked owned EDIT multiline, CF_HDROP Unicode format, and old clipboard restoration. {} UTF-16 units.",
            length
        );
        Ok(())
    }
}
