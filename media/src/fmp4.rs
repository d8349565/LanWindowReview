const CLOCK: u64 = 90_000;
const TRACK: u32 = 1;

#[derive(Default, PartialEq, Eq)]
pub struct ParameterSets {
    pub sps: Vec<u8>,
    pub pps: Vec<u8>,
}

impl ParameterSets {
    pub fn update(&mut self, nalus: &[&[u8]]) {
        for nalu in nalus {
            match nalu.first().map(|value| value & 31) {
                Some(7) if nalu.len() >= 4 && nalu.len() <= u16::MAX as usize => {
                    self.sps.clear();
                    self.sps.extend_from_slice(nalu);
                }
                Some(8) if nalu.len() <= u16::MAX as usize => {
                    self.pps.clear();
                    self.pps.extend_from_slice(nalu);
                }
                _ => {}
            }
        }
    }

    pub fn mime(&self) -> Option<String> {
        let profile = self.sps.get(1..4)?;
        if self.pps.is_empty() {
            return None;
        }
        Some(format!(
            "video/mp4; codecs=\"avc1.{:02x}{:02x}{:02x}\"",
            profile[0], profile[1], profile[2]
        ))
    }
}

pub fn nalu_list(bytes: &[u8]) -> Vec<&[u8]> {
    if let Some((first, prefix)) = start_code(bytes) {
        if first <= 1 {
            let mut nalus = Vec::new();
            let mut data = &bytes[first + prefix..];
            while let Some((end, prefix)) = start_code(data) {
                if end > 0 {
                    nalus.push(&data[..end]);
                }
                data = &data[end + prefix..];
            }
            if !data.is_empty() {
                nalus.push(data);
            }
            return nalus;
        }
    }
    let mut nalus = Vec::new();
    let mut rest = bytes;
    while let Some(length) = rest.first_chunk::<4>() {
        let length = u32::from_be_bytes(*length) as usize;
        let Some(nalu) = rest.get(4..4 + length).filter(|nalu| !nalu.is_empty()) else {
            break;
        };
        nalus.push(nalu);
        rest = &rest[4 + length..];
    }
    if rest.is_empty() || bytes.is_empty() {
        return nalus;
    }
    vec![bytes]
}

fn start_code(bytes: &[u8]) -> Option<(usize, usize)> {
    let start = bytes.windows(3).position(|window| window == [0, 0, 1])?;
    Some(if start > 0 && bytes[start - 1] == 0 {
        (start - 1, 4)
    } else {
        (start, 3)
    })
}

pub fn read_header(bytes: &[u8]) -> ParameterSets {
    let mut params = ParameterSets::default();
    if bytes.first() == Some(&1) && bytes.len() >= 7 {
        let mut rest = &bytes[6..];
        if let Some(after_sequence) = read_config_nalus(&mut params, rest, bytes[5] & 31) {
            rest = after_sequence;
            if let Some((&count, data)) = rest.split_first() {
                let _ = read_config_nalus(&mut params, data, count);
            }
        }
    } else {
        params.update(&nalu_list(bytes));
    }
    params
}

fn read_config_nalus<'a>(
    params: &mut ParameterSets,
    mut bytes: &'a [u8],
    count: u8,
) -> Option<&'a [u8]> {
    for _ in 0..count {
        let length = usize::from(u16::from_be_bytes(*bytes.first_chunk::<2>()?));
        let nalu = bytes.get(2..2 + length)?;
        params.update(&[nalu]);
        bytes = &bytes[2 + length..];
    }
    Some(bytes)
}

pub const RAW_FLAG_KEYFRAME: u8 = 1 << 0;
pub const RAW_FLAG_STATIC_REFINE: u8 = 1 << 1;
pub const RAW_FLAG_FULL_RANGE: u8 = 1 << 2;
pub const RAW_FLAG_NVENC: u8 = 1 << 3;

