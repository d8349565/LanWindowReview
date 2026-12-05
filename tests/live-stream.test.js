import test from "node:test";
import assert from "node:assert/strict";
import {createLiveStream} from "../web/stream.js";

const h264 = {mime: 'video/mp4; codecs="avc1.42c015"', origin100ns: 478250000};
const offer = {type: "offer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n"};

function replace(t, key, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, {configurable: true, writable: true, value});
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original);
    else delete globalThis[key];
  });
}

function streamFor(t, play = () => Promise.resolve(), videoProperties = {}) {
  const video = Object.assign(new EventTarget(), {
    pause() {}, load() {}, removeAttribute() {}, requestVideoFrameCallback() {},
    play, paused: true, ...videoProperties,
  });
  const drawn = [];
  const swaps = [];
  const resets = [];
  function makeCanvas() {
    return {
      width: 1280, height: 720, hidden: true,
      getContext() {
        return {drawImage(picture) {
          if (picture.drawable === false) throw Error("Pixels are unavailable");
          drawn.push(picture);
        }};
      },
      cloneNode() { return makeCanvas(); },
      replaceWith(next) { swaps.push(next); },
    };
  }
  const image = makeCanvas();
  const faults = [];
  const signals = [];
  const frames = [];
  const stream = createLiveStream(video, {
    image, signal(message) { signals.push(message); },
    onFrame(...frame) { frames.push(frame); },
    onReset(keptPicture) { resets.push(Boolean(keptPicture)); },
    onAudioReady() {}, onAudioInterrupted() {}, onChannelLost() {},
    onFault(message, detail) { faults.push({message, ...detail}); },
  });
  t.after(() => stream.stop());
  return {stream, faults, signals, frames, video, image, drawn, swaps, resets};
}

function peerFor(t, getOffer = async () => offer, videoReceiver) {
  let peer;
  replace(t, "RTCPeerConnection", class extends EventTarget {
    constructor() { super(); peer = this; }
    close() {}
    addTransceiver(kind) { return {receiver: kind === "video" ? videoReceiver : undefined}; }
    createDataChannel() { return new EventTarget(); }
    createOffer() { return getOffer(); }
    async setLocalDescription(value) { this.localDescription = value; }
  });
  replace(t, "MediaStream", class {
    tracks = [];
    addTrack(track) { this.tracks.push(track); }
    getVideoTracks() { return this.tracks; }
  });
  return {get current() { return peer; }};
}

test("an unsupported H.264 source exposes an independent image fallback", (t) => {
  replace(t, "MediaSource", class { static isTypeSupported(mime) { assert.equal(mime, h264.mime); return false; } });
  replace(t, "ManagedMediaSource", undefined);
  const {stream, faults} = streamFor(t);
  stream.startFmp4(h264);
  assert.equal(faults.length, 1);
  assert.equal(faults[0].mode, "fmp4");
  assert.equal(faults[0].unsupported, true);
  stream.startJpeg();
  assert.equal(faults.length, 1);
});

test("an unavailable legacy MSE probe does not prevent ManagedMediaSource", (t) => {
  replace(t, "MediaSource", class { static isTypeSupported() { throw Error("unavailable"); } });
  let opened;
  replace(t, "ManagedMediaSource", class extends EventTarget {
    static isTypeSupported(mime) { return mime === h264.mime; }
    constructor() { super(); opened = this; }
    addSourceBuffer(mime) { assert.equal(mime, h264.mime); return new EventTarget(); }
  });
  t.mock.method(URL, "createObjectURL", () => "blob:preview");
  const {stream, faults, video} = streamFor(t);
  stream.startFmp4(h264);
  opened.dispatchEvent(new Event("sourceopen"));
  assert.equal(video.disableRemotePlayback, true);
  assert.equal(video.src, "blob:preview");
  assert.deepEqual(faults, []);
});

test("WebRTC offers independently of MSE and reports a real first-frame timeout", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const mseProbe = t.mock.fn(() => false);
  replace(t, "MediaSource", class { static isTypeSupported = mseProbe; });
  const receiver = {jitterBufferTarget: null};
  peerFor(t, undefined, receiver);
  const {stream, faults, signals} = streamFor(t);
  await stream.startPeer();
  assert.equal(receiver.jitterBufferTarget, 0);
  assert.equal(mseProbe.mock.callCount(), 0);
  assert.deepEqual(signals, [offer]);
  t.mock.timers.tick(7500);
  assert.equal(faults.length, 1);
  assert.equal(faults[0].mode, "webrtc");
  assert.match(faults[0].message, /未收到画面/);
});

