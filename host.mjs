import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createControlArbiter, normalizeControlPolicy, sanitizeDeviceName } from './host/control.mjs';
import { MediaLibrary } from './host/library.mjs';
import {
  autoLanCandidates, findRememberedWindow, lanPreference, preferredDefaultRoute, preferredLan,
  readShareRecipe, rememberTarget, windowEvidence,
} from './host/startup.mjs';
import { acceptSocket, nativeProcess } from './host/wire.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const runtime = path.resolve(process.env.LAN_WINDOW_DATA || path.join(process.env.LOCALAPPDATA || root, 'LanWindowReview'));
const port = Number(process.env.LAN_WINDOW_PORT ?? 9443);
const packagedBin = path.join(root, 'bin');
const nativeBin = existsSync(path.join(packagedBin, 'node.exe')) ? packagedBin : path.join(root, 'dist', `LanWindowReview-${version}`, 'bin');
const mediaExe = path.resolve(process.env.LAN_WINDOW_MEDIA || path.join(nativeBin, 'lan-window-media.exe'));
const rtcExe = path.resolve(process.env.LAN_WINDOW_RTC || path.join(nativeBin, 'lan-window-rtc.exe'));
const pairsPath = path.join(runtime, 'devices.json');
const preferencesPath = path.join(runtime, 'preferences.json');
const shareRecipePath = path.join(runtime, 'last-share.json');
const trustRootPath = path.join(runtime, '信任证书.cer');
const attachmentRoot = path.join(runtime, 'attachments');
const winPS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const routeExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'route.exe');
const exec = promisify(execFile);
const pairs = new Map();
const peers = new Map();
const failureCounts = new Map();
const staticFiles = new Map();
let pairedPage;
const cookieName = '__Host-lan-window';
const deviceLifetime = 30 * 24 * 60 * 60 * 1000;
const codeLifetime = 3 * 60 * 1000;
const timeout = 10_000;
const windowChoiceLifetime = 30_000;
const windowStartTimeout = 5000;
const captureWarmTime = 30_000;
const automaticClaimTime = 2500;
const fpsOptions = [15, 30, 60];
const compatibilityTransports = ['webcodecs', 'fmp4', 'jpeg'];
const jpegFpsLimit = 60;
const previewLifetime = 8000;
const previewFrameInterval = 1000 / 15;
const fmp4RecoveryInterval = 100;
const rawRecoveryInterval = 80;
const rawMaxBufferedBytes = 256 * 1024;
const editTextLimit = 8000;
const editLineLimit = 128;
const attachmentLimit = 32 * 1024 * 1024;
const attachmentUploadTime = 60_000;
const attachmentPasteTime = 8000;
const attachmentLifetime = 5 * 60_000;
const attachmentSlots = 8;
const executableExtensions = new Set(['appinstaller', 'application', 'appref-ms', 'appx', 'appxbundle', 'bat', 'cmd', 'com',
  'chm', 'cpl', 'dll', 'drv', 'efi', 'exe', 'gadget', 'hta', 'inf', 'ins', 'isp', 'jar', 'js', 'jse', 'lnk', 'msc', 'msi', 'msix',
  'msixbundle', 'msp', 'mst', 'ocx', 'pif', 'ps1', 'ps1xml', 'ps2', 'ps2xml', 'psc1', 'psc2', 'psm1', 'reg', 'scf', 'scr',
  'sct', 'sh', 'sys', 'url', 'vb', 'vbe', 'vbs', 'ws', 'wsc', 'wsf', 'wsh']);
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};
const files = ['index.html', 'styles.css', 'app.js', 'stream.js', 'controls.js',
  'favicon.ico', 'apple-touch-icon.png', 'icon-192.png', 'logo-64.png'];
const emptyStatus = { windowState: 'background', canControl: false, width: 0, height: 0, fps: 0, frames: 0 };

let server;
let bound;
let capture;
let rtc;
let code;
const control = createControlArbiter({ policy: 'direct' });
let owner;
let selected;
let windowGeneration = 0;
let allowWindowSwitch = false;
let panelPid;
let listRequest;
let rememberRequest;
let lastShareRecipe;
let startupIntent = 0;
let captureStart;
let warmCaptureUntil = 0;
let pictureReadyId;
let mediaReady = false;
let pendingMotion;
let motionFlush;
let pendingFitId;
let fitCaptureSize;
let status = emptyStatus;
let captureRunning = false;
let videoFormats;
let fps = 60;
let effectiveFps = fps;
let lastAdjustment = 0;
let stream;
let streamInit;
let pendingH264Sample;
let fmp4RecoveryTimer;
let lastFmp4Recovery = -Infinity;
let rawRecoveryTimer;
let lastRawRecovery = -Infinity;
let jpegFrame;
let jpegRevision = 0;
let jpegCaptureAt = 0;
let lastPictureRefresh = 0;
let choices = { windows: [], devices: [] };
let audioDeviceId;
let audioSource;
let audioRunning = false;
let audioActive = false;
let audioHasData = false;
let audioReason = '';
let muted = false;
let muteRecovery = false;
let outputRequested = false;
let muteCommandKey = '';
let nativeMessage = '';
let updateTimer;
let persistQueue = Promise.resolve();
let stopping = false;
let adminQueue = Promise.resolve();
let activeAttachment;
const attachmentLeases = new Set();
const inputPending = new Map();
const fileProbes = new Map();
const connectedSockets = new Set();

const library = new MediaLibrary(() => {
  for (const peer of peers.values()) peer.socket.json({ type: 'media' });
  notifyState();
}, probeExportFile);

function probeExportFile(file) {
  if (!capture || fileProbes.size >= 96) return false;
  const id = randomUUID();
  return new Promise((resolve) => {
    const done = (ready) => {
      clearTimeout(timer);
      fileProbes.delete(id);
      resolve(ready);
    };
    const timer = setTimeout(() => done(false), 1500);
    fileProbes.set(id, done);
    if (!capture.send({ type: 'probe-file', path: file, id })) done(false);
  });
}

function privateNetwork(ip) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

function discoverInterfaces() {
  return Object.entries(networkInterfaces()).flatMap(([name, interfaces]) => interfaces.filter((entry) =>
    entry.family === 'IPv4' && !entry.internal && privateNetwork(entry.address)).map((entry) => ({
    name, address: entry.address, netmask: entry.netmask, mac: entry.mac,
  })));
}

function publishInterfaces(interfaces = discoverInterfaces()) {
  const preferred = preferredLan(interfaces, lastShareRecipe?.network);
  const automatic = autoLanCandidates(interfaces);
  sendAdmin('interfaces', { interfaces: interfaces.map(({ name, address, netmask }) => ({ name, address, netmask })),
    defaultAddress: (preferred ?? (automatic.length === 1 ? automatic[0] : null))?.address ?? '' });
}

async function selectInterface(address) {
  const interfaces = discoverInterfaces();
  if (address != null && address !== '') return interfaces.find((entry) => entry.address === address);
  const preferred = preferredLan(interfaces, lastShareRecipe?.network);
  if (preferred) return preferred;
  const candidates = autoLanCandidates(interfaces);
  if (candidates.length <= 1) return candidates[0];
  try {
    const { stdout } = await exec(routeExe, ['PRINT', '-4'], { windowsHide: true, timeout: 1500 });
    return preferredDefaultRoute(candidates, stdout);
  } catch {
    return null;
  }
}

function ipv4Value(ip) { return ip.split('.').reduce((bits, value) => (bits << 8) | Number(value), 0); }

function onChosenNetwork(ip) {
  if (!bound || !privateNetwork(ip)) return false;
  const mask = ipv4Value(bound.netmask);
  return (ipv4Value(ip) & mask) === (ipv4Value(bound.address) & mask);
}

function publishState() {
  clearTimeout(updateTimer);
  updateTimer = null;
  for (const peer of peers.values()) peer.socket.json({ type: 'state', state: clientState(peer.session, peer) });
  sendAdmin('state', adminState());
}

function notifyState() {
  if (updateTimer) return;
  updateTimer = setTimeout(publishState, 90);
}

function sessionIsLive(session) {
  return Boolean(session && session.expiresAt > Date.now() && pairs.get(session.hash) === session);
}