pub fn raw_h264(
    timestamp: u64,
    encode_us: u32,
    width: u32,
    height: u32,
    flags: u8,
    nalus: &[&[u8]],
    parameters: &ParameterSets,
    keyframe: bool,
) -> Vec<u8> {
    let length = nalus.iter().map(|nalu| nalu.len() + 4).sum::<usize>();
    let mut payload = Vec::with_capacity(24 + length + parameters.sps.len() + parameters.pps.len());
    payload.extend_from_slice(&timestamp.to_le_bytes());
    payload.extend_from_slice(&encode_us.to_le_bytes());
    payload.extend_from_slice(&(width.min(u32::from(u16::MAX)) as u16).to_le_bytes());
    payload.extend_from_slice(&(height.min(u32::from(u16::MAX)) as u16).to_le_bytes());
    payload.push(flags);
    if keyframe {
        for nalu in [&parameters.sps, &parameters.pps] {
            if !nalu.is_empty() {
                payload.extend_from_slice(&[0, 0, 0, 1]);
                payload.extend_from_slice(nalu);
            }
        }
    }
    for nalu in media_nalus(nalus) {
        payload.extend_from_slice(&[0, 0, 0, 1]);
        payload.extend_from_slice(nalu);
    }
    payload
}

#[cfg(test)]
pub fn annex_b(
    timestamp: u64,
    nalus: &[&[u8]],
    parameters: &ParameterSets,
    keyframe: bool,
) -> Vec<u8> {
    let length = nalus.iter().map(|nalu| nalu.len() + 4).sum::<usize>();
    let mut payload = Vec::with_capacity(16 + length + parameters.sps.len() + parameters.pps.len());
    payload.extend_from_slice(&timestamp.to_le_bytes());
    if keyframe {
        for nalu in [&parameters.sps, &parameters.pps] {
            if !nalu.is_empty() {
                payload.extend_from_slice(&[0, 0, 0, 1]);
                payload.extend_from_slice(nalu);
            }
        }
    }
    for nalu in media_nalus(nalus) {
        payload.extend_from_slice(&[0, 0, 0, 1]);
        payload.extend_from_slice(nalu);
    }
    payload
}

fn media_nalus<'a>(nalus: &'a [&[u8]]) -> impl Iterator<Item = &'a [u8]> {
    nalus.iter().copied().filter(|nalu| {
        nalu.first()
            .is_some_and(|first| !matches!(first & 31, 7..=9))
    })
}

pub fn initialization(width: u32, height: u32, params: &ParameterSets) -> Vec<u8> {
    let mut out = atom(b"ftyp", b"isom\0\0\x02\0isomiso6avc1mp41");
    let mut properties = Vec::new();
    properties.extend_from_slice(&[0; 6]);
    short(&mut properties, 1);
    properties.extend_from_slice(&[0; 16]);
    short(&mut properties, width as u16);
    short(&mut properties, height as u16);
    for value in [0x0048_0000, 0x0048_0000, 0] {
        word(&mut properties, value);
    }
    short(&mut properties, 1);
    properties.extend_from_slice(&[0; 32]);
    short(&mut properties, 24);
    short(&mut properties, u16::MAX);
    let mut config = vec![1, params.sps[1], params.sps[2], params.sps[3], 0xff, 0xe1];
    short(&mut config, params.sps.len() as u16);
    config.extend_from_slice(&params.sps);
    config.push(1);
    short(&mut config, params.pps.len() as u16);
    config.extend_from_slice(&params.pps);
    properties.extend(atom(b"avcC", &config));
    let mut samples = 1_u32.to_be_bytes().to_vec();
    samples.extend(atom(b"avc1", &properties));
    let table = join(
        b"stbl",
        &[
            full(b"stsd", 0, 0, &samples),
            full(b"stts", 0, 0, &[0; 4]),
            full(b"stsc", 0, 0, &[0; 4]),
            full(b"stsz", 0, 0, &[0; 8]),
            full(b"stco", 0, 0, &[0; 4]),
        ],
    );
    let mut reference = 1_u32.to_be_bytes().to_vec();
    reference.extend(full(b"url ", 0, 1, &[]));
    let information = join(
        b"minf",
        &[
            full(b"vmhd", 0, 1, &[0; 8]),
            join(b"dinf", &[full(b"dref", 0, 0, &reference)]),
            table,
        ],
    );
    let media = join(
        b"mdia",
        &[
            full(b"mdhd", 0, 0, &words(&[0, 0, CLOCK as u32, 0, 0x55c4_0000])),
            full(
                b"hdlr",
                0,
                0,
                b"\0\0\0\0vide\0\0\0\0\0\0\0\0\0\0\0\0Window\0",
            ),
            information,
        ],
    );
    let mut track = words(&[0, 0, TRACK, 0, 0, 0, 0, 0, 0]);
    track.extend(matrix());
    track.extend(words(&[width << 16, height << 16]));
    let mut movie = words(&[0, 0, 1_000, 0, 0x1_0000, 0x0100_0000, 0, 0]);
    movie.extend(matrix());
    movie.extend(words(&[0, 0, 0, 0, 0, 0, TRACK + 1]));
    out.extend(join(
        b"moov",
        &[
            full(b"mvhd", 0, 0, &movie),
            join(b"trak", &[full(b"tkhd", 0, 7, &track), media]),
            join(
                b"mvex",
                &[full(b"trex", 0, 0, &words(&[TRACK, 1, 0, 0, 0]))],
            ),
        ],
    ));
    out
}

