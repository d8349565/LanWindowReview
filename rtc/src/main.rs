use anyhow::{Result, anyhow};
use bytes::Bytes;
use opus_rs::{Application, OpusEncoder};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use webrtc::api::APIBuilder;
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MIME_TYPE_H264, MIME_TYPE_OPUS, MediaEngine};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::ice::mdns::MulticastDnsMode;
use webrtc::ice::network_type::NetworkType;
use webrtc::ice::udp_mux::{UDPMux, UDPMuxDefault, UDPMuxParams};
use webrtc::ice::udp_network::UDPNetwork;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use webrtc::rtcp::receiver_report::ReceiverReport;
use webrtc::rtp_transceiver::rtp_codec::{
    RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType,
};
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;

const MAX_FRAME: usize = 32 * 1024 * 1024;
const OPUS_FRAME: usize = 960;
const CHANNELS: usize = 2;

fn emit(value: Value) {
    let Ok(data) = serde_json::to_vec(&value) else {
        return;
    };
    let mut stream = io::stdout().lock();
    let result = stream
        .write_all(&[1])
        .and_then(|_| stream.write_all(&(data.len() as u32).to_le_bytes()))
        .and_then(|_| stream.write_all(&data))
        .and_then(|_| stream.flush());
    if result.is_err() {
        std::process::exit(0)
    }
}

fn required<'a>(message: &'a Value, key: &str) -> Result<&'a str> {
    message[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow!("missing {key}"))
}

fn track(
    capability: RTCRtpCodecCapability,
    id: &str,
) -> (Arc<TrackLocalStaticSample>, mpsc::Sender<Arc<Sample>>) {
    let track = Arc::new(TrackLocalStaticSample::new(
        capability,
        id.into(),
        "window".into(),
    ));
    let (send, mut receive) = mpsc::channel::<Arc<Sample>>(2);
    let write = track.clone();
    tokio::spawn(async move {
        while let Some(sample) = receive.recv().await {
            let _ = write.write_sample(&sample).await;
        }
    });
    (track, send)
}

fn preferred_h264_fmtp(offer: &str) -> String {
    let mut h264_pts = Vec::new();
    for line in offer.lines() {
        if let Some(rest) = line.strip_prefix("a=rtpmap:") {
            let mut parts = rest.split_ascii_whitespace();
            if let (Some(pt), Some(codec)) = (parts.next(), parts.next()) {
                if codec.eq_ignore_ascii_case("H264/90000") {
                    h264_pts.push(pt);
                }
            }
        }
    }
    let mut best: Option<(u8, String)> = None;
    for line in offer.lines() {
        let Some(rest) = line.strip_prefix("a=fmtp:") else {
            continue;
        };
        let Some((pt, fmtp)) = rest.split_once(' ') else {
            continue;
        };
        if !h264_pts.contains(&pt) {
            continue;
        }
        let lower = fmtp.to_ascii_lowercase();
        if !lower.contains("packetization-mode=1") {
            continue;
        }
        let score = if lower.contains("profile-level-id=64") {
            3
        } else if lower.contains("profile-level-id=4d") {
            2
        } else if lower.contains("profile-level-id=42e0") {
            1
        } else {
            0
        };
        if best.as_ref().is_none_or(|(s, _)| score > *s) {
            best = Some((score, fmtp.trim().to_owned()));
        }
    }
    best.map(|(_, f)| f).unwrap_or_else(|| {
        "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f".into()
    })
}

struct Peer {
    connection: Arc<RTCPeerConnection>,
    video: mpsc::Sender<Arc<Sample>>,
    audio: mpsc::Sender<Arc<Sample>>,
    mux: Arc<UDPMuxDefault>,
    connected: Arc<AtomicBool>,
    needs_keyframe: Arc<AtomicBool>,
    audio_enabled: bool,
}

#[derive(Default)]
struct JoiningPeer {
    candidates: Vec<RTCIceCandidateInit>,
    audio_enabled: bool,
    cancelled: bool,
}

