import {bindControls, bindRemoteKeyboard} from "./controls.js";
import {createLiveStream} from "./stream.js";

const $ = (id) => document.getElementById(id);
const connection = $("connection");
const connectionTools = $("connection-tools");
const pairing = $("pairing");
const pairCode = $("pair-code");
const pairDeviceName = $("pair-device-name");
const pairButton = $("pair-button");
const session = $("session");
const workspace = $("workspace");
const liveStage = $("live-stage");
const liveScreen = $("live-screen");
const liveMedia = $("live-media");
const liveCursorArea = $("live-cursor-area");
const liveView = liveScreen.closest(".viewer");
const viewToolbar = $("live-toolbar-content");
const showViewTools = $("show-view-tools");
const hideViewTools = $("hide-view-tools");
const handleStatusDot = $("handle-status-dot");
const liveExpand = $("live-expand");
const liveFit = $("live-fit");
const touchMode = $("touch-mode");
const keyboardButton = $("keyboard-button");
const inputProxy = $("input-proxy");
const passwordProxy = $("password-proxy");
const sendEditButton = $("send-edit");
const shortcutPicker = $("shortcut-picker");
const shortcutsButton = $("shortcuts-button");
const attachmentButton = $("attachment-button");
const attachmentInput = $("attachment-input");
const inputFeedback = $("input-feedback");
const latencyOverlay = $("latency-overlay");
const showLatencyOverlay = $("show-latency-overlay");
const restoreButton = $("restore-window");
const windowActions = $("window-actions");
const windowSwitch = $("window-switch");
const windowPicker = $("window-picker");
const windowOptions = $("window-options");
const closeWindowPickerButton = $("close-window-picker");
const liveVideo = $("live-video");
const liveImage = document.createElement("canvas");
liveImage.id = "live-image";
liveImage.setAttribute("role", "img");
liveImage.setAttribute("aria-label", "实时窗口画面");
liveImage.hidden = true;
liveVideo.after(liveImage);
const originalVideo = $("original-video");
const reviewView = $("review-view");
const quality = $("quality");
const soundButton = $("sound-button");
const localSound = $("local-sound");
const controlButton = $("control-button");
const cancelControlButton = $("cancel-control");
const releaseControl = $("release-control");
const mediaToggle = $("open-media");
const controlSheet = $("control-sheet");
const openSheetButton = $("open-sheet");
const closeSheetButton = $("close-sheet");
const controlBadge = $("control-badge");
const onlineCountBadge = $("online-count-badge");
const moreBadgeDot = $("more-badge-dot");
const pendingBanner = $("pending-banner");
const pendingBannerText = $("pending-banner-text");
const approvePendingButton = $("approve-pending");
const denyPendingButton = $("deny-pending");
const sessionNoticeWrap = $("session-notice-wrap");
const reclaimButton = $("reclaim-button");
const sheetSoundButton = $("sheet-sound-button");
const sheetSoundLabel = $("sheet-sound-label");
const sheetShortcutsButton = $("sheet-shortcuts-button");
const sheetExpandButton = $("sheet-expand-button");
const sheetExpandLabel = $("sheet-expand-label");
const sheetHideToolsButton = $("sheet-hide-tools");
const sheetClaimButton = $("sheet-claim-control");
const deviceList = $("device-list");
const controlPolicyPill = $("control-policy-pill");
const controlSummary = $("control-summary");
const renameForm = $("rename-form");
const deviceNameInput = $("device-name-input");
const saveDeviceNameButton = $("save-device-name");
const edgeInsetGroup = $("edge-inset-group");
const mediaList = $("media-list");
const touchInput = matchMedia("(any-pointer: coarse)");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const clientVersion = "0.1.14";
const sampleFreshMs = 6500;

const playbackModes = ["webcodecs", "webrtc", "fmp4", "jpeg"];
const supportsWebCodecs = typeof globalThis.VideoDecoder === "function"
  && typeof globalThis.EncodedVideoChunk === "function";
const supportsFmp4 = [globalThis.MediaSource, globalThis.ManagedMediaSource].some((Source) => typeof Source?.isTypeSupported === "function");
const compatibilityModes = (supportsWebCodecs
  ? ["webcodecs", "fmp4", "jpeg"]
  : (touchInput.matches ? ["jpeg", "fmp4"] : ["fmp4", "jpeg"]))
  .filter((mode) => (mode !== "fmp4" || supportsFmp4) && (mode !== "webcodecs" || supportsWebCodecs));
const supportsDirectVideo = canReceiveH264();
const preferredTransport = supportsWebCodecs ? "webcodecs"
  : (touchInput.matches || !supportsDirectVideo ? compatibilityModes[0] : "webrtc");
const transportNames = {
  webcodecs: "极速原画（WebCodecs）",
  webrtc: "实时直连（WebRTC）",
  fmp4: "视频模式（TCP）",
  jpeg: "兼容画面（JPEG）",
  preview: "临时画面（JPEG）",
};
const failedTransports = new Set();
const tcpVideoRejectedKey = "lan-window-tcp-video-rejected-" + clientVersion;
let tcpVideoRejected = false;
try { tcpVideoRejected = sessionStorage.getItem(tcpVideoRejectedKey) === "true"; } catch {}

function rememberTcpVideoFailure() {
  tcpVideoRejected = true;
  try { sessionStorage.setItem(tcpVideoRejectedKey, "true"); } catch {}
}

function canTryTcpVideo() {
  return transport === "jpeg" && (supportsWebCodecs || (supportsFmp4 && !tcpVideoRejected && !tcpVideoTried));
}

function canReceiveH264() {
  if (typeof globalThis.RTCPeerConnection !== "function") return false;
  try {
    const codecs = globalThis.RTCRtpReceiver?.getCapabilities?.("video")?.codecs;
    return !codecs?.length || codecs.some((codec) => codec.mimeType.toLowerCase() === "video/h264");
  } catch {
    return true;
  }
}

const onlyWatching = {
  minimized: "窗口已最小化",
  locked: "Windows 已锁屏。解锁后可继续。",
  closed: "共享窗口已关闭。",
};

let state = null;
let pairedPageHint = document.documentElement.dataset.paired === "true";
let revision = 0;
let hostReachable = false;
let socket = null;
let videoSocket = null;
let videoSocketTimer = 0;
let socketConfirmed = false;
let retryConnection = null;
let transport = "";
let nextTransport = preferredTransport;
let tcpVideoTried = false;
let switchingTransport = "";
let transportTimer = 0;
let windowGeneration = 0;
let mediaGeneration = 0;
let windowSwitchRequest = null;
let windowFitRequest = null;
let confirmedFitActive = null;
let windowListRevision = 0;
let pausedForPage = false;
let connectedInAnotherTab = false;
let incompatibleVersion = false;
let checkingState = false;
let lastMessage = 0;
let heartbeat = 0;
let socketWatchdog = 0;
let nextPingId = 0;
let pendingPing = null;
let controlRtt = null;
let bestClockOffset = null;
let pendingActionTime = null;
let actionTime = null;
let connectionStartedAt = null;
let firstPicture = null;
let firstPictureCheck = 0;
let connectedBefore = false;
let reconnectTimer = 0;
let reconnectDelay = 650;
let noticeTimer = 0;
let pairBusy = false;
let controlBusy = false;
let claimOnConnect = true;
let autoClaimed = false;
let qualityBusy = false;
let attachmentSelection = null;
let attachmentUpload = null;
let frame = null;
let videoError = "";
let hasControl = false;
let nextInputId = 0;
let inputFeedbackTimer = 0;
let localWindowFit = null;
let keyboardShown = false;
let keyboardViewportReduced = false;
let restingViewportHeight = window.visualViewport?.height || innerHeight;
let restingViewportWidth = window.visualViewport?.width || innerWidth;

let audioUnlocked = false;
let audioReady = false;
let audioRebinding = false;
let soundBusy = false;
let muteBusy = false;
let localPreference = false;
let audioError = "";

let listBusy = false;
let mediaItems = [];
let nextMediaCheck = 0;
let currentOriginal = null;
let browsingFiles = false;
let reviewMarker = "";
let lastListData = "";

function message(id, value = "", error = false) {
  const node = $(id);
  if (node.textContent !== value) node.textContent = value;
  node.dataset.kind = error ? "error" : "";
}

function connectionOpen() {
  return socketConfirmed && socket?.readyState === WebSocket.OPEN;
}

function milliseconds(value) {
  if (!Number.isFinite(value) || value < 0) return "—";
  return value < 1 ? "<1 ms" : `${Math.round(value)} ms`;
}

function renderConnectionTiming(now = performance.now()) {
  const online = connectionOpen() && !document.hidden;
  const rtt = online && controlRtt && now - controlRtt.at <= sampleFreshMs ? controlRtt : null;
  const input = online && actionTime && now - actionTime.at <= sampleFreshMs ? actionTime : null;
  const timing = online && liveScreen.dataset.picture === "true" && !frame?.retained ? frame?.timing : null;
  let pictureTime;
  let pictureLabel = "画面计时";
  let estimated = false;
  const clockOffset = bestClockOffset && now - bestClockOffset.at <= 15_000
    ? bestClockOffset.offset : rtt?.offset;
  if (timing && timing.presentedAt <= now && now - timing.presentedAt <= sampleFreshMs) {
    if (timing.captureEpochMs > 0 && clockOffset != null) {
      const age = performance.timeOrigin + timing.presentedAt + clockOffset - timing.captureEpochMs;
      if (Number.isFinite(age) && age >= 0 && age < 30_000) {
        pictureLabel = "采集到画面";
        pictureTime = age;
        estimated = true;
      }
    }
    if (!estimated && Number.isFinite(timing.receivedAt) && timing.presentedAt >= timing.receivedAt) {
      pictureTime = timing.presentedAt - timing.receivedAt;
      pictureLabel = timing.path === "webrtc" ? "收到视频到合成"
        : timing.path === "webcodecs" ? "解码到上屏" : "收到图片到更新";
    }
  }
  const encodeText = timing?.encodeUs > 0
    ? `${(timing.encodeUs / 1000).toFixed(1)} ms${timing.nvenc ? " · NVENC" : ""}` : "—";
  const roundTrip = milliseconds(rtt?.elapsed);
  const picture = estimated ? `约 ${milliseconds(pictureTime)}` : milliseconds(pictureTime);
  message("control-rtt", roundTrip);
  message("control-rtt-detail", roundTrip);
  message("input-confirmation-time", milliseconds(input?.elapsed));
  message("picture-timing-label", pictureLabel);
  message("picture-timing", picture);
  const encodeNode = $("encode-time");
  if (encodeNode) message("encode-time", encodeText);
  message("first-picture-time", online && firstPicture
    ? `${milliseconds(firstPicture.elapsed)} · ${transportNames[firstPicture.path]}` : "—");
  const showOverlay = showLatencyOverlay.checked && online && liveScreen.dataset.picture === "true"
    && !keyboardShown && !currentOriginal && !browsingFiles;
  latencyOverlay.hidden = !showOverlay;
  liveView.classList.toggle("shows-latency-overlay", Boolean(showOverlay));
  if (showOverlay) {
    $("overlay-picture-row").hidden = picture === "—";
    message("overlay-rtt", roundTrip);
    message("overlay-picture-label", pictureLabel);
    message("overlay-picture-time", picture);
  }
}

function sendPing() {
  const id = ++nextPingId;
  const start = performance.now();
  pendingPing = sendSocket({type: "ping", id}) ? {id, start} : null;
}

function receivePong(pong) {
  const {id, hostTime} = pong;
  if (!pendingPing || id !== pendingPing.id) return;
  const start = pendingPing.start;
  pendingPing = null;
  const now = performance.now();
  const elapsed = now - start;
  if (elapsed < 0 || elapsed > sampleFreshMs) return;
  const offset = Number.isFinite(performance.timeOrigin) && Number.isFinite(hostTime) && hostTime > 0 && elapsed <= 80
    ? hostTime - (performance.timeOrigin + start + elapsed / 2) : null;
  controlRtt = {at: now, elapsed, offset};
  if (offset != null && (!bestClockOffset || now - bestClockOffset.at > 15_000 || elapsed <= bestClockOffset.elapsed + 1.5)) {
    bestClockOffset = {at: now, elapsed, offset};
  }
  renderConnectionTiming(now);
  liveStream.observeDelivery(pong, Boolean(!document.hidden && !currentOriginal && !browsingFiles
    && liveScreen.dataset.picture === "true" && pictureMatches(state.window) && !state.window?.switching && !windowFitRequest));
}

function receiveActionTime({id, generation, ok}) {
  const pending = pendingActionTime;
  if (!pending || id !== pending.id || generation !== pending.generation) return;
  pendingActionTime = null;
  if (ok !== true) return;
  const now = performance.now();
  const elapsed = now - pending.start;
  if (elapsed < 0 || elapsed > sampleFreshMs) return;
  actionTime = {at: now, elapsed};
  renderConnectionTiming(now);
}