function sessionFrom(request) {
  const token = request.headers.cookie?.split(/;\s*/).find((item) => item.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  if (!token || !/^[\w-]{43}$/.test(token)) return null;
  const session = pairs.get(createHash('sha256').update(token).digest('hex'));
  return sessionIsLive(session) ? session : null;
}

function persistPairs() {
  const snapshot = [...pairs.values()].filter(sessionIsLive);
  const temp = `${pairsPath}.new`;
  const write = persistQueue.catch(() => {}).then(async () => {
    await writeFile(temp, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
    await rename(temp, pairsPath);
  });
  persistQueue = write;
  return write;
}

function persistPreferences() {
  const snapshot = { controlPolicy: control.policy };
  const temp = `${preferencesPath}.new`;
  const write = persistQueue.catch(() => {}).then(async () => {
    await writeFile(temp, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
    await rename(temp, preferencesPath);
  });
  persistQueue = write;
  return write;
}

function syncOwnerRef() {
  owner = control.owner;
}

function clientState(session, peer = session ? peers.get(session.id) : null) {
  const paired = sessionIsLive(session);
  const sharing = Boolean(selected && server);
  if (!paired) return { paired: false, sharing, version };
  const device = choices.devices.find((device) => device.id === audioDeviceId);
  const transport = peer?.transport ?? (rtc ? 'webrtc' : 'fmp4');
  const displayFps = transport === 'jpeg' ? Math.min(effectiveFps, jpegFpsLimit) : effectiveFps;
  return {
    paired, sharing, version, clientId: session.id, deviceName: session.name, transport, preview: previewing(peer),
    window: selected ? { title: selected.title, state: status.windowState,
      canControl: Boolean(mediaReady && !captureStart && !pendingFitId && !fitCaptureSize && status.canControl),
      fitActive: status.fitActive === true,
      cursorCaptured: status.cursorCaptured === true,
      generation: windowGeneration, switching: Boolean(captureStart?.remote),
      detail: status.detail ?? nativeMessage, width: status.width, height: status.height,
      fps: status.fps, encoder: status.encoder, frames: status.frames,
      editableRegions: ownsControl(peer) && !captureStart && !pendingFitId && !fitCaptureSize ? status.editableRegions ?? [] : [] } : null,
    control: control.clientSnapshot({
      session, peer, pairs, peers, allowWindowSwitch, canSwitchWindow: canSwitchWindow(peer),
    }),
    audio: { supported: Boolean(capture && selected), deviceName: device?.name ?? '', enabled: Boolean(peer?.audio),
      active: audioActive, localPlayback: !muted, localPlaybackRequested: !outputRequested, detail: audioReason },
    quality: { fps, effectiveFps: displayFps, actualFps: status.fps,
      width: status.width, height: status.height, encoder: transport === 'jpeg' ? 'jpeg' : status.encoder, frames: status.frames,
      detail: transport === 'jpeg' ? `兼容画面当前目标 ${displayFps} 帧/秒，最高 ${jpegFpsLimit} 帧/秒` :
        effectiveFps < fps ? `网络波动，实时画面已降至 ${effectiveFps} 帧/秒` : '' },
  };
}

function adminState() {
  const controlSummary = control.adminSnapshot({ pairs, peers });
  return {
    version, sharing: Boolean(selected && server), url: bound?.url ?? '', trustRootPath: bound ? trustRootPath : '',
    selected: selected?.title ?? '', selectedId: selected?.id ?? '', selectedPid: selected?.pid ?? 0,
    windowState: status.windowState, windowSwitchAllowed: allowWindowSwitch, switching: Boolean(captureStart?.remote),
    audioSourceId: audioSource?.id ?? '', frames: status.frames, encoder: status.encoder ?? '',
    code: code?.value ?? '', codeExpiresAt: code?.expiresAt ?? 0, qr: code?.qr ?? '',
    ...controlSummary,
    devices: [...pairs.values()].filter(sessionIsLive).map(({ id, name }) => ({
      id, name, online: peers.has(id), isOwner: id === owner?.clientId, isPending: id === controlSummary.pendingOwnerId,
    })),
    grants: library.summary(), captureAvailable: Boolean(capture), nativeMessage, muteRecovery, muted, audioReason,
  };
}

function sendAdmin(type, values = {}) {
  if (!process.stdout.destroyed) process.stdout.write(`${JSON.stringify({ type, ...values })}\n`);
}

function sendCapture(message, essential = false) {
  const sent = capture?.send(message, { essential }) ?? false;
  if (!sent && essential) capture?.disconnect();
  return sent;
}

function ownsControl(peer) {
  return Boolean(peer && owner?.clientId === peer.session.id && owner.socketId === peer.id);
}

function canSwitchWindow(peer) {
  return Boolean(allowWindowSwitch && selected && server && ownsControl(peer) && status.windowState !== 'locked');
}

function clearEditFocus(cancelTap = true) {
  if (!owner) return;
  if (cancelTap) owner.tapId = undefined;
  const focus = owner.editFocus;
  owner.editFocus = undefined;
  const peer = peers.get(owner.clientId);
  if (focus && ownsControl(peer)) peer.socket.json({ type: 'edit-focus', generation: windowGeneration, editToken: null, token: focus.token });
}

function clearAutomaticClaims() {
  for (const peer of peers.values()) peer.autoClaim = undefined;
}

function windowControlAvailability() {
  if (!selected || !server) return { ok: false, reason: '请先在台式机上开启共享' };
  if ((status.windowState === 'closed' && !allowWindowSwitch) || status.windowState === 'locked') {
    return { ok: false, reason: '共享窗口当前无法控制' };
  }
  return { ok: true, reason: '' };
}

function cleanupOwnerState() {
  if (!owner) return;
  clearEditFocus();
  clearMotion();
  inputPending.clear();
  clearWindowFit();
  sendCapture({ type: 'release-all' }, true);
  if (selected && captureRunning) sendCapture({ type: 'restore-window-fit' }, true);
  outputRequested = false;
}

function applyOwnerTransition(result, nextSession, { byHost = false, fromName = '', notifyGranted = false } = {}) {
  if (!result.changed) {
    syncOwnerRef();
    return;
  }
  if (result.takenFrom) cleanupOwnerState();
  syncOwnerRef();
  clearAutomaticClaims();
  reconcileAudio();
  if (result.takenFrom && result.takenFrom.clientId !== nextSession.id) {
    peers.get(result.takenFrom.clientId)?.socket.json({
      type: 'control-taken', byId: nextSession.id, byName: nextSession.name, byHost,
    });
  }
  if (result.supersededPending) {
    peers.get(result.supersededPending.id)?.socket.json({
      type: 'control-denied', reason: '控制权已切换，请重新操作。',
    });
  }
  if (notifyGranted) {
    peers.get(nextSession.id)?.socket.json({
      type: 'control-granted', fromName: byHost ? 'Windows 主机' : fromName,
    });
  }
  publishState();
}

function claimWhenReady() {
  if (owner || control.pendingOwner || !selected || !mediaReady || captureStart || pendingFitId || fitCaptureSize ||
      !status.canControl || !['ready', 'background'].includes(status.windowState)) return false;
  const now = Date.now();
  const waiting = [...peers.values()].find((peer) => peer.autoClaim?.generation === windowGeneration &&
    peer.autoClaim.expiresAt > now && sessionIsLive(peer.session));
  if (!waiting) return false;
  const result = claim(waiting.session, { auto: true });
  return Boolean(result.ok && result.granted);
}

function releaseOwner() {
  if (!owner) return;
  cleanupOwnerState();
  control.clearOwner();
  syncOwnerRef();
  reconcileAudio();
  notifyState();
}

function removePeer(peer, closeCode = 1000, replacing = false) {
  if (peers.get(peer.session.id) !== peer) return;
  peers.delete(peer.session.id);
  if (owner?.clientId === peer.session.id) releaseOwner();
  control.clearPending(peer.session.id);
  endPreview(peer);
  closeRelayPeer(peer);
  peer.videoSocket?.close(closeCode);
  peer.videoSocket = undefined;
  peer.socket.close(closeCode);
  if (!replacing) reconcileCapture();
  reconcileAudio();
  notifyState();
}

function claim(session, { approved = false, auto = false, byHost = false } = {}) {
  const availability = windowControlAvailability();
  const result = control.claim({
    session, peer: peers.get(session.id), peers, approved, auto,
    canControl: availability.ok, blockReason: availability.reason,
  });
  if (result.ok) {
    applyOwnerTransition(result, session, { byHost, notifyGranted: approved && result.changed });
  } else if (result.pending) {
    publishState();
  }
  return result;
}

function transferControl({ fromSession = null, targetId, byHost = false }) {
  const availability = windowControlAvailability();
  const targetPeer = typeof targetId === 'string' ? peers.get(targetId) : undefined;
  const targetSession = targetPeer?.session;
  const result = control.transfer({
    fromClientId: fromSession?.id ?? null, targetSession, targetPeer, byHost,
    canControl: availability.ok, blockReason: availability.reason,
  });
  if (result.ok) {
    applyOwnerTransition(result, result.to, {
      byHost, fromName: fromSession?.name ?? '', notifyGranted: result.changed,
    });
  }
  return result;
}

function approvePendingControl({ bySession = null, byHost = false }) {
  const availability = windowControlAvailability();
  const result = control.approvePending({
    byClientId: bySession?.id ?? null, byHost, peers,
    canControl: availability.ok, blockReason: availability.reason,
  });
  if (result.ok) {
    applyOwnerTransition(result, result.to, {
      byHost, fromName: bySession?.name ?? '', notifyGranted: result.changed,
    });
  } else {
    notifyState();
  }
  return result;
}

function denyPendingControl({ bySession = null, byHost = false }) {
  const result = control.denyPending({ byClientId: bySession?.id ?? null, byHost });
  if (result.ok) {
    peers.get(result.denied.id)?.socket.json({
      type: 'control-denied', byName: byHost ? 'Windows 主机' : (bySession?.name ?? ''),
    });
    publishState();
  }
  return result;
}

function revokeClient(id) {
  const session = [...pairs.values()].find((value) => value.id === id);
  if (!session) return;
  pairs.delete(session.hash);
  library.abortTransfers((transfer) => transfer.clientId === id);
  const peer = peers.get(id);
  if (peer) removePeer(peer, 4003);
  if (owner?.clientId === id) releaseOwner();
  control.clearPending(id);
  notifyState();
}

function clearH264Stream() {
  stream = undefined;
  streamInit = undefined;
  pendingH264Sample = undefined;
  clearTimeout(fmp4RecoveryTimer);
  fmp4RecoveryTimer = undefined;
  clearTimeout(rawRecoveryTimer);
  rawRecoveryTimer = undefined;
}

function nextWindowGeneration() {
  windowGeneration = ((windowGeneration + 1) >>> 0) || 1;
}

function sameWindow(first, second) {
  return Boolean(first && second && first.id === second.id && first.pid === second.pid);
}

function previewing(peer, now = Date.now()) {
  return peer?.previewUntil > now;
}

function endPreview(peer) {
  if (!peer.previewUntil) return false;
  peer.previewUntil = 0;
  peer.lastPreviewAt = 0;
  clearTimeout(peer.previewWake);
  peer.previewWake = undefined;
  return true;
}

function beginPreview(peer) {
  endPreview(peer);
  if (peer.previewRequested) peer.previewUntil = Date.now() + previewLifetime;
}

function desiredFormats(newWindow = false) {
  const current = [...peers.values()];
  const fmp4 = current.some((peer) => peer.transport === 'fmp4');
  const h264 = fmp4 || current.some((peer) => peer.transport === 'webcodecs' ||
    (!newWindow && peer.transport === 'webrtc' && peer.relayId));
  return {
    h264,
    fmp4,
    jpeg: current.some((peer) => peer.transport === 'jpeg' || previewing(peer) ||
      (newWindow && peer.previewRequested)),
  };
}

function finishCaptureStart(reason) {
  if (!captureStart) return;
  const job = captureStart;
  captureStart = undefined;
  clearTimeout(job.timer);
  job.resolve(reason);
}

function beginCapture(target, lease, renew = false) {
  const requestId = randomUUID();
  const formats = desiredFormats(Boolean(lease) || renew);
  const startFps = fps;
  if (!sendCapture({ type: 'start', requestId, windowId: target.id, pid: target.pid, fps: startFps, excludePid: panelPid,
    ...windowChecks(target), ...formats })) return null;
  let resolve;
  const settled = new Promise((done) => { resolve = done; });
  const timer = setTimeout(() => {
    const reason = 'Windows 窗口启动超时，请重新选择窗口';
    mediaReady = false;
    finishCaptureStart(reason);
    status = { ...emptyStatus, windowState: 'closed', detail: reason };
    capture?.abort();
    publishState();
  }, windowStartTimeout);
  captureStart = { requestId, target, remote: Boolean(lease), lease, renew, formats, startFps, resolve, timer };
  captureRunning = true;
  return settled;
}

function closeRelayPeer(peer) {
  if (peer.relayId) rtc?.sendCommand({ type: 'close', peerId: peer.relayId });
  peer.relayId = undefined;
  peer.candidates = 0;
}

function completeCaptureStart(message) {
  const job = captureStart;
  if (!job || message.requestId !== job.requestId) return;
  if (message.ok !== true) {
    const reason = typeof message.reason === 'string' ? message.reason.slice(0, 200) : 'Windows 未能打开这个窗口';
    finishCaptureStart(reason);
    if (!job.remote) {
      warmCaptureUntil = 0;
      status = { ...emptyStatus, windowState: 'closed', detail: reason };
    }
    publishState();
    if (mediaReady) {
      rtc?.sendCommand({ type: 'reset', fps: effectiveFps });
      for (const peer of peers.values()) joinStream(peer);
      capture?.send({ type: 'keyframe' });
    }
    reconcileCapture();
    reconcileAudio();
    return;
  }
  if (message.windowId !== job.target.id || message.pid !== job.target.pid) {
    mediaReady = false;
    finishCaptureStart('Windows 未确认选择的窗口');
    capture?.abort();
    return;
  }

  if (job.lease && (owner !== job.lease.controller || peers.get(job.lease.peer.session.id) !== job.lease.peer ||
      !sessionIsLive(job.lease.peer.session) || !canSwitchWindow(job.lease.peer))) {
    const reason = '当前设备已失去切换窗口的权限';
    mediaReady = false;
    finishCaptureStart(reason);
    const stopped = sendCapture({ type: 'stop' }, true);
    if (!stopped || !selected || !server || !peers.size || !beginCapture(selected, undefined, true)) {
      status = { ...emptyStatus, windowState: 'closed', detail: reason };
    }
    publishState();
    reconcileAudio();
    return;
  }

  finishCaptureStart('');
  clearWindowFit();
  pictureReadyId = job.requestId;
  if (job.remote) {
    selected = job.target;
    audioSource = undefined;
  }
  if (job.remote || job.renew) {
    clearAutomaticClaims();
    nextWindowGeneration();
    if (owner) owner.windowChoices = undefined;
    for (const peer of peers.values()) {
      beginPreview(peer);
      closeRelayPeer(peer);
      peer.pressure = 0;
      peer.audioReady = false;
      peer.videoSequence = 0;
      peer.rawWaitingKeyframe = peer.transport === 'webcodecs';
      peer.attemptedTransports = new Set([peer.transport]);
    }
    rtc?.sendCommand({ type: 'reset', fps });
  }
  effectiveFps = fps;
  if (job.startFps !== effectiveFps) sendCapture({ type: 'fps', fps: effectiveFps });
  nativeMessage = '';
  status = emptyStatus;
  videoFormats = job.formats;
  clearH264Stream();
  jpegFrame = undefined;
  audioRunning = audioActive = audioHasData = false;
  muteCommandKey = '';
  audioReason = '';
  mediaReady = true;
  publishState();
  reconcileCapture();
  reconcileAudio();
}

function warmSelectedWindow() {
  if (!selected || !server || !capture || peers.size || captureRunning || captureStart || warmCaptureUntil ||
      ['closed', 'locked', 'minimized'].includes(status.windowState)) return;
  warmCaptureUntil = Date.now() + captureWarmTime;
  reconcileCapture();
}

function reconcileCapture() {
  const warming = !peers.size && warmCaptureUntil > Date.now();
  const useCapture = Boolean(selected && server && (peers.size > 0 || warming) && capture);
  if (!useCapture) {
    if (!captureRunning && !captureStart) return;
    finishCaptureStart('当前共享已结束');
    clearWindowFit();
    pictureReadyId = undefined;
    captureRunning = false;
    mediaReady = false;
    videoFormats = undefined;
    clearH264Stream();
    jpegFrame = undefined;
    if (!selected || !['closed', 'locked', 'minimized'].includes(status.windowState)) status = emptyStatus;
    sendCapture({ type: 'stop' }, true);
    notifyState();
    return;
  }

  if (captureStart) return;
  const formats = desiredFormats();
  if (!captureRunning) {
    if (!formats.h264 && !formats.jpeg && !warming) return;
    effectiveFps = fps;
    status = emptyStatus;
    if (beginCapture(selected)) notifyState();
    return;
  } else if (!mediaReady) {
    return;
  } else if (formats.h264 === videoFormats?.h264 && formats.fmp4 === videoFormats?.fmp4 && formats.jpeg === videoFormats?.jpeg) {
    return;
  } else if (!sendCapture({ type: 'video-formats', ...formats })) {
    return;
  }
  videoFormats = formats;
  if (!formats.h264) clearH264Stream();
  if (!formats.jpeg) jpegFrame = undefined;
  notifyState();
}

function reportNetwork(peer, congested) {
  const steady = peers.get(owner?.clientId) ?? peers.values().next().value;
  if (peer !== steady || !mediaReady || captureStart) return;
  peer.pressure = congested ? Math.max(0, peer.pressure) + 1 : Math.min(0, peer.pressure) - 1;
  if (Date.now() - lastAdjustment < 5000) return;
  const position = fpsOptions.indexOf(effectiveFps);
  let next = effectiveFps;
  if (peer.pressure >= 2 && position > 0) next = fpsOptions[position - 1];
  if (peer.pressure <= -8 && effectiveFps < fps) next = fpsOptions[position + 1];
  if (next === effectiveFps) return;
  if (!sendCapture({ type: 'fps', fps: next })) return;
  peer.pressure = 0;
  effectiveFps = next;
  lastAdjustment = Date.now();
  notifyState();
}

function sendAudioCapture(enabled) {
  const source = audioSource ?? selected;
  return sendCapture({ type: 'audio', enabled, pid: source?.pid, windowId: source?.id }, !enabled);
}

function reconcileAudio() {
  if (captureStart) return;
  const wantsAudio = Boolean(mediaReady && !['closed', 'locked'].includes(status.windowState) &&
    [...peers.values()].some((peer) => peer.audio));
  if (wantsAudio !== audioRunning && (sendAudioCapture(wantsAudio) || !wantsAudio)) {
    audioRunning = wantsAudio;
    audioActive = false;
    audioHasData = false;
    audioReason = '';
  }
  const controller = peers.get(owner?.clientId);
  const useMute = Boolean(wantsAudio && audioActive && audioHasData && controller?.audio && controller.audioReady &&
    outputRequested && audioDeviceId);
  const key = useMute ? `on:${audioDeviceId}` : 'off';
  if (key !== muteCommandKey && sendCapture({ type: 'mute', enabled: useMute, deviceId: audioDeviceId ?? '' }, !useMute)) {
    muteCommandKey = key;
  }
}

function joinStream(peer) {
  if (!mediaReady || captureStart || ['closed', 'locked'].includes(status.windowState)) return;
  const wantsJpeg = peer.transport === 'jpeg' || previewing(peer);
  if (wantsJpeg) sendLatestJpeg(peer);
  const refreshJpeg = wantsJpeg && !jpegFrame;
  if (peer.transport === 'webcodecs') {
    peer.rawWaitingKeyframe = true;
    requestRawRecovery();
  }
  if (peer.transport === 'fmp4') joinFmp4(peer, !refreshJpeg);
  if (refreshJpeg) capture?.send({ type: 'keyframe' });
}

function peerVideoSocket(peer) {
  return peer.videoSocket ?? peer.socket;
}

function requestRawRecovery() {
  if (rawRecoveryTimer || !mediaReady || captureStart) return;
  rawRecoveryTimer = setTimeout(() => {
    rawRecoveryTimer = undefined;
    if (!mediaReady || captureStart || ![...peers.values()].some((peer) => {
      if (peer.transport !== 'webcodecs' || !peer.rawWaitingKeyframe) return false;
      const target = peerVideoSocket(peer);
      return !target.backpressured() && target.buffered() <= rawMaxBufferedBytes;
    })) return;
    if (sendCapture({ type: 'keyframe' })) lastRawRecovery = performance.now();
  }, Math.max(0, rawRecoveryInterval - (performance.now() - lastRawRecovery)));
}

function joinFmp4(peer, requestKeyframe) {
  if (!stream || !streamInit || peer.socket.backpressured()) {
    peer.fmp4NeedsInit = true;
    return false;
  }
  peer.fmp4NeedsInit = false;
  peer.fmp4WaitingKeyframe = true;
  if (!peer.socket.json(stream) || !peer.socket.binary(2, streamInit, windowGeneration)) return false;
  peer.fmp4Stream = stream;
  peer.fmp4Timeline = undefined;
  if (requestKeyframe) requestFmp4Recovery();
  return true;
}

function requestFmp4Recovery() {
  if (fmp4RecoveryTimer || !stream) return;
  const currentStream = stream;
  fmp4RecoveryTimer = setTimeout(() => {
    fmp4RecoveryTimer = undefined;
    if (stream !== currentStream || !mediaReady || captureStart || ![...peers.values()].some((peer) =>
      peer.transport === 'fmp4' && peer.fmp4Stream === stream && peer.fmp4WaitingKeyframe && !peer.socket.backpressured())) return;
    if (sendCapture({ type: 'keyframe' })) lastFmp4Recovery = performance.now();
  }, Math.max(0, fmp4RecoveryInterval - (performance.now() - lastFmp4Recovery)));
}

function finishList(windows) {
  if (!listRequest) return;
  const request = listRequest;
  listRequest = undefined;
  clearTimeout(request.timer);
  request.resolve(windows);
}

function refreshWindowList(excludePid = panelPid) {
  if (listRequest) return listRequest.promise;
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  listRequest = { promise, resolve, timer: setTimeout(() => finishList(null), 1800) };
  if (!sendCapture({ type: 'list', excludePid })) finishList(null);
  return promise;
}

function windowChecks(window) {
  const { processStarted, threadId, appKey, className, captionKey, windowToken } = window;
  return { processStarted, threadId, appKey, className, captionKey: windowToken ? undefined : captionKey, windowToken };
}

function finishRememberRequest(message) {
  if (!rememberRequest) return;
  const request = rememberRequest;
  rememberRequest = undefined;
  clearTimeout(request.timer);
  request.resolve(message);
}

function markWindow(window, previous, trayPid) {
  const requestId = randomUUID();
  const token = windowEvidence(window)?.windowToken ?? randomBytes(8).toString('hex');
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  rememberRequest = { requestId, token, id: window.id, pid: window.pid, resolve,
    timer: setTimeout(() => finishRememberRequest(null), 1800) };
  const expected = windowChecks(window);
  if (!sendCapture({ type: 'remember-window', requestId, windowId: window.id, pid: window.pid, token,
    ...expected, captionKey: window.captionKey, excludePid: trayPid,
    previousPid: previous?.pid, previousProcessStarted: previous?.processStarted })) finishRememberRequest(null);
  return promise;
}

function handleNative(message) {
  switch (message.type) {
    case 'file-probe': fileProbes.get(message.id)?.(message.ready === true); return;
    case 'attachment-result': {
      if (activeAttachment?.id === message.id) activeAttachment.finish?.(message);
      return;
    }
    case 'window-remembered': {
      const request = rememberRequest;
      if (!request || request.requestId !== message.requestId) return;
      if (request.id !== message.windowId || request.pid !== message.pid || message.ok !== true) {
        finishRememberRequest(null);
      } else {
        finishRememberRequest({ windowToken: message.windowToken === request.token ? request.token : undefined });
      }
      return;
    }
    case 'capture-started': completeCaptureStart(message); return;
    case 'picture-ready': {
      if (!pictureReadyId || message.requestId !== pictureReadyId || !mediaReady || captureStart || pendingFitId ||
          fitCaptureSize || !selected || message.windowId !== selected.id || message.pid !== selected.pid ||
          ['closed', 'locked'].includes(status.windowState) ||
          !['ready', 'background'].includes(message.windowState) || !frameSize(message.width) || !frameSize(message.height) ||
          !['jpeg', 'hardware', 'software'].includes(message.encoder)) return;
      pictureReadyId = undefined;
      status = { ...status, windowState: message.windowState, canControl: message.canControl === true,
        width: message.width, height: message.height, encoder: message.encoder, cursorCaptured: message.cursorCaptured === true };
      claimWhenReady();
      publishState();
      return;
    }
    case 'choices': {
      choices = message;
      finishList(choices.windows);
      if (!choices.devices.some((device) => device.id === audioDeviceId)) {
        if (audioDeviceId && outputRequested) audioReason = 'Windows 播放设备已更换，请重新确认声音设置';
        outputRequested = false;
        audioDeviceId = choices.devices.find((device) => device.isDefault)?.id ?? choices.devices[0]?.id;
        reconcileAudio();
      }
      sendAdmin('choices', { windows: choices.windows.map(({ id, pid, title }) => ({ id, pid, title })),
        devices: choices.devices, selectedAudioDeviceId: audioDeviceId ?? '' });
      break;
    }
    case 'status': {
      if (!mediaReady || !selected || (captureStart && message.windowState === 'idle')) return;
      if (message.windowId !== selected.id || message.pid !== selected.pid) return;
      const canControl = message.canControl === true && ['ready', 'background'].includes(message.windowState);
      status = { ...message, canControl, editableRegions: canControl ? editableRegions(message.editableRegions) : [] };
      if (status.windowState === 'closed' || status.windowState === 'locked') {
        warmCaptureUntil = 0;
        clearAutomaticClaims();
        clearWindowFit();
        clearH264Stream();
        jpegFrame = undefined;
        if (status.windowState === 'locked' || !allowWindowSwitch) releaseOwner();
        else {
          clearEditFocus();
          inputPending.clear();
        }
        reconcileAudio();
        if (!peers.size) reconcileCapture();
      } else if (!status.canControl) clearEditFocus();
      else if (owner?.editFocus && (status.windowState !== 'ready' || message.editToken !== owner.editFocus.token)) clearEditFocus(false);
      settledFitPicture(status.width, status.height);
      if (claimWhenReady()) publishState();
      break;
    }
    case 'stream':
      if (!mediaReady || !videoFormats?.h264) return;
      clearH264Stream();
      stream = { ...message, generation: windowGeneration };
      if (captureStart) return;
      settledFitPicture(message.width, message.height);
      rtc?.sendCommand({ type: 'reset', fps: effectiveFps });
      for (const peer of peers.values()) if (peer.transport === 'fmp4') peer.fmp4NeedsInit = true;
      break;
    case 'input-result':
      completeInput(message);
      return;
    case 'audio-status':
      audioActive = Boolean(message.active);
      if (!audioActive) audioHasData = false;
      audioReason = message.reason ?? '';
      reconcileAudio();
      break;
    case 'mute-status':
      muted = Boolean(message.muted);
      muteRecovery = Boolean(message.recoveryAvailable);
      if (message.reason) audioReason = message.reason;
      if (message.changedByUser || message.deviceChanged) {
        outputRequested = false;
        reconcileAudio();
      }
      break;
    case 'error':
      nativeMessage = message.message;
      if (message.scope === 'capture' && !captureStart) {
        warmCaptureUntil = 0;
        clearAutomaticClaims();
        clearWindowFit();
        status = { ...emptyStatus, windowState: 'closed', detail: nativeMessage };
        if (allowWindowSwitch) {
          clearEditFocus();
          inputPending.clear();
        } else {
          releaseOwner();
        }
        reconcileAudio();
      }
      sendAdmin('notice', { message: message.message });
      break;
    default: return;
  }
  notifyState();
}

function annexBHasIdr(data) {
  for (let index = 8; index + 3 < data.length; index++) {
    if (data[index] === 0 && data[index + 1] === 0 && data[index + 2] === 1 && (data[index + 3] & 31) === 5) return true;
  }
  return false;
}

function fmp4SampleDuration(data) {
  if (data.length < 40 || data.toString('ascii', 4, 8) !== 'moof') return undefined;
  const moofEnd = data.readUInt32BE(0);
  // The native muxer puts one sample's duration in the final trun of each moof.
  if (moofEnd < 40 || moofEnd > data.length || data.readUInt32BE(moofEnd - 32) !== 32 ||
      data.toString('ascii', moofEnd - 28, moofEnd - 24) !== 'trun') return undefined;
  return BigInt(data.readUInt32BE(moofEnd - 12));
}

function sendLatestJpeg(peer) {
  const now = Date.now();
  const preview = previewing(peer, now);
  if (peers.get(peer.session.id) !== peer || (peer.transport !== 'jpeg' && !preview) || peer.jpegSending || peer.socket.backpressured() ||
      !jpegFrame || peer.jpegRevision === jpegRevision || !mediaReady || captureStart ||
      ['closed', 'locked'].includes(status.windowState)) return;
  if (preview && peer.lastPreviewAt && now - peer.lastPreviewAt < previewFrameInterval) {
    if (!peer.previewWake) peer.previewWake = setTimeout(() => {
      peer.previewWake = undefined;
      sendLatestJpeg(peer);
    }, previewFrameInterval - (now - peer.lastPreviewAt));
    return;
  }
  peer.jpegSending = true;
  if (peer.socket.binary(5, jpegFrame, windowGeneration, (error) => {
    peer.jpegSending = false;
    if (!error) sendLatestJpeg(peer);
  }, jpegCaptureAt)) {
    peer.jpegRevision = jpegRevision;
    peer.videoSequence++;
    if (preview) peer.lastPreviewAt = now;
  } else {
    peer.jpegSending = false;
  }
}

function handleNativeBinary(kind, data) {
  if (!mediaReady || ['closed', 'locked'].includes(status.windowState)) return;
  if (kind === 5 && videoFormats?.jpeg && data.length > 18 && data[16] === 0xff && data[17] === 0xd8) {
    jpegFrame = data;
    jpegRevision++;
    // WGC and Node's Windows monotonic timer share the performance counter.
    const age100ns = process.hrtime.bigint() / 100n - data.readBigUInt64LE(0);
    jpegCaptureAt = age100ns >= 0n && age100ns <= 100_000_000n ? Date.now() - Number(age100ns) / 10_000 : 0;
    if (captureStart) return;
    settledFitPicture(data.readUInt32LE(8), data.readUInt32LE(12));
    const controller = peers.get(owner?.clientId);
    if (controller) sendLatestJpeg(controller);
    for (const peer of peers.values()) {
      if (peer !== controller) sendLatestJpeg(peer);
    }
  } else if (kind === 6 && videoFormats?.h264 && data.length > 17) {
    const captureQpc = data.readBigUInt64LE(0);
    const width = data.readUInt16LE(12);
    const height = data.readUInt16LE(14);
    const keyframe = (data[16] & 1) !== 0;
    pendingH264Sample = { ticks: captureQpc, keyframe };
    if (captureStart) return;
    settledFitPicture(width, height);
    const age100ns = process.hrtime.bigint() / 100n - captureQpc;
    const captureAt = age100ns >= 0n && age100ns <= 100_000_000n ? Date.now() - Number(age100ns) / 10_000 : 0;
    let needsRtc = false;
    const body = data.subarray(8);
    for (const peer of peers.values()) {
      if (peer.transport === 'webrtc') {
        needsRtc = true;
        continue;
      }
      if (peer.transport !== 'webcodecs') continue;
      const target = peerVideoSocket(peer);
      if (target.backpressured() || target.buffered() > rawMaxBufferedBytes) {
        peer.rawWaitingKeyframe = true;
        continue;
      }
      if (peer.rawWaitingKeyframe && !keyframe) {
        requestRawRecovery();
        continue;
      }
      if (target.binary(6, body, windowGeneration, undefined, captureAt)) {
        peer.rawWaitingKeyframe = false;
        peer.videoSequence++;
      } else {
        peer.rawWaitingKeyframe = true;
      }
    }
    if (needsRtc) rtc?.sendBinary(6, data);
  } else if (kind === 4 && videoFormats?.h264 && data.length > 8) {
    pendingH264Sample = { ticks: data.readBigUInt64LE(0), keyframe: annexBHasIdr(data) };
    if (!captureStart && [...peers.values()].some((peer) => peer.transport === 'webrtc')) rtc?.sendBinary(4, data);
  } else if (kind === 2 && videoFormats?.h264) {
    if (data.length > 8 && data.toString('ascii', 4, 8) === 'ftyp') {
      streamInit = data;
      if (!captureStart) {
        for (const peer of peers.values()) if (peer.transport === 'fmp4') joinFmp4(peer, false);
      }
      return;
    }
    const sample = pendingH264Sample;
    pendingH264Sample = undefined;
    if (!sample || !stream || !streamInit || captureStart) return;
    const duration = fmp4SampleDuration(data);
    for (const peer of peers.values()) {
      if (peer.transport !== 'fmp4') continue;
      const needsInit = peer.fmp4Stream !== stream;
      if (peer.socket.backpressured()) {
        if (needsInit) peer.fmp4NeedsInit = true;
        else peer.fmp4WaitingKeyframe = true;
        continue;
      }
      if (needsInit && !joinFmp4(peer, false)) continue;
      const previous = peer.fmp4Timeline;
      // MSE requires a random access point after a decode gap longer than two previous samples.
      const decodeGap = previous && (sample.ticks - previous.ticks) * 90_000n > previous.duration * 20_000_000n;
      if (!sample.keyframe && (peer.fmp4WaitingKeyframe || decodeGap)) {
        peer.fmp4WaitingKeyframe = true;
        requestFmp4Recovery();
        continue;
      }
      if (peer.socket.binary(2, data, windowGeneration)) {
        peer.fmp4WaitingKeyframe = false;
        peer.fmp4Timeline = duration ? { ticks: sample.ticks, duration } : undefined;
        peer.videoSequence++;
      }
    }
  } else if (kind === 3 && !captureStart && audioRunning && data.length > 8) {
    if (!audioHasData) { audioHasData = true; reconcileAudio(); }
    let needsRtc = false;
    for (const peer of peers.values()) {
      if (!peer.audio) continue;
      if (peer.transport === 'webrtc') needsRtc = true;
      else if (!peer.socket.backpressured()) peer.socket.binary(3, data, windowGeneration);
    }
    if (needsRtc) rtc?.sendBinary(3, data);
  }
}

function startNative() {
  if (capture || !existsSync(mediaExe)) return;
  const running = nativeProcess(mediaExe, ['--mute-state', path.join(runtime, 'mute-recovery.json')], runtime);
  capture = running;
  nativeMessage = '';
  running.events.on('message', (message) => { if (capture === running) handleNative(message); });
  running.events.on('binary', (kind, data) => { if (capture === running) handleNativeBinary(kind, data); });
  running.events.on('end', (error) => {
    if (capture !== running) return;
    capture = undefined;
    warmCaptureUntil = 0;
    clearAutomaticClaims();
    finishCaptureStart(error.message);
    clearWindowFit();
    pictureReadyId = undefined;
    finishList(null);
    finishRememberRequest(null);
    captureRunning = false;
    mediaReady = false;
    videoFormats = undefined;
    clearH264Stream();
    jpegFrame = undefined;
    audioRunning = audioActive = audioHasData = false;
    muteCommandKey = '';
    muted = false;
    nativeMessage = error.message;
    status = { ...emptyStatus, windowState: 'closed', detail: nativeMessage };
    if (allowWindowSwitch) {
      clearEditFocus();
      inputPending.clear();
    } else {
      releaseOwner();
    }
    notifyState();
  });
  running.send({ type: 'list' });
}

function startRtc() {
  if (rtc || !existsSync(rtcExe)) return;
  const running = nativeProcess(rtcExe, [], runtime);
  rtc = running;
  running.events.on('message', (message) => {
    if (rtc !== running || typeof message.peerId !== 'string' || captureStart?.remote) return;
    const peer = [...peers.values()].find((value) => value.relayId === message.peerId);
    if (!peer || peer.transport !== 'webrtc') return;
    if (message.type === 'answer') peer.socket.json({ type: 'answer', generation: windowGeneration, sdp: message.sdp });
    else if (message.type === 'ice') peer.socket.json({ type: 'ice', generation: windowGeneration, candidate: message.candidate });
    else if (message.type === 'keyframe' && mediaReady) capture?.send({ type: 'keyframe' });
    else if (message.type === 'input' && message.message) handleInput(peer, message.message);
    else if (message.type === 'feedback') reportNetwork(peer, message.loss >= 0.06);
    else if (message.type === 'error') peer.socket.json({ type: 'rtc-error', generation: windowGeneration, detail: message.message });
  });
  running.events.on('end', () => {
    if (rtc !== running) return;
    rtc = undefined;
    for (const peer of peers.values()) {
      if (peer.transport === 'webrtc') {
        closeRelayPeer(peer);
        peer.audioReady = false;
        peer.socket.json({ type: 'rtc-error', generation: windowGeneration, detail: 'WebRTC 组件已停止，可使用兼容模式' });
      }
    }
    reconcileAudio();
    reconcileCapture();
    notifyState();
  });
}

function coordinate(value) { return Number.isFinite(value) && value >= 0 && value < 1; }
function frameSize(value) { return Number.isInteger(value) && value > 0 && value <= 65535; }
function validEditToken(value) { return typeof value === 'string' && /^[\w-]{1,96}$/.test(value); }

function hasPendingEdit(controller) {
  for (const pending of inputPending.values()) if (pending.owner === controller && pending.kind === 'edit') return true;
  return false;
}

function clearWindowFit() {
  if (pendingFitId) inputPending.delete(pendingFitId);
  pendingFitId = undefined;
  fitCaptureSize = undefined;
}

function sameFrameSize(first, width, height) {
  return Math.abs(first.width - width) <= 2 && Math.abs(first.height - height) <= 2;
}

function settledFitPicture(width, height) {
  if (!fitCaptureSize || !sameFrameSize(fitCaptureSize, width, height)) return;
  fitCaptureSize = undefined;
  publishState();
}

function editableRegions(regions) {
  if (!Array.isArray(regions)) return [];
  return regions.slice(0, 128).flatMap((region) => {
    const { x, y, width, height, multiline, password } = region ?? {};
    if (!coordinate(x) || !coordinate(y) || !(Number.isFinite(width) && width > 0 && x + width <= 1.000001) ||
        !(Number.isFinite(height) && height > 0 && y + height <= 1.000001)) return [];
    return [{ x, y, width, height, multiline: multiline === true && password !== true, password: password === true }];
  });
}

function normalizeInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { kind, action } = input;
  if (kind === 'releaseAll' || kind === 'restore' || kind === 'restoreWindowFit') return { kind };
  if (kind === 'fitWindow') {
    const { width, height } = input;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 160 || height < 160 ||
        width > 8192 || height > 8192 || width < height / 5 || width > height * 5) return null;
    return { kind, width, height };
  }
  if (kind === 'edit') {
    const { token, text } = input;
    if (!validEditToken(token)) return null;
    if (action === 'text' || action === 'multiline') {
      if (typeof text !== 'string' || !text.length || text.length > editTextLimit || !text.isWellFormed()) return null;
      if (action === 'text') {
        if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(text)) return null;
        return { kind, token, action, text };
      }
      const lines = text.replace(/\r\n/g, '\n');
      if (!lines.includes('\n') || lines.split('\n').length > editLineLimit ||
          /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/u.test(lines)) return null;
      return { kind, token, action, text: lines };
    }
    return ['backspace', 'delete', 'newline', 'submit'].includes(action) ? { kind, token, action } : null;
  }
  if (kind === 'key') {
    const { code, repeat } = input;
    if (!['down', 'up'].includes(action) || typeof code !== 'string' || !/^[A-Za-z0-9]{1,40}$/.test(code) ||
        (repeat !== undefined && typeof repeat !== 'boolean')) return null;
    return { kind, action, code, repeat: repeat === true };
  }
  const { x, y, width, height } = input;
  if (!coordinate(x) || !coordinate(y) || !frameSize(width) || !frameSize(height)) return null;
  if (kind === 'tap') {
    const { button, wantEdit } = input;
    if ((button !== undefined && button !== 0 && button !== 2) ||
        (wantEdit !== undefined && typeof wantEdit !== 'boolean')) return null;
    return { kind, x, y, width, height, button, wantEdit: button === 2 ? false : wantEdit };
  }
  if (kind === 'pointer') {
    const { button } = input;
    if (!['down', 'up', 'move'].includes(action) || !Number.isInteger(button) || button < (action === 'move' ? -1 : 0) || button > 2) return null;
    return { kind, action, x, y, width, height, button };
  }
  if (kind === 'scroll') {
    const { deltaX, deltaY } = input;
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || Math.abs(deltaX) > 5000 || Math.abs(deltaY) > 5000) return null;
    return { kind, x, y, width, height, deltaX, deltaY };
  }
  return null;
}

