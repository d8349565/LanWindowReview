use std::ffi::{CStr, c_char, c_void};
use std::ptr;

use windows::Win32::Foundation::{E_FAIL, FreeLibrary, HMODULE};
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::core::{Error, GUID, Interface, Result, s, w};

use crate::fmp4::{ParameterSets, read_header};

const NVENCAPI_VERSION: u32 = 0x0100_000b; // 11.1 (backward-compatible with driver 455+ / 11.x-13.x)
const NV_ENCODE_API_FUNCTION_LIST_VER: u32 = 0x7102_000b;
const NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER: u32 = 0x7101_000b;
const NV_ENC_PRESET_CONFIG_VER: u32 = 0xf104_000b;
const NV_ENC_CONFIG_VER: u32 = 0xf107_000b;
const NV_ENC_INITIALIZE_PARAMS_VER: u32 = 0xf105_000b;
const NV_ENC_RECONFIGURE_PARAMS_VER: u32 = 0xf101_000b;
const NV_ENC_REGISTER_RESOURCE_VER: u32 = 0x7103_000b;
const NV_ENC_MAP_INPUT_RESOURCE_VER: u32 = 0x7104_000b;
const NV_ENC_CREATE_BITSTREAM_BUFFER_VER: u32 = 0x7101_000b;
const NV_ENC_PIC_PARAMS_VER: u32 = 0xf104_000b;
const NV_ENC_LOCK_BITSTREAM_VER: u32 = 0x7101_000b;
const NV_ENC_SEQUENCE_PARAM_PAYLOAD_VER: u32 = 0x7101_000b;

const NV_ENC_SUCCESS: u32 = 0;
const NV_ENC_DEVICE_TYPE_DIRECTX: u32 = 0;
const NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX: u32 = 0;
const NV_ENC_BUFFER_FORMAT_NV12: u32 = 0x1;
const NV_ENC_INPUT_IMAGE: u32 = 0;
const NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY: u32 = 3;
const NV_ENC_PARAMS_RC_VBR: u32 = 1;
const NV_ENC_MULTI_PASS_DISABLED: u32 = 0;
const NV_ENC_PIC_STRUCT_FRAME: u32 = 1;
const NV_ENC_PIC_FLAG_FORCEIDR: u32 = 0x2;
const NV_ENC_PIC_FLAG_OUTPUT_SPSPPS: u32 = 0x4;
const NV_ENC_H264_ENTROPY_CODING_MODE_CABAC: u32 = 1;
const NV_ENC_INFINITE_GOPLENGTH: u32 = 0xffff_ffff;

const NV_ENC_CODEC_H264_GUID: GUID = GUID::from_values(
    0x6bc8_2762,
    0x4e63,
    0x4ca4,
    [0xaa, 0x85, 0x1e, 0x50, 0xf3, 0x21, 0xf6, 0xbf],
);
const NV_ENC_H264_PROFILE_HIGH_GUID: GUID = GUID::from_values(
    0xe7cb_c309,
    0x4f7a,
    0x4b89,
    [0xaf, 0x2a, 0xd5, 0x37, 0xc9, 0x2b, 0xe3, 0x10],
);
// P1 + ULTRA_LOW_LATENCY: NVIDIA's fastest preset (~1ms 1080p / ~3ms 4K), paired with high LAN VBR-CQ.
const NV_ENC_PRESET_P1_GUID: GUID = GUID::from_values(
    0xfc0a_8d3e,
    0x45f8,
    0x4cf8,
    [0x80, 0xc7, 0x29, 0x88, 0x71, 0x59, 0x0e, 0xbf],
);

#[repr(C, align(8))]
struct RawStruct<const N: usize>([u8; N]);

