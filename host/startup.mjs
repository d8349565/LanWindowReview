import { isIPv4 } from 'node:net';

const virtualAdapter = /vEthernet|virtual|loopback|pseudo|hyper-v|vmnet|vmware|virtualbox|vpn|tunnel|tailscale|zerotier|wireguard|wintun|tap-windows|wsl|docker|mihomo|clash|bluetooth/i;

function digest(value) {
  return typeof value === 'string' && /^(?:[a-z]+:)?[a-f0-9]{16,128}$/i.test(value);
}

function systemId(value) {
  return Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

function token(value) {
  return typeof value === 'string' && /^[a-f0-9]{16}$/i.test(value) ? value : undefined;
}

export function windowEvidence(window) {
  const windowToken = token(window?.windowToken);
  const captionKey = digest(window?.captionKey) ? window.captionKey : undefined;
  if (typeof window?.id !== 'string' || !/^[1-9]\d{0,19}$/.test(window.id) ||
      !systemId(window.pid) || !systemId(window.threadId) ||
      typeof window.processStarted !== 'string' || !/^[1-9]\d{0,19}$/.test(window.processStarted) ||
      !digest(window.appKey) || (!captionKey && !windowToken) ||
      typeof window.className !== 'string' || !window.className || window.className.length > 256) return null;
  return {
    id: window.id, pid: window.pid, threadId: window.threadId, processStarted: window.processStarted,
    appKey: window.appKey, className: window.className, captionKey,
    captionDistinct: window.captionDistinct === true, captionIsAppName: window.captionIsAppName === true,
    windowToken,
  };
}

function sameCaption(first, second) {
  return first.appKey === second.appKey && first.className === second.className && first.captionKey === second.captionKey;
}

function sameInstance(first, second) {
  return first.id === second.id && first.pid === second.pid && first.threadId === second.threadId &&
    first.processStarted === second.processStarted && first.appKey === second.appKey && first.className === second.className;
}

function matchingWindows(windows, predicate) {
  return windows.filter((window) => {
    const evidence = windowEvidence(window);
    return evidence && predicate(evidence);
  });
}

function identifiesCaption(window) {
  return Boolean(window.captionKey && (window.captionDistinct === true || window.captionIsAppName === true));
}

export function rememberTarget(window, windows) {
  const evidence = windowEvidence(window);
  if (!evidence) return null;
  const rebuild = identifiesCaption(evidence) && windows.filter((candidate) => candidate.appKey === evidence.appKey).length === 1;
  return evidence.windowToken || rebuild ? { ...evidence, rebuild } : null;
}

export function findRememberedWindow(target, windows) {
  if (!target) return { reason: 'select' };
  if (target.windowToken) {
    const marked = matchingWindows(windows, (candidate) => sameInstance(target, candidate) && candidate.windowToken === target.windowToken);
    if (marked.length === 1) return { window: marked[0], marked: true };
    if (marked.length > 1) return { reason: 'ambiguous' };
  }
  if (!target.rebuild) return { reason: 'missing' };
  const appWindows = windows.filter((candidate) => candidate.appKey === target.appKey);
  if (appWindows.length !== 1) return { reason: appWindows.length > 1 ? 'ambiguous' : 'missing' };
  const [window] = appWindows;
  const evidence = windowEvidence(window);
  if (!evidence || !identifiesCaption(evidence) || !sameCaption(target, evidence)) return { reason: 'missing' };
  if (windows.some((candidate) => candidate.pid === target.pid && candidate.processStarted === target.processStarted)) {
    return { reason: 'missing' };
  }
  return { window, marked: false };
}

function usableMac(value) {
  return typeof value === 'string' && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(value) &&
    value !== '00:00:00:00:00:00' ? value.toLowerCase() : '';
}

export function lanPreference(network) {
  if (typeof network?.name !== 'string' || !network.name || network.name.length > 256 ||
      !isIPv4(network.address) || !isIPv4(network.netmask)) return null;
  return { name: network.name, address: network.address, netmask: network.netmask, mac: usableMac(network.mac) };
}

export function readShareRecipe(value) {
  if (value?.schema !== 1) return null;
  const evidence = windowEvidence(value.target);
  const rebuild = Boolean(evidence && identifiesCaption(evidence) && value.target.rebuild === true);
  const target = evidence && (evidence.windowToken || rebuild) ? { ...evidence, rebuild } : null;
  return { schema: 1, target, network: lanPreference(value.network), allowWindowSwitch: value.allowWindowSwitch === true };
}

export function preferredLan(interfaces, preference) {
  if (!preference) return null;
  const adapter = interfaces.filter((entry) => {
    if (entry.name !== preference.name) return false;
    return !preference.mac || usableMac(entry.mac) === preference.mac;
  });
  const exact = adapter.find((entry) => entry.address === preference.address && entry.netmask === preference.netmask);
  if (exact) return exact;
  return adapter.length === 1 && preference.mac && !adapter[0].address.startsWith('169.254.') ? adapter[0] : null;
}

export function autoLanCandidates(interfaces) {
  return interfaces.filter(({ name, address }) => !virtualAdapter.test(name) && !address.startsWith('169.254.'));
}

export function preferredDefaultRoute(interfaces, routeTable) {
  const metrics = new Map();
  for (const line of routeTable.split(/\r?\n/)) {
    const match = line.match(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+\S+\s+((?:\d{1,3}\.){3}\d{1,3})\s+(\d+)\s*$/);
    if (match) metrics.set(match[1], Math.min(metrics.get(match[1]) ?? Infinity, Number(match[2])));
  }
  const available = interfaces.filter((entry) => metrics.has(entry.address));
  const fastest = Math.min(...available.map((entry) => metrics.get(entry.address)));
  const likely = available.filter((entry) => metrics.get(entry.address) === fastest);
  return likely.length === 1 ? likely[0] : null;
}