function completeInput(message) {
  const pending = inputPending.get(message.id);
  if (!pending) return;
  inputPending.delete(message.id);
  const fitting = pendingFitId === message.id;
  if (fitting) pendingFitId = undefined;
  const { peer, externalId, kind } = pending;
  if (captureStart || pending.generation !== windowGeneration || owner !== pending.owner || selected !== pending.window ||
      peers.get(peer.session.id) !== peer ||
      !ownsControl(peer) || !sessionIsLive(peer.session)) return;
  const result = { type: 'input-result', generation: pending.generation, id: externalId, ok: message.ok === true,
    reason: typeof message.reason === 'string' ? message.reason.slice(0, 200) : null };
  if (fitting && typeof message.fitActive === 'boolean') {
    result.fitActive = message.fitActive;
    status = { ...status, fitActive: message.fitActive };
  }
  if (fitting && result.ok) {
    const fit = message.fit;
    if (typeof fit?.applied !== 'boolean' || !frameSize(fit.width) || !frameSize(fit.height)) {
      result.ok = false;
      result.reason = 'Windows 未返回可验证的窗口尺寸';
      sendCapture({ type: 'restore-window-fit' }, true);
    } else {
      result.fit = { applied: fit.applied, width: fit.width, height: fit.height };
      const jpegMatches = jpegFrame && sameFrameSize(fit, jpegFrame.readUInt32LE(8), jpegFrame.readUInt32LE(12));
      const streamMatches = stream && sameFrameSize(fit, stream.width, stream.height);
      fitCaptureSize = sameFrameSize(fit, status.width, status.height) || jpegMatches || streamMatches ?
        undefined : { width: fit.width, height: fit.height, expiresAt: Date.now() + 3000 };
    }
  }
  if (kind === 'tap') {
    result.editToken = null;
    if (owner.tapId === message.id) {
      owner.tapId = undefined;
      if (result.ok && pending.wantEdit !== false && message.editToken === message.id) {
        result.editToken = message.editToken;
        result.password = message.password === true;
        result.multiline = message.multiline === true && !result.password;
        result.canSubmit = message.canSubmit === true && !result.password;
        owner.editFocus = { token: result.editToken, multiline: result.multiline, password: result.password, canSubmit: result.canSubmit };
      }
    }
  }
  peer.socket.json(result);
  if (fitting) notifyState();
  if (kind === 'edit' && !result.ok && owner.editFocus?.token === pending.token) clearEditFocus(false);
}

