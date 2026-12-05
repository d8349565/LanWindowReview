use std::cell::Cell;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::json;
use windows::Win32::Foundation::{E_FAIL, HGLOBAL, HWND};
use windows::Win32::Graphics::Imaging::*;
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, CoCreateInstance, STREAM_SEEK_END, STREAM_SEEK_SET,
};
use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
use windows::Win32::System::Ole::CF_HDROP;
use windows::core::{Error, Interface, w};

use crate::clipboard::paste_preserving;
use crate::desktop::{Target, dispatch_paste_keys, paste_keys_idle};
use crate::editing::attachment_focus_guard;
use crate::{Apartment, Wire};

const FILE_LIMIT: u64 = 32 * 1024 * 1024;
const IMAGE_SIDE: u32 = 8192;
const IMAGE_PIXELS: u64 = 16_777_216;
const IMAGE_BYTES: u64 = 64 * 1024 * 1024;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const WRONG_PATH: &str = "附件不在此连接的专属暂存中，或文件已失效。";
const LOST_FOCUS: &str = "Windows 焦点或控制权已变化。未派发附件。";

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AttachmentKind {
    Image,
    File,
}

struct Request {
    id: String,
    path: PathBuf,
    kind: Option<AttachmentKind>,
    target: Target,
    focus: usize,
    epoch: u64,
    until: Instant,
}

pub struct Attachments {
    jobs: mpsc::SyncSender<Request>,
    epoch: Arc<AtomicU64>,
}

impl Attachments {
    pub fn open(root: PathBuf, wire: Wire) -> Self {
        let (jobs, incoming) = mpsc::sync_channel::<Request>(1);
        let epoch = Arc::new(AtomicU64::new(0));
        let current = epoch.clone();
        std::thread::spawn(move || {
            let apartment = Apartment::open();
            for request in incoming {
                let dispatched = Cell::new(false);
                let result = if apartment.is_ok() {
                    paste_file(&root, &request, &current, &dispatched)
                } else {
                    Err("Windows 附件组件未能初始化。")
                };
                report(&wire, request.id, result, dispatched.get());
            }
        });
        Self { jobs, epoch }
    }

    pub fn cancel(&self) {
        self.epoch.fetch_add(1, Ordering::AcqRel);
    }

    pub fn send(
        &self,
        wire: &Wire,
        id: String,
        path: PathBuf,
        kind: Option<AttachmentKind>,
        target: Target,
        focus: HWND,
    ) {
        let request = Request {
            id: id.clone(),
            path,
            kind,
            target,
            focus: focus.0 as usize,
            epoch: self.epoch.load(Ordering::Acquire),
            until: Instant::now() + Duration::from_secs(6),
        };
        if self.jobs.try_send(request).is_err() {
            report(wire, id, Err("Windows 附件粘贴暂忙，请稍后再试。"), false);
        }
    }
}

pub fn report(wire: &Wire, id: String, result: Result<(), &'static str>, dispatched: bool) {
    wire.event(json!({
        "type": "attachment-result", "id": id,
        "ok": result.is_ok(), "reason": result.err(), "dispatched": dispatched,
    }));
}

fn paste_file(
    root: &Path,
    request: &Request,
    epoch: &AtomicU64,
    dispatched: &Cell<bool>,
) -> Result<(), &'static str> {
    let focus = HWND(request.focus as *mut _);
    let target = request.target;
    let active = || {
        Instant::now() < request.until
            && epoch.load(Ordering::Acquire) == request.epoch
            && target.state() == "ready"
            && target.input_focus() == Some(focus)
            && paste_keys_idle()
    };
    if !active() {
        return Err(LOST_FOCUS);
    }
    let mut file = open_staged(root, &request.path, &request.id)?;
    let mut formats = vec![(u32::from(CF_HDROP.0), drop_files(&request.path)?)];
    if let Some(png) = prepare_image(&mut file, &request.path, request.kind)? {
        let format = unsafe { RegisterClipboardFormatW(w!("PNG")) };
        if format == 0 {
            return Err("Windows 无法准备 PNG 粘贴格式。");
        }
        formats.push((format, png));
    }
    if !active() {
        return Err(LOST_FOCUS);
    }
    let verified_focus = attachment_focus_guard(target, focus)?;
    paste_preserving(
        &formats,
        Duration::from_millis(725),
        || active() && verified_focus() && active(),
        || {
            dispatched.set(true);
            dispatch_paste_keys()
        },
    )
}