function checkFirstPicture() {
  if (firstPicture || firstPictureCheck || connectionStartedAt === null
    || document.hidden || isExpanded(reviewView)) return;
  firstPictureCheck = requestAnimationFrame(() => {
    firstPictureCheck = 0;
    if (!connectionOpen() || liveScreen.dataset.picture !== "true" || !frame
      || document.hidden || isExpanded(reviewView)) return;
    const now = performance.now();
    firstPicture = {path: frame.timing.path, elapsed: now - connectionStartedAt};
    renderConnectionTiming(now);
    if (Date.now() >= nextMediaCheck) void fetchMedia();
  });
}

function ownsControl() {
  return Boolean(state?.clientId && state.control?.ownerId === state.clientId);
}

function pictureMatches(size) {
  if (!frame?.source || frame.retained || frame.generation !== windowGeneration) return false;
  return !size?.width || !size.height || (Math.abs(frame.source.width - size.width) <= 2
    && Math.abs(frame.source.height - size.height) <= 2);
}

function windowPictureBlocked(snapshot) {
  return !snapshot?.paired || !snapshot.sharing || snapshot.window?.switching
    || ["minimized", "locked", "closed"].includes(snapshot.window?.state);
}

function canReceiveWindowPicture() {
  return Boolean(connectionOpen() && !incompatibleVersion && windowGeneration && !windowPictureBlocked(state));
}

function canOperateWindow() {
  return Boolean(canReceiveWindowPicture() && ownsControl() && !windowSwitchRequest
    && !windowPicker.open && !currentOriginal && !browsingFiles);
}

function canControl() {
  return canOperateWindow() && !windowFitRequest && windowControllable() && pictureMatches(state.window);
}

function canRestoreWindowFit() {
  return canOperateWindow() && windowFitActive() && ["ready", "background"].includes(state.window?.state)
    && (!windowFitRequest || Boolean(windowFitRequest.fit && !windowFitRequest.restore));
}

function canZoom() {
  return Boolean(connectionOpen() && !incompatibleVersion && state?.sharing && windowGeneration && pictureMatches(state.window)
    && !state.window?.switching && !windowSwitchRequest && !windowFitRequest && !windowPicker.open && !currentOriginal && !browsingFiles
    && !["minimized", "locked", "closed"].includes(state.window?.state));
}

function labelButton(button, label) {
  button.title = label;
  button.setAttribute("aria-label", label);
}

let renameBusy = false;
let lastDeviceListSignature = "";
let handleState = {side: "right", yRatio: 0.5};
let handleDrag = null;
const edgeInsetKey = "lan-window-edge-inset";
const deviceNameKey = "lan-window-device-name";
const handlePosKey = "lan-window-handle-pos";

function detectDeviceName() {
  const ua = navigator.userAgent || "";
  const isIPad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
  const platform = /iPhone/i.test(ua) ? "iPhone"
    : isIPad ? "iPad"
    : /HarmonyOS/i.test(ua) ? "鸿蒙手机"
    : /Android/i.test(ua) ? "Android"
    : /Macintosh|Mac OS X/i.test(ua) ? "Mac"
    : /Windows/i.test(ua) ? "Windows"
    : "设备";
  const browser = /Quark/i.test(ua) ? "夸克"
    : /MicroMessenger/i.test(ua) ? "微信"
    : /UCBrowser/i.test(ua) ? "UC"
    : /EdgA|EdgiOS|Edg\//i.test(ua) ? "Edge"
    : /Firefox|FxiOS/i.test(ua) ? "Firefox"
    : /Chrome|CriOS/i.test(ua) ? "Chrome"
    : /Safari/i.test(ua) ? "Safari"
    : "";
  return browser ? `${platform} · ${browser}` : platform;
}

function defaultEdgeInset() {
  return touchInput.matches ? "standard" : "none";
}

function applyEdgeInset(mode, persist = true) {
  const valid = ["none", "standard", "curved"].includes(mode) ? mode : defaultEdgeInset();
  document.documentElement.dataset.edgeInset = valid;
  if (persist) {
    try { localStorage.setItem(edgeInsetKey, valid); } catch {}
  }
  for (const button of edgeInsetGroup.querySelectorAll("button[data-edge-inset]")) {
    button.setAttribute("aria-checked", String(button.dataset.edgeInset === valid));
  }
  requestAnimationFrame(() => {
    controls.syncView(Boolean(keyboardShown || currentOriginal || browsingFiles));
    syncCursorArea();
    layoutFloatingHandle(false);
  });
}

function closeControlSheet() {
  if (controlSheet.open) controlSheet.close();
}

function openControlSheet() {
  controls.release();
  if (typeof controlSheet.showModal !== "function") {
    showInputFeedback("当前浏览器暂不能打开控制面板。", true);
    return;
  }
  if (!controlSheet.open) {
    if (state?.deviceName && document.activeElement !== deviceNameInput) {
      deviceNameInput.value = state.deviceName;
    }
    controlSheet.showModal();
    const body = controlSheet.querySelector(".sheet-body");
    if (body) body.scrollTop = 0;
  }
}

function bindDialogBackdropClose(dialog, onClose) {
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside = event.clientX >= rect.left && event.clientX <= rect.right
      && event.clientY >= rect.top && event.clientY <= rect.bottom;
    if (!inside) onClose();
  });
}

function setViewToolsVisible(visible) {
  if (!visible && viewToolbar.contains(document.activeElement)) liveScreen.focus({preventScroll: true});
  liveView.classList.toggle("view-tools-hidden", !visible);
  viewToolbar.inert = !visible;
  showViewTools.tabIndex = visible ? -1 : 0;
  showViewTools.setAttribute("aria-expanded", String(visible));
  if (!visible) closeControlSheet();
  else showViewTools.classList.remove("is-dragging", "is-snapping");
  layoutFloatingHandle(false);
  controls.syncView(Boolean(keyboardShown || currentOriginal || browsingFiles));
  syncCursorArea();
}

function handleBounds() {
  const stage = liveStage.getBoundingClientRect();
  const screenRect = liveScreen.getBoundingClientRect();
  const size = 48;
  const padX = Math.max(10, Math.round(screenRect.left - stage.left) + 4);
  const padRight = Math.max(10, Math.round(stage.right - screenRect.right) + 4);
  const minY = Math.max(52, Math.round(screenRect.top - stage.top) + 28);
  const maxY = Math.max(minY, Math.round(screenRect.bottom - stage.top) - size - 28);
  const minX = padX;
  const maxX = Math.max(minX, Math.round(stage.width) - size - padRight);
  return {stage, size, minX, maxX, minY, maxY};
}

function layoutFloatingHandle(animate = false) {
  const {minX, maxX, minY, maxY} = handleBounds();
  const x = handleState.side === "left" ? minX : maxX;
  const y = Math.round(minY + (maxY - minY) * Math.min(1, Math.max(0, handleState.yRatio)));
  showViewTools.classList.toggle("is-snapping", Boolean(animate && !reducedMotion.matches));
  showViewTools.style.setProperty("--handle-left", `${x}px`);
  showViewTools.style.setProperty("--handle-right", "auto");
  showViewTools.style.setProperty("--handle-top", `${y + 24}px`);
}

function loadHandleState() {
  try {
    const saved = JSON.parse(localStorage.getItem(handlePosKey) || "null");
    if (saved && (saved.side === "left" || saved.side === "right") && Number.isFinite(saved.yRatio)) {
      handleState = {side: saved.side, yRatio: Math.min(1, Math.max(0, saved.yRatio))};
    }
  } catch {}
}

function saveHandleState() {
  try { localStorage.setItem(handlePosKey, JSON.stringify(handleState)); } catch {}
}

function canSwitchWindow() {
  return Boolean(connectionOpen() && !incompatibleVersion && ownsControl() && windowGeneration && state?.control?.canSwitchWindow === true
    && !currentOriginal && !browsingFiles);
}

function generationOf(value) {
  return Number.isInteger(value) && value > 0 && value <= 0xffffffff ? value : 0;
}

function windowControllable() {
  return state?.window?.canControl ?? state?.window?.state === "ready";
}

function claimableWindow() {
  return windowControllable() || state?.window?.state === "minimized"
    || (state?.window?.state === "closed" && state.control?.windowSwitchAllowed === true);
}

function notice(value, error = false, {reclaimable = false} = {}) {
  clearTimeout(noticeTimer);
  message("session-notice", value, error);
  sessionNoticeWrap.dataset.kind = error ? "error" : "";
  reclaimButton.hidden = !reclaimable || !value;
  sessionNoticeWrap.hidden = !value;
  if (value) {
    noticeTimer = setTimeout(() => {
      sessionNoticeWrap.hidden = true;
      reclaimButton.hidden = true;
    }, reclaimable ? 8500 : 6200);
  }
}