function clearMotion() {
  if (motionFlush) clearImmediate(motionFlush);
  motionFlush = undefined;
  const motion = pendingMotion;
  pendingMotion = undefined;
  return motion;
}

function flushMotion() {
  const motion = clearMotion();
  if (!motion || motion.owner !== owner || motion.generation !== windowGeneration || !ownsControl(motion.peer) ||
      !sessionIsLive(motion.peer.session) || captureStart || !mediaReady || !status.canControl ||
      !capture || capture.commandBackpressured()) return;
  sendCapture({ type: 'input', input: motion.input });
}

function queueMotion(peer, generation, input) {
  if (input.kind === 'scroll' && pendingMotion?.input.kind === 'scroll' && pendingMotion.owner === owner &&
      pendingMotion.generation === generation) {
    input.deltaX = Math.max(-5000, Math.min(5000, input.deltaX + pendingMotion.input.deltaX));
    input.deltaY = Math.max(-5000, Math.min(5000, input.deltaY + pendingMotion.input.deltaY));
  }
  pendingMotion = { peer, owner, generation, input };
  if (!motionFlush) motionFlush = setImmediate(flushMotion);
}

function handleInput(peer, message) {
  if (peers.get(peer.session.id) !== peer || !sessionIsLive(peer.session)) return;
  const { id } = message;
  const generation = Number.isInteger(message.generation) && message.generation > 0 && message.generation <= 0xffffffff ?
    message.generation : undefined;
  const externalId = typeof id === 'string' && /^[\w-]{1,100}$/.test(id) ? id : undefined;
  const tell = (reason) => { if (externalId) peer.socket.json({ type: 'input-result', generation, id: externalId, ok: false, reason }); };
  if (!ownsControl(peer)) return tell('这台设备当前仅观看');
  if (generation !== windowGeneration || captureStart) return tell('共享窗口正在更新，请等新画面出现');
  const input = normalizeInput(message?.input);
  if (!selected || !mediaReady || !input) return tell('无法执行这项操作');
  const { kind, action } = input;
  const fitting = kind === 'fitWindow' || kind === 'restoreWindowFit';
  if ((fitting || ['tap', 'edit', 'restore'].includes(kind)) && !externalId) return tell('请从当前共享页面操作');
  if (kind === 'releaseAll') {
    clearEditFocus();
    clearMotion();
    if (!sendCapture({ type: 'release-all' }, true)) return tell('连接暂时繁忙，请重试');
    if (externalId) peer.socket.json({ type: 'input-result', generation, id: externalId, ok: true });
    return;
  }
  if (pendingFitId || (fitCaptureSize && kind !== 'restoreWindowFit' && kind !== 'restore')) {
    return tell('Windows 正在调整窗口，请等新画面出现');
  }
  if (fitting) {
    if (!['ready', 'background'].includes(status.windowState) || (kind === 'fitWindow' && !status.canControl)) {
      return tell('共享窗口当前无法调整尺寸');
    }
  } else if (kind === 'restore') {
    if (status.windowState !== 'minimized') return tell('共享窗口未最小化');
  } else if (!status.canControl) {
    return tell(status.windowState === 'minimized' ? '窗口已最小化' : '共享窗口当前无法控制');
  }
  if (kind === 'key' && status.windowState !== 'ready') return tell('请先点按共享画面');
  if (kind === 'scroll' || (kind === 'pointer' && action === 'move')) {
    queueMotion(peer, generation, input);
    return;
  }
  if (kind === 'edit') {
    if (input.token !== owner.editFocus?.token) return tell('文字输入焦点已变化，请重新点按输入框');
    if ((action === 'newline' || action === 'multiline') && !owner.editFocus.multiline) return tell('当前输入框无法从手机安全换行');
    if (action === 'submit' && !owner.editFocus.canSubmit) return tell('当前输入框无法从手机发送');
    if (activeAttachment?.dispatched || (action === 'submit' && (activeAttachment || hasPendingEdit(owner)))) {
      return tell('请等待文字或附件完成后再操作');
    }
  }
  if (fitting) {
    clearEditFocus();
    clearMotion();
    inputPending.clear();
    if (!sendCapture({ type: 'release-all' }, true)) return tell('连接暂时繁忙，请重试');
  } else {
    flushMotion();
  }
  const releasesInput = (kind === 'pointer' || kind === 'key') && action === 'up';
  if (inputPending.size >= 300) {
    if (releasesInput) sendCapture({ type: 'input', input }, true);
    return tell('操作发送过快，请稍后重试');
  }
  const internalId = externalId ? randomUUID() : undefined;
  if (fitting) pendingFitId = internalId;
  if (kind === 'tap' || kind === 'restore' || ((kind === 'pointer' || kind === 'key') && action === 'down')) clearEditFocus();
  if (kind === 'tap') owner.tapId = internalId;
  if (externalId) inputPending.set(internalId, { peer, externalId, kind, owner, window: selected, generation, wantEdit: input.wantEdit,
    token: input.token, expiresAt: Date.now() + timeout });
  if (!sendCapture({ type: 'input', id: internalId, input }, releasesInput)) {
    inputPending.delete(internalId);
    if (fitting) pendingFitId = undefined;
    if (kind === 'tap') owner.tapId = undefined;
    tell('连接暂时繁忙，请重试');
  } else if (fitting) {
    notifyState();
  }
}