fn open_staged(root: &Path, path: &Path, id: &str) -> Result<File, &'static str> {
    if !valid_id(id) || !path.is_absolute() {
        return Err(WRONG_PATH);
    }
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(WRONG_PATH)?;
    if name.is_empty()
        || name.encode_utf16().count() > 160
        || name.contains([':', '*', '?', '"', '<', '>', '|'])
        || name.ends_with(['.', ' '])
        || name.chars().any(char::is_control)
    {
        return Err(WRONG_PATH);
    }
    let folder = path.parent().ok_or(WRONG_PATH)?;
    for entry in [root, folder, path] {
        if fs::symlink_metadata(entry)
            .map_err(|_| WRONG_PATH)?
            .file_attributes()
            & FILE_ATTRIBUTE_REPARSE_POINT
            != 0
        {
            return Err(WRONG_PATH);
        }
    }
    let root = fs::canonicalize(root).map_err(|_| WRONG_PATH)?;
    let actual = fs::canonicalize(path).map_err(|_| WRONG_PATH)?;
    if actual.parent() != Some(root.join(id).as_path()) {
        return Err(WRONG_PATH);
    }
    let file = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|_| WRONG_PATH)?;
    let metadata = file.metadata().map_err(|_| WRONG_PATH)?;
    if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(WRONG_PATH);
    }
    if metadata.len() > FILE_LIMIT {
        return Err("附件不能超过 32 MiB。");
    }
    Ok(file)
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
            }
        })
}

pub(crate) fn drop_files(path: &Path) -> Result<Vec<u8>, &'static str> {
    // DROPFILES consists of five 32-bit fields. The file list is UTF-16 with a double NUL.
    let mut bytes = vec![0; 20];
    bytes[..4].copy_from_slice(&20_u32.to_le_bytes());
    bytes[16..20].copy_from_slice(&1_u32.to_le_bytes());
    for unit in path.as_os_str().encode_wide() {
        if unit == 0 {
            return Err(WRONG_PATH);
        }
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes.extend_from_slice(&[0; 4]);
    Ok(bytes)
}

fn prepare_image(
    file: &mut File,
    path: &Path,
    kind: Option<AttachmentKind>,
) -> Result<Option<Vec<u8>>, &'static str> {
    if matches!(kind, Some(AttachmentKind::File)) {
        return Ok(None);
    }
    let require_image = matches!(kind, Some(AttachmentKind::Image));
    let mut prefix = [0; 12];
    let read = file.read(&mut prefix).map_err(|_| WRONG_PATH)?;
    let prefix = &prefix[..read];
    let recognized = prefix.starts_with(b"\x89PNG\r\n\x1a\n")
        || prefix.starts_with(&[0xff, 0xd8, 0xff])
        || prefix.starts_with(b"GIF8")
        || prefix.starts_with(b"BM")
        || prefix.starts_with(b"II*\0")
        || prefix.starts_with(b"MM\0*")
        || (prefix.starts_with(b"RIFF") && prefix.get(8..12) == Some(b"WEBP"));
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !require_image
        && !recognized
        && !matches!(
            extension.as_str(),
            "png"
                | "jpg"
                | "jpeg"
                | "webp"
                | "bmp"
                | "gif"
                | "heic"
                | "heif"
                | "tif"
                | "tiff"
                | "avif"
        )
    {
        return Ok(None);
    }
    file.seek(SeekFrom::Start(0)).map_err(|_| WRONG_PATH)?;
    let mut image = Vec::new();
    file.take(FILE_LIMIT + 1)
        .read_to_end(&mut image)
        .map_err(|_| WRONG_PATH)?;
    if image.len() as u64 > FILE_LIMIT {
        return Err("附件不能超过 32 MiB。");
    }
    match encode_png(&image) {
        Ok(png) => Ok(Some(png)),
        Err(_) if !require_image => Ok(None),
        Err(_) => Err("Windows 无法解码这张图片，或尺寸超过 8192 像素或 1677 万像素。未派发粘贴。"),
    }
}