impl Peer {
    async fn connect(message: &Value) -> Result<Self> {
        let id = required(message, "peerId")?.to_owned();
        let offer = required(message, "sdp")?;
        if !offer.lines().any(|line| {
            line.strip_prefix("a=rtpmap:")
                .and_then(|mapping| mapping.split_ascii_whitespace().nth(1))
                .is_some_and(|codec| codec.eq_ignore_ascii_case("H264/90000"))
        }) {
            return Err(anyhow!("浏览器未提供 WebRTC H.264 接收能力"));
        }
        let address: Ipv4Addr = required(message, "address")?.parse()?;
        if !(address.is_private() || address.is_link_local() || address.is_loopback()) {
            return Err(anyhow!("LAN interface required"));
        }
        let socket = UdpSocket::bind((address, 0)).await?;
        let mux = UDPMuxDefault::new(UDPMuxParams::new(socket));
        let mut settings = SettingEngine::default();
        settings.set_network_types(vec![NetworkType::Udp4]);
        settings.set_include_loopback_candidate(address.is_loopback());
        settings.set_ice_multicast_dns_mode(MulticastDnsMode::Disabled);
        settings.set_ip_filter(Box::new(move |ip| ip == IpAddr::V4(address)));
        settings.set_udp_network(UDPNetwork::Muxed(mux.clone()));
        settings.set_lite(true);
        let h264_fmtp = preferred_h264_fmtp(offer);
        let mut media = MediaEngine::default();
        media.register_default_codecs()?;
        let _ = media.register_codec(
            RTCRtpCodecParameters {
                capability: RTCRtpCodecCapability {
                    mime_type: MIME_TYPE_H264.into(),
                    clock_rate: 90000,
                    sdp_fmtp_line: h264_fmtp.clone(),
                    ..Default::default()
                },
                payload_type: 125,
                ..Default::default()
            },
            RTPCodecType::Video,
        );
        let registry = register_default_interceptors(Registry::new(), &mut media)?;
        let api = APIBuilder::new()
            .with_media_engine(media)
            .with_interceptor_registry(registry)
            .with_setting_engine(settings)
            .build();
        let connection = Arc::new(api.new_peer_connection(RTCConfiguration::default()).await?);
        let connected = Arc::new(AtomicBool::new(false));
        let needs_keyframe = Arc::new(AtomicBool::new(true));

        let state_id = id.clone();
        let state_connected = connected.clone();
        let state_keyframe = needs_keyframe.clone();
        connection.on_peer_connection_state_change(Box::new(move |state| {
            state_connected.store(state == RTCPeerConnectionState::Connected, Ordering::Release);
            if state == RTCPeerConnectionState::Connected {
                state_keyframe.store(true, Ordering::Release);
                emit(json!({"type": "keyframe", "peerId": state_id}));
            } else if state == RTCPeerConnectionState::Failed {
                emit(json!({"type": "error", "peerId": state_id, "message": "局域网 WebRTC 连接中断，可使用兼容模式"}));
            }
            Box::pin(async {})
        }));

        let data_id = id.clone();
        connection.on_data_channel(Box::new(move |channel| {
            let peer_id = data_id.clone();
            Box::pin(async move {
                if channel.label() != "input" {
                    let _ = channel.close().await;
                    return;
                }
                channel.on_message(Box::new(move |message| {
                    if message.is_string && message.data.len() <= 32 * 1024 {
                        if let Ok(input) = serde_json::from_slice::<Value>(&message.data) {
                            if input["type"] == "input" {
                                emit(json!({"type": "input", "peerId": peer_id, "message": input}));
                            }
                        }
                    }
                    Box::pin(async {})
                }));
            })
        }));

        let (video_track, video) = track(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_H264.into(),
                clock_rate: 90000,
                sdp_fmtp_line: h264_fmtp,
                ..Default::default()
            },
            "video",
        );
        let (audio_track, audio) = track(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_OPUS.into(),
                clock_rate: 48000,
                channels: 2,
                sdp_fmtp_line: "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1".into(),
                ..Default::default()
            },
            "audio",
        );
        let video_sender = connection.add_track(video_track).await?;
        let audio_sender = connection.add_track(audio_track).await?;
        let key_id = id.clone();
        let request_keyframe = needs_keyframe.clone();
        tokio::spawn(async move {
            let mut last = None::<Instant>;
            while let Ok((packets, _)) = video_sender.read_rtcp().await {
                let loss = packets
                    .iter()
                    .filter_map(|packet| packet.as_any().downcast_ref::<ReceiverReport>())
                    .flat_map(|report| report.reports.iter())
                    .map(|report| report.fraction_lost)
                    .max();
                if let Some(loss) = loss {
                    emit(
                        json!({"type": "feedback", "peerId": key_id, "loss": f32::from(loss) / 256.0}),
                    );
                }
                let request = packets.iter().any(|pkt| {
                    pkt.as_any().is::<PictureLossIndication>()
                        || pkt.as_any().is::<FullIntraRequest>()
                });
                if request && last.is_none_or(|time| time.elapsed() > Duration::from_millis(750)) {
                    request_keyframe.store(true, Ordering::Release);
                    last = Some(Instant::now());
                    emit(json!({"type": "keyframe", "peerId": key_id}));
                }
            }
        });
        tokio::spawn(async move { while audio_sender.read_rtcp().await.is_ok() {} });

        let negotiate = async {
            connection
                .set_remote_description(RTCSessionDescription::offer(offer.to_owned())?)
                .await?;
            let answer = connection.create_answer(None).await?;
            let mut complete = connection.gathering_complete_promise().await;
            connection.set_local_description(answer).await?;
            tokio::time::timeout(Duration::from_secs(2), complete.recv()).await?;
            let answer = connection
                .local_description()
                .await
                .ok_or_else(|| anyhow!("no WebRTC answer"))?;
            if !answer.sdp.lines().any(|line| {
                line.starts_with("a=candidate:") && line.contains(&format!(" {address} "))
            }) {
                return Err(anyhow!(
                    "selected interface did not provide a WebRTC candidate"
                ));
            }
            emit(json!({"type": "answer", "peerId": id, "sdp": answer.sdp}));
            Ok::<_, anyhow::Error>(())
        }
        .await;
        if let Err(error) = negotiate {
            let _ = connection.close().await;
            let _ = mux.close().await;
            return Err(error);
        }
        Ok(Self {
            connection,
            video,
            audio,
            mux,
            connected,
            needs_keyframe,
            audio_enabled: false,
        })
    }

    async fn close(self) {
        let _ = self.connection.close().await;
        let _ = self.mux.close().await;
    }
}