test("an ICE failure triggers fallback even without an aggregate connection-state event", async (t) => {
  const peer = peerFor(t);
  const {stream, faults} = streamFor(t);
  await stream.startPeer(5);
  peer.current.iceConnectionState = "failed";
  peer.current.dispatchEvent(new Event("iceconnectionstatechange"));
  assert.equal(faults.length, 1);
  assert.equal(faults[0].generation, 5);
  assert.equal(faults[0].mode, "webrtc");
});

test("playback refusal starts fallback and an old handshake cannot fail a fresh image mode", async (t) => {
  const current = peerFor(t);
  const refused = () => Promise.reject(new DOMException("Autoplay unavailable", "NotAllowedError"));
  const {stream, faults} = streamFor(t, refused);
  await stream.startPeer();
  current.current.dispatchEvent(Object.assign(new Event("track"), {track: Object.assign(new EventTarget(), {kind: "video"})}));
  await new Promise(setImmediate);
  assert.equal(faults.length, 1);
  assert.equal(faults[0].mode, "webrtc");
  assert.equal(faults[0].unsupported, true);

  let rejectOffer;
  peerFor(t, () => new Promise((_, reject) => { rejectOffer = reject; }));
  const pending = stream.startPeer();
  stream.startJpeg();
  rejectOffer(new Error("stale"));
  await pending;
  assert.equal(faults.length, 1);
});

test("video metadata without a decoded frame cannot suppress the first-frame timeout", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout", "setInterval"]});
  peerFor(t);
  const {stream, faults} = streamFor(t, undefined, {
    requestVideoFrameCallback: undefined,
    readyState: 1,
    videoWidth: 1280,
    videoHeight: 720,
    getVideoPlaybackQuality() { return {totalVideoFrames: 0}; },
  });
  await stream.startPeer();
  t.mock.timers.tick(1150);
  t.mock.timers.tick(6350);
  assert.equal(faults.length, 1);
  assert.match(faults[0].message, /未收到画面/);
});

test("switching same-size RTC sources discards the previous frame callback", async (t) => {
  const callbacks = [];
  const connection = peerFor(t);
  const {stream, frames, signals} = streamFor(t, undefined, {
    requestVideoFrameCallback(callback) { callbacks.push(callback); return callbacks.length; },
    readyState: 2,
    videoWidth: 1280,
    videoHeight: 720,
  });
  const attach = () => connection.current.dispatchEvent(Object.assign(new Event("track"), {
    track: Object.assign(new EventTarget(), {kind: "video"}),
  }));
  await stream.startPeer(31);
  attach();
  callbacks[0](10, {presentedFrames: 1});
  const stale = callbacks.at(-1);
  await stream.startPeer(32);
  stale(20, {presentedFrames: 2});
  callbacks.at(-1)(21, {presentedFrames: 2});
  assert.deepEqual(frames.map(frame => frame[4]), [31]);

  attach();
  callbacks.at(-1)(30, {presentedFrames: 1});
  assert.deepEqual(frames.map(frame => frame[4]), [31, 32]);
  assert.deepEqual(signals.map(message => message.generation), [31, 32]);
});

test("changes in intrinsic metadata cannot make an old decoded frame report the new window size", async (t) => {
  let callback;
  const connection = peerFor(t);
  const {stream, frames} = streamFor(t, undefined, {
    requestVideoFrameCallback(read) { callback = read; },
    readyState: 2,
    videoWidth: 720,
    videoHeight: 1280,
  });
  await stream.startPeer(42);
  connection.current.dispatchEvent(Object.assign(new Event("track"), {
    track: Object.assign(new EventTarget(), {kind: "video"}),
  }));
  callback(10, {presentedFrames: 1, width: 1280, height: 720});
  callback(20, {presentedFrames: 2, width: 720, height: 1280});
  assert.deepEqual(frames.map(frame => frame[3]), [{width: 1280, height: 720}, {width: 720, height: 1280}]);
});

