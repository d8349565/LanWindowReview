use std::mem::ManuallyDrop;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{E_FAIL, HGLOBAL};
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory2, GUID_ContainerFormatJpeg, GUID_WICPixelFormat24bppBGR,
    GUID_WICPixelFormat32bppBGR, IWICBitmapSource, IWICImagingFactory, IWICPalette,
    WICBitmapDitherTypeNone, WICBitmapEncoderNoCache, WICBitmapInterpolationModeFant,
    WICBitmapPaletteTypeCustom, WICJpegYCrCbSubsampling420, WICJpegYCrCbSubsampling444,
};
use windows::Win32::System::Com::StructuredStorage::{
    CreateStreamOnHGlobal, IPropertyBag2, PROPBAG2,
};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, CoCreateInstance, STREAM_SEEK_END, STREAM_SEEK_SET,
};
use windows::Win32::System::Variant::{
    VARENUM, VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_R4, VT_UI1,
};
use windows::core::{Error, Interface, PWSTR, Result, w};

pub const MAX_FPS: u32 = 60;
const MAX_EDGE: u32 = 3840;
const SMALL_EDGE: u32 = 1920;
const MAX_BYTES: u64 = 6 * 1024 * 1024;

pub fn dimensions(width: u32, height: u32) -> (u32, u32) {
    fit_dimensions((width, height), MAX_EDGE)
}

fn fit_dimensions((width, height): (u32, u32), edge: u32) -> (u32, u32) {
    let longest = width.max(height);
    if longest <= edge {
        return (width, height);
    }
    let scale = |dimension| {
        ((u64::from(dimension) * u64::from(edge) + u64::from(longest) / 2) / u64::from(longest))
            .max(1) as u32
    };
    (scale(width), scale(height))
}

pub struct Encoder {
    factory: IWICImagingFactory,
    compact_until: Option<Instant>,
}

impl Encoder {
    pub fn open() -> Result<Self> {
        let factory =
            unsafe { CoCreateInstance(&CLSID_WICImagingFactory2, None, CLSCTX_INPROC_SERVER)? };
        Ok(Self {
            factory,
            compact_until: None,
        })
    }

    pub fn encode(
        &mut self,
        pixels: &[u8],
        stride: u32,
        source: (u32, u32),
        output: (u32, u32),
    ) -> Result<Vec<u8>> {
        let source = unsafe {
            let bitmap = self.factory.CreateBitmapFromMemory(
                source.0,
                source.1,
                &GUID_WICPixelFormat32bppBGR,
                stride,
                pixels,
            )?;
            let source: IWICBitmapSource = if source == output {
                bitmap.cast()?
            } else {
                let scaler = self.factory.CreateBitmapScaler()?;
                scaler.Initialize(&bitmap, output.0, output.1, WICBitmapInterpolationModeFant)?;
                scaler.cast()?
            };
            let pixels = self.factory.CreateFormatConverter()?;
            pixels.Initialize(
                &source,
                &GUID_WICPixelFormat24bppBGR,
                WICBitmapDitherTypeNone,
                None::<&IWICPalette>,
                0.0,
                WICBitmapPaletteTypeCustom,
            )?;

            pixels.cast::<IWICBitmapSource>()?
        };

        let compact_only = self
            .compact_until
            .is_some_and(|until| Instant::now() < until);
        if !compact_only {
            if let Some(jpeg) =
                self.write(&source, output, 0.92, WICJpegYCrCbSubsampling444.0 as u8)?
            {
                return Ok(jpeg);
            }
            // Noisy frames can exceed the wire budget with full chroma. Avoid repeatedly
            // paying for a failed full-quality encode while similar frames are arriving.
            self.compact_until = Some(Instant::now() + Duration::from_millis(300));
        }
        if let Some(jpeg) = self.write(&source, output, 0.80, WICJpegYCrCbSubsampling420.0 as u8)? {
            if compact_only && jpeg.len() <= MAX_BYTES as usize / 6 {
                self.compact_until = None;
                if let Some(sharp) =
                    self.write(&source, output, 0.92, WICJpegYCrCbSubsampling444.0 as u8)?
                {
                    return Ok(sharp);
                }
                self.compact_until = Some(Instant::now() + Duration::from_millis(300));
            }
            return Ok(jpeg);
        }
        let small = fit_dimensions(output, SMALL_EDGE);
        let source = if small == output {
            source
        } else {
            unsafe {
                let scaler = self.factory.CreateBitmapScaler()?;
                scaler.Initialize(&source, small.0, small.1, WICBitmapInterpolationModeFant)?;
                scaler.cast::<IWICBitmapSource>()?
            }
        };
        self.write(&source, small, 0.72, WICJpegYCrCbSubsampling420.0 as u8)?
            .ok_or_else(|| Error::new(E_FAIL, "JPEG frame exceeds the transmission limit"))
    }

    fn write(
        &self,
        pixels: &IWICBitmapSource,
        (width, height): (u32, u32),
        quality: f32,
        chroma: u8,
    ) -> Result<Option<Vec<u8>>> {
        unsafe {
            let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
            let encoder = self
                .factory
                .CreateEncoder(&GUID_ContainerFormatJpeg, std::ptr::null())?;
            encoder.Initialize(&stream, WICBitmapEncoderNoCache)?;
            let (mut frame, mut options) = (None, None);
            encoder.CreateNewFrame(&mut frame, &mut options)?;
            let frame = frame.ok_or_else(|| Error::from_hresult(E_FAIL))?;
            if let Some(options) = &options {
                set_options(options, quality, chroma)?;
            }
            frame.Initialize(options.as_ref())?;
            frame.SetSize(width, height)?;
            let mut format = GUID_WICPixelFormat24bppBGR;
            frame.SetPixelFormat(&mut format)?;
            frame.WriteSource(pixels, std::ptr::null())?;
            frame.Commit()?;
            encoder.Commit()?;
            let mut length = 0;
            stream.Seek(0, STREAM_SEEK_END, Some(&mut length))?;
            if length > MAX_BYTES {
                return Ok(None);
            }
            if length < 4 {
                return Err(Error::new(E_FAIL, "JPEG file is incomplete"));
            }
            stream.Seek(0, STREAM_SEEK_SET, None)?;
            let mut jpeg = vec![0; length as usize];
            let mut read = 0;
            stream
                .Read(jpeg.as_mut_ptr().cast(), length as u32, Some(&mut read))
                .ok()?;
            if u64::from(read) != length {
                return Err(Error::new(E_FAIL, "JPEG file is incomplete"));
            }
            Ok(Some(jpeg))
        }
    }
}

fn set_options(options: &IPropertyBag2, quality: f32, chroma: u8) -> Result<()> {
    let properties = [
        PROPBAG2 {
            pstrName: PWSTR(w!("ImageQuality").0.cast_mut()),
            ..Default::default()
        },
        PROPBAG2 {
            pstrName: PWSTR(w!("JpegYCrCbSubsampling").0.cast_mut()),
            ..Default::default()
        },
    ];
    let values = [
        variant(VT_R4, VARIANT_0_0_0 { fltVal: quality }),
        variant(VT_UI1, VARIANT_0_0_0 { bVal: chroma }),
    ];
    unsafe {
        options.Write(
            properties.len() as u32,
            properties.as_ptr(),
            values.as_ptr(),
        )
    }
}

fn variant(tag: VARENUM, value: VARIANT_0_0_0) -> VARIANT {
    VARIANT {
        Anonymous: VARIANT_0 {
            Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                vt: tag,
                Anonymous: value,
                ..Default::default()
            }),
        },
    }
}