fn read_frames(sender: mpsc::Sender<(u8, Bytes)>) {
    let mut input = io::stdin().lock();
    let mut header = [0u8; 5];
    while input.read_exact(&mut header).is_ok() {
        let size = u32::from_le_bytes(header[1..5].try_into().unwrap()) as usize;
        if size > MAX_FRAME || !matches!(header[0], 1 | 3 | 4 | 6) {
            return;
        }
        let mut payload = vec![0; size];
        if input.read_exact(&mut payload).is_err()
            || sender
                .blocking_send((header[0], Bytes::from(payload)))
                .is_err()
        {
            return;
        }
    }
}

fn frame_timestamp(data: &[u8]) -> Option<u64> {
    let bytes = data.get(..8)?;
    Some(u64::from_le_bytes(bytes.try_into().ok()?))
}

fn h264_keyframe(data: &[u8]) -> bool {
    data.windows(4)
        .any(|bytes| bytes[..3] == [0, 0, 1] && bytes[3] & 31 == 5)
}

struct Audio {
    encoder: OpusEncoder,
    pending: VecDeque<i16>,
    last_ts: Option<u64>,
}

impl Audio {
    fn new() -> Result<Self> {
        let mut encoder = OpusEncoder::new(48000, CHANNELS, Application::Audio)
            .map_err(|reason| anyhow!(reason))?;
        encoder.bitrate_bps = 128_000;
        encoder.complexity = 5;
        encoder.use_inband_fec = true;
        Ok(Self {
            encoder,
            pending: VecDeque::new(),
            last_ts: None,
        })
    }