function lanCandidate(candidate, remoteAddress) {
  if (typeof candidate !== 'string' || candidate.length > 1000) return false;
  const parts = candidate.trim().replace(/^a=/, '').split(/\s+/);
  return /^candidate:[\w+/.-]+$/.test(parts[0]) && /^\d+$/.test(parts[1]) && /^udp$/i.test(parts[2]) &&
    /^\d+$/.test(parts[3]) && parts[4] === remoteAddress &&
    /^\d+$/.test(parts[5]) && parts[6] === 'typ' && parts[7] === 'host';
}

function switchTransport(peer, requested, jpegPreview) {
  const startingPreview = jpegPreview && peer.transport === 'jpeg' && (requested === 'fmp4' || requested === 'webcodecs');
  const returningToJpeg = (peer.transport === 'fmp4' || peer.transport === 'webcodecs') && peer.previewRequested && requested === 'jpeg';
  if (!compatibilityTransports.includes(requested) || (peer.attemptedTransports.has(requested) && !returningToJpeg)) {
    peer.socket.json({ type: 'state', state: clientState(peer.session, peer) });
    return;
  }
  const keepInputs = startingPreview || (returningToJpeg && previewing(peer));
  endPreview(peer);
  closeRelayPeer(peer);
  peer.transport = requested;
  peer.previewRequested = startingPreview;
  if (startingPreview) beginPreview(peer);
  peer.attemptedTransports.add(requested);
  peer.pressure = 0;
  if (!keepInputs) peer.audioReady = false;
  peer.videoSequence = 0;
  peer.rawWaitingKeyframe = requested === 'webcodecs';
  if (requested === 'jpeg') peer.jpegRevision = undefined;
  if (ownsControl(peer) && !keepInputs) {
    clearEditFocus();
    clearMotion();
    sendCapture({ type: 'release-all' }, true);
  }
  reconcileAudio();
  peer.socket.json({ type: 'state', state: clientState(peer.session, peer) });
  reconcileCapture();
  joinStream(peer);
  notifyState();
}

function refreshPicture(peer) {
  const now = Date.now();
  if (!selected || !mediaReady || captureStart || pendingFitId || fitCaptureSize ||
      ['closed', 'locked', 'minimized'].includes(status.windowState) ||
      now - (peer.lastPictureRefresh ?? 0) < 1600 || now - lastPictureRefresh < 300) return false;
  if (!sendCapture({ type: 'keyframe' })) return false;
  peer.lastPictureRefresh = now;
  lastPictureRefresh = now;
  if (peer.transport === 'jpeg' || previewing(peer, now)) {
    peer.jpegRevision = undefined;
    sendLatestJpeg(peer);
  }
  return true;
}

function processMessage(peer, text) {
  let message;
  try { message = JSON.parse(text); } catch { return; }
  if (!message || typeof message !== 'object' || !sessionIsLive(peer.session) || peers.get(peer.session.id) !== peer) return;
  if (message.type === 'ping') {
    peer.lastPing = Date.now();
    const probe = Number.isSafeInteger(message.id) && message.id >= 0;
    const videoPath = previewing(peer, peer.lastPing) ? 'preview' : peer.transport;
    peer.socket.json(probe ? { type: 'pong', id: message.id, hostTime: peer.lastPing, generation: windowGeneration,
      videoPath, videoSequence: videoPath === 'webrtc' ? undefined : peer.videoSequence } : { type: 'pong' });
  } else if (message.type === 'cancel-auto-claim') {
    peer.autoClaim = undefined;
  } else if (message.type === 'input') {
    handleInput(peer, message);
  } else if (message.generation !== windowGeneration || captureStart?.remote) {
    return;
  } else if (message.type === 'refresh-picture') {
    peer.socket.json({ type: 'refresh-picture', generation: windowGeneration, accepted: refreshPicture(peer) });
  } else if ((message.type === 'rtc-ready' && peer.transport === 'webrtc') ||
      (message.type === 'fmp4-ready' && peer.transport === 'fmp4') ||
      (message.type === 'webcodecs-ready' && peer.transport === 'webcodecs')) {
    if (endPreview(peer)) {
      reconcileCapture();
      notifyState();
    }
  } else if (message.type === 'audio-ready' && typeof message.ready === 'boolean') {
    peer.audioReady = peer.audio && message.ready;
    reconcileAudio();
  } else if (message.type === 'transport') {
    switchTransport(peer, message.transport, message.preview === 'jpeg');
  } else if (peer.transport === 'webrtc' && rtc) {
    if (message.type === 'offer' && typeof message.sdp === 'string' && message.sdp.length <= 32768 && !peer.relayId) {
      const relayId = randomUUID();
      const sdp = message.sdp.split(/\r?\n/).filter((line) => !line.startsWith('a=candidate:') || lanCandidate(line, peer.remoteAddress)).join('\r\n');
      if (!sdp.split('\r\n').some((line) => /^a=rtpmap:\d+\s+H264\/90000(?:\s|$)/i.test(line))) {
        peer.socket.json({ type: 'rtc-error', generation: windowGeneration, detail: '浏览器未提供可用的实时 H.264，请使用兼容画面' });
        return;
      }
      if (rtc.sendCommand({ type: 'offer', peerId: relayId, sdp, address: bound.address, fps: effectiveFps })) {
        peer.relayId = relayId;
        if (peer.audio) rtc.sendCommand({ type: 'audio', peerId: relayId, enabled: true });
        reconcileCapture();
      }
    } else if (message.type === 'ice' && peer.relayId && lanCandidate(message.candidate?.candidate, peer.remoteAddress)) {
      if (++peer.candidates > 40) return;
      const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = message.candidate;
      rtc.sendCommand({ type: 'ice', peerId: peer.relayId, candidate: { candidate, sdpMid, sdpMLineIndex, usernameFragment } });
    }
  }
}

function requestOnLan(request) {
  return bound && request.headers.host === `${bound.address}:${port}` && request.socket.localAddress === bound.address && onChosenNetwork(request.socket.remoteAddress);
}