async function request(path, data) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(path, {
      method: data === undefined ? "GET" : "POST",
      headers: data === undefined ? undefined : {"Content-Type": "application/json"},
      body: data === undefined ? undefined : JSON.stringify(data),
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(body?.error || `主机返回错误（${response.status}）。`);
      error.status = response.status;
      error.code = body?.code;
      throw error;
    }
    if (!body) throw new Error("主机的响应格式异常。");
    return body;
  } catch (error) {
    if (error.name === "AbortError" || error instanceof TypeError) {
      throw new Error("未能连接 Windows 主机。请检查局域网连接。");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function update(path, data) {
  const startingRevision = revision;
  const body = await request(path, data);
  if (startingRevision === revision && typeof body.paired === "boolean") acceptState(body);
  return body;
}

function sendSocket(messageObject, expendable = false) {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  if (expendable && socket.bufferedAmount > 64 * 1024) return true;
  try {
    socket.send(JSON.stringify(messageObject));
    return true;
  } catch {
    return false;
  }
}

function sendInput(input) {
  if (!windowGeneration) return null;
  const allowed = input.kind === "releaseAll" || canControl() || (input.kind === "restoreWindowFit" && canRestoreWindowFit())
    || (input.kind === "restore" && connectionOpen() && state?.sharing && ownsControl() && state.window?.state === "minimized"
      && !state.window.switching && !windowSwitchRequest && !windowPicker.open);
  if (!allowed) return null;
  const expendable = input.kind === "scroll" || input.action === "move";
  const id = expendable ? undefined : String(++nextInputId);
  const packet = {type: "input", id, generation: windowGeneration, input};
  const measure = input.kind === "tap" || (input.kind === "pointer" && input.action === "up");
  const start = measure ? performance.now() : 0;
  const sent = (transport === "webrtc" && liveStream.sendInput(packet, expendable))
    || sendSocket(packet, expendable);
  if (!sent) return null;
  if (measure) pendingActionTime = {id, generation: windowGeneration, start};
  return id;
}

const keyboard = bindRemoteKeyboard(inputProxy, {
  passwordInput: passwordProxy,
  send: sendInput,
  available: canControl,
  change() {
    layoutForKeyboard();
    renderControl();
  },
  feedback: (text) => showInputFeedback(text, true),
  activity: renderInputActions,
  pasteFile: (file) => { void pasteAttachment(file, attachToCurrentWindow()); },
});
const controls = bindControls(liveScreen, {
  media: liveMedia,
  getFrame: () => frame,
  canZoom,
  allowsMomentum: () => !reducedMotion.matches,
  viewChanged(zoomed) {
    renderFitTool(zoomed);
    syncCursorArea();
  },
  canControl,
  canKey: () => canControl() && state.window?.state === "ready",
  hasEditorFocus: keyboard.focus,
  send: sendInput,
  otherClick: () => keyboard.close(),
  tap(point, {button, touch, trusted}) {
    if (!point) {
      keyboard.close();
    } else if (canControl()) {
      if (button === 2) {
        sendInput({kind: "tap", button, wantEdit: false, ...point});
        keyboard.close();
      } else {
        const region = state.window?.editableRegions?.filter((area) => point.x >= area.x && point.x <= area.x + area.width
          && point.y >= area.y && point.y <= area.y + area.height)
          .sort((a, b) => a.width * a.height - b.width * b.height)[0];
        keyboard.tap(point, region, trusted);
      }
      if (!attachmentUpload) showInputFeedback("");
    }
  },
});
const liveStream = createLiveStream(liveVideo, {
  image: liveImage,
  signal(messageObject, generation = mediaGeneration) {
    if (generation && generation === mediaGeneration && generation === windowGeneration) {
      return sendSocket({...messageObject, generation});
    }
    return false;
  },
  onFrame(width, height, fps, source, generation, timing) {
    if (!canReceiveWindowPicture() || generation !== windowGeneration || generation !== mediaGeneration) return;
    frame = {width, height, fps, source, generation, timing};
    if (timing.path === "webrtc" && timing.first) sendSocket({type: "rtc-ready", generation});
    if (timing.path === "fmp4" && timing.first && state.preview) sendSocket({type: "fmp4-ready", generation});
    if (timing.path === "webcodecs" && timing.first && state.preview) sendSocket({type: "webcodecs-ready", generation});
    if (completeWindowFit()) return;
    renderLive();
    if (hasControl !== canControl()) renderControl();
  },
  onReset(keptPicture) {
    frame = keptPicture && frame?.generation === windowGeneration ? {...frame, retained: true} : null;
    videoError = "";
    audioReady = false;
    sendAudioReadiness(false);
    renderLive();
    renderControl();
  },
  onFault(_text, {mode, generation}) {
    if (generation === mediaGeneration) transportFault(mode);
  },
  onRecovering() {
    showInputFeedback("正在恢复实时画面。");
  },
  onAudioReady() {
    audioReady = true;
    audioRebinding = false;
    sendAudioReadiness(true);
    renderAudio();
    queueMicrotask(syncLocalOutput);
  },
  onAudioInterrupted() {
    audioReady = false;
    audioUnlocked = false;
    sendAudioReadiness(false);
    renderAudio();
    void syncLocalOutput();
  },
  onChannelLost() {},
});

function sendAudioReadiness(ready) {
  if (connectionOpen() && windowGeneration) sendSocket({type: "audio-ready", generation: windowGeneration, ready});
}

function render() {
  const paired = Boolean(state?.paired);
  const online = connectionOpen();
  connection.dataset.state = online ? "connected" : connectedInAnotherTab ? "offline"
    : paired || !hostReachable ? "connecting" : "unpaired";
  connection.textContent = online ? "已连接" : incompatibleVersion ? "请核对版本" : connectedInAnotherTab ? "已在另一标签连接"
    : paired ? (connectedBefore ? "正在重连" : "正在连接") : hostReachable ? "待配对" : "正在连接";
  $("reconnect-button").hidden = !connectedInAnotherTab;
  pairing.hidden = paired;
  session.hidden = !paired;
  renderNavigation();
  pairCode.disabled = pairBusy || !hostReachable;
  pairDeviceName.disabled = pairBusy || !hostReachable;
  pairButton.disabled = pairBusy || !hostReachable;
  pairButton.textContent = pairBusy ? "正在连接" : "连接主机";
  if (!paired) return;
  mediaToggle.hidden = Boolean(currentOriginal);
  const mayTryDirect = supportsDirectVideo && transport !== "webrtc" && transport !== "webcodecs";
  const tryTcpVideo = $("try-video-tcp");
  const returningToImages = (transport === "fmp4" || transport === "webcodecs") && !state.preview;
  tryTcpVideo.hidden = !online || !state.sharing || Boolean(currentOriginal || browsingFiles)
    || !(returningToImages || canTryTcpVideo());
  tryTcpVideo.disabled = Boolean(switchingTransport || !pictureMatches(state.window));
  message("try-video-tcp", returningToImages ? "使用兼容画面（JPEG）"
    : supportsWebCodecs ? "切换极速原画（WebCodecs）" : "尝试视频模式（TCP）");
  message("retry-transport", supportsWebCodecs && transport !== "webcodecs" ? "重试极速原画"
    : mayTryDirect ? "尝试实时直连" : "重试实时画面");
  $("retry-transport").hidden = !online || !state.sharing || Boolean(switchingTransport || currentOriginal)
    || !transport || (!mayTryDirect && transport === preferredTransport && !videoError && !windowFitRequest?.stalled);
  const usingJpeg = transport === "jpeg";
  quality.disabled = qualityBusy || !online || !state.sharing || !ownsControl();
  if (state.quality?.fps) quality.value = String(state.quality.fps);
  const qualityDetail = online ? state.quality?.detail || "" : "";
  message("quality-note", qualityDetail);
  $("quality-note").hidden = !qualityDetail || usingJpeg;
  renderLive();
  renderControl();
  renderAudio();
}

function renderNavigation() {
  const livePage = Boolean(state?.paired && !currentOriginal && !browsingFiles);
  document.body.classList.toggle("live-page", livePage);
  const slot = $(livePage ? "live-connection-slot" : "app-connection-slot");
  if (connectionTools.parentNode !== slot) slot.append(connectionTools);
}

function renderLive() {
  if (!state?.paired) return;
  const remoteWindow = state.window;
  const name = $("window-name");
  if (name.textContent !== (remoteWindow?.title || "工作窗口")) name.textContent = remoteWindow?.title || "工作窗口";
  name.title = name.textContent;
  message("window-switch-title", name.textContent);
  windowSwitch.setAttribute("aria-label", `切换窗口，当前 ${name.textContent}`);
  const changingWindow = Boolean(remoteWindow?.switching || windowSwitchRequest);
  const showsPicture = canReceiveWindowPicture() && !changingWindow && frame?.generation === windowGeneration;
  const waitingWithPicture = showsPicture && (!pictureMatches(remoteWindow) || Boolean(windowFitRequest));
  const format = connectionOpen() && !switchingTransport ? transportNames[showsPicture ? frame.timing.path : transport] : "";
  const dimensions = showsPicture ? `${frame.width} × ${frame.height}` : "";
  const fps = showsPicture && !waitingWithPicture && frame.fps != null ? `${frame.fps} 帧/秒` : "";
  message("live-quality", [format, dimensions].filter(Boolean).join(" · "));
  message("live-fps", fps);
  message("quality-limit", [format, dimensions, fps ? `最近 ${fps}` : ""].filter(Boolean).join(" · "));
  $("quality-limit").hidden = !format;
  liveExpand.disabled = !frame && !isExpanded(liveView);
  sheetExpandButton.disabled = liveExpand.disabled;
  const status = $("window-message");
  status.hidden = showsPicture && !waitingWithPicture;
  status.dataset.retained = String(waitingWithPicture);
  liveScreen.dataset.picture = String(showsPicture);
  const capturedCursor = showsPicture && remoteWindow?.cursorCaptured === true;
  liveScreen.dataset.cursorCaptured = String(capturedCursor);
  $("cursor-capture-note").hidden = !capturedCursor;
  liveScreen.dataset.zoomable = String(canZoom());
  syncFitLayout();
  controls.syncView(Boolean(keyboardShown || currentOriginal || browsingFiles));
  syncCursorArea();
  renderFitTool(controls.zoomed);
  if (showsPicture && !frame.retained) checkFirstPicture();
  renderConnectionTiming();
  const retryHelp = isExpanded(liveView) ? "退出全屏后可在设置中重试连接。" : "可在设置中重试连接。";
  const text = connectedInAnotherTab ? "请使用另一张标签页，或重新连接"
    : incompatibleVersion ? "请更新 Windows 主机，并重新打开此网页。"
    : !connectionOpen() ? (connectedBefore ? "连接已中断，正在重连" : "正在连接 Windows")
    : !state.sharing ? "请在 Windows 上选择要共享的窗口"
    : changingWindow ? "正在切换窗口"
    : switchingTransport ? "正在恢复画面"
    : windowFitRequest ? (windowFitRequest.stalled ? `尚未收到新尺寸画面。${retryHelp}`
      : windowFitRequest.restore ? "正在恢复 Windows 原窗口" : "正在适配 Windows 窗口")
    : waitingWithPicture ? "正在等待新画面"
    : onlyWatching[remoteWindow?.state] || (videoError && videoError + retryHelp) || remoteWindow?.detail
      || (transport === "webrtc" && state.preview ? "正在接收临时画面，同时建立实时直连" : "正在接收实时画面");
  if (!status.hidden) message("window-message", text);
}

function renderControl() {
  if (!state?.paired) return;
  const online = connectionOpen();
  const haveControl = ownsControl();
  const remoteState = state.window?.state;
  const active = canControl();
  const ctrl = state.control || {};
  const policy = ctrl.policy === "approve" ? "approve" : "direct";
  const ownerName = ctrl.ownerName || "另一台设备";
  const waiting = Boolean(ctrl.waiting && !haveControl);
  const hasOtherPending = Boolean(haveControl && ctrl.pendingOwnerId && ctrl.pendingOwnerId !== state.clientId);
  const onlineCount = Number.isInteger(ctrl.onlineCount) ? ctrl.onlineCount : (ctrl.devices?.length || (online ? 1 : 0));

  const controlText = incompatibleVersion ? "请重新打开网页"
    : !online ? "正在重连"
    : !state.sharing ? "等待共享"
    : state.window?.switching || windowSwitchRequest ? "正在切换窗口"
    : windowFitRequest ? "等待窗口尺寸"
    : keyboard.active ? "正在输入"
    : keyboard.pending ? "正在确认焦点"
    : onlyWatching[remoteState] || (waiting ? "等待批准"
    : haveControl && windowControllable() && pictureMatches(state.window)
      ? (remoteState === "background" ? "轻点激活"
        : touchMode.getAttribute("aria-pressed") === "true" ? "拖动模式" : "控制中")
    : haveControl ? "等待画面"
    : ctrl.ownerId ? `${ownerName} 控制中`
    : "仅观看");
  message("control-status", controlText);
  const statusEl = $("control-status");
  statusEl.dataset.ready = String(active);
  statusEl.dataset.state = active ? "ready" : waiting ? "waiting" : (ctrl.ownerId && !haveControl) ? "other" : "idle";
  message("window-switch-status", controlText);
  $("window-switch-status").dataset.ready = String(active);

  onlineCountBadge.hidden = !(online && onlineCount > 1);
  if (!onlineCountBadge.hidden) onlineCountBadge.textContent = `${onlineCount}台`;

  handleStatusDot.dataset.state = active ? "ready" : (hasOtherPending || waiting || (ctrl.ownerId && !haveControl)) ? "warn" : "idle";

  const showWindowSwitch = canSwitchWindow();
  windowSwitch.hidden = !showWindowSwitch;
  windowSwitch.disabled = Boolean(state.window?.switching || windowSwitchRequest || (windowFitRequest && !windowFitRequest.stalled));
  windowSwitch.closest(".live-heading").classList.toggle("switch-enabled", showWindowSwitch);
  if (!showWindowSwitch && windowPicker.open) dismissWindowPicker();

  const canClaimNow = Boolean(online && state.sharing && claimableWindow() && !haveControl && !waiting);
  const claimLabel = ctrl.ownerId && policy === "approve" ? "申请接管" : "接管";
  controlButton.hidden = !canClaimNow;
  controlButton.disabled = controlBusy;
  controlButton.textContent = claimLabel;
  cancelControlButton.hidden = !(online && waiting);
  cancelControlButton.disabled = controlBusy;
  restoreButton.hidden = !online || !haveControl || remoteState !== "minimized";
  windowActions.hidden = controlButton.hidden && cancelControlButton.hidden && restoreButton.hidden;
  restoreButton.disabled = Boolean(state.window?.switching || windowSwitchRequest);

  pendingBanner.hidden = !hasOtherPending || Boolean(currentOriginal || browsingFiles);
  if (hasOtherPending) {
    pendingBannerText.textContent = `${ctrl.pendingOwnerName || "另一台设备"} 申请接管控制`;
    approvePendingButton.disabled = controlBusy;
    denyPendingButton.disabled = controlBusy;
  }

  sheetClaimButton.hidden = !canClaimNow;
  sheetClaimButton.disabled = controlBusy;
  sheetClaimButton.textContent = ctrl.ownerId && policy === "approve" ? "申请接管控制" : "立即接管控制";
  releaseControl.hidden = !online || !haveControl;
  releaseControl.disabled = controlBusy;

  controlPolicyPill.textContent = policy === "approve" ? "需批准接管" : "直接接管";
  controlSummary.textContent = !online ? "连接恢复后可查看在线设备。"
    : haveControl ? (onlineCount > 1 ? `本机正在控制 · 共 ${onlineCount} 台在线，可将控制权直接移交给其他设备。` : "本机正在控制窗口。")
    : waiting ? "已发送接管申请，可在电脑端或当前控制设备上同意，也可随时取消。"
    : ctrl.ownerId ? (policy === "direct"
      ? `${ownerName} 正在控制。点「立即接管控制」可马上切换回本机。`
      : `${ownerName} 正在控制。当前为主机审批模式，点「申请接管控制」发送请求。`)
    : "当前无人控制，点「立即接管控制」即可开始操作。";

  if (state.deviceName && document.activeElement !== deviceNameInput) {
    deviceNameInput.value = state.deviceName;
  }
  saveDeviceNameButton.disabled = renameBusy || !online;
  renderDeviceList(ctrl, online, haveControl);

  const audioOn = Boolean(online && state.audio?.enabled && audioUnlocked);
  moreBadgeDot.hidden = !(hasOtherPending || waiting || audioOn || onlineCount > 1);
  moreBadgeDot.dataset.kind = (hasOtherPending || waiting) ? "warn" : "accent";

  const lost = hasControl && !active;
  hasControl = active;
  if (lost) {
    controls.release(true);
    keyboard.close();
  }
  liveScreen.dataset.control = String(active);
  liveScreen.tabIndex = active ? 0 : -1;
  touchMode.disabled = !active;
  keyboardButton.disabled = !active;
  if (attachmentSelection && !canCompleteAttachment(attachmentSelection)) attachmentSelection = null;
  if (attachmentUpload && !canCompleteAttachment(attachmentUpload)) {
    const upload = attachmentUpload;
    attachmentUpload = null;
    upload.controller.abort();
    showInputFeedback("共享窗口或控制权已变化，附件结果未确认。请先查看 Windows。");
  }
  renderInputActions();
}

function renderDeviceList(ctrl, online, haveControl) {
  const devices = Array.isArray(ctrl?.devices) ? ctrl.devices : [];
  const signature = JSON.stringify({devices, online, haveControl, controlBusy});
  if (signature === lastDeviceListSignature) return;
  lastDeviceListSignature = signature;
  const fragment = document.createDocumentFragment();
  for (const device of devices) {
    const row = document.createElement("li");
    row.className = "device-row";
    row.dataset.owner = String(Boolean(device.isOwner));
    const info = document.createElement("div");
    info.className = "device-info";
    const title = document.createElement("span");
    title.className = "device-title";
    title.textContent = device.name || "未命名设备";
    const meta = document.createElement("span");
    meta.className = "device-meta";
    if (device.isSelf) {
      const selfTag = document.createElement("span");
      selfTag.className = "device-tag";
      selfTag.textContent = "本机";
      meta.append(selfTag);
    }
    const roleTag = document.createElement("span");
    roleTag.className = "device-tag" + (device.isOwner ? " is-owner" : device.isPending ? " is-pending" : "");
    roleTag.textContent = device.isOwner ? "控制中" : device.isPending ? "申请接管中" : "观看中";
    meta.append(roleTag);
    info.append(title, meta);
    row.append(info);

    const actions = document.createElement("div");
    actions.className = "device-actions";
    if (online && haveControl && !device.isSelf) {
      if (device.isPending) {
        const approveBtn = document.createElement("button");
        approveBtn.type = "button";
        approveBtn.className = "primary compact-action";
        approveBtn.textContent = "同意";
        approveBtn.disabled = controlBusy;
        approveBtn.addEventListener("click", () => { void changeControl("approve"); });
        const denyBtn = document.createElement("button");
        denyBtn.type = "button";
        denyBtn.className = "compact-action";
        denyBtn.textContent = "拒绝";
        denyBtn.disabled = controlBusy;
        denyBtn.addEventListener("click", () => { void changeControl("deny"); });
        actions.append(approveBtn, denyBtn);
      } else {
        const transferBtn = document.createElement("button");
        transferBtn.type = "button";
        transferBtn.className = "compact-action";
        transferBtn.textContent = "移交控制";
        transferBtn.disabled = controlBusy;
        transferBtn.addEventListener("click", () => {
          claimOnConnect = false;
          void changeControl("transfer", {targetId: device.id});
        });
        actions.append(transferBtn);
      }
    }
    if (actions.childElementCount) row.append(actions);
    fragment.append(row);
  }
  deviceList.replaceChildren(fragment);
}

function renderAudio() {
  if (!state?.paired) return;
  const settings = state.audio;
  const enabled = Boolean(connectionOpen() && settings?.enabled && audioUnlocked);
  const original = Boolean(currentOriginal);
  soundButton.hidden = original;
  soundButton.disabled = soundBusy || !connectionOpen() || !state.sharing || !settings?.supported;
  soundButton.setAttribute("aria-pressed", String(enabled));
  const soundAction = soundBusy ? "正在切换声音" : enabled ? "关闭声音"
    : settings?.enabled && !audioUnlocked ? "恢复声音" : "开启声音";
  labelButton(soundButton, soundAction);
  sheetSoundButton.disabled = soundButton.disabled;
  sheetSoundButton.setAttribute("aria-pressed", String(enabled));
  sheetSoundLabel.textContent = soundAction;
  localSound.checked = localPreference;
  localSound.disabled = !settings?.supported || soundBusy || muteBusy;
  message("audio-device", settings?.deviceName || "尚未识别到 Windows 输出设备");
  const detail = audioError || (!settings?.supported ? settings?.detail || "此共享窗口没有可用的应用声音。"
    : settings.detail || (original ? "已切换到原片音轨。"
    : enabled && !audioReady ? "正在等待窗口声音，Windows 输出保持原状态。"
    : enabled && !localPreference && !ownsControl() ? "接手控制后可静音 Windows 输出。"
    : enabled && settings.localPlayback === false ? "Windows 输出已静音。"
    : enabled ? "正在播放窗口声音。" : ""));
  message("audio-status", detail, Boolean(audioError));
  liveStream.sound({enabled, listen: enabled && !original, level: Number($("live-volume").value) / 100});
}

async function syncLocalOutput() {
  const settings = state?.audio;
  if (!connectionOpen() || !ownsControl() || !settings?.enabled || soundBusy || muteBusy) return;
  const desired = localPreference || !audioUnlocked || !audioReady;
  if (desired === (settings.localPlaybackRequested ?? settings.localPlayback)) return;
  muteBusy = true;
  renderAudio();
  try {
    await update("/api/audio", {localPlayback: desired});
  } catch (error) {
    audioError = error.message;
  } finally {
    muteBusy = false;
    renderAudio();
  }
}

function switchTransport(target, jpegPreview = false) {
  if (!connectionOpen() || !windowGeneration || state.window?.switching || windowSwitchRequest
    || switchingTransport || target === transport) return false;
  const keepPlayback = jpegPreview || (target === "jpeg" && transport === "fmp4" && state.preview === true);
  if (!keepPlayback) controls.release(true);
  const request = {type: "transport", transport: target, generation: windowGeneration};
  if (jpegPreview) request.preview = "jpeg";
  if (!sendSocket(request)) return false;
  nextTransport = target;
  switchingTransport = target;
  if (!keepPlayback) {
    audioRebinding = true;
    mediaGeneration = 0;
    liveStream.stop(canReceiveWindowPicture() && frame?.generation === windowGeneration ? windowGeneration : undefined);
  }
  render();
  transportTimer = setTimeout(() => {
    switchingTransport = "";
    nextTransport = transport;
    mediaGeneration = windowGeneration;
    if (keepPlayback) {
      if (jpegPreview) rememberTcpVideoFailure();
      showInputFeedback("视频模式暂未就绪。", true);
      render();
    } else {
      showVideoFault("未能切换实时画面。");
    }
  }, 3600);
  return true;
}

function showVideoFault(text) {
  audioRebinding = true;
  liveStream.stop();
  videoError = text;
  render();
}

function transportFault(mode) {
  if (mode !== transport || switchingTransport || failedTransports.has(mode)) return;
  if (mode === "fmp4" && state.preview) {
    rememberTcpVideoFailure();
    showInputFeedback("浏览器暂时无法播放 TCP 视频，正在使用兼容画面。");
  }
  failedTransports.add(mode);
  const fallback = compatibilityModes.find((candidate) => !failedTransports.has(candidate) && !(candidate === "fmp4" && tcpVideoRejected));
  if (fallback && switchTransport(fallback)) return;
  showVideoFault("实时画面暂不可用。");
}

function startTransport(mode, preview) {
  if (!windowGeneration || !playbackModes.includes(mode)
    || (mode === transport && mediaGeneration === windowGeneration)
    || (switchingTransport && mode !== switchingTransport)) return;
  clearTimeout(transportTimer);
  switchingTransport = "";
  transport = mode;
  mediaGeneration = windowGeneration;
  nextTransport = mode;
  if (mode === "fmp4") tcpVideoTried = true;
  if (mode === "webcodecs" && supportsWebCodecs) {
    liveStream.startWebCodecs(mediaGeneration, preview);
    openVideoSocket();
  } else if (mode === "webcodecs") {
    closeVideoSocket();
    transportFault(mode);
  } else if (mode === "webrtc") {
    closeVideoSocket();
    void liveStream.startPeer(mediaGeneration);
  } else if (mode === "fmp4" && supportsFmp4) {
    closeVideoSocket();
    liveStream.startFmp4(undefined, mediaGeneration, preview);
  } else if (mode === "fmp4") {
    closeVideoSocket();
    transportFault(mode);
  } else {
    closeVideoSocket();
    liveStream.startJpeg(mediaGeneration);
    if (frame?.timing.path === "preview") frame = {...frame, timing: {...frame.timing, path: "jpeg"}};
  }
}

function acceptState(next, fromSocket = false) {
  const previous = state;
  state = next;
  revision++;
  hostReachable = true;
  const nextGeneration = generationOf(next.window?.generation);
  if (next.paired && ((next.version && next.version !== clientVersion) || (next.sharing && !nextGeneration))) {
    incompatibleVersion = true;
  }
  if (next.window?.switching) audioRebinding = true;
  if (nextGeneration !== windowGeneration) {
    pendingActionTime = actionTime = null;
    autoClaimed = false;
    clearWindowFit();
    confirmedFitActive = null;
    localWindowFit = null;
    controls.resetView();
    setViewToolsVisible(true);
    keyboard.close();
    windowGeneration = nextGeneration;
    mediaGeneration = 0;
    if (windowSwitchRequest && windowSwitchRequest.generation !== nextGeneration) windowSwitchRequest = null;
    audioRebinding = true;
    clearTimeout(transportTimer);
    switchingTransport = "";
    transport = "";
    tcpVideoTried = false;
    failedTransports.clear();
    frame = null;
    liveStream.stop();
    if (windowPicker.open) dismissWindowPicker();
  } else if (!windowPictureBlocked(previous) && windowPictureBlocked(next)) {
    frame = null;
    autoClaimed = false;
    audioRebinding = true;
    audioReady = false;
    sendAudioReadiness(false);
    liveStream.discardPicture();
  } else if (fromSocket && previous?.window?.switching && !next.window?.switching) {
    if (windowSwitchRequest?.generation === nextGeneration) {
      windowSwitchRequest = null;
      showInputFeedback("切换未完成，仍显示原窗口。", true);
    }
    audioRebinding = false;
    if (audioReady) sendAudioReadiness(true);
    void syncLocalOutput();
  }
  if (fromSocket && (next.window?.fitActive === confirmedFitActive || !ownsControl())) confirmedFitActive = null;
  if (previous?.clientId && previous.control?.ownerId === previous.clientId && !ownsControl()) {
    clearWindowFit();
    localWindowFit = null;
  }
  if (previous?.paired && !next.paired) {
    controls.release(true);
    keyboard.close();
    closeControlSheet();
    closeOriginal(false);
    closeFullScreen(liveView);
    closeSocket();
    setFileBrowser(false);
    reviewMarker = "";
    $("review-marker").hidden = true;
    renderMedia([]);
    message("pair-message", "配对已失效，请从 Windows 取得新配对码。");
  }
  if (ownsControl() && previous?.audio?.localPlaybackRequested === false && next.audio?.localPlaybackRequested
    && next.audio?.enabled && !soundBusy && !muteBusy && !audioRebinding) localPreference = true;
  if (previous?.sharing && !next.sharing) {
    keyboard.close();
    closeOriginal(false);
    closeFullScreen(liveView);
    transport = "";
    liveStream.stop();
  }
  if (fromSocket && connectionOpen() && !incompatibleVersion && next.paired && next.sharing) {
    startTransport(next.transport, next.preview === true);
    liveStream.setPreview(next.preview === true);
  }
  if (previous?.window?.width !== next.window?.width || previous?.window?.height !== next.window?.height) {
    controls.release();
  }
  if (previous?.window && (previous.window.id ?? previous.window.title) !== (next.window?.id ?? next.window?.title)) {
    keyboard.close();
    autoClaimed = false;
  }
  render();
  tryAutomaticControl();
}

function tryAutomaticControl() {
  if (connectionOpen() && state?.sharing && claimableWindow() && !state.control?.ownerId
    && claimOnConnect && !autoClaimed && !controlBusy && !document.hidden) {
    autoClaimed = true;
    void changeControl("claim", {auto: true});
  }
}

function closeVideoSocket() {
  clearTimeout(videoSocketTimer);
  videoSocketTimer = 0;
  const previous = videoSocket;
  videoSocket = null;
  if (previous?.readyState === WebSocket.OPEN || previous?.readyState === WebSocket.CONNECTING) previous.close();
}

function openVideoSocket() {
  if (pausedForPage || !connectionOpen() || transport !== "webcodecs" || videoSocket) return;
  clearTimeout(videoSocketTimer);
  videoSocketTimer = 0;
  const url = new URL("/ws-video", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("v", clientVersion);
  const current = new WebSocket(url);
  current.binaryType = "arraybuffer";
  videoSocket = current;
  current.addEventListener("message", ({data}) => {
    if (videoSocket !== current) return;
    lastMessage = Date.now();
    if (data instanceof ArrayBuffer && data.byteLength > 5 && mediaGeneration === windowGeneration
      && canReceiveWindowPicture() && new DataView(data).getUint32(1, true) === mediaGeneration) {
      liveStream.packet(data, 5);
    }
  });
  current.addEventListener("close", () => {
    if (videoSocket !== current) return;
    videoSocket = null;
    if (connectionOpen() && transport === "webcodecs" && !pausedForPage) {
      videoSocketTimer = setTimeout(() => {
        videoSocketTimer = 0;
        openVideoSocket();
      }, 600);
    }
  });
}

function closeSocket() {
  closeVideoSocket();
  const previous = socket;
  cancelAttachmentWork();
  clearWindowFit();
  confirmedFitActive = null;
  localWindowFit = null;
  controls.resetView();
  setViewToolsVisible(true);
  socket = null;
  retryConnection = null;
  if (touchInput.matches) nextTransport = preferredTransport;
  socketConfirmed = false;
  pendingPing = controlRtt = bestClockOffset = null;
  pendingActionTime = actionTime = null;
  if (pausedForPage) connectionStartedAt = null;
  else if (firstPicture) connectionStartedAt = performance.now();
  firstPicture = null;
  if (firstPictureCheck) cancelAnimationFrame(firstPictureCheck);
  firstPictureCheck = 0;
  keyboard.close();
  if (windowPicker.open) dismissWindowPicker();
  closeWindowPickerButton.disabled = false;
  windowGeneration = 0;
  mediaGeneration = 0;
  windowSwitchRequest = null;
  transport = "";
  tcpVideoTried = false;
  switchingTransport = "";
  revision++;
  clearInterval(heartbeat);
  clearTimeout(socketWatchdog);
  clearTimeout(transportTimer);
  if (previous?.readyState === WebSocket.OPEN || previous?.readyState === WebSocket.CONNECTING) previous.close();
  audioUnlocked = false;
  audioReady = false;
  audioRebinding = false;
  audioError = "";
  autoClaimed = false;
  liveStream.stop();
}

function scheduleReconnect(tryAuthorizedSocket = false) {
  if (reconnectTimer || pausedForPage || connectedInAnotherTab) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = 0;
    void connect(tryAuthorizedSocket);
  }, reconnectDelay);
  reconnectDelay = Math.min(5000, reconnectDelay * 1.7);
}

async function connect(tryAuthorizedSocket = false) {
  if (pausedForPage || socket || connectedInAnotherTab || checkingState) return;
  connectionStartedAt ??= performance.now();
  const mayOpenSocket = pairedPageHint || (tryAuthorizedSocket && state?.paired && state.sharing);
  pairedPageHint = false;
  if (mayOpenSocket && !incompatibleVersion) {
    openSocket();
    return;
  }
  checkingState = true;
  try {
    const next = await request("/api/state");
    if (pausedForPage || socket) return;
    incompatibleVersion = Boolean(next.paired && ((next.version && next.version !== clientVersion)
      || (next.sharing && !generationOf(next.window?.generation))));
    acceptState(next);
    if (next.paired && !incompatibleVersion) openSocket();
    else reconnectDelay = 650;
  } catch (error) {
    if (!state?.paired) {
      hostReachable = false;
      connection.dataset.state = "offline";
      connection.textContent = "未连接";
      message("pair-message", error.message, true);
      pairCode.disabled = true;
      pairDeviceName.disabled = true;
      pairButton.disabled = true;
    } else {
      render();
    }
    scheduleReconnect();
  } finally {
    checkingState = false;
  }
}

function openSocket() {
  if (pausedForPage || socket) return;
  connectionStartedAt ??= performance.now();
  const url = new URL("/ws", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("transport", nextTransport);
  url.searchParams.set("compat", compatibilityModes[0]);
  if (nextTransport === "webrtc") url.searchParams.set("preview", "jpeg");
  if (claimOnConnect && !document.hidden) url.searchParams.set("control", "claim");
  url.searchParams.set("v", clientVersion);
  const current = new WebSocket(url);
  current.binaryType = "arraybuffer";
  socket = current;
  socketWatchdog = setTimeout(() => current.close(), 8000);
  current.addEventListener("open", () => {
    if (socket !== current) return;
    if (document.hidden && url.searchParams.get("control") === "claim") sendSocket({type: "cancel-auto-claim"});
    lastMessage = Date.now();
    sendPing();
    heartbeat = setInterval(() => {
      if (Date.now() - lastMessage >= 9500) {
        current.close();
        return;
      }
      sendPing();
      renderConnectionTiming();
      if (socketConfirmed && !document.hidden && Date.now() >= nextMediaCheck) void fetchMedia();
    }, 3000);
  });
  current.addEventListener("message", ({data}) => {
    if (socket !== current) return;
    lastMessage = Date.now();
    if (data instanceof ArrayBuffer) {
      if (data.byteLength > 5 && mediaGeneration === windowGeneration && canReceiveWindowPicture()
        && new DataView(data).getUint32(1, true) === mediaGeneration) liveStream.packet(data, 5);
      return;
    }
    let incoming;
    try { incoming = JSON.parse(data); } catch { return; }
    switch (incoming.type) {
      case "state": {
        if (typeof incoming.state?.paired !== "boolean") break;
        const first = !socketConfirmed;
        socketConfirmed = true;
        if (first) {
          clearTimeout(socketWatchdog);
          connectedBefore = true;
        }
        reconnectDelay = 650;
        acceptState(incoming.state, true);
        break;
      }
      case "pong":
        receivePong(incoming);
        break;
      case "stream":
        if (!state.window?.switching && incoming.generation === mediaGeneration && mediaGeneration === windowGeneration
          && transport === "fmp4" && !switchingTransport && !videoError) liveStream.startFmp4(incoming, mediaGeneration);
        break;
      case "answer":
      case "ice":
        if (incoming.generation === mediaGeneration && mediaGeneration === windowGeneration) void liveStream.remoteSignal(incoming);
        break;
      case "rtc-error":
        if (incoming.generation === mediaGeneration && mediaGeneration === windowGeneration && transport === "webrtc") {
          transportFault("webrtc");
        }
        break;
      case "media":
        void fetchMedia();
        break;
      case "control-denied":
        notice(incoming.reason || (incoming.byName ? `${incoming.byName} 未同意接管控制。` : "未同意接管控制。"));
        break;
      case "control-taken":
        claimOnConnect = false;
        keyboard.close();
        controls.release(true);
        notice(`${incoming.byName || "另一台设备"} 已接管控制，当前为观看模式。`, false, {reclaimable: true});
        break;
      case "control-granted":
        claimOnConnect = true;
        showInputFeedback(incoming.fromName ? `${incoming.fromName} 已将控制权移交给你。` : "已获得控制权。");
        break;
      case "input-result":
        if (incoming.generation === windowGeneration && windowGeneration) {
          receiveActionTime(incoming);
          if (!windowFitResult(incoming) && !keyboard.result(incoming)
            && incoming.ok !== true && incoming.reason && !currentOriginal) {
            showInputFeedback(incoming.reason, true);
          }
        }
        break;
      case "edit-focus":
        if (incoming.generation === windowGeneration && windowGeneration && !incoming.editToken) keyboard.invalidate(incoming.token);
        break;
    }
  });
  current.addEventListener("close", ({code}) => {
    if (socket !== current) return;
    const wasConfirmed = socketConfirmed;
    const retryMode = retryConnection?.socket === current && code === 1000 ? retryConnection.mode : "";
    closeSocket();
    controls.release();
    if (code === 4011) {
      incompatibleVersion = true;
      render();
      return;
    }
    if (code === 4003) {
      acceptState({paired: false, sharing: false});
      return;
    }
    if (code === 4009) connectedInAnotherTab = true;
    if (code === 4001) {
      acceptState({...state, sharing: false});
      notice("Windows 已结束共享。");
    }
    if (currentOriginal) {
      originalVideo.pause();
      message("review-status", "连接中断，原片已暂停。");
    }
    render();
    if (retryMode) {
      nextTransport = retryMode;
      openSocket();
    }
    else scheduleReconnect(wasConfirmed && code !== 4001);
  });
}

async function changeControl(action, extra = {}) {
  if (controlBusy || !connectionOpen()) return;
  controlBusy = true;
  if (action === "release" || action === "transfer" || action === "approve") {
    keyboard.close();
    controls.release(true);
  }
  renderControl();
  try {
    await update("/api/control", {action, ...extra});
    if (action === "claim" && !extra.auto) {
      claimOnConnect = true;
      if (ownsControl()) showInputFeedback("已接管控制。");
    } else if (action === "release" || action === "transfer" || action === "approve") {
      claimOnConnect = false;
      if (action === "transfer") showInputFeedback("已移交控制权。");
    } else if (action === "cancel") {
      showInputFeedback("已取消接管申请。");
    }
  } catch (error) {
    if (error.status === 409 && action === "claim" && !extra.auto) {
      notice(error.message || "已申请控制，等待批准。");
      void update("/api/state").catch(() => {});
    } else if (!extra.auto) {
      notice(error.message, true);
    }
  } finally {
    controlBusy = false;
    renderControl();
  }
}

pairCode.addEventListener("input", () => {
  pairCode.value = pairCode.value.replace(/[^0-9]/g, "").slice(0, 6);
  message("pair-message");
});

const qrPair = /^#pair=([0-9]{6})$/.exec(location.hash);
if (qrPair) {
  pairCode.value = qrPair[1];
  history.replaceState(history.state, "", location.pathname + location.search);
}

$("reconnect-button").addEventListener("click", () => {
  connectedInAnotherTab = false;
  render();
  void connect();
});

$("pair-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (pairBusy || !hostReachable || !/^[0-9]{6}$/.test(pairCode.value)) return;
  pairBusy = true;
  connectionStartedAt = performance.now();
  firstPicture = null;
  connectedBefore = false;
  message("pair-message");
  render();
  const chosenName = pairDeviceName.value.trim() || detectDeviceName();
  try { localStorage.setItem(deviceNameKey, chosenName); } catch {}
  try {
    await update("/api/pair", {code: pairCode.value, deviceName: chosenName});
    if (!state?.paired) throw new Error("配对未完成，请重试。");
    claimOnConnect = true;
    pairCode.value = "";
    if (!incompatibleVersion) openSocket();
  } catch (error) {
    message("pair-message", error.message, true);
  } finally {
    pairBusy = false;
    render();
  }
});

controlButton.addEventListener("click", () => {
  claimOnConnect = true;
  void changeControl("claim");
});
cancelControlButton.addEventListener("click", () => {
  void changeControl("cancel");
});
reclaimButton.addEventListener("click", () => {
  sessionNoticeWrap.hidden = true;
  claimOnConnect = true;
  void changeControl("claim");
});
approvePendingButton.addEventListener("click", () => {
  void changeControl("approve");
});
denyPendingButton.addEventListener("click", () => {
  void changeControl("deny");
});
sheetClaimButton.addEventListener("click", () => {
  closeControlSheet();
  claimOnConnect = true;
  void changeControl("claim");
});
releaseControl.addEventListener("click", () => {
  claimOnConnect = false;
  closeControlSheet();
  void changeControl("release");
});
renameForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = deviceNameInput.value.trim();
  if (renameBusy || !connectionOpen() || !name) return;
  renameBusy = true;
  renderControl();
  try {
    await update("/api/device", {name});
    try { localStorage.setItem(deviceNameKey, name); } catch {}
    showInputFeedback("设备名称已更新。");
  } catch (error) {
    showInputFeedback(error.message, true);
  } finally {
    renameBusy = false;
    renderControl();
  }
});
openSheetButton.addEventListener("click", openControlSheet);
controlBadge.addEventListener("click", openControlSheet);
closeSheetButton.addEventListener("click", closeControlSheet);
hideViewTools.addEventListener("click", () => setViewToolsVisible(false));
sheetHideToolsButton.addEventListener("click", () => {
  closeControlSheet();
  setViewToolsVisible(false);
});
sheetSoundButton.addEventListener("click", () => soundButton.click());
sheetExpandButton.addEventListener("click", () => {
  closeControlSheet();
  void toggleFullScreen(liveView);
});
sheetShortcutsButton.addEventListener("click", () => {
  closeControlSheet();
  shortcutsButton.click();
});
edgeInsetGroup.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-edge-inset]");
  if (!button) return;
  applyEdgeInset(button.dataset.edgeInset);
});
bindDialogBackdropClose(controlSheet, closeControlSheet);
bindDialogBackdropClose(windowPicker, () => {
  if (!closeWindowPickerButton.disabled) dismissWindowPicker();
});
bindDialogBackdropClose(shortcutPicker, () => shortcutPicker.close());