pub fn fragment(sequence: u32, ticks: u64, fps: u32, nalus: &[&[u8]], keyframe: bool) -> Vec<u8> {
    let data_size = media_nalus(nalus).map(|nalu| nalu.len() + 4).sum::<usize>() as u32;
    let flags = if keyframe { 0x0200_0000 } else { 0x0101_0000 };
    let timestamp = ticks.saturating_mul(CLOCK) / 10_000_000;
    let mut data = join(
        b"moof",
        &[
            full(b"mfhd", 0, 0, &sequence.to_be_bytes()),
            join(
                b"traf",
                &[
                    full(b"tfhd", 0, 0x020000, &TRACK.to_be_bytes()),
                    full(b"tfdt", 1, 0, &timestamp.to_be_bytes()),
                    full(
                        b"trun",
                        0,
                        0x0701,
                        &words(&[1, 0, CLOCK as u32 / fps, data_size, flags]),
                    ),
                ],
            ),
        ],
    );
    // trun is the final box in moof, and the data-offset field precedes its last three u32 fields.
    let offset = data.len() - 16;
    let sample_offset = data.len() as u32 + 8;
    data[offset..offset + 4].copy_from_slice(&sample_offset.to_be_bytes());
    word(&mut data, data_size + 8);
    data.extend_from_slice(b"mdat");
    for nalu in media_nalus(nalus) {
        word(&mut data, nalu.len() as u32);
        data.extend_from_slice(nalu);
    }
    data
}

fn matrix() -> Vec<u8> {
    words(&[0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x4000_0000])
}

fn join(name: &[u8; 4], parts: &[Vec<u8>]) -> Vec<u8> {
    atom(name, &parts.concat())
}

fn full(name: &[u8; 4], version: u8, flags: u32, payload: &[u8]) -> Vec<u8> {
    let mut wrapped = words(&[(u32::from(version) << 24) | flags]);
    wrapped.extend_from_slice(payload);
    atom(name, &wrapped)
}

fn atom(name: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut data = Vec::with_capacity(payload.len() + 8);
    word(&mut data, payload.len() as u32 + 8);
    data.extend_from_slice(name);
    data.extend_from_slice(payload);
    data
}

fn words(values: &[u32]) -> Vec<u8> {
    values
        .iter()
        .flat_map(|value| value.to_be_bytes())
        .collect()
}

fn word(data: &mut Vec<u8>, value: u32) {
    data.extend_from_slice(&value.to_be_bytes());
}
fn short(data: &mut Vec<u8>, value: u16) {
    data.extend_from_slice(&value.to_be_bytes());
}