function jpegPacket(generation, sourceWidth = 1280, captureEpochMs = 0) {
  const bytes = new Uint8Array(35);
  bytes[0] = 5;
  const header = new DataView(bytes.buffer);
  header.setUint32(1, generation, true);
  header.setFloat64(5, captureEpochMs, true);
  header.setBigUint64(13, 1234n, true);
  header.setUint32(21, sourceWidth, true);
  header.setUint32(25, 720, true);
  bytes.set([0xff, 0xd8, 0, 0, 0xff, 0xd9], 29);
  return bytes.buffer;
}

test("a window switch rejects the previous tagged JPEG and an already queued image decode", (t) => {
  const pending = [];
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    constructor() { pending.push(this); }
    removeAttribute() {}
  });
  const {stream, frames, drawn} = streamFor(t);
  stream.startJpeg(7);
  stream.packet(jpegPacket(7), 5);
  assert.equal(pending.length, 1);
  const stale = pending[0].onload;

  stream.startJpeg(8);
  stale();
  stream.packet(jpegPacket(7), 5);
  assert.deepEqual(frames, []);
  assert.equal(pending.length, 1);

  stream.packet(jpegPacket(8), 5);
  pending[1].onload();
  assert.equal(drawn[0], pending[1]);
  assert.deepEqual(frames.map(frame => frame[4]), [8]);
});

test("discarding the picture on a blocked window cancels an in-flight initial JPEG", (t) => {
  const decoders = [];
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    constructor() { decoders.push(this); }
    removeAttribute() {}
  });
  const {stream, frames, drawn, image} = streamFor(t);
  stream.startJpeg(12);
  stream.packet(jpegPacket(12), 5);
  const stale = decoders[0].onload;
  stream.discardPicture();
  stale();
  assert.deepEqual(frames, []);
  assert.deepEqual(drawn, []);
  assert.equal(image.hidden, true);
  stream.packet(jpegPacket(12), 5);
  decoders[1].onload();
  assert.equal(frames.length, 1);
});

test("JPEG keeps one latest waiting frame and draws it without replacing the same-size canvas", async (t) => {
  const pending = [];
  function decode() { return new Promise(resolve => pending.push({resolve, element: this})); }
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    decode = decode;
    removeAttribute() {}
    replaceWith() {}
  });
  const {stream, drawn, swaps, frames} = streamFor(t);
  stream.startJpeg(1);
  stream.packet(jpegPacket(1, 1920), 5);
  stream.packet(jpegPacket(1, 1930), 5);
  stream.packet(jpegPacket(1, 1940), 5);
  assert.equal(pending.length, 1);
  pending[0].resolve();
  await Promise.resolve();
  assert.equal(drawn[0], pending[0].element);
  assert.equal(pending.length, 2);
  pending[1].resolve();
  await Promise.resolve();
  assert.deepEqual(frames.map(frame => frame[3].width), [1920, 1940]);
  assert.deepEqual(swaps, []);
});

test("JPEG load can present an image when the browser leaves its decode promise pending", (t) => {
  let picture;
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    constructor() { picture = this; }
    decode() { return new Promise(() => {}); }
    removeAttribute() {}
  });
  const {stream, frames, drawn} = streamFor(t);
  stream.startJpeg(21);
  stream.packet(jpegPacket(21), 5);
  picture.onload?.();
  assert.equal(frames.length, 1);
  assert.equal(drawn[0], picture);
});

test("JPEG load alone cannot remove the last drawable pixels", async (t) => {
  const decoders = [];
  const callbacks = [];
  function decode() { return new Promise(resolve => callbacks.push(resolve)); }
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    drawable = true;
    decode = decode;
    constructor() { decoders.push(this); }
    removeAttribute() {}
    replaceWith() {}
  });
  const {stream, image, frames, drawn, swaps} = streamFor(t);
  stream.startJpeg(41);
  stream.packet(jpegPacket(41, 1920), 5);
  callbacks[0]();
  await Promise.resolve();
  decoders[0].drawable = false;
  stream.packet(jpegPacket(41, 1940), 5);
  const next = decoders.at(-1);
  next.onload?.();
  assert.deepEqual(frames.map(frame => frame[3].width), [1920], "keep the previous picture before a real draw");
  assert.equal(drawn.length, 1);
  assert.equal(image.hidden, false);
  next.drawable = true;
  callbacks[1]();
  await Promise.resolve();
  assert.deepEqual(frames.map(frame => frame[3].width), [1920, 1940]);
  assert.equal(drawn.length, 2);
  assert.deepEqual(swaps, []);
});