function handleUpgrade(request, socket, head) {
  const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  if (!requestOnLan(request) || request.headers.origin !== bound.url || !selected) return refuse('403 Forbidden');
  const url = new URL(request.url, bound.url);
  if (url.pathname !== '/ws' && url.pathname !== '/ws-video') return refuse('404 Not Found');
  const session = sessionFrom(request);
  if (!session) return refuse('401 Unauthorized');
  if (url.pathname === '/ws-video') {
    const peer = peers.get(session.id);
    if (!peer || url.searchParams.get('v') !== version) return refuse('409 Conflict');
    const videoProtocol = acceptSocket(request, socket);
    if (!videoProtocol) return refuse('400 Bad Request');
    const previousVideo = peer.videoSocket;
    peer.videoSocket = videoProtocol;
    previousVideo?.close(4009);
    videoProtocol.events.on('drain', () => {
      if (peer.videoSocket === videoProtocol && peer.transport === 'webcodecs' && peer.rawWaitingKeyframe) {
        requestRawRecovery();
      }
    });
    videoProtocol.events.once('close', () => {
      if (peer.videoSocket === videoProtocol) peer.videoSocket = undefined;
    });
    if (peer.transport === 'webcodecs') {
      peer.rawWaitingKeyframe = true;
      requestRawRecovery();
    }
    if (head.length) videoProtocol.receive(head);
    return;
  }
  if (peers.size >= 8 && !peers.has(session.id)) return refuse('503 Service Unavailable');
  const previous = peers.get(session.id);
  const existingOwner = owner?.clientId === session.id && !owner.socketId;
  const protocol = acceptSocket(request, socket);
  if (!protocol) return refuse('400 Bad Request');
  if (url.searchParams.get('v') !== version) {
    protocol.json({ type: 'rtc-error', detail: '共享程序已升级，请刷新手机页面后重试' });
    return protocol.close(4011);
  }
  const requested = url.searchParams.get('transport');
  const compatParam = url.searchParams.get('compat');
  const compatible = compatibilityTransports.includes(compatParam) ? compatParam : 'fmp4';
  const transport = compatibilityTransports.includes(requested) ? requested : rtc ? 'webrtc' : compatible;
  const peer = { id: randomUUID(), session, socket: protocol, videoSocket: undefined, remoteAddress: request.socket.remoteAddress, lastPing: Date.now(),
    audio: false, candidates: 0, pressure: 0, transport, videoSequence: 0, rawWaitingKeyframe: transport === 'webcodecs',
    attemptedTransports: new Set([transport]),
    previewRequested: (transport === 'webrtc' || transport === 'fmp4' || transport === 'webcodecs') && url.searchParams.get('preview') === 'jpeg' };
  if (previous) removePeer(previous, 4009, true);
  if (!owner && !control.pendingOwner && url.searchParams.get('control') === 'claim') {
    peer.autoClaim = { generation: windowGeneration, expiresAt: Date.now() + automaticClaimTime };
  }
  peers.set(session.id, peer);
  warmCaptureUntil = 0;
  beginPreview(peer);
  if (existingOwner) control.bindSocket(session.id, peer.id);
  protocol.events.on('message', (value) => processMessage(peer, value));
  protocol.events.on('drain', () => {
    if (peer.transport === 'webcodecs' && !peer.videoSocket && peer.rawWaitingKeyframe) requestRawRecovery();
    else if (peer.transport === 'fmp4' && peer.fmp4NeedsInit) joinStream(peer);
    else {
      if (peer.transport === 'fmp4' && peer.fmp4WaitingKeyframe) requestFmp4Recovery();
      sendLatestJpeg(peer);
    }
  });
  protocol.events.once('close', () => removePeer(peer));
  claimWhenReady();
  protocol.json({ type: 'state', state: clientState(session, peer) });
  reconcileCapture();
  joinStream(peer);
  notifyState();
  if (head.length) protocol.receive(head);
}

function json(response, statusCode, payload) {
  response.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(payload));
}

function error(response, statusCode, message, code) { json(response, statusCode, { error: message, code }); }

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') return null;
  let content = '';
  request.setEncoding('utf8');
  for await (const chunk of request) {
    content += chunk;
    if (content.length > 4096) return null;
  }
  try {
    const result = JSON.parse(content);
    return result && typeof result === 'object' && !Array.isArray(result) ? result : null;
  } catch { return null; }
}

function attachmentName(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 1440) return undefined;
  let name;
  try { name = decodeURIComponent(encoded).normalize('NFC'); } catch { return undefined; }
  if (!name || name.length > 160 || name !== name.trim() || name.endsWith('.') ||
      /[<>:"/\\|?*\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(name)) return undefined;
  const [base] = name.split('.');
  if (/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(base.trimEnd())) return undefined;
  const extension = name.slice(name.lastIndexOf('.') + 1).normalize('NFKC').toLowerCase();
  return executableExtensions.has(extension) ? undefined : name;
}

function attachmentAuthorized(job) {
  return server === job.server && selected === job.window && owner === job.owner && windowGeneration === job.generation &&
    peers.get(job.peer.session.id) === job.peer && ownsControl(job.peer) && sessionIsLive(job.peer.session);
}

function attachmentReady(job) {
  return attachmentAuthorized(job) && capture && mediaReady && !captureStart && !pendingFitId && !fitCaptureSize &&
    status.windowState === 'ready' && status.canControl && frameSize(status.width) && frameSize(status.height) &&
    !job.owner.editFocus?.password;
}

async function removeAttachment(entry) {
  try { if (entry.file) await unlink(entry.file); } catch (cause) { if (cause.code !== 'ENOENT') return false; }
  try { await rmdir(entry.directory); } catch (cause) { return cause.code === 'ENOENT'; }
  return true;
}

function expireAttachment(entry) {
  if (entry.cleaning) return;
  entry.cleaning = true;
  void removeAttachment(entry).then((removed) => {
    if (removed) attachmentLeases.delete(entry);
    else entry.expiresAt = Date.now() + 10_000;
    entry.cleaning = false;
  });
}

async function cleanAttachmentSpool() {
  const rootInfo = await lstat(attachmentRoot).catch(() => null);
  if (!rootInfo?.isDirectory()) return;
  const entries = await readdir(attachmentRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(entry.name)) continue;
    const directory = path.join(attachmentRoot, entry.name);
    const info = await lstat(directory).catch(() => null);
    if (!info?.isDirectory()) continue;
    const files = await readdir(directory, { withFileTypes: true }).catch(() => null);
    if (!files || files.length > 1 || files.some((file) => !file.isFile())) continue;
    const lease = { directory, file: files.length ? path.join(directory, files[0].name) : undefined,
      expiresAt: info.mtimeMs + attachmentLifetime + attachmentUploadTime };
    if (lease.expiresAt > Date.now() || !await removeAttachment(lease)) attachmentLeases.add(lease);
  }
}

function pasteAttachment(job) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => job.finish(null), attachmentPasteTime);
    job.finish = (result) => {
      clearTimeout(timer);
      job.finish = undefined;
      resolve(result);
    };
    flushMotion();
    job.dispatched = sendCapture({ type: 'paste-attachment', id: job.id, path: job.file, windowId: job.window.id, pid: job.window.pid });
    if (!job.dispatched) job.finish({ ok: false, reason: 'Windows 暂时无法接收附件，请稍后再试' });
  });
}

async function uploadAttachment(request, response, session) {
  const reject = (statusCode, message, code) => {
    if (response.destroyed || response.writableEnded) return;
    if (!request.complete) {
      response.setHeader('Connection', 'close');
      response.once('finish', () => { if (!request.complete) request.destroy(); });
    }
    error(response, statusCode, message, code);
  };
  if (!sessionIsLive(session)) return reject(401, '设备尚未配对或配对已撤销', 'unpaired');
  const peer = peers.get(session.id);
  if (!ownsControl(peer)) return reject(403, '只有正在控制窗口的设备可以添加附件', 'attachment_denied');
  const headerGeneration = request.headers['x-lan-window-generation'];
  if (!selected || !server || headerGeneration !== String(windowGeneration)) {
    return reject(409, '共享窗口已变化，请重新选择附件', 'attachment_window_changed');
  }
  const id = randomUUID();
  const job = { id, server, window: selected, owner, peer, generation: windowGeneration, reject };
  if (!attachmentReady(job)) return reject(409, '请先点按共享窗口中要粘贴的位置', 'attachment_window_unready');
  if (hasPendingEdit(job.owner)) return reject(409, '请等 Windows 收到文字后再添加附件', 'attachment_input_pending');
  if (request.headers['content-type'] !== 'application/octet-stream' ||
      (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity')) {
    return reject(415, '无法读取此附件，请重新选择文件', 'attachment_type');
  }
  const name = attachmentName(request.headers['x-lan-window-filename']);
  if (!name) return reject(400, '此文件名不受支持，请选择普通文件或图片', 'attachment_name');
  const declared = request.headers['content-length'];
  if (declared === '0') return reject(400, '附件没有内容', 'attachment_empty');
  if (declared !== undefined && Number(declared) > attachmentLimit) {
    return reject(413, '附件不能超过 32 MB', 'attachment_size');
  }
  if (activeAttachment || attachmentLeases.size >= attachmentSlots) {
    return reject(429, '还有附件正在处理，请稍后再试', 'attachment_busy');
  }

  activeAttachment = job;
  const timer = setTimeout(() => reject(408, '上传附件超时，请重新选择文件', 'attachment_timeout'), attachmentUploadTime);
  let result;
  try {
    await mkdir(attachmentRoot, { recursive: true, mode: 0o700 });
    const rootInfo = await lstat(attachmentRoot);
    if (!rootInfo.isDirectory()) throw new Error('Invalid attachment directory');
    const directory = path.join(attachmentRoot, id);
    await mkdir(directory, { mode: 0o700 });
    job.directory = directory;
    job.file = path.join(directory, name);
    const output = await open(job.file, 'wx', 0o600);
    let size = 0;
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > attachmentLimit) return reject(413, '附件不能超过 32 MB', 'attachment_size');
        if (!attachmentReady(job) || response.writableEnded) {
          return reject(409, '共享窗口已变化，请重新选择附件', 'attachment_window_changed');
        }
        await output.writeFile(chunk);
      }
    } finally {
      await output.close();
    }
    clearTimeout(timer);
    if (!size) return reject(400, '附件没有内容', 'attachment_empty');
    if (!request.complete || !attachmentReady(job) || response.writableEnded || response.destroyed) {
      return reject(409, '共享窗口已变化，请重新选择附件', 'attachment_window_changed');
    }
    if (hasPendingEdit(job.owner)) return reject(409, '请等 Windows 收到文字后再添加附件', 'attachment_input_pending');
    result = await pasteAttachment(job);
    if (!attachmentAuthorized(job)) return reject(409, '共享已变化，请在 Windows 中确认是否收到附件', 'attachment_window_changed');
    if (result?.ok === true) {
      if (!response.destroyed && !response.writableEnded) json(response, 200, { ok: true });
    } else if (result === null || result?.dispatched === true) {
      reject(504, '粘贴结果未确认，请先查看 Windows 窗口', 'attachment_unconfirmed');
    } else {
      const reason = typeof result?.reason === 'string' ? result.reason.slice(0, 200) : 'Windows 未能粘贴附件';
      reject(409, reason, 'attachment_paste_failed');
    }
  } catch {
    reject(503, '未能上传附件，请重新选择文件', 'attachment_upload_failed');
  } finally {
    clearTimeout(timer);
    if (job.directory) {
      if (result?.ok === true || result?.dispatched === true || (job.dispatched && result === null)) {
        attachmentLeases.add({ directory: job.directory, file: job.file, expiresAt: Date.now() + attachmentLifetime });
      } else if (!await removeAttachment(job)) {
        attachmentLeases.add({ directory: job.directory, file: job.file, expiresAt: Date.now() });
      }
    }
    if (activeAttachment === job) activeAttachment = undefined;
  }
}

async function pair(request, response, body) {
  if (!selected || !server) return error(response, 409, '台式机还未开启共享');
  const now = Date.now();
  const ip = request.socket.remoteAddress;
  const attempts = failureCounts.get(ip) ?? [];
  const recent = attempts.filter((time) => now - time < 60_000);
  if (recent.length >= 6 || (code?.failures ?? 0) >= 24) {
    return error(response, 429, '尝试次数过多，请稍后重试或在台式机生成新配对码', 'rate_limited');
  }
  if (!code || code.expiresAt <= now) return error(response, 409, '配对码已过期，请在台式机生成新配对码', 'code_expired');
  if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code) || !timingSafeEqual(Buffer.from(body.code), Buffer.from(code.value))) {
    recent.push(now);
    failureCounts.set(ip, recent);
    code.failures++;
    return error(response, 401, '配对码不正确，请核对后重试', 'invalid_code');
  }
  if (pairs.size >= 32 && !sessionFrom(request)) return error(response, 409, '已配对设备已满，请在台式机撤销一个设备');
  const prior = sessionFrom(request);
  if (prior) revokeClient(prior.id);
  code = undefined;
  failureCounts.delete(ip);
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  const label = sanitizeDeviceName(body.deviceName);
  const session = { hash, id: randomUUID(), name: label || `设备 ${now.toString(36).slice(-4).toUpperCase()}`, expiresAt: now + deviceLifetime };
  pairs.set(hash, session);
  try { await persistPairs(); }
  catch (cause) {
    pairs.delete(hash);
    await makeCode();
    sendAdmin('notice', { message: `保存配对失败：${cause.message}` });
    return error(response, 503, '台式机无法保存配对，请从台式机重试');
  }
  if (!sessionIsLive(session)) return error(response, 409, '设备配对已撤销');
  response.setHeader('Set-Cookie', `${cookieName}=${token}; Path=/; Max-Age=${deviceLifetime / 1000}; Secure; HttpOnly; SameSite=Strict`);
  json(response, 200, clientState(session));
  notifyState();
}

