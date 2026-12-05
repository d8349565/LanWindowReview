const PCM_RATE = 48_000;
const MAX_VIDEO_QUEUE = 12 * 1024 * 1024;
const MSE_CATCHUP_SECONDS = .09;
const MSE_EDGE_SECONDS = .025;
const RTC_VIDEO_BUFFER_MS = 0;
const JPEG_HEADER = 16;
const JPEG_EPOCH_BYTES = 8;
const JPEG_DECODE_TIMEOUT_MS = 1500;
const FMP4_START_TIMEOUT_MS = 6500;
const WEBCODECS_START_TIMEOUT_MS = 4500;
const RAW_HEADER_BYTES = 17;
const FMP4_NO_PICTURE = "实时视频未收到画面，正在改用兼容方式。";
const WEBCODECS_NO_PICTURE = "极速原画未收到画面，正在切换兼容方式。";
const inputEncoder = new TextEncoder();

const GL_VERT_SRC = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  v_uv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

// Light edge-aware CAS-style sharpening preserves crisp desktop text on scaled mobile displays.
const GL_FRAG_SRC = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform vec2 u_texel;
uniform float u_sharpness;
in vec2 v_uv;
out vec4 outColor;
void main() {
  vec3 c = texture(u_tex, v_uv).rgb;
  if (u_sharpness <= 0.001) {
    outColor = vec4(c, 1.0);
    return;
  }
  vec3 n = texture(u_tex, v_uv + vec2(0.0, -u_texel.y)).rgb;
  vec3 s = texture(u_tex, v_uv + vec2(0.0,  u_texel.y)).rgb;
  vec3 w = texture(u_tex, v_uv + vec2(-u_texel.x, 0.0)).rgb;
  vec3 e = texture(u_tex, v_uv + vec2( u_texel.x, 0.0)).rgb;
  vec3 mn = min(c, min(min(n, s), min(w, e)));
  vec3 mx = max(c, max(max(n, s), max(w, e)));
  vec3 amp = clamp(min(mn, 1.0 - mx) / max(mx, vec3(0.0001)), 0.0, 1.0);
  vec3 weight = sqrt(amp) * (-u_sharpness * 0.18);
  vec3 sharp = (c + (n + s + w + e) * weight) / (1.0 + 4.0 * weight);
  outColor = vec4(clamp(sharp, 0.0, 1.0), 1.0);
}`;

function parseAnnexB(bytes) {
  let sps = null;
  let pps = null;
  let hasIdr = false;
  const mediaNalus = [];
  const len = bytes.length;
  let i = 0;
  while (i < len) {
    while (i + 2 < len && !(bytes[i] === 0 && bytes[i + 1] === 0 && (bytes[i + 2] === 1 || (i + 3 < len && bytes[i + 2] === 0 && bytes[i + 3] === 1)))) {
      i++;
    }
    if (i + 2 >= len) break;
    const start = bytes[i + 2] === 1 ? i + 3 : i + 4;
    let next = start;
    while (next + 2 < len && !(bytes[next] === 0 && bytes[next + 1] === 0 && (bytes[next + 2] === 1 || (next + 3 < len && bytes[next + 2] === 0 && bytes[next + 3] === 1)))) {
      next++;
    }
    const end = next + 2 < len ? next : len;
    if (end > start) {
      const nalu = bytes.subarray(start, end);
      const kind = nalu[0] & 31;
      if (kind === 7 && nalu.length >= 4) sps = nalu;
      else if (kind === 8) pps = nalu;
      else if (kind !== 9) {
        if (kind === 5) hasIdr = true;
        mediaNalus.push(nalu);
      }
    }
    i = end;
  }
  return {sps, pps, mediaNalus, hasIdr};
}

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function buildAvcConfig(sps, pps) {
  const hex = (v) => v.toString(16).padStart(2, "0");
  const codec = `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
  const avcC = new Uint8Array(11 + sps.length + pps.length);
  avcC[0] = 1;
  avcC[1] = sps[1];
  avcC[2] = sps[2];
  avcC[3] = sps[3];
  avcC[4] = 0xff;
  avcC[5] = 0xe1;
  avcC[6] = (sps.length >> 8) & 0xff;
  avcC[7] = sps.length & 0xff;
  avcC.set(sps, 8);
  const ppsPos = 8 + sps.length;
  avcC[ppsPos] = 1;
  avcC[ppsPos + 1] = (pps.length >> 8) & 0xff;
  avcC[ppsPos + 2] = pps.length & 0xff;
  avcC.set(pps, ppsPos + 3);
  return {codec, avcC};
}

function packAvcc(nalus) {
  let total = 0;
  for (const nalu of nalus) total += 4 + nalu.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const nalu of nalus) {
    view.setUint32(offset, nalu.length, false);
    out.set(nalu, offset + 4);
    offset += 4 + nalu.length;
  }
  return out;
}

function createGlRenderer(canvas) {
  try {
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      desynchronized: true,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    });
    if (!gl) return null;
    const compile = (type, src) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    };
    const vs = compile(gl.VERTEX_SHADER, GL_VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, GL_FRAG_SRC);
    if (!vs || !fs) return null;
    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return null;
    }
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const vao = gl.createVertexArray();
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, "u_tex"), 0);
    const uTexel = gl.getUniformLocation(program, "u_texel");
    const uSharpness = gl.getUniformLocation(program, "u_sharpness");
    let lost = false;
    canvas.addEventListener?.("webglcontextlost", (event) => {
      event.preventDefault();
      lost = true;
    }, {once: true});
    return {
      isLost: () => lost || gl.isContextLost?.() === true,
      draw(frame, width, height) {
        if (lost) return false;
        gl.viewport(0, 0, width, height);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        gl.useProgram(program);
        gl.uniform2f(uTexel, 1 / width, 1 / height);
        const cssWidth = canvas.clientWidth || width;
        const scaled = width > cssWidth * (globalThis.devicePixelRatio || 1) * 1.05;
        gl.uniform1f(uSharpness, scaled ? 0.85 : 0.25);
        gl.bindVertexArray(vao);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        return true;
      },
      destroy() {
        try {
          gl.deleteTexture(tex);
          gl.deleteVertexArray(vao);
          gl.deleteProgram(program);
        } catch {}
      },
    };
  } catch {
    return null;
  }
}