test("same-window preview to JPEG handoff retains the last visible picture", async (t) => {
  let previewImage;
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    constructor() { previewImage = this; }
    removeAttribute() {}
  });
  peerFor(t);
  const {stream, frames, image, resets} = streamFor(t);
  await stream.startPeer(43);
  stream.setPreview(true);
  stream.packet(jpegPacket(43), 5);
  previewImage.onload();
  assert.equal(frames[0][5].path, "preview");
  stream.stop(43);
  stream.startJpeg(43);
  assert.equal(image.hidden, false, "handoff must not show an empty background before the next picture");
  assert.deepEqual(resets, [false, true, true]);
  stream.startJpeg(44);
  assert.equal(image.hidden, true);
  assert.equal(image.width, 1);
  assert.equal(resets.at(-1), false);
});

test("a stuck JPEG decode after the first picture does not block the newest arriving packet", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const images = [];
  const decodes = [];
  function decode() { return new Promise(resolve => decodes.push(resolve)); }
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    decode = decode;
    constructor() { images.push(this); }
    removeAttribute() {}
    replaceWith() {}
  });
  const {stream, frames, faults} = streamFor(t);
  stream.startJpeg(22);
  stream.packet(jpegPacket(22, 1920), 5);
  decodes[0]();
  await Promise.resolve();
  stream.packet(jpegPacket(22, 1930), 5);
  stream.packet(jpegPacket(22, 1940), 5);
  stream.packet(jpegPacket(22, 1950), 5);
  t.mock.timers.tick(1800);
  assert.equal(images.length, 2, "replace the stuck image without waiting for it indefinitely");
  decodes[1]();
  await Promise.resolve();
  assert.deepEqual(frames.map(frame => frame[3].width), [1920]);
  decodes[2]();
  await Promise.resolve();
  assert.deepEqual(frames.map(frame => frame[3].width), [1920, 1950]);
  assert.deepEqual(faults, []);
});

test("repeated JPEG load failures can leave a previously working compatibility route", (t) => {
  const images = [];
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    constructor() { images.push(this); }
    removeAttribute() {}
    replaceWith() {}
  });
  const {stream, frames, faults} = streamFor(t);
  stream.startJpeg(23);
  stream.packet(jpegPacket(23), 5);
  images[0].onload();
  stream.packet(jpegPacket(23), 5);
  images[0].onerror();
  assert.equal(faults.length, 0);
  stream.packet(jpegPacket(23), 5);
  images[1].onerror();
  assert.equal(frames.length, 1);
  assert.equal(faults.length, 1);
  assert.equal(faults[0].mode, "jpeg");
});

test("only continued same-generation media delivery without a new picture triggers recovery and fall back", (t) => {
  let decoded;
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    constructor() { decoded = this; }
    removeAttribute() {}
  });
  const {stream, signals, faults} = streamFor(t);
  stream.startJpeg(24);
  stream.packet(jpegPacket(24), 5);
  decoded.onload();
  const report = (sequence, generation = 24, visible = true) => stream.observeDelivery({
    generation, videoPath: "jpeg", videoSequence: sequence,
  }, visible);
  report(1);
  report(1); // A static window always remains healthy.
  report(9, 23); // Old captures cannot prompt this route to restart.
  assert.deepEqual(signals, []);
  report(2, 24, false);
  report(3);
  assert.deepEqual(signals, []);
  report(4);
  assert.deepEqual(signals, [{type: "refresh-picture", generation: 24}]);
  report(4);
  assert.deepEqual(faults, []);
  report(5);
  assert.equal(faults.length, 1);
  assert.equal(faults[0].mode, "jpeg");
});

test("a startup preview does not pause the RTC renderer or overwrite its first composed frame", async (t) => {
  const decoded = [];
  let draw;
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    constructor() { decoded.push(this); }
    removeAttribute() {}
    replaceWith() {}
  });
  const peer = peerFor(t);
  const {stream, frames, image, video} = streamFor(t, undefined, {
    requestVideoFrameCallback(callback) { draw = callback; },
    readyState: 2,
    videoWidth: 1280,
    videoHeight: 720,
  });
  await stream.startPeer(10);
  stream.setPreview(true);
  stream.packet(jpegPacket(9), 5);
  assert.equal(decoded.length, 0);
  stream.packet(jpegPacket(10, 1920, 1780000112345), 5);
  decoded[0].onload();
  assert.equal(frames[0][5].path, "preview");
  assert.equal(frames[0][5].captureEpochMs, 1780000112345);
  assert.equal(video.hidden, false);
  stream.packet(jpegPacket(10), 5);
  const lateDecode = decoded[0].onload;

  peer.current.dispatchEvent(Object.assign(new Event("track"), {
    track: Object.assign(new EventTarget(), {kind: "video"}),
  }));
  draw(55, {presentedFrames: 1, width: 1280, height: 720, presentationTime: 53, receiveTime: 39});
  assert.equal(image.hidden, true);
  assert.deepEqual(frames[1][5], {path: "webrtc", first: true, presentedAt: 53, receivedAt: 39, captureEpochMs: undefined});
  lateDecode();
  stream.setPreview(true);
  stream.packet(jpegPacket(10), 5);
  assert.deepEqual(frames.map(frame => frame[5].path), ["preview", "webrtc"]);
});