fn encode_png(bytes: &[u8]) -> windows::core::Result<Vec<u8>> {
    unsafe {
        let factory: IWICImagingFactory =
            CoCreateInstance(&CLSID_WICImagingFactory2, None, CLSCTX_INPROC_SERVER)?;
        let source = factory.CreateStream()?;
        source.InitializeFromMemory(bytes)?;
        let decoder = factory.CreateDecoderFromStream(
            &source,
            std::ptr::null(),
            WICDecodeMetadataCacheOnDemand,
        )?;
        let frame = decoder.GetFrame(0)?;
        let (mut width, mut height) = (0, 0);
        frame.GetSize(&mut width, &mut height)?;
        if width == 0
            || height == 0
            || width > IMAGE_SIDE
            || height > IMAGE_SIDE
            || u64::from(width) * u64::from(height) > IMAGE_PIXELS
        {
            return Err(Error::from_hresult(E_FAIL));
        }
        let converter = factory.CreateFormatConverter()?;
        converter.Initialize(
            &frame,
            &GUID_WICPixelFormat32bppBGRA,
            WICBitmapDitherTypeNone,
            None::<&IWICPalette>,
            0.0,
            WICBitmapPaletteTypeCustom,
        )?;
        let data = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
        let encoder = factory.CreateEncoder(&GUID_ContainerFormatPng, std::ptr::null())?;
        encoder.Initialize(&data, WICBitmapEncoderNoCache)?;
        let (mut output, mut options) = (None, None);
        encoder.CreateNewFrame(&mut output, &mut options)?;
        let output = output.ok_or(Error::from_hresult(E_FAIL))?;
        output.Initialize(options.as_ref())?;
        output.SetSize(width, height)?;
        let mut format = GUID_WICPixelFormat32bppBGRA;
        output.SetPixelFormat(&mut format)?;
        output.WriteSource(&converter.cast::<IWICBitmapSource>()?, std::ptr::null())?;
        output.Commit()?;
        encoder.Commit()?;
        let mut length = 0;
        data.Seek(0, STREAM_SEEK_END, Some(&mut length))?;
        if !(32..=IMAGE_BYTES).contains(&length) {
            return Err(Error::from_hresult(E_FAIL));
        }
        data.Seek(0, STREAM_SEEK_SET, None)?;
        let mut png = vec![0; length as usize];
        let mut read = 0;
        data.Read(png.as_mut_ptr().cast(), length as u32, Some(&mut read))
            .ok()?;
        if u64::from(read) != length || !png.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err(Error::from_hresult(E_FAIL));
        }
        Ok(png)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0123abcd-0123-abcd-0123-0123456789ab";

    #[test]
    fn staged_unicode_path_is_bound_to_its_request() {
        let root =
            std::env::temp_dir().join(format!("lan-attachment-proof-{}", std::process::id()));
        let scope = root.join(ID);
        fs::create_dir_all(&scope).unwrap();
        let path = scope.join("章".repeat(100) + ".txt");
        fs::write(&path, b"owned attachment fixture").unwrap();
        assert!(open_staged(&root, &path, ID).is_ok());
        assert!(open_staged(&root, &path, "0123abcd-0123-abcd-0123-0123456789aa").is_err());
        let drop = drop_files(&path).unwrap();
        assert_eq!(&drop[..4], &20_u32.to_le_bytes());
        assert_eq!(&drop[16..20], &1_u32.to_le_bytes());
        assert_eq!(&drop[drop.len() - 4..], &[0, 0, 0, 0]);
        let words = drop[20..drop.len() - 4]
            .chunks_exact(2)
            .map(|word| u16::from_le_bytes([word[0], word[1]]))
            .collect::<Vec<_>>();
        assert_eq!(String::from_utf16(&words).unwrap(), path.to_str().unwrap());
        fs::remove_file(path).unwrap();
        fs::remove_dir(scope).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn wic_decodes_real_pixels_and_rejects_an_oversized_header() {
        let _apartment = Apartment::open().unwrap();
        let mut bmp = vec![0; 62];
        bmp[0..2].copy_from_slice(b"BM");
        bmp[2..6].copy_from_slice(&62_u32.to_le_bytes());
        bmp[10..14].copy_from_slice(&54_u32.to_le_bytes());
        bmp[14..18].copy_from_slice(&40_u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&2_u32.to_le_bytes());
        bmp[22..26].copy_from_slice(&1_u32.to_le_bytes());
        bmp[26..28].copy_from_slice(&1_u16.to_le_bytes());
        bmp[28..30].copy_from_slice(&24_u16.to_le_bytes());
        bmp[54..60].copy_from_slice(&[0, 32, 230, 231, 32, 0]);
        let png = encode_png(&bmp).unwrap();
        assert_eq!(&png[16..24], &[0, 0, 0, 2, 0, 0, 0, 1]);
        bmp[18..22].copy_from_slice(&(IMAGE_SIDE + 1).to_le_bytes());
        assert!(encode_png(&bmp).is_err());
        assert!(encode_png(b"an executable name is not image evidence").is_err());
    }
}