async function listWindows(response, session) {
  const peer = peers.get(session.id);
  if (!canSwitchWindow(peer)) return error(response, 403, '台式机允许切换窗口且这台设备取得控制后，才能查看窗口列表', 'window_switch_denied');
  if (captureStart) return error(response, 409, 'Windows 正在准备窗口，请稍后再试', 'window_switch_pending');
  const controller = owner;
  const generation = windowGeneration;
  startNative();
  const available = await refreshWindowList();
  if (!sessionIsLive(session) || owner !== controller || !canSwitchWindow(peer)) {
    return error(response, 403, '当前设备已失去切换窗口的权限', 'window_switch_denied');
  }
  if (generation !== windowGeneration || captureStart) return error(response, 409, '共享窗口已变化，请重新打开列表', 'window_choices_expired');
  if (!available) return error(response, 503, '暂时无法读取 Windows 窗口，请重试', 'windows_unavailable');

  const byId = new Map();
  const windows = [];
  for (const window of available) {
    if (window.pid === panelPid) continue;
    const id = randomUUID();
    byId.set(id, window);
    windows.push({ id, title: window.title, active: sameWindow(window, selected) });
  }
  controller.windowChoices = { generation, byId, expiresAt: Date.now() + windowChoiceLifetime };
  json(response, 200, { generation, windows });
}

async function switchWindow(response, session, body) {
  const peer = peers.get(session.id);
  if (!canSwitchWindow(peer)) return error(response, 403, '当前设备没有切换窗口的权限', 'window_switch_denied');
  if (typeof body.id !== 'string' || !/^[0-9a-f-]{36}$/.test(body.id) || !Number.isInteger(body.generation)) {
    return error(response, 400, '请选择窗口列表中的一项', 'invalid_window_choice');
  }
  if (captureStart) return error(response, 409, 'Windows 正在准备窗口，请稍后再试', 'window_switch_pending');
  if (pendingFitId) return error(response, 409, 'Windows 正在调整窗口尺寸，请稍后再切换', 'window_fit_pending');
  const controller = owner;
  const options = controller.windowChoices;
  const target = options?.byId.get(body.id);
  if (!target || body.generation !== windowGeneration || options.generation !== windowGeneration || options.expiresAt <= Date.now()) {
    return error(response, 409, '窗口列表已更新，请重新选择', 'window_choices_expired');
  }
  if (sameWindow(selected, target) && status.windowState !== 'closed') return json(response, 200, clientState(session, peer));

  clearEditFocus();
  inputPending.clear();
  if (!sendCapture({ type: 'release-all' }, true)) return error(response, 503, 'Windows 组件暂时无法响应', 'windows_unavailable');
  const settled = beginCapture(target, { controller, peer });
  if (!settled) return error(response, 503, 'Windows 组件暂时无法响应', 'windows_unavailable');
  controller.windowChoices = undefined;
  publishState();
  const reason = await settled;
  if (!sessionIsLive(session) || owner !== controller || !canSwitchWindow(peer)) {
    return error(response, 403, '当前设备已失去切换窗口的权限', 'window_switch_denied');
  }
  if (reason) return error(response, 409, reason, 'window_unavailable');
  json(response, 200, clientState(session, peer));
}

async function handleRequest(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Lan-Window-Version', version);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Frame-Options', 'DENY');
  if (!requestOnLan(request)) return error(response, 403, '请使用台式机显示的局域网地址');
  response.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self' blob:; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' wss://${request.headers.host}; media-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
  const url = new URL(request.url, bound.url);
  const session = sessionFrom(request);
  const read = request.method === 'GET' || request.method === 'HEAD';
  if (read && staticFiles.has(url.pathname)) {
    const isHome = url.pathname === '/' || url.pathname === '/index.html';
    const authorizedHome = Boolean(isHome && selected && session);
    const site = request.headers['sec-fetch-site'];
    if (authorizedHome && request.method === 'GET' && (!site || site === 'same-origin' || site === 'none') &&
        (!request.headers.origin || request.headers.origin === bound.url)) warmSelectedWindow();
    const { mime, content } = (authorizedHome && pairedPage) || staticFiles.get(url.pathname);
    response.writeHead(200, { 'Content-Type': mime, 'Content-Length': content.length });
    return response.end(request.method === 'HEAD' ? undefined : content);
  }
  if (read && url.pathname === '/api/state') return json(response, 200, clientState(session));
  let body;
  if (request.method === 'POST') {
    if (request.headers.origin !== bound.url) {
      if (url.pathname === '/api/attachment') response.setHeader('Connection', 'close');
      return error(response, 403, '此请求不来自当前共享页面');
    }
    if (url.pathname === '/api/attachment') return uploadAttachment(request, response, session);
    body = await readJson(request);
    if (!body) return error(response, 400, '无法读取请求内容');
    if (url.pathname === '/api/pair') return pair(request, response, body);
  }
  if (!sessionIsLive(session)) return error(response, 401, '设备尚未配对或配对已撤销', 'unpaired');
  if (!selected || !server) return error(response, 409, '台式机已结束共享');
  if (request.method === 'GET' && url.pathname === '/api/windows') {
    const site = request.headers['sec-fetch-site'];
    if ((request.headers.origin && request.headers.origin !== bound.url) || (site && !['same-origin', 'none'].includes(site))) {
      return error(response, 403, '请从当前共享页面查看窗口列表');
    }
    return listWindows(response, session);
  }
  if (read && url.pathname === '/api/media') return json(response, 200, { items: library.list() });
  if (read) {
    const match = /^\/media\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/i.exec(url.pathname);
    if (match && await library.serve(request, response, { itemId: match[1], versionId: match[2], clientId: session.id,
      stillAuthorized: () => Boolean(selected && server && sessionIsLive(session)), download: url.searchParams.get('download') === '1' })) return;
    return error(response, 404, '文件不存在、尚未写完或已撤销');
  }
  if (!body) return error(response, 405, '请求方式不受支持');
  if (url.pathname === '/api/window') return switchWindow(response, session, body);
  const peer = peers.get(session.id);
  const controls = owner?.clientId === session.id;
  if (url.pathname === '/api/control') {
    if (body.action === 'claim' || body.action === 'request') {
      const result = claim(session, { auto: body.auto === true });
      if (!result.ok) return error(response, result.status ?? 409, result.reason, result.code ?? 'control_busy');
    } else if (body.action === 'release') {
      if (controls) releaseOwner();
      if (control.clearPending(session.id)) publishState();
    } else if (body.action === 'cancel') {
      if (control.clearPending(session.id)) publishState();
    } else if (body.action === 'approve') {
      const result = approvePendingControl({ bySession: session, byHost: false });
      if (!result.ok) return error(response, result.status ?? 409, result.reason, 'control_approve_failed');
    } else if (body.action === 'deny') {
      const result = denyPendingControl({ bySession: session, byHost: false });
      if (!result.ok) return error(response, result.status ?? 409, result.reason, 'control_deny_failed');
    } else if (body.action === 'transfer') {
      const result = transferControl({ fromSession: session, targetId: body.targetId, byHost: false });
      if (!result.ok) return error(response, result.status ?? 409, result.reason, 'control_transfer_failed');
    } else return error(response, 400, '操作无效');
  } else if (url.pathname === '/api/device') {
    const nextName = sanitizeDeviceName(body.name);
    if (!nextName) return error(response, 400, '请输入有效的设备名称');
    session.name = nextName;
    control.syncPendingName(session);
    try { await persistPairs(); } catch {}
    publishState();
  } else if (url.pathname === '/api/quality') {
    if (!controls) return error(response, 403, '接手控制后可调整实时帧率');
    if (!fpsOptions.includes(body.fps)) return error(response, 400, '请选择 15、30 或 60 帧/秒');
    fps = effectiveFps = body.fps;
    lastAdjustment = Date.now();
    if (peer) peer.pressure = 0;
    if (!captureStart) capture?.send({ type: 'fps', fps: effectiveFps });
  } else if (url.pathname === '/api/audio') {
    if (!peer) return error(response, 409, '请等待实时连接后重试');
    if (typeof body.enabled !== 'boolean' && typeof body.localPlayback !== 'boolean') return error(response, 400, '请选择播放方式');
    if (body.localPlayback === false && !controls) return error(response, 403, '接手控制后可关闭台式机扬声器');
    if (typeof body.enabled === 'boolean') {
      peer.audio = body.enabled;
      if (!peer.audio) peer.audioReady = false;
    }
    if (controls && typeof body.localPlayback === 'boolean') outputRequested = !body.localPlayback;
    if (peer.relayId) rtc?.sendCommand({ type: 'audio', peerId: peer.relayId, enabled: peer.audio });
    reconcileAudio();
  } else return error(response, 404, '请求不存在');
  json(response, 200, clientState(session, peer));
  notifyState();
}

async function makeCode() {
  if (!bound || !server) return;
  const pairing = { value: String(randomInt(1_000_000)).padStart(6, '0'), expiresAt: Date.now() + codeLifetime, failures: 0, qr: '' };
  code = pairing;
  try {
    const { default: qrCode } = await import('qrcode-generator');
    const qr = qrCode(0, 'M');
    qr.addData(`${bound.url}/#pair=${pairing.value}`);
    qr.make();
    pairing.qr = qr.createDataURL(5, 10);
  } catch {}
  notifyState();
}

async function startServer(address) {
  if (server && bound?.address === address) return;
  if (server) throw new Error('切换网络前请先结束当前共享');
  const iface = discoverInterfaces().find((entry) => entry.address === address);
  if (!iface || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('请选择有效的局域网连接');
  const certPath = path.join(runtime, `listener-${address}.pfx`);
  const passwordFile = path.join(runtime, 'certificate-secret.txt');
  if (!existsSync(passwordFile)) await writeFile(passwordFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  const certificateAge = await stat(certPath).then((file) => Date.now() - file.mtimeMs).catch(() => Infinity);
  if (certificateAge >= 150 * 86400_000 || !existsSync(trustRootPath)) {
    await exec(winPS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'host', 'certificate.ps1'),
      '-Directory', runtime, '-Address', address], { windowsHide: true, cwd: root, timeout: 25_000 });
  }
  const [pfx, passphrase] = await Promise.all([readFile(certPath), readFile(passwordFile, 'utf8')]);
  const https = createServer({ pfx, passphrase, minVersion: 'TLSv1.2', maxHeaderSize: 8192,
    headersTimeout: 6000, requestTimeout: attachmentUploadTime + 5000, keepAliveTimeout: 3000 }, (request, response) => {
    handleRequest(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else error(response, 500, '台式机处理请求时发生错误');
    });
  });
  https.on('connection', (socket) => { connectedSockets.add(socket); socket.once('close', () => connectedSockets.delete(socket)); });
  https.on('upgrade', (request, socket, head) => {
    try { handleUpgrade(request, socket, head); } catch { socket.destroy(); }
  });
  await new Promise((resolve, reject) => {
    https.once('error', reject);
    https.listen({ host: address, port, exclusive: true }, () => { https.off('error', reject); resolve(); });
  });
  https.on('error', (cause) => sendAdmin('notice', { message: cause.message }));
  server = https;
  bound = { ...iface, url: `https://${address}:${port}` };
  startRtc();
}

function stopSharing() {
  selected = undefined;
  warmCaptureUntil = 0;
  panelPid = undefined;
  allowWindowSwitch = false;
  finishList(null);
  code = undefined;
  control.clearPending();
  releaseOwner();
  for (const peer of peers.values()) removePeer(peer, 4001);
  library.clear();
  reconcileCapture();
  reconcileAudio();
  rtc?.sendCommand({ type: 'shutdown' });
  rtc?.disconnect();
  rtc = undefined;
  server?.close();
  server = undefined;
  bound = undefined;
  for (const socket of connectedSockets) socket.destroy();
  notifyState();
}

function startupState(state, message, needsNetwork = false) {
  sendAdmin('startup', { state, message, needsNetwork: needsNetwork || undefined,
    address: state === 'sharing' ? bound?.address : undefined });
}

function activeInterface() {
  return bound && discoverInterfaces().some((entry) => entry.name === bound.name && entry.address === bound.address &&
    entry.netmask === bound.netmask && entry.mac === bound.mac);
}