test("a visible startup preview leaves the RTC no-frame fallback armed", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let decoded;
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    constructor() { decoded = this; }
    removeAttribute() {}
  });
  peerFor(t);
  const {stream, faults, frames} = streamFor(t);
  await stream.startPeer(2);
  stream.setPreview(true);
  stream.packet(jpegPacket(2), 5);
  decoded.onload();
  assert.equal(frames[0][5].path, "preview");
  t.mock.timers.tick(7500);
  assert.equal(faults[0].mode, "webrtc");
});

test("MSE only reports a decoded frame for the newly attached window source", (t) => {
  const sources = [];
  const callbacks = [];
  let objectId = 0;
  t.mock.method(URL, "createObjectURL", () => "blob:window-" + ++objectId);
  replace(t, "MediaSource", class extends EventTarget {
    readyState = "open";
    constructor() { super(); sources.push(this); }
    static isTypeSupported() { return true; }
    addSourceBuffer() {
      return Object.assign(new EventTarget(), {buffered: {length: 0}});
    }
  });
  const {stream, frames, video} = streamFor(t, undefined, {
    requestVideoFrameCallback(callback) { callbacks.push(callback); return callbacks.length; },
    readyState: 2,
    videoWidth: 1280,
    videoHeight: 720,
  });
  stream.startFmp4(h264, 63);
  sources[0].dispatchEvent(new Event("sourceopen"));
  video.currentSrc = "blob:window-1";
  callbacks[0](10, {presentedFrames: 1});
  const late = callbacks.at(-1);

  stream.startFmp4(h264, 64);
  sources[1].dispatchEvent(new Event("sourceopen"));
  late(20, {presentedFrames: 2});
  video.dispatchEvent(new Event("loadeddata"));
  assert.deepEqual(frames.map(frame => frame[4]), [63]);

  video.currentSrc = "blob:window-2";
  callbacks.at(-1)(30, {presentedFrames: 1});
  assert.deepEqual(frames.map(frame => frame[4]), [63, 64]);
});

test("a TCP video probe keeps drawing JPEG until the first real fMP4 frame", (t) => {
  let imageDecoder;
  let media;
  let drawVideo;
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    constructor() { imageDecoder = this; }
    removeAttribute() {}
  });
  replace(t, "MediaSource", class extends EventTarget {
    static isTypeSupported() { return true; }
    readyState = "open";
    constructor() { super(); media = this; }
    addSourceBuffer() { return Object.assign(new EventTarget(), {buffered: {length: 0}}); }
  });
  const createUrl = URL.createObjectURL;
  t.mock.method(URL, "createObjectURL", source => source instanceof Blob ? createUrl(source) : "blob:tcp-probe");
  const {stream, frames, image, resets, drawn, video} = streamFor(t, undefined, {
    requestVideoFrameCallback(callback) { drawVideo = callback; },
    readyState: 2,
    videoWidth: 1280,
    videoHeight: 720,
  });
  stream.startJpeg(71);
  stream.packet(jpegPacket(71), 5);
  imageDecoder.onload();
  stream.startFmp4(undefined, 71, true);
  stream.startFmp4(h264, 71);
  media.dispatchEvent(new Event("sourceopen"));
  stream.packet(jpegPacket(71, 1281), 5);
  imageDecoder.onload();
  assert.equal(drawn.length, 2);
  assert.deepEqual(resets, [false]);
  assert.equal(image.hidden, false);
  assert.equal(frames.at(-1)[5].path, "preview");
  video.currentSrc = "blob:tcp-probe";
  drawVideo(100, {presentedFrames: 1, width: 1280, height: 720});
  assert.equal(frames.at(-1)[5].path, "fmp4");
  assert.equal(frames.at(-1)[5].first, true);
  assert.equal(image.hidden, true);
});