$("retry-transport").addEventListener("click", () => {
  closeControlSheet();
  if (!connectionOpen()) return;
  const mode = supportsWebCodecs ? "webcodecs"
    : (supportsDirectVideo && transport !== "webrtc" ? "webrtc" : preferredTransport);
  retryConnection = {socket, mode};
  socket.close(1000);
});
$("try-video-tcp").addEventListener("click", () => {
  if (!connectionOpen() || !pictureMatches(state?.window)) return;
  if (transport === "jpeg" && supportsWebCodecs) {
    if (switchTransport("webcodecs", false)) showInputFeedback("正在切换极速原画模式。");
  } else if (canTryTcpVideo()) {
    if (switchTransport("fmp4", true)) showInputFeedback("正在尝试视频模式，仍可使用当前画面。");
  } else if ((transport === "fmp4" || transport === "webcodecs") && !state.preview) {
    switchTransport("jpeg");
  }
  closeControlSheet();
});
document.addEventListener("pointerdown", ({target}) => {
  if (!liveScreen.contains(target)) controls.cancelScrollMotion();
});
showLatencyOverlay.addEventListener("change", () => renderConnectionTiming());

quality.addEventListener("change", async () => {
  const fps = Number(quality.value);
  qualityBusy = true;
  render();
  try {
    await update("/api/quality", {fps});
  } catch (error) {
    notice(error.message, true);
  } finally {
    qualityBusy = false;
    render();
  }
});

