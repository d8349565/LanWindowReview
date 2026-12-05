import test from "node:test";
import assert from "node:assert/strict";
import {createControlArbiter, normalizeControlPolicy, sanitizeDeviceName} from "../host/control.mjs";

function makeEnvironment() {
  const sessionA = {id: "dev-a", name: "iPhone · Safari"};
  const sessionB = {id: "dev-b", name: "Android · 夸克"};
  const sessionC = {id: "dev-c", name: "iPad · Safari"};
  const pairs = new Map([
    ["hash-a", sessionA],
    ["hash-b", sessionB],
    ["hash-c", sessionC],
  ]);
  const peerA = {id: "sock-a", session: sessionA};
  const peerB = {id: "sock-b", session: sessionB};
  const peerC = {id: "sock-c", session: sessionC};
  const peers = new Map([
    [sessionA.id, peerA],
    [sessionB.id, peerB],
    [sessionC.id, peerC],
  ]);
  return {sessionA, sessionB, sessionC, peerA, peerB, peerC, pairs, peers};
}

test("simultaneous auto-claims grant first device and leave second device quietly watching", () => {
  const {sessionA, sessionB, peerA, peerB, peers} = makeEnvironment();
  const arbiter = createControlArbiter({policy: "approve"});

  const first = arbiter.claim({session: sessionA, peer: peerA, peers, auto: true});
  assert.equal(first.ok, true);
  assert.equal(first.granted, true);
  assert.equal(arbiter.owner.clientId, sessionA.id);

  const second = arbiter.claim({session: sessionB, peer: peerB, peers, auto: true});
  assert.equal(second.ok, true);
  assert.equal(second.granted, false);
  assert.equal(second.watched, true);
  assert.equal(arbiter.owner.clientId, sessionA.id);
  assert.equal(arbiter.pendingOwner, null);
});

test("direct policy allows immediate takeover and reports displaced controller", () => {
  const {sessionA, sessionB, peerA, peerB, pairs, peers} = makeEnvironment();
  const arbiter = createControlArbiter();
  assert.equal(arbiter.policy, "direct");

  arbiter.claim({session: sessionA, peer: peerA, peers});
  const takeover = arbiter.claim({session: sessionB, peer: peerB, peers});
  assert.equal(takeover.ok, true);
  assert.equal(takeover.granted, true);
  assert.equal(takeover.changed, true);
  assert.equal(takeover.takenFrom.clientId, sessionA.id);
  assert.equal(arbiter.owner.clientId, sessionB.id);

  const snapForA = arbiter.clientSnapshot({
    session: sessionA, peer: peerA, pairs, peers, allowWindowSwitch: true, canSwitchWindow: false,
  });
  assert.equal(snapForA.ownerId, sessionB.id);
  assert.equal(snapForA.ownerName, "Android · 夸克");
  assert.equal(snapForA.onlineCount, 3);
  assert.equal(snapForA.policy, "direct");
  assert.equal(snapForA.devices.find((d) => d.id === sessionB.id).isOwner, true);
  assert.equal(snapForA.devices.find((d) => d.id === sessionA.id).isSelf, true);
});

test("approve policy queues pending request, lets current owner approve or deny, and expires offline requesters", () => {
  const {sessionA, sessionB, sessionC, peerA, peerB, peerC, peers} = makeEnvironment();
  const arbiter = createControlArbiter({policy: "approve"});
  arbiter.claim({session: sessionA, peer: peerA, peers, now: 1000});

  const reqB = arbiter.claim({session: sessionB, peer: peerB, peers, now: 1100});
  assert.equal(reqB.ok, false);
  assert.equal(reqB.pending, true);
  assert.equal(arbiter.pendingOwner.id, sessionB.id);

  // While B is online and fresh, C is blocked
  const reqCBlocked = arbiter.claim({session: sessionC, peer: peerC, peers, now: 2000});
  assert.equal(reqCBlocked.ok, false);
  assert.equal(reqCBlocked.pending, false);

  // Current owner A can directly approve B from web UI
  const approved = arbiter.approvePending({byClientId: sessionA.id, peers, now: 2500});
  assert.equal(approved.ok, true);
  assert.equal(approved.changed, true);
  assert.equal(approved.takenFrom.clientId, sessionA.id);
  assert.equal(arbiter.owner.clientId, sessionB.id);
  assert.equal(arbiter.pendingOwner, null);

  // Now A requests, then disconnects; C can take the pending slot cleanly
  arbiter.claim({session: sessionA, peer: peerA, peers, now: 3000});
  peers.delete(sessionA.id);
  const reqC = arbiter.claim({session: sessionC, peer: peerC, peers, now: 3100});
  assert.equal(reqC.pending, true);
  assert.equal(arbiter.pendingOwner.id, sessionC.id);

  // C cancels its own request
  assert.equal(arbiter.clearPending(sessionC.id).id, sessionC.id);
  assert.equal(arbiter.pendingOwner, null);
});

test("transfer enforces authorization and switching to direct clears stale pending request", () => {
  const {sessionA, sessionB, sessionC, peerA, peerB, peerC, peers} = makeEnvironment();
  const arbiter = createControlArbiter({policy: "approve"});
  arbiter.claim({session: sessionA, peer: peerA, peers});

  // Non-owner cannot transfer
  const forbidden = arbiter.transfer({fromClientId: sessionB.id, targetSession: sessionC, targetPeer: peerC});
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.status, 403);

  // Owner transfers to B
  const handed = arbiter.transfer({fromClientId: sessionA.id, targetSession: sessionB, targetPeer: peerB});
  assert.equal(handed.ok, true);
  assert.equal(arbiter.owner.clientId, sessionB.id);

  // Host can transfer directly to C
  const hostTransfer = arbiter.transfer({byHost: true, targetSession: sessionC, targetPeer: peerC});
  assert.equal(hostTransfer.ok, true);
  assert.equal(arbiter.owner.clientId, sessionC.id);

  // Pending request cleared when policy changes to direct
  arbiter.claim({session: sessionA, peer: peerA, peers});
  assert.equal(arbiter.pendingOwner.id, sessionA.id);
  const switched = arbiter.setPolicy("direct");
  assert.equal(switched.changed, true);
  assert.equal(switched.clearedPending.id, sessionA.id);
  assert.equal(arbiter.pendingOwner, null);
});

test("policy normalization and device name sanitization handle edge inputs safely", () => {
  assert.equal(normalizeControlPolicy("approve"), "approve");
  assert.equal(normalizeControlPolicy("direct"), "direct");
  assert.equal(normalizeControlPolicy("unknown"), "direct");
  assert.equal(sanitizeDeviceName("  小米\x00 曲面屏 \n "), "小米 曲面屏");
  assert.equal(sanitizeDeviceName("   "), "");
  assert.equal(sanitizeDeviceName("a".repeat(80)).length, 48);
});