test("an unsupported TCP video probe can return to JPEG without clearing its renderer", (t) => {
  let decoder;
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    constructor() { decoder = this; }
    removeAttribute() {}
  });
  replace(t, "MediaSource", class { static isTypeSupported() { return false; } });
  replace(t, "ManagedMediaSource", undefined);
  const {stream, frames, faults, image, resets, drawn} = streamFor(t);
  stream.startJpeg(72);
  stream.packet(jpegPacket(72), 5);
  decoder.onload();
  stream.startFmp4(undefined, 72, true);
  stream.startFmp4(h264, 72);
  assert.equal(faults.at(-1).mode, "fmp4");
  assert.equal(image.hidden, false);
  stream.packet(jpegPacket(72, 1281), 5);
  decoder.onload();
  assert.equal(frames.at(-1)[5].path, "preview");
  stream.startJpeg(72);
  stream.packet(jpegPacket(72, 1282), 5);
  decoder.onload();
  assert.equal(frames.at(-1)[5].path, "jpeg");
  assert.equal(drawn.length, 3);
  assert.deepEqual(resets, [false]);
  assert.equal(image.hidden, false);
});

test("repeated MSE initialization does not extend the TCP preview deadline", (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let now = 100;
  let decoder;
  let media;
  t.mock.method(performance, "now", () => now);
  replace(t, "Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    constructor() { decoder = this; }
    removeAttribute() {}
  });
  replace(t, "MediaSource", class extends EventTarget {
    static isTypeSupported() { return true; }
    readyState = "open";
    constructor() { super(); media = this; }
    addSourceBuffer() { return Object.assign(new EventTarget(), {buffered: {length: 0}}); }
  });
  const createUrl = URL.createObjectURL;
  t.mock.method(URL, "createObjectURL", source => source instanceof Blob ? createUrl(source) : "blob:tcp-reinit");
  const {stream, image, faults} = streamFor(t);
  stream.startFmp4(undefined, 73, true);
  stream.packet(jpegPacket(73), 5);
  decoder.onload();
  stream.startFmp4(h264, 73);
  media.dispatchEvent(new Event("sourceopen"));
  now += 4000;
  t.mock.timers.tick(4000);
  stream.startFmp4(h264, 73);
  media.dispatchEvent(new Event("sourceopen"));
  t.mock.timers.tick(2499);
  assert.deepEqual(faults, []);
  t.mock.timers.tick(1);
  assert.equal(faults.length, 1);
  assert.equal(faults[0].mode, "fmp4");
  assert.equal(image.hidden, false);
});

test("MSE catches up to the newest buffered frame and leaves an active seek alone", (t) => {
  let media;
  let buffer;
  t.mock.method(URL, "createObjectURL", () => "blob:latest");
  replace(t, "MediaSource", class extends EventTarget {
    readyState = "open";
    constructor() { super(); media = this; }
    static isTypeSupported() { return true; }
    addSourceBuffer() {
      buffer = Object.assign(new EventTarget(), {buffered: {length: 1, start: () => 0, end: () => 1.2}});
      return buffer;
    }
  });
  const {stream, video} = streamFor(t, undefined, {currentTime: 1, seeking: false});
  stream.startFmp4(h264);
  media.dispatchEvent(new Event("sourceopen"));
  assert.ok(1.2 - video.currentTime < 0.05, "200 ms of old video should not remain queued");

  video.seeking = true;
  buffer.buffered.end = () => 1.5;
  const seekingTo = video.currentTime;
  buffer.dispatchEvent(new Event("updateend"));
  assert.equal(video.currentTime, seekingTo);
  video.seeking = false;
  buffer.dispatchEvent(new Event("updateend"));
  assert.ok(1.5 - video.currentTime < 0.05);
});