soundButton.addEventListener("click", async () => {
  if (soundBusy || !connectionOpen()) return;
  const current = socket;
  const turnOff = state.audio?.enabled && audioUnlocked;
  soundBusy = true;
  audioError = "";
  renderAudio();
  try {
    if (!turnOff) {
      audioUnlocked = await liveStream.unlockAudio();
      if (current !== socket || !connectionOpen()) return;
      if (!audioUnlocked) throw new Error("浏览器还未允许播放声音。请再点一次开启。");
      audioReady = false;
      await update("/api/audio", {enabled: true, localPlayback: true});
    } else {
      await update("/api/audio", {enabled: false});
      audioUnlocked = false;
      audioReady = false;
    }
  } catch (error) {
    audioError = error.message;
    notice(audioError, true);
  } finally {
    soundBusy = false;
    renderAudio();
    void syncLocalOutput();
  }
});

localSound.addEventListener("change", () => {
  localPreference = localSound.checked;
  audioError = "";
  renderAudio();
  void syncLocalOutput();
});
$("live-volume").addEventListener("input", renderAudio);
touchMode.addEventListener("click", () => {
  const enabled = touchMode.getAttribute("aria-pressed") !== "true";
  touchMode.setAttribute("aria-pressed", String(enabled));
  labelButton(touchMode, enabled ? "关闭触控拖动模式" : "启用触控拖动模式");
  controls.setTouchDrag(enabled);
  renderControl();
  showInputFeedback(enabled ? "用一根手指滑动即可拖动窗口。" : "");
});

