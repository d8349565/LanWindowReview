export const CONTROL_POLICIES = ['direct', 'approve'];
const PENDING_STALE_MS = 30_000;

export function normalizeControlPolicy(value) {
  return value === 'approve' ? 'approve' : 'direct';
}

export function sanitizeDeviceName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48);
}

export function createControlArbiter({ policy = 'direct' } = {}) {
  let controlPolicy = normalizeControlPolicy(policy);
  let owner = null;
  let pending = null;

  function findDeviceName(id, pairs, peers) {
    if (!id) return '';
    const peer = peers?.get(id);
    if (peer?.session?.name) return peer.session.name;
    for (const session of pairs?.values?.() ?? []) {
      if (session.id === id) return session.name;
    }
    return '';
  }

  function clearPendingIfStale(peers, now = Date.now()) {
    if (!pending) return false;
    const online = peers ? peers.has(pending.id) : true;
    if (!online || now - pending.requestedAt >= PENDING_STALE_MS) {
      pending = null;
      return true;
    }
    return false;
  }

  return {
    get policy() { return controlPolicy; },
    get owner() { return owner; },
    get pendingOwner() { return pending?.session ?? null; },

    setPolicy(nextPolicy) {
      const normalized = normalizeControlPolicy(nextPolicy);
      const changed = normalized !== controlPolicy;
      controlPolicy = normalized;
      let clearedPending = null;
      if (controlPolicy === 'direct' && pending) {
        clearedPending = pending.session;
        pending = null;
      }
      return { changed, policy: controlPolicy, clearedPending };
    },

    ownsControl(peer) {
      return Boolean(peer && owner?.clientId === peer.session.id && owner.socketId === peer.id);
    },

    bindSocket(clientId, socketId) {
      if (owner?.clientId === clientId && !owner.socketId) {
        owner.socketId = socketId;
        return true;
      }
      return false;
    },

    clearAll() {
      const previousOwner = owner;
      const previousPending = pending?.session ?? null;
      owner = null;
      pending = null;
      return { previousOwner, previousPending };
    },

    clearOwner() {
      const previousOwner = owner;
      owner = null;
      return previousOwner;
    },

    clearPending(clientId) {
      if (!pending) return null;
      if (clientId && pending.id !== clientId) return null;
      const removed = pending.session;
      pending = null;
      return removed;
    },

    claim({ session, peer, peers, approved = false, auto = false, canControl = true, blockReason = '共享窗口当前无法控制', now = Date.now() }) {
      if (!canControl) return { ok: false, status: 409, reason: blockReason };
      if (!peer && approved) return { ok: false, status: 409, reason: '该设备已离线' };
      clearPendingIfStale(peers, now);

      if (owner?.clientId === session.id) {
        if (peer && !owner.socketId) owner.socketId = peer.id;
        if (pending?.id === session.id) pending = null;
        return { ok: true, granted: true, changed: false, takenFrom: null };
      }

      if (owner && owner.clientId !== session.id) {
        if (auto && !approved) {
          return { ok: true, granted: false, watched: true, changed: false, takenFrom: null };
        }
        if (!approved && controlPolicy === 'approve') {
          if (pending && pending.id !== session.id) {
            return {
              ok: false,
              status: 409,
              code: 'control_busy',
              pending: false,
              reason: `${pending.name || '另一台设备'} 正在等待接管，请稍后再试`,
            };
          }
          pending = { id: session.id, name: session.name, session, requestedAt: now };
          return {
            ok: false,
            status: 409,
            code: 'control_busy',
            pending: true,
            reason: '另一台设备正在控制，已发送接管申请（可在当前控制设备或电脑端同意）',
          };
        }
        const takenFrom = { clientId: owner.clientId, socketId: owner.socketId };
        owner = { clientId: session.id, socketId: peer?.id ?? null, since: now };
        let supersededPending = null;
        if (pending) {
          if (pending.id !== session.id) supersededPending = pending.session;
          pending = null;
        }
        return { ok: true, granted: true, changed: true, takenFrom, supersededPending };
      }

      owner = { clientId: session.id, socketId: peer?.id ?? null, since: now };
      if (pending?.id === session.id) pending = null;
      return { ok: true, granted: true, changed: true, takenFrom: null };
    },

    transfer({ fromClientId = null, targetSession, targetPeer, byHost = false, canControl = true, blockReason = '共享窗口当前无法控制', now = Date.now() }) {
      if (!canControl) return { ok: false, status: 409, reason: blockReason };
      if (!byHost && (!fromClientId || owner?.clientId !== fromClientId)) {
        return { ok: false, status: 403, reason: '只有当前控制设备可以移交控制权' };
      }
      if (!targetSession || !targetPeer) {
        return { ok: false, status: 409, reason: '目标设备当前不在线' };
      }
      if (owner?.clientId === targetSession.id) {
        if (!owner.socketId) owner.socketId = targetPeer.id;
        if (pending?.id === targetSession.id) pending = null;
        return { ok: true, changed: false, takenFrom: null, to: targetSession };
      }
      const takenFrom = owner ? { clientId: owner.clientId, socketId: owner.socketId } : null;
      owner = { clientId: targetSession.id, socketId: targetPeer.id, since: now };
      let supersededPending = null;
      if (pending) {
        if (pending.id !== targetSession.id) supersededPending = pending.session;
        pending = null;
      }
      return { ok: true, changed: true, takenFrom, to: targetSession, supersededPending };
    },

    approvePending({ byClientId = null, byHost = false, peers, canControl = true, blockReason = '共享窗口当前无法控制', now = Date.now() }) {
      if (!byHost && (!byClientId || owner?.clientId !== byClientId)) {
        return { ok: false, status: 403, reason: '只有当前控制设备或电脑端可以同意接管' };
      }
      if (!pending) return { ok: false, status: 409, reason: '当前没有待处理的接管请求' };
      const target = pending.session;
      const targetPeer = peers?.get(target.id);
      if (!targetPeer) {
        pending = null;
        return { ok: false, status: 409, reason: '申请接管的设备已离线' };
      }
      return this.transfer({
        fromClientId: byClientId,
        targetSession: target,
        targetPeer,
        byHost,
        canControl,
        blockReason,
        now,
      });
    },

    denyPending({ byClientId = null, byHost = false }) {
      if (!byHost && (!byClientId || owner?.clientId !== byClientId)) {
        return { ok: false, status: 403, reason: '只有当前控制设备或电脑端可以拒绝接管' };
      }
      if (!pending) return { ok: false, status: 409, reason: '当前没有待处理的接管请求' };
      const denied = pending.session;
      pending = null;
      return { ok: true, denied };
    },

    syncPendingName(session) {
      if (pending && pending.id === session.id) pending.name = session.name;
    },

    clientSnapshot({ session, peer, pairs, peers, allowWindowSwitch, canSwitchWindow }) {
      const ownerId = owner?.clientId ?? null;
      const ownerName = findDeviceName(ownerId, pairs, peers);
      const pendingId = pending?.id ?? null;
      const pendingName = pendingId ? (findDeviceName(pendingId, pairs, peers) || pending.name || '') : '';
      const onlineDevices = [];
      for (const candidate of peers?.values?.() ?? []) {
        onlineDevices.push({
          id: candidate.session.id,
          name: candidate.session.name,
          isSelf: candidate.session.id === session.id,
          isOwner: candidate.session.id === ownerId,
          isPending: candidate.session.id === pendingId,
        });
      }
      return {
        ownerId,
        ownerName,
        policy: controlPolicy,
        waiting: pendingId === session.id,
        pendingOwnerId: pendingId,
        pendingOwnerName: pendingName,
        canSwitchWindow: Boolean(canSwitchWindow),
        windowSwitchAllowed: Boolean(allowWindowSwitch),
        onlineCount: onlineDevices.length,
        devices: onlineDevices,
      };
    },

    adminSnapshot({ pairs, peers }) {
      const ownerId = owner?.clientId ?? '';
      const ownerName = findDeviceName(ownerId, pairs, peers);
      const pendingId = pending?.id ?? '';
      const pendingOwnerName = pendingId ? (findDeviceName(pendingId, pairs, peers) || pending.name || '') : '';
      return {
        controlPolicy,
        ownerId,
        ownerName,
        pendingOwnerId: pendingId,
        pendingOwner: pendingOwnerName,
        onlineCount: peers?.size ?? 0,
      };
    },
  };
}