function rawH264Packet(generation, {keyframe = true, captureEpochMs = 1780000112345, encodeUs = 1650, width = 1920, height = 1080, flags = 0} = {}) {
  const sps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x2a, 0xac, 0xd9]);
  const pps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x68, 0xee, 0x3c, 0x80]);
  const slice = new Uint8Array([0x00, 0x00, 0x00, 0x01, keyframe ? 0x65 : 0x41, 0x88, 0x84, 0x21]);
  const bodyLen = (keyframe ? sps.length + pps.length : 0) + slice.length;
  const bytes = new Uint8Array(5 + 17 + bodyLen);
  bytes[0] = 6;
  const view = new DataView(bytes.buffer);
  view.setUint32(1, generation, true);
  view.setFloat64(5, captureEpochMs, true);
  view.setUint32(13, encodeUs, true);
  view.setUint16(17, width, true);
  view.setUint16(19, height, true);
  bytes[21] = (keyframe ? 1 : 0) | flags;
  let offset = 22;
  if (keyframe) {
    bytes.set(sps, offset);
    offset += sps.length;
    bytes.set(pps, offset);
    offset += pps.length;
  }
  bytes.set(slice, offset);
  return bytes.buffer;
}

test("WebCodecs configures High Profile avcC with optimizeForLatency, renders frames, and drops backlog", (t) => {
  const configured = [];
  const decoded = [];
  let closedFrames = 0;
  let activeDecoder;
  replace(t, "EncodedVideoChunk", class {
    constructor(init) { Object.assign(this, init); }
  });
  replace(t, "VideoDecoder", class {
    state = "unconfigured";
    decodeQueueSize = 0;
    constructor({output, error}) {
      this._output = output;
      this._error = error;
      activeDecoder = this;
    }
    configure(cfg) {
      configured.push(cfg);
      this.state = "configured";
    }
    decode(chunk) {
      decoded.push(chunk);
      this._output({
        timestamp: chunk.timestamp,
        displayWidth: 1920,
        displayHeight: 1080,
        close() { closedFrames++; },
      });
    }
    close() { this.state = "closed"; }
  });

  const {stream, frames, drawn, signals, faults, video} = streamFor(t);
  stream.startWebCodecs(9);
  assert.equal(video.hidden, true);
  // Delta before first IDR requests refresh and does not decode.
  stream.packet(rawH264Packet(9, {keyframe: false}), 5);
  assert.equal(decoded.length, 0);
  assert.equal(signals.at(-1).type, "refresh-picture");

  // IDR configures High Profile avc1.64002a with optimizeForLatency + avcC description.
  stream.packet(rawH264Packet(9, {keyframe: true, encodeUs: 1700, flags: 8}), 5);
  assert.equal(configured.length, 1);
  assert.equal(configured[0].codec, "avc1.64002a");
  assert.equal(configured[0].optimizeForLatency, true);
  assert.equal(configured[0].hardwareAcceleration, "prefer-hardware");
  assert.equal(configured[0].description[0], 1);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].type, "key");
  assert.equal(closedFrames, 1);
  assert.equal(drawn.length, 1);
  assert.equal(frames[0][5].path, "webcodecs");
  assert.equal(frames[0][5].encodeUs, 1700);
  assert.equal(frames[0][5].nvenc, true);
  assert.deepEqual(faults, []);

  // Backlog guard drops delta frames when decodeQueueSize > 1.
  activeDecoder.decodeQueueSize = 2;
  stream.packet(rawH264Packet(9, {keyframe: false}), 5);
  assert.equal(decoded.length, 1);
});

test("WebCodecs retries without hardware preference before falling back on decoder error", (t) => {
  const configs = [];
  let decoder;
  replace(t, "EncodedVideoChunk", class {
    constructor(init) { Object.assign(this, init); }
  });
  replace(t, "VideoDecoder", class {
    state = "unconfigured";
    decodeQueueSize = 0;
    constructor({error}) {
      this._error = error;
      decoder = this;
    }
    configure(cfg) {
      configs.push(cfg.hardwareAcceleration);
      this.state = "configured";
    }
    decode() { this._error(new Error("decode failed")); }
    close() { this.state = "closed"; }
  });

  const {stream, faults, signals} = streamFor(t);
  stream.startWebCodecs(15);
  stream.packet(rawH264Packet(15, {keyframe: true}), 5);
  assert.deepEqual(configs, ["prefer-hardware"]);
  assert.equal(faults.length, 0);
  assert.equal(signals.at(-1).type, "refresh-picture");

  stream.packet(rawH264Packet(15, {keyframe: true}), 5);
  assert.deepEqual(configs, ["prefer-hardware", "no-preference"]);
  assert.equal(faults.length, 1);
  assert.equal(faults[0].mode, "webcodecs");
  assert.equal(faults[0].unsupported, true);
});