function showInputFeedback(value, error = false, persistent = false) {
  clearTimeout(inputFeedbackTimer);
  message("input-feedback", value, error);
  inputFeedback.hidden = !value;
  if (value && !persistent) inputFeedbackTimer = setTimeout(() => { inputFeedback.hidden = true; }, 4400);
}

function canPasteAttachment() {
  return canControl() && state.window?.state === "ready" && !keyboard.password;
}

function attachToCurrentWindow() {
  return {socket, generation: windowGeneration};
}

function canCompleteAttachment(scope) {
  return Boolean(scope && scope.socket === socket && scope.generation === windowGeneration && canPasteAttachment());
}

function cancelAttachmentWork() {
  attachmentSelection = null;
  if (!attachmentUpload) return;
  const upload = attachmentUpload;
  attachmentUpload = null;
  upload.controller.abort();
  showInputFeedback("共享连接已变化，附件结果未确认。请先查看 Windows。");
}

function renderInputActions() {
  sendEditButton.hidden = !keyboard.showSubmit;
  sendEditButton.disabled = !keyboard.canSubmit || Boolean(attachmentUpload);
  const canUseShortcuts = canControl() && state.window?.state === "ready" && !keyboard.password && !attachmentUpload;
  shortcutsButton.disabled = !canUseShortcuts;
  sheetShortcutsButton.disabled = !canUseShortcuts;
  attachmentButton.disabled = !canPasteAttachment() || Boolean(attachmentUpload);
  for (const button of shortcutPicker.querySelectorAll("[data-shortcut]")) button.disabled = !canUseShortcuts;
  if (shortcutPicker.open && !canUseShortcuts) shortcutPicker.close();
}

async function pasteAttachment(file, scope) {
  if (!file || attachmentUpload) return;
  if (!canCompleteAttachment(scope)) {
    showInputFeedback("请先激活要贴入附件的共享窗口。", true);
    return;
  }
  if (!file.size || file.size > 32 * 1024 * 1024) {
    showInputFeedback("请选择 32 MB 以内的非空文件。", true);
    return;
  }
  const controller = new AbortController();
  const upload = {...scope, controller};
  attachmentUpload = upload;
  const timeout = setTimeout(() => controller.abort(), 90_000);
  renderInputActions();
  showInputFeedback("正在贴入附件…", false, true);
  try {
    const response = await fetch("/api/attachment", {
      method: "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Lan-Window-Generation": String(scope.generation),
        "X-Lan-Window-Filename": encodeURIComponent(file.name),
      },
      body: file,
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.ok !== true) throw new Error(result?.error || "Windows 未能贴入此附件。");
    if (attachmentUpload === upload && canCompleteAttachment(scope)) showInputFeedback("已向共享窗口派发粘贴。");
  } catch (error) {
    if (attachmentUpload === upload) {
      const text = error.name === "AbortError" || error instanceof TypeError
        ? "附件结果未确认，请先查看 Windows 窗口。" : error.message;
      showInputFeedback(text, true);
    }
  } finally {
    clearTimeout(timeout);
    if (attachmentUpload === upload) attachmentUpload = null;
    renderInputActions();
  }
}

const shortcutKeys = {
  pageUp: [["PageUp", "PageUp"]],
  pageDown: [["PageDown", "PageDown"]],
  undo: [["ControlLeft", "Control"], ["KeyZ", "z"]],
  copy: [["ControlLeft", "Control"], ["KeyC", "c"]],
  paste: [["ControlLeft", "Control"], ["KeyV", "v"]],
};

function runShortcut(name) {
  const keys = shortcutKeys[name];
  if (!keys || !canControl() || state.window?.state !== "ready" || keyboard.password || attachmentUpload) return false;
  controls.release();
  for (const action of ["down", "up"]) {
    const sequence = action === "up" ? [...keys].reverse() : keys;
    for (const [code, key] of sequence) {
      if (!sendInput({kind: "key", action, code, key, repeat: false})) {
        sendInput({kind: "releaseAll"});
        return false;
      }
    }
  }
  return true;
}

function pickerStatus(text = "", error = false) {
  message("window-picker-status", text, error);
  $("window-picker-status").hidden = !text;
}

function discardWindowOptions() {
  windowListRevision++;
  windowOptions.replaceChildren();
  pickerStatus();
}

function dismissWindowPicker() {
  discardWindowOptions();
  windowPicker.close();
}

async function loadWindowOptions(failure = "") {
  const token = ++windowListRevision;
  if (!windowPicker.open || !canSwitchWindow()) return;
  windowOptions.replaceChildren();
  pickerStatus(failure || "正在读取可切换的窗口…", Boolean(failure));
  try {
    const result = await request("/api/windows");
    if (token !== windowListRevision || !windowPicker.open || !canSwitchWindow()) return;
    if (result.generation !== windowGeneration || !Array.isArray(result.windows)) {
      pickerStatus("窗口列表已变化，请关闭后重新打开。", true);
      return;
    }
    let alternatives = 0;
    const items = document.createDocumentFragment();
    for (const item of result.windows) {
      if (typeof item?.id !== "string" || typeof item.title !== "string") continue;
      const row = document.createElement("li");
      const button = document.createElement("button");
      const title = document.createElement("span");
      button.type = "button";
      button.className = "window-option";
      title.textContent = item.title;
      button.append(title);
      if (item.active === true) {
        button.disabled = true;
        button.setAttribute("aria-current", "true");
        const current = document.createElement("span");
        current.className = "window-current";
        current.textContent = "当前";
        button.append(current);
      } else {
        alternatives++;
        button.addEventListener("click", () => { void selectOtherWindow(item.id, result.generation); });
      }
      row.append(button);
      items.append(row);
    }
    pickerStatus(failure || (alternatives ? "" : items.childElementCount ? "目前只有这个窗口可用。" : "主机目前没有可选窗口。"), Boolean(failure));
    windowOptions.replaceChildren(items);
  } catch (error) {
    if (token === windowListRevision && windowPicker.open) {
      pickerStatus(error.status === 403 ? "主机当前不允许远程选择窗口。" : error.message, true);
    }
  }
}

async function selectOtherWindow(id, generation) {
  if (!windowPicker.open || !canSwitchWindow() || state.window?.switching || windowSwitchRequest || generation !== windowGeneration) return;
  keyboard.close();
  controls.release(true);
  const selectedSocket = socket;
  const requestState = {generation};
  windowSwitchRequest = requestState;
  closeWindowPickerButton.disabled = true;
  for (const button of windowOptions.querySelectorAll("button")) button.disabled = true;
  pickerStatus("正在切换窗口…");
  audioRebinding = true;
  sendAudioReadiness(false);
  render();
  try {
    const result = await update("/api/window", {id, generation});
    if (socket !== selectedSocket) return;
    if (windowSwitchRequest === requestState && !result.window?.switching) {
      windowSwitchRequest = null;
      if (result.window?.generation === generation) {
        audioRebinding = false;
        if (audioReady) sendAudioReadiness(true);
        throw new Error("切换未完成，仍显示原窗口。");
      }
    }
    if (windowPicker.open) dismissWindowPicker();
  } catch (error) {
    if (socket !== selectedSocket) return;
    if (windowSwitchRequest === requestState) windowSwitchRequest = null;
    if (windowGeneration === generation && !state.window?.switching) {
      audioRebinding = false;
      if (audioReady) sendAudioReadiness(true);
    }
    const detail = error.status === 404 ? "这个窗口已关闭，请选择其他窗口。" : error.message;
    if (windowPicker.open) void loadWindowOptions(detail);
    else showInputFeedback(detail, true);
  } finally {
    if (socket === selectedSocket) {
      closeWindowPickerButton.disabled = false;
      render();
    }
  }
}

windowSwitch.addEventListener("click", () => {
  if (!canSwitchWindow() || windowSwitch.disabled || windowPicker.open) return;
  keyboard.close();
  controls.release(true);
  closeControlSheet();
  if (typeof windowPicker.showModal !== "function") {
    showInputFeedback("此浏览器暂不能打开窗口列表。", true);
    return;
  }
  windowPicker.showModal();
  renderControl();
  void loadWindowOptions();
});
closeWindowPickerButton.addEventListener("click", dismissWindowPicker);
windowPicker.addEventListener("cancel", (event) => {
  if (closeWindowPickerButton.disabled) event.preventDefault();
});
windowPicker.addEventListener("close", () => {
  discardWindowOptions();
  renderControl();
  if (!windowSwitch.hidden && !windowSwitch.disabled) windowSwitch.focus({preventScroll: true});
});

function displayBytes(size) {
  if (!Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 ** 3) return `${(size / 1024 ** 2).toFixed(1)} MB`;
  return `${(size / 1024 ** 3).toFixed(1)} GB`;
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", {month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"});
function displayDate(stamp) {
  if (!stamp) return "";
  const date = new Date(typeof stamp === "number" && stamp < 1e11 ? stamp * 1000 : stamp);
  return Number.isNaN(date.getTime()) ? "" : dateFormat.format(date);
}

function mediaRow(item, version, ready, versionRow = false) {
  const row = document.createElement("div");
  row.className = "media-row";
  const icon = document.createElement("span");
  icon.className = "file-icon";
  icon.setAttribute("aria-hidden", "true");
  const label = document.createElement("div");
  label.className = "media-name";
  const name = document.createElement("b");
  name.textContent = versionRow ? displayDate(version.modifiedAt) || version.name || "历史版本" : item.name;
  const details = document.createElement("small");
  const extension = /\.([a-z0-9]{2,6})$/i.exec(version.name || item.name)?.[1]?.toUpperCase();
  details.textContent = [extension, displayBytes(version.size)].filter(Boolean).join(" · ");
  label.append(name, details);
  const play = document.createElement("button");
  play.type = "button";
  play.textContent = ready ? "播放" : "准备中";
  play.setAttribute("aria-label", `${ready ? "播放" : "正在准备"} ${name.textContent}`);
  if (version.id != null) {
    play.dataset.item = item.id;
    play.dataset.version = version.id;
  }
  play.disabled = !ready || !version.id;
  play.addEventListener("click", () => openOriginal(item, version));
  row.append(icon, label, play);
  return row;
}