impl<const N: usize> RawStruct<N> {
    fn zeroed() -> Self {
        Self([0; N])
    }
    fn as_mut_ptr(&mut self) -> *mut u8 {
        self.0.as_mut_ptr()
    }
    fn write_u8(&mut self, offset: usize, value: u8) {
        self.0[offset] = value;
    }
    fn write_u16(&mut self, offset: usize, value: u16) {
        self.0[offset..offset + 2].copy_from_slice(&value.to_le_bytes());
    }
    fn write_u32(&mut self, offset: usize, value: u32) {
        self.0[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }
    fn read_u32(&self, offset: usize) -> u32 {
        u32::from_le_bytes(self.0[offset..offset + 4].try_into().unwrap())
    }
    fn write_u64(&mut self, offset: usize, value: u64) {
        self.0[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
    }
    fn read_u64(&self, offset: usize) -> u64 {
        u64::from_le_bytes(self.0[offset..offset + 8].try_into().unwrap())
    }
    fn write_ptr(&mut self, offset: usize, value: *mut c_void) {
        self.write_u64(offset, value as usize as u64);
    }
    fn read_ptr(&self, offset: usize) -> *mut c_void {
        self.read_u64(offset) as usize as *mut c_void
    }
    fn write_guid(&mut self, offset: usize, guid: GUID) {
        self.write_u32(offset, guid.data1);
        self.write_u16(offset + 4, guid.data2);
        self.write_u16(offset + 6, guid.data3);
        self.0[offset + 8..offset + 16].copy_from_slice(&guid.data4);
    }
    fn set_bits_u32(&mut self, offset: usize, set: u32, clear: u32) {
        let value = (self.read_u32(offset) & !clear) | set;
        self.write_u32(offset, value);
    }
}

type FnCreateInstance = unsafe extern "system" fn(*mut u8) -> u32;
type FnOpenSessionEx = unsafe extern "system" fn(*mut u8, *mut *mut c_void) -> u32;
type FnGetPresetConfigEx =
    unsafe extern "system" fn(*mut c_void, GUID, GUID, u32, *mut u8) -> u32;
type FnInitEncoder = unsafe extern "system" fn(*mut c_void, *mut u8) -> u32;
type FnReconfigure = unsafe extern "system" fn(*mut c_void, *mut u8) -> u32;
type FnCreateBitstream = unsafe extern "system" fn(*mut c_void, *mut u8) -> u32;
type FnDestroyBitstream = unsafe extern "system" fn(*mut c_void, *mut c_void) -> u32;
type FnEncodePicture = unsafe extern "system" fn(*mut c_void, *mut u8) -> u32;
type FnLockBitstream = unsafe extern "system" fn(*mut c_void, *mut u8) -> u32;
type FnUnlockBitstream = unsafe extern "system" fn(*mut c_void, *mut c_void) -> u32;
type FnRegisterResource = unsafe extern "system" fn(*mut c_void, *mut u8) -> u32;
type FnUnregisterResource = unsafe extern "system" fn(*mut c_void, *mut c_void) -> u32;
type FnMapInput = unsafe extern "system" fn(*mut c_void, *mut u8) -> u32;
type FnUnmapInput = unsafe extern "system" fn(*mut c_void, *mut c_void) -> u32;
type FnDestroyEncoder = unsafe extern "system" fn(*mut c_void) -> u32;
type FnGetSequenceParams = unsafe extern "system" fn(*mut c_void, *mut u8) -> u32;
type FnGetLastError = unsafe extern "system" fn(*mut c_void) -> *const c_char;

struct Api {
    _library: Library,
    open_session_ex: FnOpenSessionEx,
    get_preset_config_ex: FnGetPresetConfigEx,
    init_encoder: FnInitEncoder,
    reconfigure: FnReconfigure,
    create_bitstream: FnCreateBitstream,
    destroy_bitstream: FnDestroyBitstream,
    encode_picture: FnEncodePicture,
    lock_bitstream: FnLockBitstream,
    unlock_bitstream: FnUnlockBitstream,
    register_resource: FnRegisterResource,
    unregister_resource: FnUnregisterResource,
    map_input: FnMapInput,
    unmap_input: FnUnmapInput,
    destroy_encoder: FnDestroyEncoder,
    get_sequence_params: FnGetSequenceParams,
    get_last_error: Option<FnGetLastError>,
}

struct Library(HMODULE);
impl Drop for Library {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _ = unsafe { FreeLibrary(self.0) };
        }
    }
}