function qpc(samples, offset = 0) {
  return samples.getUint32(offset, true) + samples.getUint32(offset + 4, true) * 0x100000000;
}

function mediaSources(mime) {
  return [...new Set([globalThis.MediaSource, globalThis.ManagedMediaSource])].filter((candidate) => {
    try { return candidate?.isTypeSupported?.(mime) === true; }
    catch { return false; }
  });
}

function offersH264(sdp) {
  return (sdp ?? "").split(/^m=/m).some((section) => /^video [1-9]\d* /i.test(section)
    && /^a=rtpmap:\d+\s+H264\/90000(?:\s|$)/im.test(section));
}

function frameMeter() {
  return {last: 0, sampleTime: 0, sampleFrames: 0, rate: null, size: null};
}

export function createLiveStream(video, {image, signal, onFrame, onReset, onFault, onRecovering, onAudioReady, onAudioInterrupted, onChannelLost}) {
  let mode = "";
  let source = null;
  let sourceBuffer = null;
  let sourceUrl = "";
  let origin = null;
  let queue = [];
  let queuedBytes = 0;
  let peer = null;
  let channel = null;
  let remoteStream = null;
  let remoteAudio = null;
  let remoteCandidates = [];
  let peerTimer = 0;
  let firstFrameTimer = 0;
  let sourceOpenTimer = 0;
  let fmp4PreviewDeadline = 0;
  let generation = 0;
  let windowGeneration;
  let stopWatchingVideo = () => {};
  let playPending = false;
  let videoFault = false;
  let tryAnotherSource = null;
  let pendingJpeg = null;
  let decodingJpeg = null;
  let previewEnabled = false;
  let displayedCanvas = image;
  let canvasMode = "";
  let glRenderer = null;
  let spareDecoder = null;
  let retainedGeneration;
  let imageFrames = 0;
  let jpegFailures = 0;
  let imageClock = null;

  let wcDecoder = null;
  let wcFrames = 0;
  let wcNeedsKey = true;
  let wcSps = null;
  let wcPps = null;
  let wcTimestamp = 0;
  let wcPreferHardware = true;
  let wcMeta = new Map();
  let wcLastRefresh = -Infinity;

  let audio = null;
  let gain = null;
  let trackOutput = null;
  let audioRequested = false;
  let audible = false;
  let volume = 1;
  let audioReady = false;
  let audioEnd = 0;
  const pcmSources = new Set();

  let primaryFrames = frameMeter();
  let previewFrames = frameMeter();
  let delivery = null;

  function reportFrame(now, frames, width, height, sourceWidth = width, sourceHeight = height, metadata) {
    const provisional = metadata?.preview === true;
    const meter = provisional ? previewFrames : primaryFrames;
    if (!mode || (videoFault && !provisional) || !width || !height || !Number.isFinite(frames) || frames <= 0 || frames === meter.last) return;
    const first = !meter.last;
    const resized = meter.size?.width !== width || meter.size?.height !== height
      || meter.size?.sourceWidth !== sourceWidth || meter.size?.sourceHeight !== sourceHeight;
    meter.last = frames;
    if (resized) meter.size = {width, height, sourceWidth, sourceHeight};
    if (first && !provisional) {
      clearTimeout(firstFrameTimer);
      fmp4PreviewDeadline = 0;
      if (mode === "fmp4" && previewEnabled) stopPcm();
      if (mode !== "jpeg" && mode !== "webcodecs") clearJpeg();
    }
    if (!meter.sampleTime || frames < meter.sampleFrames) {
      meter.sampleTime = now;
      meter.sampleFrames = frames;
    }
    const measured = now - meter.sampleTime >= 1100;
    if (measured) {
      meter.rate = Math.round((frames - meter.sampleFrames) * 1000 / (now - meter.sampleTime));
      meter.sampleTime = now;
      meter.sampleFrames = frames;
    }
    if (first || resized || measured) {
      const presentedAt = Number.isFinite(metadata?.presentationTime) ? metadata.presentationTime : now;
      const timing = {
        path: provisional ? "preview" : mode, first, presentedAt,
        receivedAt: metadata?.receiveTime, captureEpochMs: metadata?.captureEpochMs,
      };
      if (metadata?.encodeUs !== undefined) timing.encodeUs = metadata.encodeUs;
      if (metadata?.nvenc !== undefined) timing.nvenc = metadata.nvenc;
      if (metadata?.staticRefine !== undefined) timing.staticRefine = metadata.staticRefine;
      onFrame(width, height, meter.rate, {width: sourceWidth, height: sourceHeight}, windowGeneration, timing);
    }
  }

  function attachedVideo() {
    if (mode === "webrtc") return remoteStream !== null && video.srcObject === remoteStream;
    return mode === "fmp4" && Boolean(sourceUrl && sourceBuffer) && video.currentSrc === sourceUrl;
  }

  function paintedVideoFrames() {
    const quality = video.getVideoPlaybackQuality?.();
    return quality ? quality.totalVideoFrames - (quality.droppedVideoFrames || 0) : video.webkitDecodedFrameCount;
  }

  function watchVideo(current) {
    let callback;
    let timer;
    const report = (now, frames, width = video.videoWidth, height = video.videoHeight, metadata) => {
      if (generation === current && attachedVideo() && video.readyState >= 2) {
        reportFrame(now, frames, width, height, width, height, metadata);
      }
    };
    const loaded = () => {
      report(performance.now(), paintedVideoFrames() ?? 1);
    };
    const error = () => {
      if (generation !== current || !video.error) return;
      if (tryAnotherSource) tryAnotherSource();
      else if (attachedVideo()) fail("浏览器无法解码实时窗口画面。", {unsupported: true});
    };

    if (typeof video.requestVideoFrameCallback === "function") {
      const readFrame = (now, metadata) => {
        if (generation !== current) return;
        report(now, metadata.presentedFrames, metadata.width, metadata.height, metadata);
        if (generation === current) callback = video.requestVideoFrameCallback(readFrame);
      };
      callback = video.requestVideoFrameCallback(readFrame);
    } else {
      timer = setInterval(loaded, 1150);
      video.addEventListener("loadeddata", loaded);
    }
    video.addEventListener("error", error);
    stopWatchingVideo = () => {
      if (callback !== undefined) video.cancelVideoFrameCallback?.(callback);
      clearInterval(timer);
      video.removeEventListener("loadeddata", loaded);
      video.removeEventListener("error", error);
    };
  }

  function stopPcm() {
    for (const node of pcmSources) node.stop();
    pcmSources.clear();
    audioEnd = 0;
  }

  function syncGain() {
    if (gain) gain.gain.value = audible && audioRequested ? volume : 0;
  }

  function resolveAudio() {
    if (audioReady || !audioRequested || audio?.state !== "running") return;
    audioReady = true;
    onAudioReady();
  }

  function connectTrack() {
    if (!audio || !remoteAudio || trackOutput) return;
    trackOutput = audio.createMediaStreamSource(new MediaStream([remoteAudio]));
    trackOutput.connect(gain);
    if (!remoteAudio.muted) resolveAudio();
  }

  function fail(message, {retry = false, unsupported = false} = {}) {
    if (videoFault || !mode) return;
    videoFault = true;
    clearTimeout(firstFrameTimer);
    clearTimeout(sourceOpenTimer);
    clearTimeout(peerTimer);
    onFault(message, {mode, retry, unsupported, fallback: mode === "webrtc", generation: windowGeneration});
  }

  function resetSource() {
    clearTimeout(sourceOpenTimer);
    tryAnotherSource = null;
    source = null;
    sourceBuffer = null;
    if (sourceUrl) {
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(sourceUrl);
      sourceUrl = "";
    }
  }

  function discardJpegQueue() {
    pendingJpeg = null;
    if (!decodingJpeg) return;
    const {picture, url, timer} = decodingJpeg;
    decodingJpeg = null;
    clearTimeout(timer);
    picture.onload = picture.onerror = null;
    picture.removeAttribute("src");
    URL.revokeObjectURL(url);
  }

  function closeWebCodecs() {
    if (wcDecoder) {
      try { wcDecoder.close(); } catch {}
      wcDecoder = null;
    }
    wcNeedsKey = true;
    wcSps = null;
    wcPps = null;
    wcFrames = 0;
    wcMeta.clear();
  }

  function clearJpeg(keepPixels = false) {
    previewEnabled = false;
    discardJpegQueue();
    if (!keepPixels) {
      retainedGeneration = undefined;
      if (glRenderer) {
        glRenderer.destroy();
        glRenderer = null;
        canvasMode = "";
      }
      if (displayedCanvas?.hidden === false) {
        displayedCanvas.hidden = true;
        displayedCanvas.width = 1;
        displayedCanvas.height = 1;
      }
    }
    imageFrames = 0;
    jpegFailures = 0;
    imageClock = null;
  }

  function stopPlayback() {
    generation++;
    closeWebCodecs();
    stopWatchingVideo();
    stopWatchingVideo = () => {};
    clearTimeout(firstFrameTimer);
    origin = null;
    queue = [];
    queuedBytes = 0;
    video.pause();
    const hadPeerVideo = Boolean(video.srcObject);
    if (hadPeerVideo) video.srcObject = null;
    resetSource();
    if (hadPeerVideo) video.load();
    playPending = false;
  }

  function clearVideo(keepPixels = false) {
    const previousPeer = peer;
    peer = null;
    channel = null;
    previousPeer?.close();
    clearTimeout(peerTimer);
    remoteStream = null;
    remoteAudio = null;
    remoteCandidates = [];
    if (trackOutput) trackOutput.disconnect();
    trackOutput = null;
    audioReady = false;
    stopPcm();
    stopPlayback();
    clearJpeg(keepPixels);
    video.hidden = false;
    primaryFrames = frameMeter();
    previewFrames = frameMeter();
    delivery = null;
    videoFault = false;
    fmp4PreviewDeadline = 0;
    onReset(keepPixels);
  }

  function expectPicture(timeout, noPicture) {
    const current = generation;
    clearTimeout(firstFrameTimer);
    if (mode !== "jpeg" && mode !== "webcodecs") watchVideo(current);
    firstFrameTimer = setTimeout(() => {
      if (generation === current && !primaryFrames.last) fail(noPicture, {retry: true});
    }, timeout);
    return current;
  }

  function begin(next, timeout, noPicture, targetGeneration) {
    mode = next;
    clearVideo(retainedGeneration !== undefined && retainedGeneration === targetGeneration);
    windowGeneration = targetGeneration;
    return expectPicture(timeout, noPicture);
  }

  function play() {
    if (videoFault || playPending || !video.paused || (!source && !remoteStream?.getVideoTracks().length)) return;
    const current = generation;
    const playbackError = (error) => {
      if (generation !== current || error?.name === "AbortError") return;
      if (tryAnotherSource && error?.name !== "NotAllowedError") tryAnotherSource();
      else if (error?.name === "NotAllowedError") {
        fail("浏览器限制了实时视频自动播放，正在改用兼容画面。", {unsupported: true});
      } else {
        fail("浏览器无法开始播放实时窗口画面。", {unsupported: true});
      }
    };
    try {
      playPending = true;
      Promise.resolve(video.play()).catch(playbackError).finally(() => {
        if (generation === current) playPending = false;
      });
    } catch (error) {
      playbackError(error);
      if (generation === current) playPending = false;
    }
  }

  function pump() {
    const buffer = sourceBuffer;
    if (!buffer || buffer.updating || source?.readyState !== "open") return;
    try {
      if (queue.length) {
        let chunk = queue[0];
        if (queue.length > 1) {
          chunk = new Uint8Array(queuedBytes);
          let offset = 0;
          for (const segment of queue) {
            chunk.set(segment, offset);
            offset += segment.byteLength;
          }
        }
        queue = [];
        queuedBytes = 0;
        buffer.appendBuffer(chunk);
        return;
      }
      const ranges = buffer.buffered;
      if (ranges.length) {
        const start = ranges.start(ranges.length - 1);
        const end = ranges.end(ranges.length - 1);
        if (!video.seeking && (video.currentTime < start || end - video.currentTime > MSE_CATCHUP_SECONDS)) {
          video.currentTime = Math.max(start, end - MSE_EDGE_SECONDS);
          if (!previewEnabled) stopPcm();
        }
        const old = video.currentTime - 5;
        if (ranges.start(0) < old - 2) {
          buffer.remove(0, old);
          return;
        }
        play();
      }
    } catch {
      fail("实时画面缓冲中断，正在重新连接。", {retry: true});
    }
  }

  function startFmp4(message, targetGeneration = message?.generation, preview = false) {
    let request;
    if (!message && preview && mode === "jpeg" && windowGeneration === targetGeneration && !videoFault) {
      // Keep the already displayed JPEG and its audio clock while the video decoder starts.
      mode = "fmp4";
      previewEnabled = true;
      previewFrames = primaryFrames;
      primaryFrames = frameMeter();
      delivery = null;
      video.hidden = false;
      fmp4PreviewDeadline = performance.now() + FMP4_START_TIMEOUT_MS;
      request = expectPicture(FMP4_START_TIMEOUT_MS, FMP4_NO_PICTURE);
    } else if (message && mode === "fmp4" && previewEnabled && windowGeneration === targetGeneration) {
      if (videoFault) return;
      if (source) {
        stopPlayback();
        const remaining = Math.max(0, fmp4PreviewDeadline - performance.now());
        request = expectPicture(remaining, FMP4_NO_PICTURE);
      } else {
        request = generation;
      }
    } else {
      if (message && mode === "fmp4") retainPicture(targetGeneration);
      request = begin("fmp4", FMP4_START_TIMEOUT_MS, FMP4_NO_PICTURE, targetGeneration);
      previewEnabled = preview;
      if (preview) fmp4PreviewDeadline = performance.now() + FMP4_START_TIMEOUT_MS;
    }
    if (!message) return;
    if (Number.isSafeInteger(message.origin100ns)) origin = message.origin100ns;
    const choices = mediaSources(message.mime);
    video.disableRemotePlayback = true;
    video.playsInline = true;
    video.muted = true;

    function openNext() {
      if (request !== generation || videoFault) return;
      resetSource();
      const Source = choices.shift();
      if (!Source) {
        fail("浏览器未能接收此窗口的 H.264 实时流，正在改用兼容画面。", {unsupported: true});
        return;
      }
      try {
        const current = new Source();
        source = current;
        tryAnotherSource = openNext;
        current.addEventListener("sourceopen", () => {
          if (source !== current || request !== generation || videoFault) return;
          try {
            sourceBuffer = current.addSourceBuffer(message.mime);
          } catch {
            openNext();
            return;
          }
          tryAnotherSource = null;
          clearTimeout(sourceOpenTimer);
          sourceBuffer.addEventListener("updateend", () => {
            if (source === current) pump();
          });
          sourceBuffer.addEventListener("error", () => {
            if (source === current) fail("浏览器无法解码实时窗口画面。", {unsupported: true});
          });
          pump();
        }, {once: true});
        sourceUrl = URL.createObjectURL(current);
        video.src = sourceUrl;
        sourceOpenTimer = setTimeout(() => {
          if (source === current) openNext();
        }, 2200);
      } catch {
        openNext();
      }
    }
    openNext();
  }

  function startJpeg(targetGeneration) {
    if (mode === "fmp4" && previewEnabled && !primaryFrames.last && windowGeneration === targetGeneration) {
      stopPlayback();
      mode = "jpeg";
      previewEnabled = false;
      primaryFrames = previewFrames;
      previewFrames = frameMeter();
      videoFault = false;
      fmp4PreviewDeadline = 0;
      delivery = null;
      video.hidden = true;
      if (!primaryFrames.last) expectPicture(6200, "兼容画面暂未收到，正在重新连接。");
      return;
    }
    begin("jpeg", 6200, "兼容画面暂未收到，正在重新连接。", targetGeneration);
    if (!image) fail("当前页面无法打开兼容画面。", {unsupported: true});
  }

  function canPaintJpeg() {
    const testingVideo = mode === "fmp4" && previewEnabled;
    const compatibilityImage = mode === "jpeg" || (mode === "webrtc" && previewEnabled);
    return Boolean(image && (testingVideo || (!videoFault && compatibilityImage)));
  }

  function drawPicture(picture, width, height) {
    if (!displayedCanvas || !width || !height) return false;
    const resized = displayedCanvas.width !== width || displayedCanvas.height !== height || canvasMode === "webgl2";
    const canvas = resized ? displayedCanvas.cloneNode(false) : displayedCanvas;
    if (resized) {
      if (glRenderer) {
        glRenderer.destroy();
        glRenderer = null;
      }
      canvasMode = "";
      canvas.width = width;
      canvas.height = height;
    }
    try {
      const context = canvas.getContext("2d", {alpha: false, desynchronized: true});
      if (!context) return false;
      context.drawImage(picture, 0, 0, width, height);
      canvasMode = "2d";
    } catch { return false; }
    canvas.hidden = false;
    if (resized) {
      displayedCanvas.replaceWith(canvas);
      displayedCanvas = canvas;
    }
    return true;
  }

  function drawVideoFrame(videoFrame, width, height) {
    if (!displayedCanvas || !width || !height) return false;
    if (glRenderer?.isLost()) {
      glRenderer.destroy();
      glRenderer = null;
      canvasMode = "";
    }
    const needsSwap = displayedCanvas.width !== width || displayedCanvas.height !== height
      || (canvasMode === "2d" && !glRenderer);
    if (needsSwap) {
      if (glRenderer) {
        glRenderer.destroy();
        glRenderer = null;
      }
      const canvas = displayedCanvas.cloneNode(false);
      canvas.width = width;
      canvas.height = height;
      glRenderer = createGlRenderer(canvas);
      if (glRenderer && glRenderer.draw(videoFrame, width, height)) {
        canvasMode = "webgl2";
        canvas.hidden = false;
        displayedCanvas.replaceWith(canvas);
        displayedCanvas = canvas;
        return true;
      }
      glRenderer = null;
      canvasMode = "";
      try {
        const context = canvas.getContext("2d", {alpha: false, desynchronized: true});
        if (!context) return false;
        context.drawImage(videoFrame, 0, 0, width, height);
        canvasMode = "2d";
        canvas.hidden = false;
        displayedCanvas.replaceWith(canvas);
        displayedCanvas = canvas;
        return true;
      } catch {
        return false;
      }
    }
    if (!glRenderer && canvasMode !== "2d") {
      glRenderer = createGlRenderer(displayedCanvas);
      if (glRenderer) canvasMode = "webgl2";
    }
    if (glRenderer) {
      if (glRenderer.draw(videoFrame, width, height)) {
        displayedCanvas.hidden = false;
        return true;
      }
      glRenderer.destroy();
      glRenderer = null;
      canvasMode = "";
      return drawPicture(videoFrame, width, height);
    }
    return drawPicture(videoFrame, width, height);
  }

  function startWebCodecs(targetGeneration, preview = false) {
    begin("webcodecs", WEBCODECS_START_TIMEOUT_MS, WEBCODECS_NO_PICTURE, targetGeneration);
    previewEnabled = preview;
    wcPreferHardware = true;
    wcNeedsKey = true;
    wcSps = null;
    wcPps = null;
    wcMeta.clear();
    if (typeof globalThis.VideoDecoder !== "function" || typeof globalThis.EncodedVideoChunk !== "function") {
      fail("浏览器不支持极速视频解码，正在切换兼容方式。", {unsupported: true});
      return;
    }
    video.hidden = true;
  }

  function handleWebCodecsError(currentGen) {
    if (generation !== currentGen || mode !== "webcodecs" || videoFault) return;
    closeWebCodecs();
    if (wcPreferHardware) {
      wcPreferHardware = false;
      signal({type: "refresh-picture", generation: windowGeneration});
      return;
    }
    fail("浏览器无法解码极速原画流，正在切换兼容方式。", {unsupported: true});
  }

  function ensureWebCodecsDecoder(currentGen, sps, pps, width, height) {
    const configChanged = !wcDecoder || wcDecoder.state === "closed"
      || !bytesEqual(sps, wcSps) || !bytesEqual(pps, wcPps);
    if (!configChanged) return true;
    if (wcDecoder) {
      try { wcDecoder.close(); } catch {}
      wcDecoder = null;
    }
    const {codec, avcC} = buildAvcConfig(sps, pps);
    try {
      const decoder = new globalThis.VideoDecoder({
        output(videoFrame) {
          try {
            if (generation !== currentGen || mode !== "webcodecs" || videoFault) return;
            const meta = wcMeta.get(videoFrame.timestamp);
            wcMeta.delete(videoFrame.timestamp);
            const frameWidth = videoFrame.displayWidth || videoFrame.codedWidth || meta?.width || width;
            const frameHeight = videoFrame.displayHeight || videoFrame.codedHeight || meta?.height || height;
            if (!drawVideoFrame(videoFrame, frameWidth, frameHeight)) return;
            retainedGeneration = undefined;
            video.hidden = true;
            const now = performance.now();
            reportFrame(now, ++wcFrames, frameWidth, frameHeight, meta?.width || frameWidth, meta?.height || frameHeight, {
              receiveTime: meta?.receiveTime,
              captureEpochMs: meta?.captureEpochMs,
              encodeUs: meta?.encodeUs,
              nvenc: meta?.nvenc,
              staticRefine: meta?.staticRefine,
            });
          } finally {
            videoFrame.close();
          }
        },
        error() {
          handleWebCodecsError(currentGen);
        },
      });
      decoder.configure({
        codec,
        description: avcC,
        codedWidth: width,
        codedHeight: height,
        hardwareAcceleration: wcPreferHardware ? "prefer-hardware" : "no-preference",
        optimizeForLatency: true,
      });
      wcDecoder = decoder;
      wcSps = sps.slice();
      wcPps = pps.slice();
      return true;
    } catch {
      handleWebCodecsError(currentGen);
      return false;
    }
  }

  function receiveRawH264(bytes) {
    if (videoFault || mode !== "webcodecs" || bytes.byteLength <= RAW_HEADER_BYTES) return;
    const receiveTime = performance.now();
    const view = new DataView(bytes.buffer, bytes.byteOffset, RAW_HEADER_BYTES);
    const captureEpochMs = view.getFloat64(0, true);
    const encodeUs = view.getUint32(8, true);
    const width = view.getUint16(12, true);
    const height = view.getUint16(14, true);
    const flags = bytes[16];
    const keyframe = (flags & 1) !== 0;
    const staticRefine = (flags & 2) !== 0;
    const nvenc = (flags & 8) !== 0;
    if (!width || !height) return;

    const currentGen = generation;
    const payload = bytes.subarray(RAW_HEADER_BYTES);
    const parsed = parseAnnexB(payload);
    if (!parsed.mediaNalus.length) return;
    const isKey = keyframe || parsed.hasIdr;
    if (isKey && parsed.sps && parsed.pps) {
      if (!ensureWebCodecsDecoder(currentGen, parsed.sps, parsed.pps, width, height)) return;
      wcNeedsKey = false;
    } else if (wcNeedsKey || !wcDecoder || wcDecoder.state !== "configured") {
      if (receiveTime - wcLastRefresh > 400) {
        wcLastRefresh = receiveTime;
        signal({type: "refresh-picture", generation: windowGeneration});
      }
      return;
    }
    // Zero-backlog guard: drop delta frames immediately if decoder queue builds up.
    if (!isKey && wcDecoder.decodeQueueSize > 1) {
      wcNeedsKey = true;
      if (receiveTime - wcLastRefresh > 250) {
        wcLastRefresh = receiveTime;
        signal({type: "refresh-picture", generation: windowGeneration});
      }
      return;
    }
    const avcc = packAvcc(parsed.mediaNalus);
    const ts = ++wcTimestamp * 1000;
    if (wcMeta.size >= 16) {
      const oldest = wcMeta.keys().next().value;
      wcMeta.delete(oldest);
    }
    wcMeta.set(ts, {receiveTime, captureEpochMs: captureEpochMs > 0 ? captureEpochMs : undefined, encodeUs, width, height, nvenc, staticRefine});
    try {
      wcDecoder.decode(new globalThis.EncodedVideoChunk({
        type: isKey ? "key" : "delta",
        timestamp: ts,
        data: avcc,
      }));
    } catch {
      wcMeta.delete(ts);
      handleWebCodecsError(currentGen);
    }
  }

  function retainPicture(targetGeneration) {
    if (targetGeneration == null || targetGeneration !== windowGeneration) return;
    const size = primaryFrames.size;
    if (displayedCanvas?.hidden === false || (attachedVideo() && video.readyState >= 2 && size
      && drawPicture(video, size.width, size.height))) retainedGeneration = targetGeneration;
  }

  function showNextImage() {
    if (!pendingJpeg || decodingJpeg || !canPaintJpeg()) return;
    const {timestamp, width, height, bytes, receiveTime, captureEpochMs} = pendingJpeg;
    pendingJpeg = null;
    if (typeof globalThis.createImageBitmap === "function") {
      const current = {picture: {onload: null, onerror: null, removeAttribute() {}}, url: "", timer: 0};
      decodingJpeg = current;
      const blob = new Blob([bytes], {type: "image/jpeg"});
      let settled = false;
      const done = (bitmap) => {
        if (settled || decodingJpeg !== current) {
          bitmap?.close?.();
          return;
        }
        settled = true;
        clearTimeout(current.timer);
        decodingJpeg = null;
        const canPresent = Boolean(bitmap) && canPaintJpeg();
        let painted = false;
        if (canPresent) {
          try { painted = drawPicture(bitmap, bitmap.width, bitmap.height); }
          finally { bitmap.close(); }
        } else {
          bitmap?.close?.();
        }
        if (painted) {
          jpegFailures = 0;
          retainedGeneration = undefined;
          const preview = mode !== "jpeg";
          video.hidden = !preview;
          const now = performance.now();
          if (mode !== "webrtc") imageClock = {timestamp, now};
          reportFrame(now, ++imageFrames, bitmap.width, bitmap.height, width, height,
            {preview, receiveTime, captureEpochMs});
        } else if (!videoFault && mode === "jpeg" && ++jpegFailures >= 2) {
          fail("浏览器未能继续更新兼容画面。", {retry: true});
        }
        showNextImage();
      };
      current.timer = setTimeout(() => done(null), JPEG_DECODE_TIMEOUT_MS);
      globalThis.createImageBitmap(blob).then(done, () => done(null));
      return;
    }
    const url = URL.createObjectURL(new Blob([bytes], {type: "image/jpeg"}));
    const picture = spareDecoder ?? new Image();
    spareDecoder = null;
    const current = {picture, url, timer: 0};
    decodingJpeg = current;
    const finish = (decoded) => {
      if (decodingJpeg !== current) return;
      const canPresent = decoded && canPaintJpeg();
      const decodedWidth = picture.naturalWidth;
      const decodedHeight = picture.naturalHeight;
      if (canPresent && !drawPicture(picture, decodedWidth, decodedHeight)) return;
      decodingJpeg = null;
      clearTimeout(current.timer);
      picture.onload = picture.onerror = null;
      picture.removeAttribute("src");
      URL.revokeObjectURL(url);
      if (canPresent) {
        jpegFailures = 0;
        retainedGeneration = undefined;
        spareDecoder = picture;
        const preview = mode !== "jpeg";
        // The live video must still submit frames for composition behind this preview.
        video.hidden = !preview;
        const now = performance.now();
        if (mode !== "webrtc") imageClock = {timestamp, now};
        reportFrame(now, ++imageFrames, decodedWidth, decodedHeight, width, height,
          {preview, receiveTime, captureEpochMs});
      } else {
        if (!videoFault && mode === "jpeg" && ++jpegFailures >= 2) {
          fail("浏览器未能继续更新兼容画面。", {retry: true});
        }
      }
      showNextImage();
    };
    picture.onload = () => {
      if (picture.complete !== false && (!picture.currentSrc || picture.currentSrc === url)) finish(true);
    };
    picture.onerror = () => finish(false);
    current.timer = setTimeout(() => finish(false), JPEG_DECODE_TIMEOUT_MS);
    picture.src = url;
    // Some browsers load the image without settling the detached element's decode promise.
    if (typeof picture.decode === "function") {
      try { void picture.decode().then(() => finish(true), () => {}); } catch {}
    }
  }

  function receiveJpeg(bytes, epochBytes) {
    const headerLength = JPEG_HEADER + epochBytes;
    if (bytes.byteLength <= headerLength + 4 || bytes[headerLength] !== 0xff || bytes[headerLength + 1] !== 0xd8) return;
    const header = new DataView(bytes.buffer, bytes.byteOffset, headerLength);
    const width = header.getUint32(epochBytes + 8, true);
    const height = header.getUint32(epochBytes + 12, true);
    const timestamp = qpc(header, epochBytes);
    if (!width || !height || !Number.isSafeInteger(timestamp)) return;
    const captureEpochMs = epochBytes ? header.getFloat64(0, true) : undefined;
    pendingJpeg = {timestamp, width, height, bytes: bytes.subarray(headerLength), receiveTime: performance.now(), captureEpochMs};
    showNextImage();
  }

  function receivePcm(bytes) {
    if (!audioRequested || audio?.state !== "running") return;
    const usesJpegClock = mode === "jpeg" || (mode === "fmp4" && previewEnabled);
    const usesLowLatencyAudio = mode === "webcodecs";
    if (!usesLowLatencyAudio && (usesJpegClock ? !imageClock : !primaryFrames.last || origin === null || video.paused)) return;
    const length = (bytes.byteLength - 8) / 4;
    if (!Number.isInteger(length) || length <= 0) return;
    const samples = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const timestamp = qpc(samples);
    const duration = length / PCM_RATE;
    const lead = usesLowLatencyAudio ? 0
      : usesJpegClock
        ? (timestamp - imageClock.timestamp) / 10_000_000 - (performance.now() - imageClock.now) / 1000
        : (timestamp - origin) / 10_000_000 - video.currentTime;
    if (!usesLowLatencyAudio && (lead > .65 || lead + duration < -.035)) return;
    resolveAudio();
    if (!audible) return;

    const offset = usesLowLatencyAudio ? 0 : Math.min(duration, Math.max(0, -lead));
    if (offset >= duration) return;
    const now = audio.currentTime;
    let when = now + Math.max(.012, lead + .012);
    if (audioEnd > now && Math.abs(audioEnd - when) < .045) when = audioEnd;
    if (usesLowLatencyAudio && audioEnd - now > .08) return;
    const block = audio.createBuffer(2, length, PCM_RATE);
    for (let channelIndex = 0; channelIndex < 2; channelIndex++) {
      const destination = block.getChannelData(channelIndex);
      for (let frame = 0; frame < length; frame++) {
        destination[frame] = samples.getInt16(8 + 4 * frame + 2 * channelIndex, true) / 32768;
      }
    }
    const node = audio.createBufferSource();
    node.buffer = block;
    node.connect(gain);
    pcmSources.add(node);
    node.onended = () => {
      node.disconnect();
      pcmSources.delete(node);
    };
    node.start(when, offset);
    audioEnd = when + duration - offset;
  }

  async function startPeer(targetGeneration) {
    const request = begin("webrtc", 7500, "实时直连未收到画面，正在改用兼容方式。", targetGeneration);
    const emit = (message) => signal(targetGeneration == null ? message : {...message, generation: targetGeneration});
    if (typeof globalThis.RTCPeerConnection !== "function") {
      fail("浏览器无法使用实时直连，正在改用兼容方式。", {unsupported: true});
      return;
    }
    try {
      const current = new RTCPeerConnection({iceServers: []});
      const localCandidates = [];
      let offerSent = false;
      peer = current;
      remoteStream = new MediaStream();
      video.playsInline = true;
      video.muted = true;
      const videoReceiver = current.addTransceiver("video", {direction: "recvonly"})?.receiver;
      try {
        if (videoReceiver && "jitterBufferTarget" in videoReceiver) videoReceiver.jitterBufferTarget = RTC_VIDEO_BUFFER_MS;
        if (videoReceiver && "playoutDelayHint" in videoReceiver) videoReceiver.playoutDelayHint = 0;
      } catch {}
      current.addTransceiver("audio", {direction: "recvonly"});
      channel = current.createDataChannel("input", {ordered: true});
      channel.addEventListener("close", () => {
        if (peer === current) onChannelLost();
      });
      current.addEventListener("track", ({track}) => {
        if (peer !== current) return;
        if (track.kind === "video") {
          remoteStream.addTrack(track);
          video.srcObject = remoteStream;
          track.addEventListener("unmute", () => {
            if (peer === current) play();
          });
          play();
        } else if (track.kind === "audio") {
          if (trackOutput) trackOutput.disconnect();
          trackOutput = null;
          remoteAudio = track;
          track.addEventListener("unmute", () => {
            if (peer === current && remoteAudio === track) resolveAudio();
          });
          connectTrack();
        }
      });
      current.addEventListener("icecandidate", ({candidate}) => {
        if (!candidate || peer !== current) return;
        const {sdpMid, sdpMLineIndex, usernameFragment} = candidate;
        const message = {type: "ice", candidate: candidate.toJSON?.()
          ?? {candidate: candidate.candidate, sdpMid, sdpMLineIndex, usernameFragment}};
        if (offerSent) emit(message);
        else localCandidates.push(message);
      });
      const disconnected = () => fail("实时直连中断，正在改用兼容方式。", {retry: true});
      current.addEventListener("iceconnectionstatechange", () => {
        if (peer === current && current.iceConnectionState === "failed") disconnected();
      });
      current.addEventListener("connectionstatechange", () => {
        if (peer !== current) return;
        clearTimeout(peerTimer);
        if (current.connectionState === "failed" || current.connectionState === "closed") {
          disconnected();
        }
        if (current.connectionState === "disconnected") {
          peerTimer = setTimeout(() => {
            if (peer === current && current.connectionState === "disconnected") {
              disconnected();
            }
          }, 4500);
        }
      });
      const offer = await current.createOffer();
      if (peer !== current) return;
      if (!offersH264(offer.sdp)) {
        fail("浏览器的实时直连未提供可协商的 H.264，正在改用兼容方式。", {unsupported: true});
        return;
      }
      await current.setLocalDescription(offer);
      if (peer !== current) return;
      emit({type: "offer", sdp: current.localDescription.sdp});
      offerSent = true;
      for (const message of localCandidates) emit(message);
    } catch {
      if (request === generation) fail("实时直连无法建立，正在改用兼容方式。", {retry: true});
    }
  }

  return {
    startWebCodecs,
    startFmp4,
    startJpeg,
    startPeer,
    play,
    discardPicture() {
      closeWebCodecs();
      clearJpeg();
      audioReady = false;
      stopPcm();
      primaryFrames = frameMeter();
      previewFrames = frameMeter();
      delivery = null;
    },
    observeDelivery({generation: measuredGeneration, videoPath, videoSequence}, visible) {
      if (!visible) {
        delivery = null;
        return;
      }
      if (videoFault || measuredGeneration !== windowGeneration || videoPath !== mode) return;
      if (mode === "webrtc" && video.paused) play();
      if ((mode !== "jpeg" && mode !== "fmp4" && mode !== "webcodecs") || !primaryFrames.last || !Number.isSafeInteger(videoSequence)) return;
      const now = performance.now();
      const count = mode === "fmp4" ? Math.max(primaryFrames.last, paintedVideoFrames() || 0) : primaryFrames.last;
      const previous = delivery;
      const stalled = previous?.count === count && now - previous.at < 6500;
      delivery = {count, at: now, sequence: videoSequence, tried: Boolean(stalled && previous.tried)};
      if (!stalled || videoSequence <= previous.sequence) return;
      if (delivery.tried) {
        fail("实时画面未能继续更新。", {retry: true});
      } else {
        delivery.tried = true;
        play();
        signal({type: "refresh-picture", generation: windowGeneration});
        onRecovering?.();
      }
    },
    setPreview(enabled) {
      if (mode !== "webrtc" && mode !== "fmp4" && mode !== "webcodecs") return;
      previewEnabled = enabled === true && !primaryFrames.last;
      if (mode === "fmp4" && previewEnabled && !fmp4PreviewDeadline) {
        fmp4PreviewDeadline = performance.now() + FMP4_START_TIMEOUT_MS;
      }
      if (!previewEnabled) discardJpegQueue();
    },
    packet(data, offset = 1) {
      if (!mode || data.byteLength <= offset) return;
      if (offset === 5 && windowGeneration != null
        && new DataView(data).getUint32(1, true) !== windowGeneration) return;
      const type = new Uint8Array(data, 0, 1)[0];
      const bytes = new Uint8Array(data, offset);
      if (type === 6) {
        if (mode === "webcodecs") receiveRawH264(bytes);
        return;
      }
      if (type === 5) {
        if (canPaintJpeg()) receiveJpeg(bytes, offset === 5 ? JPEG_EPOCH_BYTES : 0);
        return;
      }
      if (type === 3 && (mode === "webcodecs" || mode === "fmp4" || mode === "jpeg") && (!videoFault || mode === "fmp4" && previewEnabled)) receivePcm(bytes);
      if (videoFault || type !== 2 || mode !== "fmp4" || !source) return;
      queuedBytes += bytes.byteLength;
      if (queuedBytes > MAX_VIDEO_QUEUE) {
        fail("局域网画面缓冲积压，正在重新连接。", {retry: true});
        return;
      }
      queue.push(bytes);
      pump();
    },
    async remoteSignal(message) {
      const current = peer;
      if (!current || (windowGeneration != null && message.generation !== windowGeneration)) return;
      try {
        if (message.type === "answer") {
          if (!offersH264(message.sdp)) {
            fail("Windows 与浏览器未协商到实时 H.264，正在改用兼容方式。", {unsupported: true});
            return;
          }
          await current.setRemoteDescription({type: "answer", sdp: message.sdp});
          if (peer !== current) return;
          for (const candidate of remoteCandidates) await current.addIceCandidate(candidate);
          remoteCandidates = [];
        } else if (message.type === "ice" && message.candidate) {
          if (current.remoteDescription) await current.addIceCandidate(message.candidate);
          else remoteCandidates.push(message.candidate);
        }
      } catch {
        if (peer === current) fail("实时直连无法建立，正在改用兼容方式。", {retry: true});
      }
    },
    sendInput(message, expendable) {
      if (channel?.readyState !== "open") return false;
      if (expendable && channel.bufferedAmount > 64 * 1024) return true;
      const payload = JSON.stringify(message);
      if ((message.input.kind === "text" || message.input.kind === "paste")
        && inputEncoder.encode(payload).byteLength > 32 * 1024) return false;
      try {
        channel.send(payload);
        return true;
      } catch {
        return false;
      }
    },
    async unlockAudio() {
      try {
        const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!Audio) return false;
        if (!audio || audio.state === "closed") {
          audio = new Audio({latencyHint: "interactive"});
          gain = audio.createGain();
          gain.connect(audio.destination);
          syncGain();
          audio.addEventListener("statechange", () => {
            if (audio.state !== "running" && audioRequested) {
              stopPcm();
              audioReady = false;
              onAudioInterrupted();
            }
          });
          connectTrack();
        }
        if (audio.state !== "running") await audio.resume();
        return audio.state === "running";
      } catch {
        return false;
      }
    },
    sound({enabled, listen, level}) {
      const wasAudible = audible;
      audioRequested = enabled;
      audible = listen;
      volume = level;
      if (!audioRequested) audioReady = false;
      if (wasAudible && !audible) stopPcm();
      syncGain();
      if (remoteAudio && !remoteAudio.muted && trackOutput) resolveAudio();
    },
    stop(preserveGeneration) {
      retainPicture(preserveGeneration);
      mode = "";
      windowGeneration = undefined;
      clearVideo(preserveGeneration != null && retainedGeneration === preserveGeneration);
    },
  };
}