    fn write(&mut self, data: &[u8], peers: &HashMap<String, Peer>) {
        let Some(timestamp) = frame_timestamp(data) else {
            return;
        };
        if self
            .last_ts
            .is_some_and(|old| timestamp.saturating_sub(old) > 2_000_000)
        {
            self.pending.clear();
        }
        self.last_ts = Some(timestamp);
        self.pending.extend(
            data[8..]
                .chunks_exact(2)
                .map(|bytes| i16::from_le_bytes([bytes[0], bytes[1]])),
        );
        let mut samples = [0i16; OPUS_FRAME * CHANNELS];
        let mut output = [0u8; 4000];
        while self.pending.len() >= samples.len() {
            for (sample, value) in samples
                .iter_mut()
                .zip(self.pending.drain(..OPUS_FRAME * CHANNELS))
            {
                *sample = value;
            }
            if let Ok(size) = self.encoder.encode_i16(&samples, OPUS_FRAME, &mut output) {
                let sample = Arc::new(Sample {
                    data: Bytes::copy_from_slice(&output[..size]),
                    duration: Duration::from_millis(20),
                    timestamp: SystemTime::now(),
                    ..Default::default()
                });
                for peer in peers.values() {
                    if peer.audio_enabled && peer.connected.load(Ordering::Acquire) {
                        let _ = peer.audio.try_send(sample.clone());
                    }
                }
            }
        }
    }
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("lan-window-rtc {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let (sender, mut receiver) = mpsc::channel(4);
    std::thread::spawn(move || read_frames(sender));
    let mut peers = HashMap::<String, Peer>::new();
    let mut joining = HashMap::<String, JoiningPeer>::new();
    let mut negotiations = JoinSet::<(String, Result<Peer>)>::new();
    let mut video_ts = None;
    let mut fallback_duration = Duration::from_secs_f64(1.0 / 60.0);
    let mut audio = None::<Audio>;
    loop {
        let incoming = tokio::select! {
            incoming = receiver.recv() => incoming,
            completed = negotiations.join_next(), if !negotiations.is_empty() => {
                if let Some(completed) = completed {
                    let (id, result) = completed?;
                    match (result, joining.remove(&id)) {
                        (Ok(mut peer), Some(waiting)) if !waiting.cancelled => {
                            peer.audio_enabled = waiting.audio_enabled;
                            for candidate in waiting.candidates {
                                let _ = peer.connection.add_ice_candidate(candidate).await;
                            }
                            peers.insert(id, peer);
                        }
                        (Ok(peer), _) => { tokio::spawn(peer.close()); }
                        (Err(error), Some(waiting)) if !waiting.cancelled => emit(
                            json!({"type": "error", "peerId": id, "message": error.to_string()}),
                        ),
                        _ => {}
                    }
                }
                continue;
            }
        };
        let Some((kind, payload)) = incoming else {
            break;
        };
        match kind {
            1 => {
                let Ok(message) = serde_json::from_slice::<Value>(&payload) else {
                    continue;
                };
                let command = message["type"].as_str().unwrap_or("");
                let id = message["peerId"].as_str().unwrap_or("");
                match command {
                    "offer"
                        if !peers.contains_key(id)
                            && !joining.contains_key(id)
                            && peers.len() + joining.len() < 8 =>
                    {
                        let id = id.to_owned();
                        joining.insert(id.clone(), JoiningPeer::default());
                        negotiations.spawn(async move { (id, Peer::connect(&message).await) });
                    }
                    "ice" => {
                        if let Ok(candidate) = serde_json::from_value::<RTCIceCandidateInit>(
                            message["candidate"].clone(),
                        ) {
                            if let Some(peer) = peers.get(id) {
                                let _ = peer.connection.add_ice_candidate(candidate).await;
                            } else if let Some(peer) = joining.get_mut(id) {
                                if !peer.cancelled && peer.candidates.len() < 40 {
                                    peer.candidates.push(candidate);
                                }
                            }
                        }
                    }
                    "audio" => {
                        if let Some(peer) = peers.get_mut(id) {
                            peer.audio_enabled = message["enabled"].as_bool().unwrap_or(false);
                        } else if let Some(peer) = joining.get_mut(id) {
                            peer.audio_enabled = message["enabled"].as_bool().unwrap_or(false);
                        }
                        if peers.values().all(|peer| !peer.audio_enabled) {
                            audio = None;
                        }
                    }
                    "reset" => {
                        video_ts = None;
                        if let Some(fps @ (15 | 30 | 60)) = message["fps"].as_u64() {
                            fallback_duration = Duration::from_secs_f64(1.0 / fps as f64);
                        }
                        for peer in peers.values() {
                            peer.needs_keyframe.store(true, Ordering::Release);
                        }
                    }
                    "close" => {
                        if let Some(peer) = peers.remove(id) {
                            tokio::spawn(peer.close());
                        } else if let Some(peer) = joining.get_mut(id) {
                            peer.cancelled = true;
                            peer.candidates.clear();
                        }
                        if peers.values().all(|peer| !peer.audio_enabled) {
                            audio = None;
                        }
                    }
                    "shutdown" => break,
                    _ => {}
                }
            }
            3 => {
                if peers
                    .values()
                    .any(|peer| peer.audio_enabled && peer.connected.load(Ordering::Acquire))
                {
                    if audio.is_none() {
                        audio = Some(Audio::new()?);
                    }
                    if let Some(encoder) = audio.as_mut() {
                        encoder.write(&payload, &peers);
                    }
                }
            }
            4 | 6 => {
                let Some(timestamp) = frame_timestamp(&payload) else {
                    continue;
                };
                // Clamp frame duration to avoid huge RTP clock jumps after static desktop pauses,
                // which otherwise inflate browser WebRTC jitter buffers.
                let duration = video_ts
                    .map(|last| timestamp.saturating_sub(last))
                    .filter(|elapsed| *elapsed >= 10_000 && *elapsed <= 500_000)
                    .map(|elapsed| Duration::from_nanos(elapsed * 100))
                    .unwrap_or(fallback_duration);
                video_ts = Some(timestamp);
                let (data, keyframe) = if kind == 6 {
                    if payload.len() <= 17 {
                        continue;
                    }
                    let kf = (payload[16] & 1) != 0;
                    (payload.slice(17..), kf)
                } else {
                    let data = payload.slice(8..);
                    let kf = h264_keyframe(&data);
                    (data, kf)
                };
                let sample = Arc::new(Sample {
                    data,
                    duration,
                    timestamp: SystemTime::now(),
                    ..Default::default()
                });
                for (id, peer) in &peers {
                    if !peer.connected.load(Ordering::Acquire)
                        || (peer.needs_keyframe.load(Ordering::Acquire) && !keyframe)
                    {
                        continue;
                    }
                    if peer.video.try_send(sample.clone()).is_ok() {
                        if keyframe {
                            peer.needs_keyframe.store(false, Ordering::Release);
                        }
                    } else if !peer.needs_keyframe.swap(true, Ordering::AcqRel) {
                        emit(json!({"type": "keyframe", "peerId": id}));
                    }
                }
            }
            _ => {}
        }
    }
    negotiations.abort_all();
    for (_, peer) in peers {
        peer.close().await;
    }
    Ok(())
}