impl Api {
    fn load() -> Result<Self> {
        unsafe {
            let module = LoadLibraryW(w!("nvEncodeAPI64.dll"))?;
            let library = Library(module);
            let proc = GetProcAddress(module, s!("NvEncodeAPICreateInstance"))
                .ok_or_else(|| Error::new(E_FAIL, "NvEncodeAPICreateInstance not found"))?;
            let create: FnCreateInstance = std::mem::transmute(proc);
            let mut list = RawStruct::<2552>::zeroed();
            list.write_u32(0, NV_ENCODE_API_FUNCTION_LIST_VER);
            let status = create(list.as_mut_ptr());
            if status != NV_ENC_SUCCESS {
                return Err(Error::new(
                    E_FAIL,
                    format!("NvEncodeAPICreateInstance failed (status {status})"),
                ));
            }
            let ptr_at = |offset: usize| -> Result<*mut c_void> {
                let p = list.read_ptr(offset);
                if p.is_null() {
                    Err(Error::new(
                        E_FAIL,
                        format!("NVENC missing entry point at offset {offset}"),
                    ))
                } else {
                    Ok(p)
                }
            };
            let err_ptr = list.read_ptr(304);
            Ok(Self {
                _library: library,
                init_encoder: std::mem::transmute(ptr_at(96)?),
                create_bitstream: std::mem::transmute(ptr_at(120)?),
                destroy_bitstream: std::mem::transmute(ptr_at(128)?),
                encode_picture: std::mem::transmute(ptr_at(136)?),
                lock_bitstream: std::mem::transmute(ptr_at(144)?),
                unlock_bitstream: std::mem::transmute(ptr_at(152)?),
                get_sequence_params: std::mem::transmute(ptr_at(184)?),
                map_input: std::mem::transmute(ptr_at(208)?),
                unmap_input: std::mem::transmute(ptr_at(216)?),
                destroy_encoder: std::mem::transmute(ptr_at(224)?),
                open_session_ex: std::mem::transmute(ptr_at(240)?),
                register_resource: std::mem::transmute(ptr_at(248)?),
                unregister_resource: std::mem::transmute(ptr_at(256)?),
                reconfigure: std::mem::transmute(ptr_at(264)?),
                get_preset_config_ex: std::mem::transmute(ptr_at(320)?),
                get_last_error: (!err_ptr.is_null()).then(|| std::mem::transmute(err_ptr)),
            })
        }
    }