function refreshCurrentMedia() {
  for (const button of mediaList.querySelectorAll("button[data-item]")) {
    const selected = button.dataset.item === currentOriginal?.item.id && button.dataset.version === currentOriginal?.version.id;
    button.textContent = selected ? "已打开" : button.disabled ? "准备中" : "播放";
    if (selected) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
  const item = mediaItems.find((entry) => entry.id === currentOriginal?.item.id);
  $("play-version").hidden = !(item?.state === "ready" && item.versionId && item.versionId !== currentOriginal?.version.id);
}

function renderMedia(items) {
  const signature = JSON.stringify(items);
  mediaItems = items;
  const empty = $("media-status");
  empty.hidden = Boolean(items.length);
  if (!items.length) message("media-status", "还没有已授权的原片。可在 Windows 上选择视频或导出目录。");
  if (signature === lastListData) return;
  lastListData = signature;
  const open = new Set([...mediaList.querySelectorAll("details[open]")].map((element) => element.dataset.item));
  const focused = document.activeElement;
  const activeItem = focused?.dataset.item;
  const activeVersion = focused?.dataset.version;
  const rows = document.createDocumentFragment();
  for (const item of items) {
    const row = document.createElement("li");
    const current = {id: item.versionId, name: item.name, mime: item.mime, size: item.size};
    row.append(mediaRow(item, current, item.state === "ready"));
    const older = (item.versions || []).filter((version) => item.state !== "ready" || version.id !== item.versionId);
    if (older.length) {
      const history = document.createElement("details");
      history.className = "media-versions";
      history.dataset.item = item.id;
      history.open = open.has(String(item.id));
      const summary = document.createElement("summary");
      summary.textContent = "历史版本";
      const versions = document.createElement("ul");
      for (const version of older) {
        const entry = document.createElement("li");
        entry.append(mediaRow(item, version, true, true));
        versions.append(entry);
      }
      history.append(summary, versions);
      row.append(history);
    }
    rows.append(row);
  }
  mediaList.replaceChildren(rows);
  if (activeItem) {
    const replacement = [...mediaList.querySelectorAll("[data-item]")].find((button) =>
      button.dataset.item === activeItem && button.dataset.version === activeVersion);
    replacement?.focus({preventScroll: true});
  }
  if (currentOriginal) {
    const currentItem = items.find((item) => item.id === currentOriginal.item.id);
    if (!currentItem || ![currentItem.versionId, ...(currentItem.versions || []).map((entry) => entry.id)].includes(currentOriginal.version.id)) {
      closeOriginal();
      notice("Windows 已取消对这个原片版本的共享。");
    }
  }
  refreshCurrentMedia();
}

async function fetchMedia(explicit = false) {
  if (!state?.paired || listBusy) return;
  const clientId = state.clientId;
  listBusy = true;
  $("refresh-media").disabled = true;
  if (explicit && !mediaItems.length) message("media-status", "正在读取已授权的原片。");
  try {
    const data = await request("/api/media");
    if (state?.paired && state.clientId === clientId) renderMedia(Array.isArray(data.items) ? data.items : []);
  } catch (error) {
    if (state?.paired && (explicit || !mediaItems.length)) {
      $("media-status").hidden = false;
      message("media-status", error.message, true);
    }
    if (error.status === 401 && socket && state?.paired) void update("/api/state").catch(() => {});
  } finally {
    nextMediaCheck = Date.now() + 5000;
    listBusy = false;
    $("refresh-media").disabled = false;
  }
}

function timecode(seconds) {
  seconds = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const minutes = Math.floor(seconds / 60);
  const tail = String(seconds % 60).padStart(2, "0");
  if (minutes < 60) return `${minutes}:${tail}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${tail}`;
}

function openOriginal(item, version) {
  if (!state?.paired || !version.id) return;
  if (item.id === currentOriginal?.item.id && version.id === currentOriginal?.version.id && !originalVideo.error) {
    playOriginal();
    return;
  }
  keyboard.close();
  closeControlSheet();
  currentOriginal = {item, version};
  setFileBrowser(false);
  closeFullScreen(liveView);
  renderAudio();
  reviewView.hidden = false;
  workspace.classList.add("is-original");
  $("review-name").textContent = version.name || item.name;
  $("review-name").title = $("review-name").textContent;
  $("review-quality").textContent = "";
  $("fullscreen-button").disabled = true;
  $("review-start").hidden = true;
  $("download").hidden = true;
  $("position").textContent = "0:00";
  message("review-status", "正在载入原片。");
  const path = `/media/${encodeURIComponent(item.id)}/${encodeURIComponent(version.id)}`;
  $("download").href = path + "?download=1";
  originalVideo.src = path;
  originalVideo.muted = false;
  playOriginal();
  render();
  refreshCurrentMedia();
  reviewView.scrollIntoView({block: "nearest"});
  $("back-button").focus({preventScroll: true});
}

function playOriginal() {
  const opened = currentOriginal;
  if (!opened) return;
  originalVideo.play().catch((error) => {
    if (currentOriginal !== opened || originalVideo.error || error.name === "AbortError") return;
    if (error.name === "NotSupportedError") {
      originalError();
    } else {
      $("review-start").hidden = false;
      message("review-status", "请点「播放原片」开始有声播放。");
    }
  });
}

function closeOriginal(focus = true) {
  if (!currentOriginal) return;
  if (originalVideo.readyState >= 1) reviewMarker = `${currentOriginal.item.name} · ${timecode(originalVideo.currentTime)}`;
  originalVideo.pause();
  currentOriginal = null;
  closeFullScreen();
  originalVideo.removeAttribute("src");
  originalVideo.load();
  reviewView.hidden = true;
  workspace.classList.remove("is-original");
  $("review-marker").hidden = !reviewMarker;
  $("review-marker").textContent = reviewMarker;
  $("review-marker").title = reviewMarker;
  render();
  refreshCurrentMedia();
  liveStream.play();
  if (focus) {
    liveScreen.scrollIntoView({block: "nearest"});
    (hasControl ? liveScreen : $("window-name")).focus({preventScroll: true});
  }
}

function originalError() {
  if (!currentOriginal) return;
  $("review-start").hidden = true;
  const code = originalVideo.error?.code;
  const format = currentOriginal.version.mime || currentOriginal.item.mime || "未知格式";
  message("review-status", code === 2 ? "原片连接中断，请检查 Windows 主机后重新播放。"
    : `浏览器无法播放此原片（${format}）。可下载后用本机播放器打开。`, true);
  $("download").hidden = false;
  if (code === 2) {
    const item = mediaItems.find((entry) => entry.id === currentOriginal?.item.id);
    if (!item) void fetchMedia();
  }
}

function loadedOriginal() {
  if (!currentOriginal) return;
  if (originalVideo.videoWidth && originalVideo.videoHeight) {
    message("review-quality", `${originalVideo.videoWidth} × ${originalVideo.videoHeight}`);
  }
  $("fullscreen-button").disabled = false;
}

function markPosition() {
  if (!currentOriginal) return;
  const time = timecode(originalVideo.currentTime);
  const duration = originalVideo.duration;
  message("position", Number.isFinite(duration) ? `${time} / ${timecode(duration)}` : time);
}

function isExpanded(view) {
  return document.fullscreenElement === view || view.classList.contains("fullscreen-fallback");
}

function windowFitActive() {
  return confirmedFitActive ?? state?.window?.fitActive === true;
}

function clearWindowFit() {
  clearTimeout(windowFitRequest?.timer);
  windowFitRequest = null;
}

function fitDimensions() {
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  const screen = liveScreen.getBoundingClientRect();
  const width = Math.min(screen.right, left + (viewport?.width || innerWidth)) - Math.max(screen.left, left);
  const availableHeight = viewport?.height || innerHeight;
  const height = Math.min(screen.bottom, top + availableHeight) - Math.max(screen.top, top);
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  if (short <= 0 || long / short > 5) return null;
  const scale = Math.min(8192 / long, Math.max(1, 160 / short));
  const scaledWidth = Math.round(width * scale);
  const scaledHeight = Math.round(height * scale);
  return {width: Math.min(scaledWidth, 5 * scaledHeight), height: Math.min(scaledHeight, 5 * scaledWidth)};
}

function requestWindowFit() {
  const restore = windowFitActive();
  const mayRestore = canRestoreWindowFit();
  if (windowFitRequest && !mayRestore) return;
  if (!mayRestore && (localWindowFit || controls.zoomed)) {
    localWindowFit = null;
    controls.resetView();
    renderLive();
    return;
  }
  if (restore ? !mayRestore : !canControl()) {
    showInputFeedback(ownsControl() ? "请等待实时画面后再试。" : "接手控制后可调整 Windows 窗口。", true);
    return;
  }
  if (!restore && keyboardViewportReduced) {
    showInputFeedback("收起手机键盘后可铺满画面。", true);
    return;
  }
  const size = restore ? null : fitDimensions();
  if (!restore && !size) {
    showInputFeedback("当前画面比例无法适配。调整浏览器窗口后可再试。", true);
    return;
  }
  controls.release(true);
  controls.resetView();
  keyboard.close();
  const id = sendInput(restore ? {kind: "restoreWindowFit"} : {kind: "fitWindow", ...size});
  if (!id) {
    showInputFeedback("未能向 Windows 发送调整请求。可检查连接后重试。", true);
    return;
  }
  clearWindowFit();
  const request = {id, generation: windowGeneration, restore, size};
  windowFitRequest = request;
  request.timer = setTimeout(() => {
    if (windowFitRequest === request) {
      request.stalled = true;
      render();
    }
  }, 6500);
  showInputFeedback("");
  render();
}

function windowFitResult(result) {
  const request = windowFitRequest;
  if (!request || result.id !== request.id || result.generation !== request.generation) return false;
  if (result.ok !== true) {
    clearWindowFit();
    showInputFeedback(result.reason || "Windows 未能调整此窗口。", true);
    render();
    return true;
  }
  const fit = result.fit;
  if (typeof fit?.applied !== "boolean" || !Number.isInteger(fit.width) || !Number.isInteger(fit.height)
    || fit.width <= 0 || fit.height <= 0) {
    request.stalled = true;
    render();
    return true;
  }
  request.fit = fit;
  const active = typeof result.fitActive === "boolean" ? result.fitActive : request.restore ? false : null;
  request.active = active ?? state.window?.fitActive === true;
  if (active !== null) confirmedFitActive = state.window?.fitActive === active ? null : active;
  if (!completeWindowFit()) render();
  return true;
}

function completeWindowFit() {
  const request = windowFitRequest;
  if (!request?.fit || !pictureMatches(request.fit)) return false;
  clearWindowFit();
  localWindowFit = !request.restore && !request.active
    ? {cover: !request.fit.applied, size: request.size} : null;
  if (!currentOriginal && !browsingFiles) {
    showInputFeedback(request.restore ? "已还原 Windows 原窗口。"
      : localWindowFit?.cover ? (touchInput.matches ? "Windows 窗口尺寸受限，已保持完整显示。" : "Windows 窗口的尺寸受限，已在此设备裁切铺满。")
      : request.active ? "已按屏幕比例调整 Windows 窗口。" : "Windows 窗口比例已匹配。");
  }
  render();
  return true;
}

function syncFitLayout() {
  const cover = Boolean(localWindowFit?.cover && !touchInput.matches && !keyboardShown);
  liveScreen.dataset.fit = cover ? "cover" : "contain";
  liveView.classList.toggle("fills-viewport", cover);
  const fittedWindow = localWindowFit || windowFitActive();
  const size = localWindowFit?.cover ? localWindowFit.size : fittedWindow && frame;
  const fitted = Boolean(size && !windowFitRequest && !currentOriginal && !browsingFiles);
  liveScreen.dataset.fitted = String(fitted);
  if (fitted) liveScreen.style.setProperty("--fitted-aspect", String(size.width / size.height));
}

function syncCursorArea() {
  if (liveScreen.dataset.cursorCaptured !== "true") return;
  if (controls.zoomed || liveScreen.dataset.fit === "cover") {
    liveCursorArea.style.inset = "0";
    return;
  }
  const rect = liveScreen.getBoundingClientRect();
  const ratio = frame.width / frame.height;
  const horizontal = Math.max(0, (rect.width - rect.height * ratio) / 2);
  const vertical = Math.max(0, (rect.height - rect.width / ratio) / 2);
  liveCursorArea.style.inset = `${vertical}px ${horizontal}px`;
}

function renderFitTool(zoomed) {
  const fitActive = windowFitActive();
  const fitted = Boolean(localWindowFit || zoomed || fitActive);
  const mayRestore = canRestoreWindowFit();
  liveFit.disabled = !mayRestore && Boolean(windowFitRequest || liveScreen.dataset.picture !== "true");
  liveFit.setAttribute("aria-pressed", String(fitted));
  labelButton(liveFit, fitActive && (!zoomed || mayRestore) ? "看全画面，恢复 Windows 窗口" : fitted ? "看全画面" : "铺满画面");
}

function layoutForKeyboard() {
  const viewport = window.visualViewport;
  const height = viewport?.height || innerHeight;
  const width = viewport?.width || innerWidth;
  const properties = {
    height, width, top: viewport?.offsetTop || 0, left: viewport?.offsetLeft || 0,
  };
  for (const [edge, value] of Object.entries(properties)) {
    const property = "--live-viewport-" + edge;
    const pixels = value + "px";
    if (document.documentElement.style.getPropertyValue(property) !== pixels) {
      document.documentElement.style.setProperty(property, pixels);
    }
  }
  const focused = keyboard.focus();
  if (Math.abs(restingViewportWidth - width) > 64) {
    restingViewportHeight = height;
    restingViewportWidth = width;
    keyboardViewportReduced = false;
  } else if (!focused && !keyboardViewportReduced) {
    restingViewportHeight = Math.max(restingViewportHeight, height);
  }
  keyboardViewportReduced = touchInput.matches && (focused || keyboardViewportReduced) && restingViewportHeight - height > 64;
  const openedKeyboard = !keyboardShown && focused && keyboardViewportReduced;
  keyboardShown = focused && keyboardViewportReduced;
  if (openedKeyboard && liveView.classList.contains("view-tools-hidden")) setViewToolsVisible(true);
  liveView.classList.toggle("keyboard-open", keyboardShown);
  keyboardButton.setAttribute("aria-pressed", String(keyboardShown));
  labelButton(keyboardButton, keyboardShown ? "收起键盘" : "键盘");
  syncFitLayout();
  controls.syncView(Boolean(keyboardShown || currentOriginal || browsingFiles));
  syncCursorArea();
  layoutFloatingHandle(false);
}

function syncFullScreen() {
  const liveExpanded = isExpanded(liveView);
  labelButton(liveExpand, liveExpanded ? "退出全屏" : "全屏");
  liveExpand.setAttribute("aria-expanded", String(liveExpanded));
  liveExpand.disabled = !frame && !liveExpanded;
  sheetExpandButton.disabled = liveExpand.disabled;
  sheetExpandButton.setAttribute("aria-pressed", String(liveExpanded));
  sheetExpandLabel.textContent = liveExpanded ? "退出全屏" : "全屏显示";
  message("fullscreen-button", isExpanded(reviewView) ? "退出全屏" : "全屏");
  document.documentElement.classList.toggle("viewport-fullscreen", Boolean(document.querySelector(".fullscreen-fallback")));
  setViewToolsVisible(true);
  if (!liveExpanded && localWindowFit?.cover) localWindowFit = null;
  controls.resetView();
  layoutForKeyboard();
  renderFitTool(controls.zoomed);
  renderControl();
  controls.release();
}

function closeFullScreen(view = reviewView) {
  if (document.fullscreenElement === view) void document.exitFullscreen().catch(() => {});
  if (view === reviewView && originalVideo.webkitDisplayingFullscreen) originalVideo.webkitExitFullscreen?.();
  if (view.classList.contains("fullscreen-fallback")) {
    view.classList.remove("fullscreen-fallback");
    syncFullScreen();
  }
}

async function toggleFullScreen(view) {
  if (isExpanded(view)) {
    closeFullScreen(view);
    return;
  }
  if (view.requestFullscreen) {
    try {
      await view.requestFullscreen();
      return;
    } catch { /* The native video fullscreen remains available on iPad. */ }
  }
  if (view === reviewView && originalVideo.webkitSupportsFullscreen && originalVideo.webkitEnterFullscreen) {
    try {
      originalVideo.webkitEnterFullscreen();
      return;
    } catch { /* Fit the browser viewport when native fullscreen is unavailable. */ }
  }
  if (!state?.paired || view.hidden || (view === liveView && currentOriginal)) return;
  view.classList.add("fullscreen-fallback");
  syncFullScreen();
}

for (const button of [keyboardButton, liveExpand, liveFit, sendEditButton, shortcutsButton]) {
  button.addEventListener("pointerdown", (event) => {
    if (keyboard.focus()) event.preventDefault();
  });
}
liveExpand.addEventListener("click", () => { void toggleFullScreen(liveView); });
liveFit.addEventListener("click", requestWindowFit);
keyboardButton.addEventListener("click", () => keyboard.toggle(keyboardShown));
sendEditButton.addEventListener("click", () => {
  if (attachmentUpload || !keyboard.submit()) showInputFeedback("请等待输入或附件完成后再发送。");
});
shortcutsButton.addEventListener("click", () => {
  controls.release();
  closeControlSheet();
  if (shortcutsButton.disabled) return;
  if (typeof shortcutPicker.showModal !== "function") {
    showInputFeedback("当前浏览器暂不能打开快捷菜单。", true);
    return;
  }
  shortcutPicker.showModal();
});
$("close-shortcuts").addEventListener("click", () => shortcutPicker.close());
shortcutPicker.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-shortcut]");
  if (!button || button.disabled) return;
  shortcutPicker.close();
  if (!runShortcut(button.dataset.shortcut)) showInputFeedback("请先激活共享窗口。", true);
});
attachmentButton.addEventListener("click", () => {
  if (!canPasteAttachment() || attachmentUpload) return;
  attachmentSelection = attachToCurrentWindow();
  attachmentInput.value = "";
  shortcutPicker.close();
  attachmentInput.click();
});
attachmentInput.addEventListener("cancel", () => { attachmentSelection = null; });
attachmentInput.addEventListener("change", () => {
  const file = attachmentInput.files?.[0];
  const selection = attachmentSelection;
  attachmentInput.value = "";
  attachmentSelection = null;
  void pasteAttachment(file, selection);
});
liveScreen.addEventListener("paste", (event) => {
  if (!event.isTrusted || event.target !== liveScreen) return;
  const file = event.clipboardData?.files?.[0];
  if (!file) return;
  event.preventDefault();
  void pasteAttachment(file, attachToCurrentWindow());
});
showViewTools.addEventListener("pointerdown", (event) => {
  if (event.button && event.pointerType !== "touch") return;
  const bounds = handleBounds();
  const rect = showViewTools.getBoundingClientRect();
  handleDrag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    originLeft: rect.left - bounds.stage.left,
    originTop: rect.top - bounds.stage.top,
    moved: false,
    bounds,
  };
  showViewTools.setPointerCapture(event.pointerId);
});
showViewTools.addEventListener("pointermove", (event) => {
  if (!handleDrag || handleDrag.pointerId !== event.pointerId) return;
  const dx = event.clientX - handleDrag.startX;
  const dy = event.clientY - handleDrag.startY;
  if (!handleDrag.moved && Math.hypot(dx, dy) < 6) return;
  handleDrag.moved = true;
  showViewTools.classList.add("is-dragging");
  showViewTools.classList.remove("is-snapping");
  const {minX, maxX, minY, maxY} = handleDrag.bounds;
  const x = Math.min(maxX, Math.max(minX, handleDrag.originLeft + dx));
  const y = Math.min(maxY, Math.max(minY, handleDrag.originTop + dy));
  handleDrag.currentX = x;
  handleDrag.currentY = y;
  showViewTools.style.setProperty("--handle-left", `${Math.round(x)}px`);
  showViewTools.style.setProperty("--handle-right", "auto");
  showViewTools.style.setProperty("--handle-top", `${Math.round(y + 24)}px`);
});
function finishHandleDrag(event, cancelled = false) {
  if (!handleDrag || handleDrag.pointerId !== event.pointerId) return;
  const drag = handleDrag;
  handleDrag = null;
  showViewTools.classList.remove("is-dragging");
  if (!drag.moved) {
    if (!cancelled) {
      setViewToolsVisible(true);
      if (!openSheetButton.disabled) openSheetButton.focus({preventScroll: true});
    }
    return;
  }
  const {minX, maxX, minY, maxY} = drag.bounds;
  const midX = (minX + maxX) / 2;
  handleState.side = (drag.currentX ?? drag.originLeft) <= midX ? "left" : "right";
  const spanY = Math.max(1, maxY - minY);
  handleState.yRatio = Math.min(1, Math.max(0, ((drag.currentY ?? drag.originTop) - minY) / spanY));
  saveHandleState();
  layoutFloatingHandle(true);
}
showViewTools.addEventListener("pointerup", (event) => finishHandleDrag(event, false));
showViewTools.addEventListener("pointercancel", (event) => finishHandleDrag(event, true));
showViewTools.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    setViewToolsVisible(true);
  }
});
restoreButton.addEventListener("click", () => {
  if (sendInput({kind: "restore"})) showInputFeedback("正在还原 Windows 窗口。");
});
$("fullscreen-button").addEventListener("click", () => { void toggleFullScreen(reviewView); });
document.addEventListener("fullscreenchange", syncFullScreen);
window.addEventListener("resize", layoutForKeyboard);
window.visualViewport?.addEventListener("resize", layoutForKeyboard);
window.visualViewport?.addEventListener("scroll", layoutForKeyboard);
if (typeof ResizeObserver === "function") new ResizeObserver(syncCursorArea).observe(liveScreen);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
  if (controlSheet.open) {
    event.preventDefault();
    event.stopPropagation();
    closeControlSheet();
    return;
  }
  if (shortcutPicker.open) {
    event.preventDefault();
    event.stopPropagation();
    shortcutPicker.close();
    return;
  }
  if (windowPicker.open) {
    event.preventDefault();
    event.stopPropagation();
    if (!closeWindowPickerButton.disabled) dismissWindowPicker();
    return;
  }
  if (keyboard.focus()) {
    event.preventDefault();
    event.stopPropagation();
    document.activeElement.blur();
    keyboardButton.focus({preventScroll: true});
    return;
  }
  const fallback = document.querySelector(".fullscreen-fallback");
  if (!fallback) return;
  event.preventDefault();
  event.stopPropagation();
  closeFullScreen(fallback);
}, {capture: true});