async function persistShareRecipe(recipe) {
  const temporary = shareRecipePath + '.new';
  await writeFile(temporary, JSON.stringify(recipe), { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, shareRecipePath);
  lastShareRecipe = recipe;
}

async function openSelectedWindow(window, network, { permission, trayPid, intent, recipe, marked, available, rememberNetwork }) {
  if (intent !== startupIntent) return;
  await startServer(network.address);
  try {
    if (recipe) {
      available = (await refreshWindowList(trayPid))?.filter((entry) => entry.pid !== trayPid) ?? [];
      const confirmed = findRememberedWindow(recipe.target, available);
      if (!sameWindow(confirmed.window, window) || confirmed.marked !== marked ||
          confirmed.window.processStarted !== window.processStarted || confirmed.window.threadId !== window.threadId) {
        throw new Error('上次共享的窗口已变化，请重新点选');
      }
      window = confirmed.window;
    }
    if (!marked) {
      const tagged = await markWindow(window, recipe?.target, trayPid);
      if (!tagged) throw new Error('这个 Windows 窗口已变化，请重新点选');
      window = { ...window, windowToken: tagged.windowToken };
    }
    if (intent !== startupIntent) {
      stopSharing();
      return;
    }
    if (!activeInterface()) throw new Error('局域网连接已变化，请重新开始共享');

    let nextRecipe;
    if (!recipe || !marked || rememberNetwork) {
      const target = marked ? recipe.target : rememberTarget(window, available);
      if (recipe && !target) throw new Error('上次共享的窗口无法可靠恢复，请重新点选');
      const rememberedNetwork = !recipe || rememberNetwork ? lanPreference(bound) : recipe.network;
      nextRecipe = { schema: 1, target, network: rememberedNetwork, allowWindowSwitch: permission };
    }

    allowWindowSwitch = permission;
    panelPid = trayPid;
    nextWindowGeneration();
    selected = window;
    status = emptyStatus;
    nativeMessage = '';
    audioSource = undefined;
    warmSelectedWindow();
    await makeCode();
    if (intent !== startupIntent || !activeInterface()) {
      stopSharing();
      return;
    }
    let startupWarning;
    if (nextRecipe) {
      try {
        await persistShareRecipe(nextRecipe);
      } catch {
        let oldTargetRemains = Boolean(!recipe && lastShareRecipe?.target);
        if (oldTargetRemains) {
          try {
            if ((await lstat(shareRecipePath)).isFile()) {
              await unlink(shareRecipePath);
              oldTargetRemains = false;
            }
          } catch (cause) {
            if (cause.code === 'ENOENT') oldTargetRemains = false;
          }
        }
        lastShareRecipe = nextRecipe;
        startupWarning = oldTargetRemains
          ? '已开始共享。新的启动选择未保存，下次可能仍读取上次的窗口。'
          : '已开始共享。本次的启动选择未能保存。';
      }
    }
    if (intent !== startupIntent || !activeInterface()) {
      stopSharing();
      return;
    }
    reconcileCapture();
    reconcileAudio();
    publishState();
    startupState('sharing', startupWarning ?? (recipe ? '已恢复上次选择的共享窗口' : '已开始共享'));
    if (startupWarning) sendAdmin('notice', { message: startupWarning });
  } catch (cause) {
    stopSharing();
    throw cause;
  }
}

async function resumeSharing(command) {
  if (server && selected && activeInterface()) {
    startupState('sharing', '共享已经开启');
    return;
  }
  if (server) stopSharing();
  const recipe = lastShareRecipe;
  if (!recipe?.target) {
    startupState('select', '点选一个窗口即可共享');
    return;
  }
  const intent = startupIntent;
  const trayPid = Number.isInteger(command.panelPid) && command.panelPid > 0 ? command.panelPid : undefined;
  startupState('restoring', '正在查找上次共享的窗口');
  startNative();
  const available = (await refreshWindowList(trayPid))?.filter((entry) => entry.pid !== trayPid) ?? [];
  if (intent !== startupIntent) return;
  const { window, marked, reason } = findRememberedWindow(recipe.target, available);
  if (!window) {
    startupState('select', reason === 'ambiguous' ? '有多个匹配的窗口，请点选要共享的那一个' : '上次共享的窗口当前无法确认，请重新点选');
    return;
  }
  const network = await selectInterface(command.address);
  if (!network) {
    publishInterfaces();
    startupState('select', '请选择手机所在的局域网，选好后会继续共享', true);
    return;
  }
  await openSelectedWindow(window, network, { recipe, marked, available, intent, trayPid,
    permission: recipe.allowWindowSwitch, rememberNetwork: Boolean(command.address) });
}

async function handleAdmin(command) {
  switch (command.type) {
    case 'list':
      publishInterfaces();
      startNative();
      if (!capture) sendAdmin('notice', { message: '未找到采集组件，请运行 Build.ps1 或使用构建包' });
      else capture.send({ type: 'list' });
      sendAdmin('state', adminState());
      break;
    case 'resume':
      try { await resumeSharing(command); }
      catch (cause) { startupState('select', cause.message); }
      break;
    case 'start': {
      try {
        if (server && selected) throw new Error('请先结束当前共享');
        const intent = startupIntent;
        const trayPid = Number.isInteger(command.panelPid) && command.panelPid > 0 ? command.panelPid : undefined;
        const offered = choices.windows.find((entry) => entry.id === command.windowId && entry.pid === command.pid && entry.pid !== trayPid);
        if (!capture || !offered) throw new Error('请刷新后选择要共享的窗口');
        const network = await selectInterface(command.address);
        if (!network) {
          publishInterfaces();
          startupState('select', '请选择手机所在的局域网，选好后会继续共享', true);
          break;
        }
        startupState('restoring', '正在开启共享');
        const available = (await refreshWindowList(trayPid))?.filter((entry) => entry.pid !== trayPid) ?? [];
        const window = available.find((entry) => sameWindow(entry, offered) && entry.title === offered.title &&
          entry.processStarted === offered.processStarted && entry.threadId === offered.threadId && entry.appKey === offered.appKey);
        if (!window) throw new Error('这个 Windows 窗口已变化，请重新点选');
        await openSelectedWindow(window, network, { available, intent, trayPid, permission: command.allowWindowSwitch === true });
      } catch (cause) {
        startupState('error', cause.message);
      }
      break;
    }
    case 'stop': stopSharing(); startupState('select', '点选一个窗口即可共享'); break;
    case 'new-code': warmSelectedWindow(); await makeCode(); break;
    case 'add-grant': await library.add(command.path, command.kind); break;
    case 'revoke-grant': library.revoke(command.id); break;
    case 'revoke-device': revokeClient(command.id); await persistPairs(); break;
    case 'approve': approvePendingControl({ byHost: true }); break;
    case 'deny': denyPendingControl({ byHost: true }); break;
    case 'transfer-control': {
      const result = transferControl({ targetId: command.id, byHost: true });
      if (!result.ok) sendAdmin('notice', { message: result.reason });
      break;
    }
    case 'control-policy': {
      const { changed, clearedPending } = control.setPolicy(normalizeControlPolicy(command.policy));
      if (clearedPending) {
        peers.get(clearedPending.id)?.socket.json({ type: 'control-denied', reason: '主机已切换为直接接管模式，请点击接管。' });
      }
      if (changed) {
        await persistPreferences().catch(() => {});
        publishState();
      }
      break;
    }
    case 'audio-device':
      if (!choices.devices.some((device) => device.id === command.id)) throw new Error('请刷新后选择当前输出设备');
      outputRequested = false;
      audioDeviceId = command.id;
      reconcileAudio();
      notifyState();
      break;
    case 'audio-source': {
      const source = command.pid === null ? undefined : choices.windows.find((entry) => entry.pid === command.pid &&
        (!command.windowId || String(entry.id) === String(command.windowId)));
      if (!source && command.pid !== null) throw new Error('请刷新后选择当前发声程序');
      audioSource = source;
      if (audioRunning && !captureStart) {
        audioActive = audioHasData = false;
        reconcileAudio();
        sendAudioCapture(true);
      }
      break;
    }
    case 'recover-audio': capture?.send({ type: 'recover' }); break;
    case 'shutdown': await shutdown(); break;
    default: throw new Error('本机命令无法识别');
  }
}

const interval = setInterval(() => {
  void library.scan();
  const now = Date.now();
  if (warmCaptureUntil && warmCaptureUntil <= now) {
    warmCaptureUntil = 0;
    reconcileCapture();
  }
  let previewExpired = false;
  for (const peer of peers.values()) {
    if (now - peer.lastPing >= timeout || !sessionIsLive(peer.session)) removePeer(peer, 4000);
    else if (peer.previewUntil && peer.previewUntil <= now) {
      endPreview(peer);
      previewExpired = true;
    }
  }
  if (previewExpired) {
    reconcileCapture();
    notifyState();
  }
  if (owner && !owner.socketId && now - owner.since >= timeout) releaseOwner();
  if (control.pendingOwner && !peers.has(control.pendingOwner.id)) {
    control.clearPending();
    notifyState();
  }
  if (code && code.expiresAt <= now) { code = undefined; notifyState(); }
  for (const [ip, attempts] of failureCounts) if (attempts.at(-1) <= now - 60_000) failureCounts.delete(ip);
  for (const [id, input] of inputPending) {
    if (input.expiresAt <= now) {
      if (pendingFitId === id) sendCapture({ type: 'restore-window-fit' }, true);
      completeInput({ id, ok: false, reason: '等待 Windows 确认超时，请先核对窗口' });
    }
  }
  if (activeAttachment && !activeAttachment.dispatched && !attachmentReady(activeAttachment)) {
    activeAttachment.reject(409, '共享窗口已变化，请重新选择附件', 'attachment_window_changed');
  }
  for (const entry of attachmentLeases) if (entry.expiresAt <= now) expireAttachment(entry);
  if (fitCaptureSize && fitCaptureSize.expiresAt <= now) {
    fitCaptureSize = undefined;
    notifyState();
  }
  for (const [hash, session] of pairs) if (session.expiresAt <= now) { pairs.delete(hash); library.abortTransfers((transfer) => transfer.clientId === session.id); }
  if (bound && !activeInterface()) {
    startupIntent++;
    stopSharing();
    publishInterfaces();
    startupState('select', '局域网连接已变化，点选窗口即可重新共享');
  }
}, 1000);
const nativeHeartbeat = setInterval(() => {
  if (capture) {
    reconcileCapture();
    if (captureRunning) capture.send({ type: 'heartbeat' });
    reconcileAudio();
  }
  const peer = peers.get(owner?.clientId) ?? peers.values().next().value;
  if (peer?.transport === 'fmp4') reportNetwork(peer, peer.fmp4NeedsInit || peer.socket.backpressured());
  else if (peer?.transport === 'webcodecs') {
    const target = peerVideoSocket(peer);
    reportNetwork(peer, target.backpressured() || target.buffered() > rawMaxBufferedBytes);
  }
}, 3000);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  startupIntent++;
  clearInterval(interval);
  clearInterval(nativeHeartbeat);
  stopSharing();
  sendCapture({ type: 'shutdown' }, true);
  capture?.disconnect();
  activeAttachment?.finish?.(null);
  await persistQueue.catch(() => {});
  await Promise.all([...attachmentLeases].map(removeAttachment));
  setTimeout(() => {
    capture?.abort();
    process.exit(0);
  }, 1800);
}

await mkdir(runtime, { recursive: true, mode: 0o700 });
await cleanAttachmentSpool().catch(() => {});
try {
  const prefFile = await lstat(preferencesPath);
  if (prefFile.isFile() && prefFile.size <= 4096) {
    const saved = JSON.parse(await readFile(preferencesPath, 'utf8'));
    control.setPolicy(saved?.controlPolicy);
  }
} catch {}
try {
  const recipeFile = await lstat(shareRecipePath);
  if (recipeFile.isFile() && recipeFile.size <= 16 * 1024) {
    lastShareRecipe = readShareRecipe(JSON.parse(await readFile(shareRecipePath, 'utf8')));
  }
} catch {}
try {
  for (const session of JSON.parse(await readFile(pairsPath, 'utf8'))) {
    if (typeof session.id === 'string' && typeof session.hash === 'string' && typeof session.name === 'string' && session.expiresAt > Date.now()) pairs.set(session.hash, session);
  }
} catch (cause) { if (cause.code !== 'ENOENT') sendAdmin('notice', { message: '配对记录无法读取，请重新配对' }); }
for (const file of files) {
  try {
    const content = await readFile(path.join(root, 'web', file));
    const asset = { mime: mimeTypes[path.extname(file)], content };
    staticFiles.set(`/${file}`, asset);
    if (file === 'index.html') {
      staticFiles.set('/', asset);
      pairedPage = { mime: asset.mime, content: Buffer.from(content.toString('utf8').replace('data-paired="false"', 'data-paired="true"')) };
    }
  } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
}

const admin = createInterface({ input: process.stdin, crlfDelay: Infinity });
admin.on('line', (line) => {
  let command;
  try { command = JSON.parse(line); } catch {
    sendAdmin('notice', { message: '本机命令无法识别' });
    return;
  }
  if (command?.type === 'stop' || command?.type === 'shutdown') startupIntent++;
  adminQueue = adminQueue.then(() => handleAdmin(command ?? {})).catch((cause) => sendAdmin('notice', { message: cause.message }));
});
admin.once('close', () => { startupIntent++; void adminQueue.finally(shutdown); });
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
process.stdout.on('error', () => { void shutdown(); });
if (!staticFiles.has('/')) sendAdmin('notice', { message: '浏览器页面文件未安装完整' });
startNative();
publishInterfaces();
sendAdmin('state', adminState());