    fn status_err(&self, encoder: *mut c_void, op: &str, status: u32) -> Error {
        let detail = if !encoder.is_null()
            && let Some(get_err) = self.get_last_error
        {
            let ptr = unsafe { get_err(encoder) };
            if !ptr.is_null() {
                unsafe { CStr::from_ptr(ptr) }
                    .to_string_lossy()
                    .into_owned()
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        if detail.is_empty() {
            Error::new(E_FAIL, format!("NVENC {op} failed (status {status})"))
        } else {
            Error::new(
                E_FAIL,
                format!("NVENC {op} failed (status {status}: {detail})"),
            )
        }
    }
}

pub struct EncodedFrame {
    pub ticks: u64,
    pub bytes: Vec<u8>,
    pub avg_qp: u32,
}

pub struct NvencEncoder {
    api: Api,
    encoder: *mut c_void,
    bitstream: *mut c_void,
    registered: Vec<(ID3D11Texture2D, *mut c_void)>,
    config: RawStruct<3584>,
    width: u32,
    height: u32,
    fps: u32,
    frame_idx: u32,
    duration: u64,
}

fn lan_bitrates(width: u32, height: u32, fps: u32) -> (u32, u32, u32) {
    // Gigabit LAN HD/4K original-picture budget:
    // 1080p60 -> ~30 Mbps avg / 50 Mbps peak; 4K60 -> ~80 Mbps avg / 120 Mbps peak.
    let pixels_per_sec = u64::from(width) * u64::from(height) * u64::from(fps);
    let average = (pixels_per_sec / 4).clamp(6_000_000, 80_000_000) as u32;
    let max_rate = ((u64::from(average) * 3) / 2).clamp(12_000_000, 120_000_000) as u32;
    // Tight low-latency VBV (2 frames) prevents burst stalling while preserving IDR quality.
    let vbv = ((u64::from(max_rate) * 2) / u64::from(fps.max(15))).clamp(250_000, 8_000_000) as u32;
    (average, max_rate, vbv)
}

fn apply_config(config: &mut RawStruct<3584>, width: u32, height: u32, fps: u32) {
    let (avg_bitrate, max_bitrate, vbv) = lan_bitrates(width, height, fps);

    config.write_u32(0, NV_ENC_CONFIG_VER);
    config.write_guid(4, NV_ENC_H264_PROFILE_HIGH_GUID);
    config.write_u32(20, NV_ENC_INFINITE_GOPLENGTH); // No periodic 1s IDR spikes
    config.write_u32(24, 1); // frameIntervalP = 1 (0 B-frames)

    // NV_ENC_RC_PARAMS starts at offset 40 inside NV_ENC_CONFIG.
    const RC: usize = 40;
    config.write_u32(RC + 4, NV_ENC_PARAMS_RC_VBR);
    config.write_u32(RC + 20, avg_bitrate);
    config.write_u32(RC + 24, max_bitrate);
    config.write_u32(RC + 28, vbv);
    config.write_u32(RC + 32, vbv);
    // enableMinQP(0x1) | enableMaxQP(0x2) | zeroReorderDelay(0x200); clear enableAQ(0x8) & enableLookahead(0x20)
    config.set_bits_u32(RC + 36, 0x0000_0203, 0x0000_0028);
    // minQP (offset 40): qpInterP, qpInterB, qpIntra
    config.write_u32(RC + 40, 12);
    config.write_u32(RC + 44, 12);
    config.write_u32(RC + 48, 12);
    // maxQP (offset 52): keep desktop text sharp even during rapid drag/scroll
    config.write_u32(RC + 52, 28);
    config.write_u32(RC + 56, 28);
    config.write_u32(RC + 60, 26);
    // Target constant quality for VBR-CQ (17 = visually lossless HD original quality)
    config.write_u8(RC + 88, 17);
    config.write_u8(RC + 89, 0);
    config.write_u16(RC + 90, 0); // lookaheadDepth = 0
    config.write_u32(RC + 100, NV_ENC_MULTI_PASS_DISABLED);

    // NV_ENC_CONFIG_H264 starts at offset 168 inside NV_ENC_CONFIG.
    const H264: usize = 168;
    // repeatSPSPPS (0x1000); clear disableSPSPPS (0x80), outputAUD (0x40), enableIntraRefresh (0x400)
    config.set_bits_u32(H264, 0x0000_1000, 0x0000_04c0);
    config.write_u32(H264 + 4, 0); // NV_ENC_LEVEL_AUTOSELECT
    config.write_u32(H264 + 8, NV_ENC_INFINITE_GOPLENGTH); // idrPeriod
    config.write_u32(H264 + 44, NV_ENC_H264_ENTROPY_CODING_MODE_CABAC);
    config.write_u32(H264 + 60, 1); // maxNumRefFrames = 1 for ultra-low decoder DPB
    config.write_u32(H264 + 192, 1); // chromaFormatIDC = 1 (4:2:0, universal mobile HW decode)

    // NV_ENC_CONFIG_H264_VUI_PARAMETERS starts at offset 168 + 72 = 240.
    const VUI: usize = H264 + 72;
    config.write_u32(VUI + 8, 1); // videoSignalTypePresentFlag = 1
    config.write_u32(VUI + 12, 5); // videoFormat = 5 (Unspecified)
    config.write_u32(VUI + 16, 1); // videoFullRangeFlag = 1 (Full Range 0-255!)
    config.write_u32(VUI + 20, 1); // colourDescriptionPresentFlag = 1
    config.write_u32(VUI + 24, 1); // colourPrimaries = BT.709
    config.write_u32(VUI + 28, 1); // transferCharacteristics = BT.709
    config.write_u32(VUI + 32, 1); // colourMatrix = BT.709
    config.write_u32(VUI + 48, 1); // bitstreamRestrictionFlag = 1 (signals max_num_reorder_frames=0)
}

fn fill_init_params(
    init: &mut RawStruct<1808>,
    config_ptr: *mut c_void,
    width: u32,
    height: u32,
    fps: u32,
) {
    init.write_u32(0, NV_ENC_INITIALIZE_PARAMS_VER);
    init.write_guid(4, NV_ENC_CODEC_H264_GUID);
    init.write_guid(20, NV_ENC_PRESET_P1_GUID);
    init.write_u32(36, width);
    init.write_u32(40, height);
    init.write_u32(44, width);
    init.write_u32(48, height);
    init.write_u32(52, fps);
    init.write_u32(56, 1);
    init.write_u32(60, 0); // synchronous ULL: zero polling delay, completes in ~1-2ms
    init.write_u32(64, 1); // enablePTD = 1
    init.write_ptr(88, config_ptr);
    init.write_u32(96, width); // maxEncodeWidth
    init.write_u32(100, height); // maxEncodeHeight
    init.write_u32(136, NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY);
}

impl NvencEncoder {
    pub fn open(device: &ID3D11Device, width: u32, height: u32, fps: u32) -> Result<Self> {
        let api = Api::load()?;
        let mut session_params = RawStruct::<1552>::zeroed();
        session_params.write_u32(0, NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER);
        session_params.write_u32(4, NV_ENC_DEVICE_TYPE_DIRECTX);
        session_params.write_ptr(8, device.as_raw());
        session_params.write_u32(24, NVENCAPI_VERSION);

        let mut encoder = ptr::null_mut();
        let status = unsafe { (api.open_session_ex)(session_params.as_mut_ptr(), &mut encoder) };
        if status != NV_ENC_SUCCESS || encoder.is_null() {
            return Err(api.status_err(ptr::null_mut(), "OpenEncodeSessionEx", status));
        }

        let mut this = Self {
            api,
            encoder,
            bitstream: ptr::null_mut(),
            registered: Vec::new(),
            config: RawStruct::zeroed(),
            width,
            height,
            fps,
            frame_idx: 0,
            duration: 10_000_000 / u64::from(fps.max(1)),
        };

        let mut preset = RawStruct::<5128>::zeroed();
        preset.write_u32(0, NV_ENC_PRESET_CONFIG_VER);
        preset.write_u32(8, NV_ENC_CONFIG_VER);
        let status = unsafe {
            (this.api.get_preset_config_ex)(
                this.encoder,
                NV_ENC_CODEC_H264_GUID,
                NV_ENC_PRESET_P1_GUID,
                NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                preset.as_mut_ptr(),
            )
        };
        if status != NV_ENC_SUCCESS {
            return Err(this
                .api
                .status_err(this.encoder, "GetEncodePresetConfigEx", status));
        }
        this.config.0.copy_from_slice(&preset.0[8..8 + 3584]);
        apply_config(&mut this.config, width, height, fps);

        let mut init = RawStruct::<1808>::zeroed();
        fill_init_params(
            &mut init,
            this.config.as_mut_ptr().cast(),
            width,
            height,
            fps,
        );
        let status = unsafe { (this.api.init_encoder)(this.encoder, init.as_mut_ptr()) };
        if status != NV_ENC_SUCCESS {
            return Err(this
                .api
                .status_err(this.encoder, "InitializeEncoder", status));
        }

        let mut bs = RawStruct::<776>::zeroed();
        bs.write_u32(0, NV_ENC_CREATE_BITSTREAM_BUFFER_VER);
        let status = unsafe { (this.api.create_bitstream)(this.encoder, bs.as_mut_ptr()) };
        if status != NV_ENC_SUCCESS {
            return Err(this
                .api
                .status_err(this.encoder, "CreateBitstreamBuffer", status));
        }
        this.bitstream = bs.read_ptr(16);
        if this.bitstream.is_null() {
            return Err(Error::new(E_FAIL, "NVENC returned null bitstream buffer"));
        }
        Ok(this)
    }

    pub fn reconfigure_fps(&mut self, fps: u32) -> Result<()> {
        if self.fps == fps {
            return Ok(());
        }
        apply_config(&mut self.config, self.width, self.height, fps);
        let mut reconf = RawStruct::<1824>::zeroed();
        reconf.write_u32(0, NV_ENC_RECONFIGURE_PARAMS_VER);
        let mut init = RawStruct::<1808>::zeroed();
        fill_init_params(
            &mut init,
            self.config.as_mut_ptr().cast(),
            self.width,
            self.height,
            fps,
        );
        reconf.0[8..8 + 1808].copy_from_slice(&init.0);
        // Bit 0 = resetEncoder (0), Bit 1 = forceIDR (0): seamless zero-glitch rate/fps update.
        let status = unsafe { (self.api.reconfigure)(self.encoder, reconf.as_mut_ptr()) };
        if status != NV_ENC_SUCCESS {
            return Err(self
                .api
                .status_err(self.encoder, "ReconfigureEncoder", status));
        }
        self.fps = fps;
        self.duration = 10_000_000 / u64::from(fps.max(1));
        Ok(())
    }

    pub fn header(&self) -> ParameterSets {
        let mut buffer = [0u8; 256];
        let mut out_size = 0u32;
        let mut payload = RawStruct::<1544>::zeroed();
        payload.write_u32(0, NV_ENC_SEQUENCE_PARAM_PAYLOAD_VER);
        payload.write_u32(4, buffer.len() as u32);
        payload.write_ptr(16, buffer.as_mut_ptr().cast());
        payload.write_ptr(24, (&mut out_size as *mut u32).cast());
        let status = unsafe { (self.api.get_sequence_params)(self.encoder, payload.as_mut_ptr()) };
        if status == NV_ENC_SUCCESS && out_size > 0 && (out_size as usize) <= buffer.len() {
            read_header(&buffer[..out_size as usize])
        } else {
            ParameterSets::default()
        }
    }

    fn ensure_registered(&mut self, texture: &ID3D11Texture2D) -> Result<*mut c_void> {
        let key = texture.as_raw();
        if let Some(&(_, handle)) = self.registered.iter().find(|(t, _)| t.as_raw() == key) {
            return Ok(handle);
        }
        let mut reg = RawStruct::<1536>::zeroed();
        reg.write_u32(0, NV_ENC_REGISTER_RESOURCE_VER);
        reg.write_u32(4, NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX);
        reg.write_u32(8, self.width);
        reg.write_u32(12, self.height);
        reg.write_u32(16, 0); // pitch = 0 for DirectX texture
        reg.write_u32(20, 0); // subResourceIndex
        reg.write_ptr(24, key);
        reg.write_u32(40, NV_ENC_BUFFER_FORMAT_NV12);
        reg.write_u32(44, NV_ENC_INPUT_IMAGE);
        let status = unsafe { (self.api.register_resource)(self.encoder, reg.as_mut_ptr()) };
        if status != NV_ENC_SUCCESS {
            return Err(self
                .api
                .status_err(self.encoder, "RegisterResource", status));
        }
        let handle = reg.read_ptr(32);
        if handle.is_null() {
            return Err(Error::new(E_FAIL, "NVENC RegisterResource returned null"));
        }
        self.registered.push((texture.clone(), handle));
        Ok(handle)
    }

    pub fn encode_texture(
        &mut self,
        texture: &ID3D11Texture2D,
        timestamp: u64,
        keyframe: bool,
    ) -> Result<EncodedFrame> {
        let registered = self.ensure_registered(texture)?;

        let mut map = RawStruct::<1544>::zeroed();
        map.write_u32(0, NV_ENC_MAP_INPUT_RESOURCE_VER);
        map.write_ptr(16, registered);
        let status = unsafe { (self.api.map_input)(self.encoder, map.as_mut_ptr()) };
        if status != NV_ENC_SUCCESS {
            return Err(self
                .api
                .status_err(self.encoder, "MapInputResource", status));
        }
        let mapped = map.read_ptr(24);
        let mapped_fmt = map.read_u32(32);

        let result = (|| -> Result<EncodedFrame> {
            let mut pic = RawStruct::<3344>::zeroed();
            pic.write_u32(0, NV_ENC_PIC_PARAMS_VER);
            pic.write_u32(4, self.width);
            pic.write_u32(8, self.height);
            pic.write_u32(12, self.width);
            if keyframe {
                pic.write_u32(16, NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS);
            }
            pic.write_u32(20, self.frame_idx);
            pic.write_u64(24, timestamp);
            pic.write_u64(32, self.duration);
            pic.write_ptr(40, mapped);
            pic.write_ptr(48, self.bitstream);
            pic.write_u32(
                64,
                if mapped_fmt != 0 {
                    mapped_fmt
                } else {
                    NV_ENC_BUFFER_FORMAT_NV12
                },
            );
            pic.write_u32(68, NV_ENC_PIC_STRUCT_FRAME);

            let status = unsafe { (self.api.encode_picture)(self.encoder, pic.as_mut_ptr()) };
            if status != NV_ENC_SUCCESS {
                return Err(self.api.status_err(self.encoder, "EncodePicture", status));
            }
            self.frame_idx = self.frame_idx.wrapping_add(1);

            let mut lock = RawStruct::<1544>::zeroed();
            lock.write_u32(0, NV_ENC_LOCK_BITSTREAM_VER);
            lock.write_ptr(8, self.bitstream);
            let status = unsafe { (self.api.lock_bitstream)(self.encoder, lock.as_mut_ptr()) };
            if status != NV_ENC_SUCCESS {
                return Err(self.api.status_err(self.encoder, "LockBitstream", status));
            }
            let size = lock.read_u32(36) as usize;
            let ticks = lock.read_u64(40);
            let ptr = lock.read_ptr(56) as *const u8;
            let avg_qp = lock.read_u32(72);
            let bytes = if size > 0 && !ptr.is_null() {
                unsafe { std::slice::from_raw_parts(ptr, size) }.to_vec()
            } else {
                Vec::new()
            };
            let _ = unsafe { (self.api.unlock_bitstream)(self.encoder, self.bitstream) };
            Ok(EncodedFrame {
                ticks,
                bytes,
                avg_qp,
            })
        })();

        let _ = unsafe { (self.api.unmap_input)(self.encoder, mapped) };
        result
    }
}

impl Drop for NvencEncoder {
    fn drop(&mut self) {
        unsafe {
            for (_, handle) in self.registered.drain(..) {
                let _ = (self.api.unregister_resource)(self.encoder, handle);
            }
            if !self.bitstream.is_null() {
                let _ = (self.api.destroy_bitstream)(self.encoder, self.bitstream);
            }
            if !self.encoder.is_null() {
                let _ = (self.api.destroy_encoder)(self.encoder);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
    use windows::Win32::Graphics::Direct3D11::{
        D3D11_BIND_RENDER_TARGET, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC,
        D3D11_USAGE_DEFAULT, D3D11CreateDevice,
    };
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC};
    use windows::Win32::Graphics::Dxgi::IDXGIAdapter;

    #[test]
    #[ignore = "requires an NVIDIA GPU with nvEncodeAPI64.dll"]
    fn bench_nvenc_1080p_and_reconfigure() -> Result<()> {
        let mut device = None;
        let mut context = None;
        unsafe {
            D3D11CreateDevice(
                None::<&IDXGIAdapter>,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;
        }
        let device = device.unwrap();
        let (width, height) = (1920u32, 1080u32);
        let mut enc = NvencEncoder::open(&device, width, height, 60)?;
        let header = enc.header();
        let mime = header.mime().expect("NVENC SPS/PPS mime missing");
        assert!(mime.contains("avc1.64"), "Expected High Profile, got {mime}");

        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
            ..Default::default()
        };
        let mut tex = None;
        unsafe { device.CreateTexture2D(&desc, None, Some(&mut tex))?; }
        let tex = tex.unwrap();

        let mut times_us = Vec::new();
        for i in 0..30u64 {
            let start = Instant::now();
            let frame = enc.encode_texture(&tex, i * 166_667, i == 0)?;
            let elapsed_us = start.elapsed().as_micros();
            assert!(!frame.bytes.is_empty());
            if i == 0 {
                let nalus = crate::fmp4::nalu_list(&frame.bytes);
                assert!(nalus.iter().any(|n| n.first().is_some_and(|b| b & 31 == 5)));
            }
            if i == 15 {
                enc.reconfigure_fps(30)?;
            }
            times_us.push((elapsed_us, frame.bytes.len(), frame.avg_qp));
        }
        let steady: Vec<u128> = times_us[1..].iter().map(|t| t.0).collect();
        let avg_us = steady.iter().sum::<u128>() / steady.len() as u128;
        println!(
            "NVENC 1080p High ULL: mime={mime}, IDR={}B ({}us), steady avg={}us ({:.2}ms), last avgQP={}",
            times_us[0].1, times_us[0].0, avg_us, avg_us as f64 / 1000.0, times_us.last().unwrap().2
        );
        Ok(())
    }
}