originalVideo.addEventListener("loadedmetadata", loadedOriginal);
originalVideo.addEventListener("resize", loadedOriginal);
for (const event of ["timeupdate", "durationchange", "seeked"]) originalVideo.addEventListener(event, markPosition);
originalVideo.addEventListener("waiting", () => {
  if (currentOriginal && !originalVideo.paused && !originalVideo.error) message("review-status", "正在缓冲原片。");
});
originalVideo.addEventListener("seeking", () => {
  if (currentOriginal && !originalVideo.error) message("review-status", "正在读取这个时间点。");
});
originalVideo.addEventListener("seeked", () => {
  if (currentOriginal && !originalVideo.error) message("review-status", originalVideo.paused ? "已暂停。" : "");
});
originalVideo.addEventListener("playing", () => {
  if (currentOriginal) {
    $("review-start").hidden = true;
    message("review-status");
  }
});
originalVideo.addEventListener("pause", () => {
  if (currentOriginal && !originalVideo.error && connectionOpen()) message("review-status", originalVideo.ended ? "播放完毕。" : "已暂停。");
});
originalVideo.addEventListener("error", originalError);

$("back-button").addEventListener("click", () => closeOriginal());
$("review-start").addEventListener("click", playOriginal);
$("play-version").addEventListener("click", () => {
  const item = mediaItems.find((entry) => entry.id === currentOriginal?.item.id);
  if (item?.state === "ready" && item.versionId) openOriginal(item, {id: item.versionId, name: item.name, mime: item.mime});
});
$("refresh-media").addEventListener("click", () => { void fetchMedia(true); });
function setFileBrowser(open) {
  browsingFiles = open && !currentOriginal;
  if (browsingFiles) {
    keyboard.close();
    closeControlSheet();
  }
  workspace.classList.toggle("is-browsing", browsingFiles);
  mediaToggle.setAttribute("aria-expanded", String(browsingFiles));
  $("close-media").hidden = !browsingFiles;
  renderNavigation();
  renderLive();
  renderControl();
}

mediaToggle.addEventListener("click", () => {
  setFileBrowser(true);
  if (browsingFiles) {
    $("media-title").focus({preventScroll: true});
    if (connectionOpen()) void fetchMedia();
  }
});
$("close-media").addEventListener("click", () => {
  setFileBrowser(false);
  (hasControl ? liveScreen : $("window-name")).focus({preventScroll: true});
});

window.addEventListener("blur", () => controls.release());
window.addEventListener("offline", () => {
  if (socket?.readyState === WebSocket.OPEN) socket.close();
});
window.addEventListener("online", () => {
  clearTimeout(reconnectTimer);
  reconnectTimer = 0;
  if (!socket) {
    nextTransport = preferredTransport;
    void connect();
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    sendSocket({type: "cancel-auto-claim"});
    keyboard.close();
    controls.release();
    renderConnectionTiming();
  } else {
    liveStream.play();
    renderLive();
    tryAutomaticControl();
    if (!socket) void connect();
    else if (connectionOpen()) void fetchMedia();
  }
});
window.addEventListener("pagehide", () => {
  pausedForPage = true;
  clearTimeout(reconnectTimer);
  reconnectTimer = 0;
  controls.release(true);
  originalVideo.pause();
  closeSocket();
});
window.addEventListener("pageshow", (event) => {
  if (!event.persisted && !pausedForPage) return;
  pausedForPage = false;
  render();
  void connect();
});

try {
  pairDeviceName.value = localStorage.getItem(deviceNameKey) || detectDeviceName();
} catch {
  pairDeviceName.value = detectDeviceName();
}
loadHandleState();
{
  let savedInset = "";
  try { savedInset = localStorage.getItem(edgeInsetKey) || ""; } catch {}
  applyEdgeInset(savedInset || defaultEdgeInset(), false);
}
setViewToolsVisible(true);
void connect();
