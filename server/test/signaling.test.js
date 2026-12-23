const assert = require('assert');
const crypto = require('crypto');
const net = require('net');
const WebSocket = require('ws');

const { createSignalingServer, getClientIp, parseTrustedProxyHops } = require('../signaling');
const { createRoomStore } = require('../rooms');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout(promise, timeoutMs, label = 'timeout') {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label)), timeoutMs)),
  ]);
}

function openClient(url) {
  return openClientWithOptions(url, {});
}

function openClientWithOptions(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);

    // Some failures can close the socket before 'open' or 'error' fires.
    // Ensure this promise always settles.
    let settled = false;
    const cleanup = () => {
      ws.off('open', onOpen);
      ws.off('error', onError);
      ws.off('close', onClose);
    };
    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ws);
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onClose = (code, reason) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`socket closed before open (code=${code}, reason=${String(reason || '')})`));
    };

    ws.once('open', onOpen);
    ws.once('error', onError);
    ws.once('close', onClose);
  });
}

function nextJsonMessage(ws) {
  return new Promise((resolve, reject) => {
    const onMessage = (data) => {
      cleanup();
      try {
        resolve(JSON.parse(String(data)));
      } catch (err) {
        reject(err);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error('socket closed'));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMessage);
      ws.off('close', onClose);
      ws.off('error', onError);
    };

    ws.on('message', onMessage);
    ws.on('close', onClose);
    ws.on('error', onError);
  });
}

function nextNJsonMessages(ws, count) {
  return new Promise((resolve, reject) => {
    const target = Math.max(1, Math.floor(Number(count) || 1));
    const out = [];

    const onMessage = (data) => {
      try {
        out.push(JSON.parse(String(data)));
      } catch (err) {
        cleanup();
        reject(err);
        return;
      }

      if (out.length >= target) {
        cleanup();
        resolve(out);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error('socket closed'));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMessage);
      ws.off('close', onClose);
      ws.off('error', onError);
    };

    ws.on('message', onMessage);
    ws.on('close', onClose);
    ws.on('error', onError);
  });
}

function waitForClose(ws) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve({ code: 1000, reason: '' });
    ws.once('close', (code, reason) => resolve({ code, reason: String(reason || '') }));
  });
}

async function withServer(opts, fn) {
  const server = createSignalingServer({
    host: '127.0.0.1',
    port: 0,
    pingIntervalMs: 0,
    ...opts,
  });
  await server.ready;

  const url = `ws://127.0.0.1:${server.port}`;
  try {
    await fn({ server, url });
  } finally {
    await server.close();
  }
}

function makeRoomJoinKey(seed = 'room-auth') {
  return `${String(seed).replace(/[^A-Za-z0-9_-]/g, '')}-k1234567890abcd`;
}

async function createRoom(ws, roomId, label = 'create-room ack', roomJoinKey) {
  const payload = { type: 'create-room', roomId };
  if (typeof roomJoinKey === 'string') payload.roomJoinKey = roomJoinKey;
  ws.send(JSON.stringify(payload));
  const created = await withTimeout(nextJsonMessage(ws), 1000, label);
  assert.strictEqual(created.type, 'room-created');
  assert.strictEqual(created.roomId, roomId);
  assert.strictEqual(typeof created.roomJoinKey, 'string');
  assert.ok(created.roomJoinKey.length >= 16);
  assert.strictEqual(typeof created.peerId, 'string');
  assert.ok(created.peerId.length >= 8);
  assert.strictEqual(created.roomOwnerPeerId, created.peerId);
  assert.strictEqual(created.role, 'owner');
  return created;
}

async function testRelaySignal() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);

    const created = await createRoom(a, 'room-relay', 'create-room ack');
    assert.strictEqual(created.peerCount, 1);

    b.send(JSON.stringify({ type: 'join-room', roomId: 'room-relay', roomJoinKey: created.roomJoinKey }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join-room ack');
    assert.strictEqual(joined.type, 'room-joined');
    assert.strictEqual(joined.peerCount, 2);

    const peerJoined = await withTimeout(nextJsonMessage(a), 1000, 'peer-joined notify');
    assert.strictEqual(peerJoined.type, 'peer-joined');

    a.send(JSON.stringify({ type: 'signal', payload: { hello: 'world' } }));
    const sig = await withTimeout(nextJsonMessage(b), 1000, 'signal relay');
    assert.strictEqual(sig.type, 'signal');
    assert.deepStrictEqual(sig.payload, { hello: 'world' });

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testRoomFull() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);
    const c = await openClient(url);

    const created = await createRoom(a, 'room-full', 'create ack');

    b.send(JSON.stringify({ type: 'join-room', roomId: 'room-full', roomJoinKey: created.roomJoinKey }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join ack');
    assert.strictEqual(joined.type, 'room-joined');

    // a receives peer-joined
    const peerJoined = await withTimeout(nextJsonMessage(a), 1000, 'peer joined');
    assert.strictEqual(peerJoined.type, 'peer-joined');

    c.send(JSON.stringify({ type: 'join-room', roomId: 'room-full', roomJoinKey: created.roomJoinKey }));
    const err = await withTimeout(nextJsonMessage(c), 1000, 'room full error');
    assert.strictEqual(err.type, 'error');
    assert.strictEqual(err.message, 'Join unavailable');

    assert.strictEqual(a.readyState, WebSocket.OPEN);
    assert.strictEqual(b.readyState, WebSocket.OPEN);

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    try { c.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
    await withTimeout(waitForClose(c), 1000, 'close c');
  });
}

async function testCreateRoomCollision() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);

    const created = await createRoom(a, 'room-collide', 'created');

    b.send(JSON.stringify({ type: 'create-room', roomId: 'room-collide' }));
    const err = await withTimeout(nextJsonMessage(b), 1000, 'collision error');
    assert.strictEqual(err.type, 'error');
    assert.strictEqual(err.message, 'Room already exists');

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testInvalidRoomId() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);

    a.send(JSON.stringify({ type: 'create-room', roomId: 'bad room id' }));
    const err = await withTimeout(nextJsonMessage(a), 1000, 'invalid id error');
    assert.strictEqual(err.type, 'error');
    assert.strictEqual(err.message, 'Invalid roomId');

    try { a.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
  });
}

async function testInvalidRoomJoinKey() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);

    a.send(JSON.stringify({ type: 'create-room', roomId: 'room-invalid-key', roomJoinKey: 'bad key with spaces' }));
    const err = await withTimeout(nextJsonMessage(a), 1000, 'invalid key error');
    assert.strictEqual(err.type, 'error');
    assert.strictEqual(err.message, 'Invalid roomJoinKey');

    try { a.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
  });
}

async function testSignalWithoutRoom() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);

    a.send(JSON.stringify({ type: 'signal', payload: { x: 1 } }));
    const err = await withTimeout(nextJsonMessage(a), 1000, 'signal error');
    assert.strictEqual(err.type, 'error');
    assert.strictEqual(err.message, 'Not in a room');

    try { a.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
  });
}

async function testAllowedOrigins() {
  await withServer({ allowedOrigins: 'https://ok.example' }, async ({ url }) => {
    const ok = await openClientWithOptions(url, { headers: { Origin: 'https://ok.example' } });

    await createRoom(ok, 'room-origin', 'create ack');

    try { ok.close(); } catch {}
    await withTimeout(waitForClose(ok), 1000, 'close ok');

    const bad = new WebSocket(url, { headers: { Origin: 'https://bad.example' } });
    const closed = await withTimeout(waitForClose(bad), 2000, 'close bad origin');
    assert.ok(closed.code === 1008 || closed.code === 1006);
  });
}

async function testEnforceSameOrigin() {
  await withServer({ enforceSameOrigin: true }, async ({ url }) => {
    const host = new URL(url).host;
    const sameOrigin = `http://${host}`;

    const ok = await openClientWithOptions(url, { headers: { Origin: sameOrigin } });
    await createRoom(ok, 'room-same-origin', 'same-origin create');

    const noOrigin = new WebSocket(url);
    const noOriginClosed = await withTimeout(waitForClose(noOrigin), 2000, 'same-origin no-origin close');
    assert.ok(noOriginClosed.code === 1008 || noOriginClosed.code === 1006);

    const bad = new WebSocket(url, { headers: { Origin: 'http://evil.example' } });
    const badClosed = await withTimeout(waitForClose(bad), 2000, 'same-origin bad close');
    assert.ok(badClosed.code === 1008 || badClosed.code === 1006);

    try { ok.close(); } catch {}
    await withTimeout(waitForClose(ok), 1000, 'same-origin close ok');
  });
}

async function testLeaveRoomNotifiesPeer() {
  await withServer({}, async ({ server, url }) => {
    const a = await openClient(url);
    const b = await openClient(url);

    const created = await createRoom(a, 'room-leave', 'create ack');

    b.send(JSON.stringify({ type: 'join-room', roomId: 'room-leave', roomJoinKey: created.roomJoinKey }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join ack');
    assert.strictEqual(joined.type, 'room-joined');

    const peerJoined = await withTimeout(nextJsonMessage(a), 1000, 'peer-joined notify');
    assert.strictEqual(peerJoined.type, 'peer-joined');

    const leftAckP = withTimeout(nextJsonMessage(b), 1000, 'leave ack');
    const peerLeftP = withTimeout(nextJsonMessage(a), 1000, 'peer-left notify');
    b.send(JSON.stringify({ type: 'leave-room' }));

    const [leftAck, peerLeft] = await Promise.all([leftAckP, peerLeftP]);
    assert.strictEqual(leftAck.type, 'room-left');
    assert.strictEqual(peerLeft.type, 'peer-left');
    assert.strictEqual(peerLeft.roomId, 'room-leave');

    // Room should still exist with the creator alone.
    assert.ok(server.rooms.getRoom('room-leave'));

    // Re-join should work after leave.
    const joined2P = withTimeout(nextJsonMessage(b), 1000, 'rejoin ack');
    const peerJoined2P = withTimeout(nextJsonMessage(a), 1000, 'peer-joined notify 2');
    b.send(JSON.stringify({ type: 'join-room', roomId: 'room-leave', roomJoinKey: created.roomJoinKey }));

    const [joined2, peerJoined2] = await Promise.all([joined2P, peerJoined2P]);
    assert.strictEqual(joined2.type, 'room-joined');
    assert.strictEqual(peerJoined2.type, 'peer-joined');

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');

    // Room should be destroyed once empty.
    for (let i = 0; i < 50; i++) {
      if (!server.rooms.getRoom('room-leave')) break;
      // eslint-disable-next-line no-await-in-loop
      await sleep(10);
    }
    assert.strictEqual(server.rooms.getRoom('room-leave'), undefined);
  });
}

async function testWaitingTtlExpiresSoloPeer() {
  await withServer({ waitingTtlMs: 50 }, async ({ url }) => {
    const a = await openClient(url);

    await createRoom(a, 'room-ttl-solo', 'created');

    // Room is a waiting room (1 peer), should expire quickly.
    const closed = await withTimeout(waitForClose(a), 1000, 'ttl close');
    assert.notStrictEqual(closed.code, 0);
  });
}

async function testWaitingTtlDoesNotKillActivePair() {
  await withServer({ waitingTtlMs: 50 }, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);

    const created = await createRoom(a, 'room-ttl-pair', 'created');

    b.send(JSON.stringify({ type: 'join-room', roomId: 'room-ttl-pair', roomJoinKey: created.roomJoinKey }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'joined');
    assert.strictEqual(joined.type, 'room-joined');

    const peerJoined = await withTimeout(nextJsonMessage(a), 1000, 'peer joined');
    assert.strictEqual(peerJoined.type, 'peer-joined');

    // Wait beyond TTL; if the timer wasn't disarmed, both would be closed.
    await sleep(120);
    assert.strictEqual(a.readyState, WebSocket.OPEN);
    assert.strictEqual(b.readyState, WebSocket.OPEN);

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testMaxPayloadCloses() {
  await withServer({ maxPayloadBytes: 1024 }, async ({ url }) => {
    const a = await openClient(url);

    // Send a huge text frame; server should close with 1009 (too big).
    const big = 'x'.repeat(4096);
    try {
      a.send(big);
    } catch {
      // ignore
    }

    const closed = await withTimeout(waitForClose(a), 2000, 'close big payload');
    assert.ok(closed.code === 1009 || closed.code === 1006 || closed.code === 1008);
  });
}

async function testMaxConnectionsRejectsExcess() {
  await withServer({ maxConnections: 2 }, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);
    const c = new WebSocket(url);

    const closed = await withTimeout(waitForClose(c), 2000, 'close excess connection');
    assert.ok(closed.code === 1013 || closed.code === 1006);

    // Existing clients should still function.
    await createRoom(a, 'room-conn-cap', 'create after cap');

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testMaxConnectionsPerIpRejectsExcess() {
  await withServer({ maxConnectionsPerIp: 2 }, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);
    const c = new WebSocket(url);

    const closed = await withTimeout(waitForClose(c), 2000, 'close excess per-ip connection');
    assert.ok(closed.code === 1013 || closed.code === 1006);

    // Existing clients should still function.
    await createRoom(a, 'room-per-ip-cap', 'create after per-ip cap');

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testMessageRateLimitClosesFlood() {
  await withServer({ maxMessagesPerWindow: 5, messageRateWindowMs: 1000 }, async ({ url }) => {
    const a = await openClient(url);

    // Flood with cheap invalid app messages.
    for (let i = 0; i < 16; i++) {
      try { a.send(JSON.stringify({ type: 'unknown' })); } catch {}
    }

    const closed = await withTimeout(waitForClose(a), 2000, 'rate-limit close');
    assert.ok(closed.code === 1008 || closed.code === 1006);
  });
}

async function testPerIpMessageRateLimitAcrossSockets() {
  await withServer({
    maxMessagesPerWindow: 100,
    maxMessagesPerIpPerWindow: 6,
    messageRateWindowMs: 2000,
  }, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);

    for (let i = 0; i < 4; i++) {
      try { a.send(JSON.stringify({ type: 'unknown' })); } catch {}
    }
    for (let i = 0; i < 4; i++) {
      try { b.send(JSON.stringify({ type: 'unknown' })); } catch {}
    }

    const closed = await withTimeout(Promise.race([
      waitForClose(a).then((value) => ({ id: 'a', value })),
      waitForClose(b).then((value) => ({ id: 'b', value })),
    ]), 2000, 'per-ip rate-limit close');

    assert.ok(closed.value.code === 1008 || closed.value.code === 1006);

    if (a.readyState === WebSocket.OPEN) {
      try { a.close(); } catch {}
      await withTimeout(waitForClose(a), 1000, 'close a');
    }
    if (b.readyState === WebSocket.OPEN) {
      try { b.close(); } catch {}
      await withTimeout(waitForClose(b), 1000, 'close b');
    }
  });
}

async function testTrustProxyPerIpControls() {
  await withServer({ maxConnectionsPerIp: 2, trustProxy: true }, async ({ url }) => {
    const localA = await openClientWithOptions(url, {
      headers: { 'X-Forwarded-For': '203.0.113.10' },
    });
    const localB = await openClientWithOptions(url, {
      headers: { 'X-Forwarded-For': '203.0.113.10' },
    });

    const blocked = new WebSocket(url, { headers: { 'X-Forwarded-For': '203.0.113.10' } });
    const blockedClosed = await withTimeout(waitForClose(blocked), 2000, 'trust-proxy per-ip close');
    assert.ok(blockedClosed.code === 1013 || blockedClosed.code === 1006);

    // Different forwarded IP should be admitted.
    const otherIp = await openClientWithOptions(url, {
      headers: { 'X-Forwarded-For': '203.0.113.11' },
    });

    await createRoom(localA, 'room-trust-proxy', 'create trust-proxy room');

    try { localA.close(); } catch {}
    try { localB.close(); } catch {}
    try { otherIp.close(); } catch {}
    await withTimeout(waitForClose(localA), 1000, 'close localA');
    await withTimeout(waitForClose(localB), 1000, 'close localB');
    await withTimeout(waitForClose(otherIp), 1000, 'close otherIp');
  });
}

async function testForwardedForIgnoredWithoutTrustProxy() {
  await withServer({ maxConnectionsPerIp: 1, trustProxy: false }, async ({ url }) => {
    const a = await openClientWithOptions(url, {
      headers: { 'X-Forwarded-For': '198.51.100.1' },
    });

    const b = new WebSocket(url, { headers: { 'X-Forwarded-For': '198.51.100.2' } });
    const closed = await withTimeout(waitForClose(b), 2000, 'forwarded-for ignored close');
    assert.ok(closed.code === 1013 || closed.code === 1006);

    try { a.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
  });
}

async function testRoomOpsBudgetAndCooldown() {
  await withServer({
    maxRoomOpsPerIpPerWindow: 3,
    roomOpsWindowMs: 5000,
    roomOpsCooldownMs: 200,
  }, async ({ url }) => {
    const a = await openClient(url);

    for (let i = 0; i < 3; i++) {
      a.send(JSON.stringify({ type: 'join-room', roomId: `room-miss-${i}` }));
      const err = await withTimeout(nextJsonMessage(a), 1000, `room-op miss ${i}`);
      assert.strictEqual(err.type, 'error');
      assert.strictEqual(err.message, 'Join unavailable');
    }

    a.send(JSON.stringify({ type: 'join-room', roomId: 'room-miss-throttled' }));
    const throttled = await withTimeout(nextJsonMessage(a), 1000, 'room-op throttled');
    assert.strictEqual(throttled.type, 'error');
    assert.strictEqual(throttled.message, 'Too many room operations; retry later');
    assert.ok(Number.isFinite(throttled.retryAfterMs));
    assert.ok(throttled.retryAfterMs >= 1);

    await sleep(250);

    a.send(JSON.stringify({ type: 'join-room', roomId: 'room-miss-after-cooldown' }));
    const afterCooldown = await withTimeout(nextJsonMessage(a), 1000, 'room-op after cooldown');
    assert.strictEqual(afterCooldown.type, 'error');
    assert.strictEqual(afterCooldown.message, 'Join unavailable');

    try { a.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
  });
}

async function testRoomOpsBudgetUsesTrustProxy() {
  await withServer({
    maxRoomOpsPerIpPerWindow: 1,
    roomOpsWindowMs: 5000,
    roomOpsCooldownMs: 200,
    trustProxy: true,
  }, async ({ url }) => {
    const a = await openClientWithOptions(url, {
      headers: { 'X-Forwarded-For': '203.0.113.44' },
    });
    const b = await openClientWithOptions(url, {
      headers: { 'X-Forwarded-For': '203.0.113.45' },
    });

    a.send(JSON.stringify({ type: 'join-room', roomId: 'room-proxy-a-1' }));
    const aFirst = await withTimeout(nextJsonMessage(a), 1000, 'proxy a first');
    assert.strictEqual(aFirst.type, 'error');
    assert.strictEqual(aFirst.message, 'Join unavailable');

    a.send(JSON.stringify({ type: 'join-room', roomId: 'room-proxy-a-2' }));
    const aSecond = await withTimeout(nextJsonMessage(a), 1000, 'proxy a second');
    assert.strictEqual(aSecond.type, 'error');
    assert.strictEqual(aSecond.message, 'Too many room operations; retry later');

    b.send(JSON.stringify({ type: 'join-room', roomId: 'room-proxy-b-1' }));
    const bFirst = await withTimeout(nextJsonMessage(b), 1000, 'proxy b first');
    assert.strictEqual(bFirst.type, 'error');
    assert.strictEqual(bFirst.message, 'Join unavailable');

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testJoinUnavailableShaping() {
  await withServer({ joinDenyDelayMs: 40 }, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);
    const c = await openClient(url);
    const d = await openClient(url);

    const missStart = Date.now();
    a.send(JSON.stringify({ type: 'join-room', roomId: 'room-shaped-miss' }));
    const miss = await withTimeout(nextJsonMessage(a), 1000, 'join miss shaped');
    const missElapsedMs = Date.now() - missStart;
    assert.strictEqual(miss.type, 'error');
    assert.strictEqual(miss.message, 'Join unavailable');
    assert.ok(missElapsedMs >= 25);

    const created = await createRoom(b, 'room-shaped-full', 'create shaped room');

    c.send(JSON.stringify({ type: 'join-room', roomId: 'room-shaped-full', roomJoinKey: created.roomJoinKey }));
    const joined = await withTimeout(nextJsonMessage(c), 1000, 'join shaped room');
    assert.strictEqual(joined.type, 'room-joined');

    const peerJoined = await withTimeout(nextJsonMessage(b), 1000, 'peer joined shaped room');
    assert.strictEqual(peerJoined.type, 'peer-joined');

    const fullStart = Date.now();
    d.send(JSON.stringify({ type: 'join-room', roomId: 'room-shaped-full', roomJoinKey: created.roomJoinKey }));
    const full = await withTimeout(nextJsonMessage(d), 1000, 'join full shaped');
    const fullElapsedMs = Date.now() - fullStart;
    assert.strictEqual(full.type, 'error');
    assert.strictEqual(full.message, 'Join unavailable');
    assert.ok(fullElapsedMs >= 25);

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    try { c.close(); } catch {}
    try { d.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
    await withTimeout(waitForClose(c), 1000, 'close c');
    await withTimeout(waitForClose(d), 1000, 'close d');
  });
}

async function testRoomJoinKeyAuth() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);
    const c = await openClient(url);

    const created = await createRoom(a, 'room-auth-required', 'create auth room');
    assert.strictEqual(typeof created.roomJoinKey, 'string');

    // Missing key fails closed.
    b.send(JSON.stringify({ type: 'join-room', roomId: 'room-auth-required' }));
    const missing = await withTimeout(nextJsonMessage(b), 1000, 'join missing key');
    assert.strictEqual(missing.type, 'error');
    assert.strictEqual(missing.message, 'Join unavailable');

    // Wrong key also fails closed.
    c.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-auth-required',
      roomJoinKey: makeRoomJoinKey('wrong'),
    }));
    const wrong = await withTimeout(nextJsonMessage(c), 1000, 'join wrong key');
    assert.strictEqual(wrong.type, 'error');
    assert.strictEqual(wrong.message, 'Join unavailable');

    // Correct key succeeds.
    b.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-auth-required',
      roomJoinKey: created.roomJoinKey,
    }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join correct key');
    assert.strictEqual(joined.type, 'room-joined');
    assert.strictEqual(joined.roomJoinKey, created.roomJoinKey);

    const peerJoined = await withTimeout(nextJsonMessage(a), 1000, 'peer joined auth room');
    assert.strictEqual(peerJoined.type, 'peer-joined');

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    try { c.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
    await withTimeout(waitForClose(c), 1000, 'close c');
  });
}

async function testCreateRoomAcceptsCustomJoinKey() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);
    const customKey = makeRoomJoinKey('custom');

    const created = await createRoom(a, 'room-custom-key', 'create custom key', customKey);
    assert.strictEqual(created.roomJoinKey, customKey);

    b.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-custom-key',
      roomJoinKey: customKey,
    }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join custom key');
    assert.strictEqual(joined.type, 'room-joined');
    assert.strictEqual(joined.roomJoinKey, customKey);

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testPeerIdentityAndOwnerContract() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);

    const created = await createRoom(a, 'room-owner-contract', 'create owner contract');
    assert.strictEqual(typeof created.peerId, 'string');
    assert.strictEqual(created.roomOwnerPeerId, created.peerId);
    assert.strictEqual(created.role, 'owner');

    b.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-owner-contract',
      roomJoinKey: created.roomJoinKey,
    }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join owner contract');
    assert.strictEqual(joined.type, 'room-joined');
    assert.strictEqual(typeof joined.peerId, 'string');
    assert.notStrictEqual(joined.peerId, created.peerId);
    assert.strictEqual(joined.roomOwnerPeerId, created.peerId);
    assert.strictEqual(joined.role, 'peer');

    const peerJoined = await withTimeout(nextJsonMessage(a), 1000, 'peer joined owner contract');
    assert.strictEqual(peerJoined.type, 'peer-joined');
    assert.strictEqual(peerJoined.peerId, joined.peerId);
    assert.strictEqual(peerJoined.roomOwnerPeerId, created.peerId);

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testOwnerOnlyRotateRoomJoinKey() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);
    const c = await openClient(url);

    const created = await createRoom(a, 'room-rotate-key', 'create rotate room');
    const oldKey = created.roomJoinKey;

    b.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-rotate-key',
      roomJoinKey: oldKey,
    }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join rotate room');
    assert.strictEqual(joined.type, 'room-joined');
    await withTimeout(nextJsonMessage(a), 1000, 'peer joined rotate room');

    b.send(JSON.stringify({ type: 'rotate-room-join-key' }));
    const nonOwnerErr = await withTimeout(nextJsonMessage(b), 1000, 'non-owner rotate denied');
    assert.strictEqual(nonOwnerErr.type, 'error');
    assert.strictEqual(nonOwnerErr.message, 'Owner privileges required');

    const rotateAckA = withTimeout(nextJsonMessage(a), 1000, 'owner rotate ack a');
    const rotateAckB = withTimeout(nextJsonMessage(b), 1000, 'owner rotate ack b');
    a.send(JSON.stringify({ type: 'rotate-room-join-key' }));
    const [rotA, rotB] = await Promise.all([rotateAckA, rotateAckB]);

    assert.strictEqual(rotA.type, 'room-key-rotated');
    assert.strictEqual(rotB.type, 'room-key-rotated');
    assert.strictEqual(rotA.roomId, 'room-rotate-key');
    assert.strictEqual(rotA.roomJoinKey, rotB.roomJoinKey);
    assert.notStrictEqual(rotA.roomJoinKey, oldKey);
    assert.strictEqual(rotA.roomOwnerPeerId, created.peerId);
    assert.strictEqual(rotA.rotatedByPeerId, created.peerId);

    c.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-rotate-key',
      roomJoinKey: oldKey,
    }));
    const oldKeyDenied = await withTimeout(nextJsonMessage(c), 1000, 'old key denied');
    assert.strictEqual(oldKeyDenied.type, 'error');
    assert.strictEqual(oldKeyDenied.message, 'Join unavailable');

    c.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-rotate-key',
      roomJoinKey: rotA.roomJoinKey,
    }));
    const newKeyDenied = await withTimeout(nextJsonMessage(c), 1000, 'new key denied because full');
    assert.strictEqual(newKeyDenied.type, 'error');
    assert.strictEqual(newKeyDenied.message, 'Join unavailable');

    const peerLeftP = withTimeout(nextJsonMessage(a), 1000, 'peer left after closing b');
    const closeB = withTimeout(waitForClose(b), 1000, 'close b for reopen');
    try { b.close(); } catch {}
    const [, peerLeft] = await Promise.all([closeB, peerLeftP]);
    assert.strictEqual(peerLeft.type, 'peer-left');
    assert.strictEqual(peerLeft.peerId, joined.peerId);

    c.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-rotate-key',
      roomJoinKey: rotA.roomJoinKey,
    }));
    const newKeyAccepted = await withTimeout(nextJsonMessage(c), 1000, 'new key accepted');
    assert.strictEqual(newKeyAccepted.type, 'room-joined');
    assert.strictEqual(newKeyAccepted.roomJoinKey, rotA.roomJoinKey);

    try { a.close(); } catch {}
    try { c.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(c), 1000, 'close c');
  });
}

async function testOwnerTransferAfterOwnerLeaves() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);

    const created = await createRoom(a, 'room-owner-transfer', 'create owner transfer');
    b.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-owner-transfer',
      roomJoinKey: created.roomJoinKey,
    }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join owner transfer');
    assert.strictEqual(joined.type, 'room-joined');
    await withTimeout(nextJsonMessage(a), 1000, 'peer joined owner transfer');

    const leftAckP = withTimeout(nextJsonMessage(a), 1000, 'owner leave ack');
    const bEventsP = withTimeout(nextNJsonMessages(b, 2), 1000, 'owner transfer events');
    a.send(JSON.stringify({ type: 'leave-room' }));
    const leftAck = await leftAckP;
    const bEvents = await bEventsP;
    const peerLeft = bEvents.find((m) => m && m.type === 'peer-left');
    const ownerChanged = bEvents.find((m) => m && m.type === 'room-owner-changed');
    assert.strictEqual(leftAck.type, 'room-left');
    assert.ok(peerLeft);
    assert.strictEqual(peerLeft.peerId, created.peerId);
    assert.ok(ownerChanged);
    assert.strictEqual(ownerChanged.roomOwnerPeerId, joined.peerId);

    b.send(JSON.stringify({ type: 'rotate-room-join-key' }));
    const rotateB = await withTimeout(nextJsonMessage(b), 1000, 'new owner rotate ack');
    assert.strictEqual(rotateB.type, 'room-key-rotated');
    assert.strictEqual(rotateB.rotatedByPeerId, joined.peerId);
    assert.strictEqual(rotateB.roomOwnerPeerId, joined.peerId);

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testOwnerTransferAfterOwnerDisconnects() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);

    const created = await createRoom(a, 'room-owner-disconnect-transfer', 'create owner disconnect transfer');
    b.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-owner-disconnect-transfer',
      roomJoinKey: created.roomJoinKey,
    }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join owner disconnect transfer');
    assert.strictEqual(joined.type, 'room-joined');
    await withTimeout(nextJsonMessage(a), 1000, 'peer joined owner disconnect transfer');

    const transferEventsP = withTimeout(nextNJsonMessages(b, 2), 1000, 'owner disconnect transfer events');
    const closeA = withTimeout(waitForClose(a), 1000, 'close owner socket');
    try { a.close(); } catch {}
    await closeA;

    const transferEvents = await transferEventsP;
    const peerLeft = transferEvents.find((m) => m && m.type === 'peer-left');
    const ownerChanged = transferEvents.find((m) => m && m.type === 'room-owner-changed');
    assert.ok(peerLeft);
    assert.ok(ownerChanged);
    assert.strictEqual(peerLeft.peerId, created.peerId);
    assert.strictEqual(ownerChanged.roomOwnerPeerId, joined.peerId);

    b.send(JSON.stringify({ type: 'rotate-room-join-key' }));
    const rotateB = await withTimeout(nextJsonMessage(b), 1000, 'new owner rotate after disconnect');
    assert.strictEqual(rotateB.type, 'room-key-rotated');
    assert.strictEqual(rotateB.rotatedByPeerId, joined.peerId);
    assert.strictEqual(rotateB.roomOwnerPeerId, joined.peerId);

    try { b.close(); } catch {}
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testOwnerOpsBudgetAndCooldown() {
  await withServer({
    maxOwnerOpsPerIpPerWindow: 1,
    ownerOpsWindowMs: 5000,
    ownerOpsCooldownMs: 200,
  }, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);

    const created = await createRoom(a, 'room-owner-op-budget', 'create owner op budget');
    b.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-owner-op-budget',
      roomJoinKey: created.roomJoinKey,
    }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join owner op budget');
    assert.strictEqual(joined.type, 'room-joined');
    await withTimeout(nextJsonMessage(a), 1000, 'peer joined owner op budget');

    const rot1A = withTimeout(nextJsonMessage(a), 1000, 'owner rotate 1 ack a');
    const rot1B = withTimeout(nextJsonMessage(b), 1000, 'owner rotate 1 ack b');
    a.send(JSON.stringify({ type: 'rotate-room-join-key' }));
    const [rotate1A, rotate1B] = await Promise.all([rot1A, rot1B]);
    assert.strictEqual(rotate1A.type, 'room-key-rotated');
    assert.strictEqual(rotate1B.type, 'room-key-rotated');

    a.send(JSON.stringify({ type: 'rotate-room-join-key' }));
    const throttled = await withTimeout(nextJsonMessage(a), 1000, 'owner rotate throttled');
    assert.strictEqual(throttled.type, 'error');
    assert.strictEqual(throttled.message, 'Too many owner operations; retry later');
    assert.ok(Number.isFinite(throttled.retryAfterMs));
    assert.ok(throttled.retryAfterMs >= 1);

    await sleep(250);

    const rot2A = withTimeout(nextJsonMessage(a), 1000, 'owner rotate 2 ack a');
    const rot2B = withTimeout(nextJsonMessage(b), 1000, 'owner rotate 2 ack b');
    a.send(JSON.stringify({ type: 'rotate-room-join-key' }));
    const [rotate2A, rotate2B] = await Promise.all([rot2A, rot2B]);
    assert.strictEqual(rotate2A.type, 'room-key-rotated');
    assert.strictEqual(rotate2B.type, 'room-key-rotated');

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testOwnerOpsBudgetBlocksNonOwnerAbuseWithTrustProxy() {
  await withServer({
    trustProxy: true,
    maxOwnerOpsPerIpPerWindow: 1,
    ownerOpsWindowMs: 5000,
    ownerOpsCooldownMs: 200,
  }, async ({ url }) => {
    const a = await openClientWithOptions(url, {
      headers: { 'X-Forwarded-For': '203.0.113.41' },
    });
    const b = await openClientWithOptions(url, {
      headers: { 'X-Forwarded-For': '203.0.113.42' },
    });

    const created = await createRoom(a, 'room-owner-abuse-budget', 'create owner abuse budget');
    b.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-owner-abuse-budget',
      roomJoinKey: created.roomJoinKey,
    }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join owner abuse budget');
    assert.strictEqual(joined.type, 'room-joined');
    await withTimeout(nextJsonMessage(a), 1000, 'peer joined owner abuse budget');

    b.send(JSON.stringify({ type: 'rotate-room-join-key' }));
    const nonOwnerDenied = await withTimeout(nextJsonMessage(b), 1000, 'non-owner rotate denied');
    assert.strictEqual(nonOwnerDenied.type, 'error');
    assert.strictEqual(nonOwnerDenied.message, 'Owner privileges required');

    b.send(JSON.stringify({ type: 'close-room' }));
    const nonOwnerThrottled = await withTimeout(nextJsonMessage(b), 1000, 'non-owner owner-op throttled');
    assert.strictEqual(nonOwnerThrottled.type, 'error');
    assert.strictEqual(nonOwnerThrottled.message, 'Too many owner operations; retry later');

    const rotateOwnerA = withTimeout(nextJsonMessage(a), 1000, 'owner rotate allowed a');
    const rotateOwnerB = withTimeout(nextJsonMessage(b), 1000, 'owner rotate allowed b');
    a.send(JSON.stringify({ type: 'rotate-room-join-key' }));
    const [ownerRotA, ownerRotB] = await Promise.all([rotateOwnerA, rotateOwnerB]);
    assert.strictEqual(ownerRotA.type, 'room-key-rotated');
    assert.strictEqual(ownerRotB.type, 'room-key-rotated');

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

async function testOwnerCloseBudgetAndCooldown() {
  await withServer({
    maxOwnerOpsPerIpPerWindow: 1,
    ownerOpsWindowMs: 5000,
    ownerOpsCooldownMs: 200,
  }, async ({ url }) => {
    const a = await openClient(url);

    await createRoom(a, 'room-owner-close-budget-1', 'create owner close budget 1');
    a.send(JSON.stringify({ type: 'close-room' }));
    const closed1 = await withTimeout(nextJsonMessage(a), 1000, 'close room 1');
    assert.strictEqual(closed1.type, 'room-closed');

    await createRoom(a, 'room-owner-close-budget-2', 'create owner close budget 2');
    a.send(JSON.stringify({ type: 'close-room' }));
    const throttled = await withTimeout(nextJsonMessage(a), 1000, 'close room throttled');
    assert.strictEqual(throttled.type, 'error');
    assert.strictEqual(throttled.message, 'Too many owner operations; retry later');

    await sleep(250);

    a.send(JSON.stringify({ type: 'close-room' }));
    const closed2 = await withTimeout(nextJsonMessage(a), 1000, 'close room 2 after cooldown');
    assert.strictEqual(closed2.type, 'room-closed');

    try { a.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
  });
}

async function testOwnerOnlyCloseRoom() {
  await withServer({}, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);
    const c = await openClient(url);

    const created = await createRoom(a, 'room-close-owner', 'create close room');
    b.send(JSON.stringify({
      type: 'join-room',
      roomId: 'room-close-owner',
      roomJoinKey: created.roomJoinKey,
    }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join close room');
    assert.strictEqual(joined.type, 'room-joined');
    await withTimeout(nextJsonMessage(a), 1000, 'peer joined close room');

    b.send(JSON.stringify({ type: 'close-room' }));
    const denied = await withTimeout(nextJsonMessage(b), 1000, 'close denied');
    assert.strictEqual(denied.type, 'error');
    assert.strictEqual(denied.message, 'Owner privileges required');

    const closedA = withTimeout(nextJsonMessage(a), 1000, 'closed a');
    const closedB = withTimeout(nextJsonMessage(b), 1000, 'closed b');
    a.send(JSON.stringify({ type: 'close-room' }));
    const [roomClosedA, roomClosedB] = await Promise.all([closedA, closedB]);
    assert.strictEqual(roomClosedA.type, 'room-closed');
    assert.strictEqual(roomClosedB.type, 'room-closed');
    assert.strictEqual(roomClosedA.closedByPeerId, created.peerId);

    // Room can be recreated after close.
    c.send(JSON.stringify({ type: 'create-room', roomId: 'room-close-owner' }));
    const recreated = await withTimeout(nextJsonMessage(c), 1000, 'recreate after close');
    assert.strictEqual(recreated.type, 'room-created');

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    try { c.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
    await withTimeout(waitForClose(c), 1000, 'close c');
  });
}

async function testMaxRoomsRejectsCreateWhenServerBusy() {
  await withServer({ maxRooms: 1 }, async ({ url }) => {
    const a = await openClient(url);
    const b = await openClient(url);

    const created = await createRoom(a, 'room-cap-a', 'create room a');

    b.send(JSON.stringify({ type: 'create-room', roomId: 'room-cap-b' }));
    const err = await withTimeout(nextJsonMessage(b), 1000, 'server busy');
    assert.strictEqual(err.type, 'error');
    assert.strictEqual(err.message, 'Server busy');

    // Joining existing room should still work under room-cap.
    b.send(JSON.stringify({ type: 'join-room', roomId: 'room-cap-a', roomJoinKey: created.roomJoinKey }));
    const joined = await withTimeout(nextJsonMessage(b), 1000, 'join room a');
    assert.strictEqual(joined.type, 'room-joined');

    const peerJoined = await withTimeout(nextJsonMessage(a), 1000, 'peer joined');
    assert.strictEqual(peerJoined.type, 'peer-joined');

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

/**
 * A WebSocket client that does only what a test tells it to: it completes the HTTP upgrade
 * and then never answers a close frame, a ping, or anything else.
 */
function rawUpgrade(url, headers = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: target.hostname, port: Number(target.port) });
    socket.on('error', () => {});
    socket.once('error', reject);

    let head = '';
    const onData = (chunk) => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      socket.on('data', () => {});
      resolve({ socket, statusLine: head.split('\r\n')[0] });
    };
    socket.on('data', onData);

    socket.once('connect', () => {
      socket.write([
        'GET / HTTP/1.1',
        `Host: ${target.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        '',
        '',
      ].join('\r\n'));
    });
  });
}

function maskedFrame(opcode, payload = '') {
  const data = Buffer.from(payload);
  assert.ok(data.length < 126, 'maskedFrame only builds short frames');
  const mask = crypto.randomBytes(4);
  const frame = Buffer.alloc(6 + data.length);
  frame[0] = 0x80 | opcode;
  frame[1] = 0x80 | data.length;
  mask.copy(frame, 2);
  for (let i = 0; i < data.length; i++) frame[6 + i] = data[i] ^ mask[i % 4];
  return frame;
}

function waitForRawClose(socket) {
  return new Promise((resolve) => {
    if (socket.destroyed) return resolve();
    socket.once('close', () => resolve());
  });
}

async function testRefusedSocketCannotCrashServer() {
  // A refused connection is still a WebSocket until it closes. One frame with a reserved
  // opcode used to raise an unhandled 'error' event on it and stop the whole process.
  const cases = [
    { label: 'origin', opts: { enforceSameOrigin: true }, occupy: 0, headers: { Origin: 'http://evil.example' } },
    { label: 'address-cap', opts: { maxConnectionsPerIp: 1 }, occupy: 1, headers: {} },
    { label: 'global-cap', opts: { maxConnections: 1 }, occupy: 1, headers: {} },
  ];

  for (const c of cases) {
    await withServer(c.opts, async ({ url }) => {
      const sameOrigin = { headers: { Origin: `http://${new URL(url).host}` } };
      const held = [];
      for (let i = 0; i < c.occupy; i++) held.push(await openClientWithOptions(url, sameOrigin));

      let uncaught = null;
      const onUncaught = (err) => { uncaught = err; };
      process.on('uncaughtException', onUncaught);
      try {
        const { socket, statusLine } = await withTimeout(rawUpgrade(url, c.headers), 2000, `${c.label}: upgrade`);
        assert.ok(statusLine.includes(' 101 '), `${c.label}: expected an upgrade, got "${statusLine}"`);

        socket.write(maskedFrame(0x3, 'x'));
        await sleep(150);
        assert.strictEqual(uncaught, null, `${c.label}: a refused socket raised "${uncaught && uncaught.message}"`);

        // The server drops the connection itself; this client never answered the close frame.
        await withTimeout(waitForRawClose(socket), 2500, `${c.label}: refused socket was not dropped`);
      } finally {
        process.off('uncaughtException', onUncaught);
      }

      for (const ws of held) {
        try { ws.close(); } catch {}
        await withTimeout(waitForClose(ws), 1000, `${c.label}: close held`);
      }

      const ok = await openClientWithOptions(url, sameOrigin);
      await createRoom(ok, `room-after-refusal-${c.label}`, `${c.label}: create after refusal`);
      try { ok.close(); } catch {}
      await withTimeout(waitForClose(ok), 1000, `${c.label}: close ok`);
    });
  }
}

async function testRefusedSocketsDoNotUseUpCapacity() {
  await withServer({ maxConnections: 4, maxConnectionsPerIp: 2, trustProxy: true }, async ({ server, url }) => {
    const fromA = { 'X-Forwarded-For': '203.0.113.1' };
    const fromB = { 'X-Forwarded-For': '203.0.113.2' };
    const a1 = await openClientWithOptions(url, { headers: fromA });
    const a2 = await openClientWithOptions(url, { headers: fromA });

    // Address A keeps knocking. Every attempt is refused and never answers the close frame.
    const refused = [];
    for (let i = 0; i < 8; i++) {
      const { socket } = await withTimeout(rawUpgrade(url, fromA), 2000, 'refused upgrade');
      refused.push(socket);
    }

    // Another address still gets in: refused sockets are not counted as connections.
    const b = await openClientWithOptions(url, { headers: fromB });
    await createRoom(b, 'room-capacity', 'create while refused sockets linger');

    // And the server drops them rather than waiting for the client to do it.
    await withTimeout(Promise.all(refused.map(waitForRawClose)), 2500, 'refused sockets were not dropped');
    await sleep(50);
    assert.strictEqual(server.wss.clients.size, 3);

    for (const ws of [a1, a2, b]) {
      try { ws.close(); } catch {}
      await withTimeout(waitForClose(ws), 1000, 'close capacity client');
    }
  });
}

async function testKickedSocketIsDroppedAndFreesItsSeat() {
  await withServer({ maxMessagesPerWindow: 5, messageRateWindowMs: 5000 }, async ({ url }) => {
    const roomJoinKey = makeRoomJoinKey('kick');
    const host = await openClient(url);
    await createRoom(host, 'room-kick', 'kick create', roomJoinKey);

    const join = JSON.stringify({ type: 'join-room', roomId: 'room-kick', roomJoinKey });
    const { socket } = await withTimeout(rawUpgrade(url), 2000, 'kick upgrade');

    const peerJoinedP = nextJsonMessage(host);
    socket.write(maskedFrame(0x1, join));
    const peerJoined = await withTimeout(peerJoinedP, 1000, 'kick peer-joined');
    assert.strictEqual(peerJoined.type, 'peer-joined');

    // Flood past the per-socket budget, and never answer the close frame that follows.
    const peerLeftP = nextJsonMessage(host);
    for (let i = 0; i < 12; i++) socket.write(maskedFrame(0x1, '{"type":"x"}'));
    const peerLeft = await withTimeout(peerLeftP, 1000, 'kick peer-left');
    assert.strictEqual(peerLeft.type, 'peer-left');
    await withTimeout(waitForRawClose(socket), 2500, 'kicked socket was not dropped');

    // The seat is free again.
    const next = await openClient(url);
    next.send(join);
    const joined = await withTimeout(nextJsonMessage(next), 1000, 'join after kick');
    assert.strictEqual(joined.type, 'room-joined');

    for (const ws of [host, next]) {
      try { ws.close(); } catch {}
      await withTimeout(waitForClose(ws), 1000, 'close kick client');
    }
  });
}

async function testAddressBudgetSparesLightSockets() {
  await withServer({
    maxMessagesPerWindow: 1000,
    maxMessagesPerIpPerWindow: 40,
    messageRateWindowMs: 5000,
  }, async ({ url }) => {
    const light = await openClient(url);
    const heavyA = await openClient(url);
    const heavyB = await openClient(url);

    // Two sockets use up almost the whole budget of the address they share with `light`...
    for (let i = 0; i < 19; i++) {
      heavyA.send('{"type":"x"}');
      heavyB.send('{"type":"x"}');
    }
    await sleep(100);

    // ...and one of them goes over it.
    const heavyClosedP = waitForClose(heavyA);
    for (let i = 0; i < 6; i++) {
      try { heavyA.send('{"type":"x"}'); } catch {}
    }
    const heavyClosed = await withTimeout(heavyClosedP, 2000, 'heavy socket was not closed');
    assert.ok(heavyClosed.code === 1008 || heavyClosed.code === 1006);

    // The address is over budget now. A socket that sent next to nothing is not punished.
    await createRoom(light, 'room-fair-share', 'light socket create over budget');
    assert.strictEqual(light.readyState, WebSocket.OPEN);

    for (const ws of [light, heavyB]) {
      try { ws.close(); } catch {}
      await withTimeout(waitForClose(ws), 1000, 'close fair-share client');
    }
  });
}

async function testTrustProxyIgnoresForgedAddresses() {
  await withServer({ maxConnectionsPerIp: 1, trustProxy: true }, async ({ url }) => {
    // The proxy appends the address it saw. Whatever the client wrote in front of it is noise.
    const first = await openClientWithOptions(url, {
      headers: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.10' },
    });

    const forged = new WebSocket(url, { headers: { 'X-Forwarded-For': '198.51.100.2, 203.0.113.10' } });
    forged.on('error', () => {});
    const forgedClosed = await withTimeout(waitForClose(forged), 2000, 'forged address close');
    assert.ok(forgedClosed.code === 1013 || forgedClosed.code === 1006);

    const other = await openClientWithOptions(url, {
      headers: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.11' },
    });

    for (const ws of [first, other]) {
      try { ws.close(); } catch {}
      await withTimeout(waitForClose(ws), 1000, 'close forged-address client');
    }
  });

  const req = (forwardedFor, remoteAddress = '10.0.0.5') => ({
    headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor },
    socket: { remoteAddress },
  });

  assert.strictEqual(getClientIp(req('203.0.113.10'), 0), '10.0.0.5');
  assert.strictEqual(getClientIp(req('198.51.100.9, 203.0.113.10'), 1), '203.0.113.10');
  assert.strictEqual(getClientIp(req('198.51.100.9, 203.0.113.10'), true), '203.0.113.10');
  assert.strictEqual(getClientIp(req('6.6.6.6, 203.0.113.10, 172.16.0.1'), 2), '203.0.113.10');
  assert.strictEqual(getClientIp(req('203.0.113.10'), 2), '203.0.113.10');
  assert.strictEqual(getClientIp(req('203.0.113.10:4711'), 1), '203.0.113.10');
  assert.strictEqual(getClientIp(req('not-an-address'), 1), '10.0.0.5');
  assert.strictEqual(getClientIp(req(''), 1), '10.0.0.5');
  assert.strictEqual(getClientIp(req(undefined), 1), '10.0.0.5');
  assert.strictEqual(getClientIp(req(undefined, '::ffff:127.0.0.1'), 0), '127.0.0.1');
  assert.strictEqual(getClientIp({ headers: {}, socket: {} }, 0), 'unknown');

  // IPv6 clients are counted per /64, so picking another address in the same network
  // does not give a fresh budget.
  assert.strictEqual(getClientIp(req('[2001:db8:1:2:aaaa:bbbb:cccc:dddd]:443'), 1), '2001:db8:1:2::/64');
  assert.strictEqual(getClientIp(req('2001:DB8:1:2::1'), 1), '2001:db8:1:2::/64');
  assert.strictEqual(getClientIp(req('2001:db8:1:3::1'), 1), '2001:db8:1:3::/64');
  assert.strictEqual(getClientIp(req('2001:0db8:0000:0042:0000:8a2e:0370:7334'), 1), '2001:db8:0:42::/64');
  assert.strictEqual(getClientIp(req('::ffff:203.0.113.7'), 1), '203.0.113.7');
  assert.strictEqual(getClientIp(req(undefined, 'fe80::1%eth0'), 0), 'fe80:0:0:0::/64');

  // Behind Cloudflare, as on Render, the proxy's entry is a Cloudflare edge that many visitors
  // share, and nearby devices would be grouped by it: Cloudflare's header names the visitor.
  const viaCloudflare = (forwardedFor, visitor) => ({
    headers: { 'x-forwarded-for': forwardedFor, 'cf-connecting-ip': visitor },
    socket: { remoteAddress: '10.21.157.68' },
  });
  assert.strictEqual(getClientIp(viaCloudflare('198.51.100.9, 104.22.17.40', '198.51.100.9'), 1), '198.51.100.9');
  assert.strictEqual(getClientIp(viaCloudflare('6.6.6.6, 198.51.100.9, 172.70.1.2', '198.51.100.9'), 1), '198.51.100.9');
  assert.strictEqual(getClientIp(viaCloudflare('198.51.100.9, 2606:4700:10::6814:1128', '2001:db8:7:8::1'), 1), '2001:db8:7:8::/64');
  // The header counts only when a trusted proxy saw the request come from Cloudflare.
  assert.strictEqual(getClientIp(viaCloudflare('198.51.100.9, 203.0.113.10', '6.6.6.6'), 1), '203.0.113.10');
  assert.strictEqual(getClientIp(viaCloudflare('104.22.17.40', '6.6.6.6'), 0), '10.21.157.68');
  // Without a usable header the edge is kept, as before.
  assert.strictEqual(getClientIp(viaCloudflare('198.51.100.9, 104.22.17.40', 'nonsense'), 1), '104.22.17.40');
  assert.strictEqual(getClientIp(req('198.51.100.9, 104.22.17.40'), 1), '104.22.17.40');

  assert.strictEqual(parseTrustedProxyHops('2'), 2);
  assert.strictEqual(parseTrustedProxyHops('on'), 1);
  assert.strictEqual(parseTrustedProxyHops('0'), 0);
  assert.strictEqual(parseTrustedProxyHops('maybe'), 0);
  assert.strictEqual(parseTrustedProxyHops(''), 0);
  assert.strictEqual(parseTrustedProxyHops(undefined), 0);
}

async function testRoomOpsCooldownSurvivesReconnect() {
  await withServer({
    maxRoomOpsPerIpPerWindow: 2,
    roomOpsWindowMs: 5000,
    roomOpsCooldownMs: 400,
  }, async ({ url }) => {
    const miss = (label) => JSON.stringify({ type: 'join-room', roomId: `room-cooldown-${label}` });

    const a = await openClient(url);
    for (let i = 0; i < 2; i++) {
      a.send(miss(`a-${i}`));
      const err = await withTimeout(nextJsonMessage(a), 1000, `cooldown miss ${i}`);
      assert.strictEqual(err.message, 'Join unavailable');
    }
    a.send(miss('a-throttled'));
    const throttled = await withTimeout(nextJsonMessage(a), 1000, 'cooldown throttled');
    assert.strictEqual(throttled.message, 'Too many room operations; retry later');

    try { a.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');

    // Dropping every socket and coming back does not buy a fresh budget.
    const b = await openClient(url);
    b.send(miss('b-still-throttled'));
    const still = await withTimeout(nextJsonMessage(b), 1000, 'cooldown after reconnect');
    assert.strictEqual(still.message, 'Too many room operations; retry later');
    assert.ok(still.retryAfterMs >= 1);

    await sleep(450);
    b.send(miss('b-after-cooldown'));
    const after = await withTimeout(nextJsonMessage(b), 1000, 'cooldown expired');
    assert.strictEqual(after.message, 'Join unavailable');

    try { b.close(); } catch {}
    await withTimeout(waitForClose(b), 1000, 'close b');
  });
}

// Stage 32: every message a socket gets, taken by type in the order it came. `raw` keeps
// the text of all of them.
function inbox(ws) {
  const queue = [];
  const waiters = [];
  const raw = [];
  ws.on('message', (data) => {
    raw.push(String(data));
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    const i = waiters.findIndex((w) => w.types.includes(msg.type));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else queue.push(msg);
  });
  // The first message of any of these types; a wait that times out stops waiting, so it
  // cannot take a message meant for a later one.
  function takeAny(types, ms = 2000) {
    const i = queue.findIndex((m) => types.includes(m.type));
    if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
    const waiter = { types, resolve: null };
    const arrived = new Promise((resolve) => {
      waiter.resolve = resolve;
      waiters.push(waiter);
    });
    return withTimeout(arrived, ms, `waiting for ${types.join(' or ')}`).finally(() => {
      const k = waiters.indexOf(waiter);
      if (k >= 0) waiters.splice(k, 1);
    });
  }
  return {
    raw,
    take: (type, ms = 2000) => takeAny([type], ms),
    takeAny,
  };
}

// The first list of nearby devices that satisfies `ok`.
async function peersUntil(box, ok) {
  for (;;) {
    const { peers } = await box.take('nearby-peers');
    if (ok(peers)) return peers;
  }
}

async function nearbyDevice(url, address, device) {
  const ws = await openClientWithOptions(url, { headers: { 'X-Forwarded-For': address } });
  const box = inbox(ws);
  ws.send(JSON.stringify({ type: 'nearby-join', device }));
  const you = await box.take('nearby-you');
  return { ws, box, id: you.id, name: you.name, send: (msg) => ws.send(JSON.stringify(msg)) };
}

async function testNearbyFindsDevicesOnTheSameNetwork() {
  await withServer({ trustProxy: true }, async ({ url }) => {
    const a = await nearbyDevice(url, '203.0.113.20', 'phone');
    const b = await nearbyDevice(url, '203.0.113.20', 'computer');
    const c = await nearbyDevice(url, '198.51.100.7', 'toaster');
    try {
      assert.notStrictEqual(a.name, b.name, 'two names on one network');
      assert.ok(/^[A-Z][a-z]+ [A-Z][a-z]+$/.test(a.name), `a name like "Teal Otter": ${a.name}`);
      assert.deepStrictEqual(await peersUntil(a.box, (p) => p.length === 1), [{ id: b.id, name: b.name, device: 'computer' }]);
      assert.deepStrictEqual(await peersUntil(b.box, (p) => p.length === 1), [{ id: a.id, name: a.name, device: 'phone' }]);
      // Another network sees nobody; an unknown kind of device is called a computer.
      assert.deepStrictEqual(await peersUntil(c.box, () => true), []);
      const d = await nearbyDevice(url, '198.51.100.7', 'tablet');
      assert.deepStrictEqual(await peersUntil(d.box, (p) => p.length === 1), [{ id: c.id, name: c.name, device: 'computer' }]);
      d.ws.close();
      // Whoever leaves is gone from the others' lists.
      b.ws.close();
      assert.deepStrictEqual(await peersUntil(a.box, (p) => p.length === 0), []);
      // Nobody is ever sent an address.
      for (const box of [a.box, b.box, c.box, d.box]) {
        assert.ok(!box.raw.some((text) => text.includes('203.0.113') || text.includes('198.51.100')), 'an address was sent');
      }
    } finally {
      for (const x of [a, b, c]) { try { x.ws.close(); } catch {} }
    }
  });
}

async function testNearbyRequestAndRoomHandover() {
  await withServer({ trustProxy: true }, async ({ url }) => {
    const a = await nearbyDevice(url, '203.0.113.30', 'phone');
    const b = await nearbyDevice(url, '203.0.113.30', 'computer');
    const c = await nearbyDevice(url, '198.51.100.8', 'phone');
    const roomJoinKey = makeRoomJoinKey('nearby');
    try {
      // Nobody on another network can be asked.
      c.send({ type: 'nearby-request', to: a.id });
      assert.strictEqual((await c.box.take('error')).message, 'Not nearby');

      a.send({ type: 'nearby-request', to: b.id });
      assert.deepStrictEqual(await b.box.take('nearby-request'), { type: 'nearby-request', from: a.id, name: a.name, device: 'phone' });
      // One question at a time, and no room before an answer.
      a.send({ type: 'nearby-request', to: b.id });
      assert.strictEqual((await a.box.take('error')).message, 'Already asking');
      a.send({ type: 'nearby-room', to: b.id, roomId: 'nearby-room-1', roomJoinKey });
      assert.strictEqual((await a.box.take('error')).message, 'No such request');
      // Only the one asked can answer.
      c.send({ type: 'nearby-answer', to: a.id, accept: true });
      assert.strictEqual((await c.box.take('error')).message, 'No such request');

      b.send({ type: 'nearby-answer', to: a.id, accept: true });
      assert.deepStrictEqual(await a.box.take('nearby-answer'), { type: 'nearby-answer', from: b.id, accept: true });
      a.send({ type: 'nearby-room', to: b.id, roomId: 'nearby-room-1', roomJoinKey });
      assert.deepStrictEqual(await b.box.take('nearby-room'), { type: 'nearby-room', from: a.id, roomId: 'nearby-room-1', roomJoinKey });
      // Handed over once.
      a.send({ type: 'nearby-room', to: b.id, roomId: 'nearby-room-1', roomJoinKey });
      assert.strictEqual((await a.box.take('error')).message, 'No such request');
    } finally {
      for (const x of [a, b, c]) { try { x.ws.close(); } catch {} }
    }
  });
}

async function testNearbyDeclineBusyLapseAndLimits() {
  await withServer({ trustProxy: true, nearbyRequestTtlMs: 300 }, async ({ url }) => {
    const a = await nearbyDevice(url, '203.0.113.40', 'phone');
    const b = await nearbyDevice(url, '203.0.113.40', 'computer');
    const d = await nearbyDevice(url, '203.0.113.40', 'tablet');
    try {
      // Declined: the asker hears no, and may ask again.
      a.send({ type: 'nearby-request', to: b.id });
      await b.box.take('nearby-request');
      b.send({ type: 'nearby-answer', to: a.id, accept: false });
      assert.deepStrictEqual(await a.box.take('nearby-answer'), { type: 'nearby-answer', from: b.id, accept: false });

      // Busy: while B is being asked, anyone else asking B hears no at once.
      a.send({ type: 'nearby-request', to: b.id });
      await b.box.take('nearby-request');
      d.send({ type: 'nearby-request', to: b.id });
      assert.deepStrictEqual(await d.box.take('nearby-answer'), { type: 'nearby-answer', from: b.id, accept: false });

      // Unanswered, the request lapses on both sides.
      assert.strictEqual((await a.box.take('nearby-cancel', 2000)).from, b.id);
      assert.strictEqual((await b.box.take('nearby-cancel', 2000)).from, a.id);

      // Withdrawn by the asker: the one asked is told.
      a.send({ type: 'nearby-request', to: b.id });
      await b.box.take('nearby-request');
      a.send({ type: 'nearby-cancel', to: b.id });
      assert.strictEqual((await b.box.take('nearby-cancel')).from, a.id);

      // Six questions a minute, then no more (A has asked three times above).
      for (let i = 0; i < 3; i++) {
        a.send({ type: 'nearby-request', to: d.id });
        await d.box.take('nearby-request');
        a.send({ type: 'nearby-cancel', to: d.id });
        await d.box.take('nearby-cancel');
      }
      a.send({ type: 'nearby-request', to: d.id });
      assert.strictEqual((await a.box.take('error')).message, 'Too many requests');

      // The one asked leaves while being asked: the asker is told.
      d.send({ type: 'nearby-request', to: b.id });
      await b.box.take('nearby-request');
      b.ws.close();
      assert.strictEqual((await d.box.take('nearby-cancel')).from, b.id);
    } finally {
      for (const x of [a, b, d]) { try { x.ws.close(); } catch {} }
    }
  });
}

// Stage 46: through Tor a device's address is an exit's, shared with strangers far away. Such a
// device is told nearby is off and shown to nobody. Cloudflare's mark for Tor (country T1)
// counts on the same terms as its visitor address: only from Cloudflare.
async function testNearbyIsOffThroughTor() {
  await withServer({ trustProxy: true }, async ({ url }) => {
    const exit = '185.220.101.4';
    const fromCloudflare = { 'X-Forwarded-For': `${exit}, 104.22.17.40`, 'CF-Connecting-IP': exit };
    const join = async (headers) => {
      const ws = await openClientWithOptions(url, { headers });
      const box = inbox(ws);
      ws.send(JSON.stringify({ type: 'nearby-join', device: 'phone' }));
      return { ws, box };
    };
    const tor = await join({ ...fromCloudflare, 'CF-IPCountry': 'T1' });
    const unmarked = await join({ ...fromCloudflare, 'CF-IPCountry': 'DE' });
    const claimed = await join({ 'X-Forwarded-For': '198.51.100.70', 'CF-IPCountry': 'T1' });
    try {
      assert.deepStrictEqual(await tor.box.take('nearby-off'), { type: 'nearby-off', reason: 'tor' });
      // A device without the mark is grouped as before, and never with one through Tor.
      await unmarked.box.take('nearby-you');
      assert.deepStrictEqual(await peersUntil(unmarked.box, () => true), []);
      // The mark from anyone but Cloudflare is only what the sender wrote.
      await claimed.box.take('nearby-you');
      // Asked again, the device through Tor is refused again, and sent nothing else.
      tor.ws.send(JSON.stringify({ type: 'nearby-join', device: 'phone' }));
      await tor.box.take('nearby-off');
      assert.ok(!tor.box.raw.some((text) => /nearby-(you|peers)/.test(text)), 'a device through Tor was grouped');
    } finally {
      for (const x of [tor, unmarked, claimed]) { try { x.ws.close(); } catch {} }
    }
  });
}

// Stage 33: join codes. The server hands out and checks only the room number.
async function askRoomCode(ws, label) {
  ws.send(JSON.stringify({ type: 'room-code' }));
  return withTimeout(nextJsonMessage(ws), 1000, label);
}

async function tryJoinCode(ws, nameplate, label) {
  ws.send(JSON.stringify({ type: 'join-code', nameplate }));
  return withTimeout(nextJsonMessage(ws), 1000, label);
}

async function closeAll(sockets) {
  for (const ws of sockets) { try { ws.close(); } catch {} }
  await Promise.all(sockets.map((ws) => withTimeout(waitForClose(ws), 1000, 'close')));
}

async function testJoinCodeWorksOnce() {
  await withServer({ joinDenyDelayMs: 0 }, async ({ url }) => {
    const [a, b, c] = await Promise.all([openClient(url), openClient(url), openClient(url)]);
    const created = await createRoom(a, 'room-code-once', 'create');

    const code = await askRoomCode(a, 'room code');
    assert.strictEqual(code.type, 'room-code');
    assert.strictEqual(code.roomId, 'room-code-once');
    assert.match(code.nameplate, /^[0-9]{3}$/);

    const joined = await tryJoinCode(b, code.nameplate, 'joined by code');
    assert.strictEqual(joined.type, 'room-joined');
    assert.strictEqual(joined.roomId, 'room-code-once');
    assert.strictEqual(joined.roomJoinKey, created.roomJoinKey);
    assert.strictEqual(joined.peerCount, 2);
    assert.strictEqual(joined.role, 'peer');
    const notice = await withTimeout(nextJsonMessage(a), 1000, 'peer joined by code');
    assert.strictEqual(notice.type, 'peer-joined');
    assert.strictEqual(notice.peerId, joined.peerId);
    assert.strictEqual(notice.code, true);

    // Used once, the number is gone; a full room gets no new one, and only its owner asks.
    assert.strictEqual((await tryJoinCode(c, code.nameplate, 'code used twice')).message, 'Join unavailable');
    assert.strictEqual((await askRoomCode(a, 'code for a full room')).message, 'Room not waiting');
    assert.strictEqual((await askRoomCode(b, 'code from the guest')).message, 'Owner privileges required');

    await closeAll([a, b, c]);
  });
}

async function testJoinCodeEndsWithItsRoom() {
  await withServer({ joinDenyDelayMs: 0 }, async ({ url }) => {
    const [a, b, c, d] = await Promise.all([openClient(url), openClient(url), openClient(url), openClient(url)]);

    // A new number replaces the old one.
    await createRoom(a, 'room-code-new', 'create a');
    const first = await askRoomCode(a, 'first code');
    let second = await askRoomCode(a, 'second code');
    while (second.nameplate === first.nameplate) second = await askRoomCode(a, 'another code');
    assert.strictEqual((await tryJoinCode(c, first.nameplate, 'replaced code')).message, 'Join unavailable');

    // A device entering by invite uses the number up, and the owner hears of no code.
    const created = await createRoom(b, 'room-code-invite', 'create b');
    const code = await askRoomCode(b, 'code b');
    d.send(JSON.stringify({ type: 'join-room', roomId: 'room-code-invite', roomJoinKey: created.roomJoinKey }));
    assert.strictEqual((await withTimeout(nextJsonMessage(d), 1000, 'joined by invite')).type, 'room-joined');
    const notice = await withTimeout(nextJsonMessage(b), 1000, 'peer joined by invite');
    assert.strictEqual(notice.type, 'peer-joined');
    assert.strictEqual(notice.code, undefined);
    // Still used up once the room is waiting again.
    const peerLeft = withTimeout(nextJsonMessage(b), 1000, 'peer left');
    d.send(JSON.stringify({ type: 'leave-room' }));
    assert.strictEqual((await withTimeout(nextJsonMessage(d), 1000, 'left')).type, 'room-left');
    assert.strictEqual((await peerLeft).type, 'peer-left');
    assert.strictEqual((await tryJoinCode(c, code.nameplate, 'code after invite')).message, 'Join unavailable');

    // A room that ends takes its number with it.
    a.close();
    await withTimeout(waitForClose(a), 1000, 'close a');
    await sleep(50);
    assert.strictEqual((await tryJoinCode(c, second.nameplate, 'code of a gone room')).message, 'Join unavailable');

    for (const bad of ['12', '123456789', '12a', ' 123', 123, null]) {
      assert.strictEqual((await tryJoinCode(c, bad, `bad code ${bad}`)).message, 'Invalid code');
    }
    assert.strictEqual((await askRoomCode(c, 'code outside a room')).message, 'Not in a room');

    await closeAll([b, c, d]);
  });
}

async function testJoinCodeCostsMore() {
  await withServer({ maxRoomOpsPerIpPerWindow: 25, roomOpsCooldownMs: 60_000, joinDenyDelayMs: 0 }, async ({ url }) => {
    const a = await openClient(url);
    assert.strictEqual((await tryJoinCode(a, '000', 'first try')).message, 'Join unavailable');
    assert.strictEqual((await tryJoinCode(a, '001', 'second try')).message, 'Join unavailable');
    const third = await tryJoinCode(a, '002', 'third try');
    assert.strictEqual(third.message, 'Too many room operations; retry later');
    assert.ok(third.retryAfterMs > 0);
    await closeAll([a]);
  });
}

function testNameplatesGrowWhenCrowded() {
  const store = createRoomStore({ waitingTtlMs: 0 });
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    store.createRoom(`r${i}`);
    const nameplate = store.assignNameplate(`r${i}`);
    assert.match(nameplate, /^[0-9]{3}$/);
    assert.ok(!seen.has(nameplate));
    seen.add(nameplate);
  }
  store.createRoom('r500');
  assert.match(store.assignNameplate('r500'), /^[0-9]{4}$/);
  assert.strictEqual(store.assignNameplate('no-such-room'), null);

  const n0 = store.getRoom('r0').nameplate;
  assert.strictEqual(store.claimNameplate(n0).id, 'r0');
  assert.strictEqual(store.claimNameplate(n0), null);
  assert.strictEqual(store.getRoom('r0').nameplate, null);
  const n1 = store.getRoom('r1').nameplate;
  store.destroyRoom('r1');
  assert.strictEqual(store.claimNameplate(n1), null);
  store.destroyAll();
}

// Stage 34: a room its owner opens takes more guests. Each guest deals with the owner only.
const HOST_KEY = 'host-key-0123456789abcdef';

async function enter(url, msg, label) {
  const ws = await openClient(url);
  const box = inbox(ws);
  ws.send(JSON.stringify(msg));
  const reply = await box.takeAny(['room-joined', 'room-created', 'error'], 1000);
  return { ws, box, reply, label, send: (m) => ws.send(JSON.stringify(m)) };
}

async function nothingArrives(box, type, ms = 150) {
  await assert.rejects(box.take(type, ms), /waiting for/);
}

async function testOwnerAddsSeats() {
  await withServer({ joinDenyDelayMs: 0, maxSeatsPerRoom: 4 }, async ({ url }) => {
    const a = await enter(url, { type: 'create-room', roomId: 'seat-room', hostKey: HOST_KEY }, 'host');
    assert.strictEqual(a.reply.type, 'room-created');
    const key = a.reply.roomJoinKey;
    const join = () => ({ type: 'join-room', roomId: 'seat-room', roomJoinKey: key });
    const seats = async (n) => {
      a.send({ type: 'room-seats', seats: n });
      return (await a.box.take('room-seats')).seats;
    };

    const b = await enter(url, join(), 'b');
    assert.strictEqual(b.reply.type, 'room-joined');
    assert.strictEqual((await a.box.take('peer-joined')).peerId, b.reply.peerId);
    // Two devices, as always, until the owner adds a seat.
    assert.strictEqual((await enter(url, join(), 'c refused')).reply.message, 'Join unavailable');
    b.send({ type: 'room-seats', seats: 3 });
    assert.strictEqual((await b.box.take('error')).message, 'Owner privileges required');
    a.send({ type: 'room-seats', seats: 'many' });
    assert.strictEqual((await a.box.take('error')).message, 'Invalid seats');
    assert.strictEqual(await seats(1), 2);
    assert.strictEqual(await seats(99), 4);

    // A code works next to the invite, and an entry by invite leaves it for the next device.
    a.send({ type: 'room-code' });
    const code = await a.box.take('room-code');
    const c = await enter(url, join(), 'c');
    assert.strictEqual(c.reply.type, 'room-joined');
    const d = await enter(url, { type: 'join-code', nameplate: code.nameplate }, 'd by code');
    assert.strictEqual(d.reply.type, 'room-joined');
    assert.strictEqual((await a.box.take('peer-joined')).peerId, c.reply.peerId);
    const byCode = await a.box.take('peer-joined');
    assert.strictEqual(byCode.peerId, d.reply.peerId);
    assert.strictEqual(byCode.code, true);
    // Full at four: nobody else, and no new code.
    assert.strictEqual((await enter(url, join(), 'e refused')).reply.message, 'Join unavailable');
    a.send({ type: 'room-code' });
    assert.strictEqual((await a.box.take('error')).message, 'Room not waiting');
    // Seats cannot go below the devices in the room.
    assert.strictEqual(await seats(2), 4);
    // Guests hear nothing of each other.
    await nothingArrives(b.box, 'peer-joined');

    // The owner reaches one guest by name; a guest reaches the owner only.
    a.send({ type: 'signal', to: c.reply.peerId, payload: { n: 1 } });
    const toC = await c.box.take('signal');
    assert.strictEqual(toC.from, a.reply.peerId);
    assert.deepStrictEqual(toC.payload, { n: 1 });
    c.send({ type: 'signal', payload: { n: 2 } });
    const fromC = await a.box.take('signal');
    assert.strictEqual(fromC.from, c.reply.peerId);
    assert.deepStrictEqual(fromC.payload, { n: 2 });
    c.send({ type: 'signal', to: b.reply.peerId, payload: { n: 3 } });
    c.send({ type: 'signal', to: a.reply.peerId, payload: { n: 4 } });
    assert.deepStrictEqual((await a.box.take('signal')).payload, { n: 4 });
    await nothingArrives(b.box, 'signal');
    await nothingArrives(d.box, 'signal');
    c.send({ type: 'signal', to: 7, payload: {} });
    assert.strictEqual((await c.box.take('error')).message, 'Invalid signal target');

    // A guest leaving is news to the owner only, and its seat waits for it.
    d.ws.close();
    assert.strictEqual((await a.box.take('peer-left')).peerId, d.reply.peerId);
    await nothingArrives(b.box, 'peer-left');
    a.send({ type: 'room-code' });
    const spare = await a.box.take('room-code');
    // The seat of one gone for good goes too, and the code with it once the room is full.
    a.send({ type: 'remove-peer', peerId: d.reply.peerId });
    assert.strictEqual((await a.box.take('room-seats')).seats, 3);

    // The owner sends a guest out: it is told, the owner hears it left, and its seat is gone.
    a.send({ type: 'remove-peer', peerId: a.reply.peerId });
    assert.strictEqual((await a.box.take('error')).message, 'Invalid peer');
    b.send({ type: 'remove-peer', peerId: c.reply.peerId });
    assert.strictEqual((await b.box.take('error')).message, 'Owner privileges required');
    a.send({ type: 'remove-peer', peerId: c.reply.peerId });
    assert.deepStrictEqual(await c.box.take('room-removed'), { type: 'room-removed', roomId: 'seat-room' });
    assert.strictEqual((await a.box.take('peer-left')).peerId, c.reply.peerId);
    assert.strictEqual((await a.box.take('room-seats')).seats, 2);
    c.send({ type: 'signal', payload: { n: 5 } });
    assert.strictEqual((await c.box.take('error')).message, 'Not in a room');
    assert.strictEqual((await enter(url, join(), 'removed comes back')).reply.message, 'Join unavailable');

    // A seat free again does not bring back the code that went with the removal.
    assert.strictEqual(await seats(3), 3);
    assert.strictEqual((await enter(url, { type: 'join-code', nameplate: spare.nameplate }, 'code of a removed seat')).reply.message, 'Join unavailable');
    // That seat taken back: its code stops working, even once a seat comes free.
    a.send({ type: 'room-code' });
    const again = await a.box.take('room-code');
    assert.strictEqual(await seats(2), 2);
    assert.strictEqual((await enter(url, join(), 'withdrawn invite')).reply.message, 'Join unavailable');
    b.ws.close();
    assert.strictEqual((await a.box.take('peer-left')).peerId, b.reply.peerId);
    assert.strictEqual((await enter(url, { type: 'join-code', nameplate: again.nameplate }, 'withdrawn code')).reply.message, 'Join unavailable');

    await closeAll([a.ws, c.ws]);
  });
}

async function testHostKeepsItsRoom() {
  await withServer({ joinDenyDelayMs: 0 }, async ({ url }) => {
    const a = await enter(url, { type: 'create-room', roomId: 'host-room', hostKey: HOST_KEY }, 'host');
    const key = a.reply.roomJoinKey;
    const join = (extra) => ({ type: 'join-room', roomId: 'host-room', roomJoinKey: key, ...extra });
    a.send({ type: 'room-seats', seats: 3 });
    await a.box.take('room-seats');
    const sid = crypto.randomBytes(16).toString('hex');
    const b = await enter(url, join({ sid }), 'guest');
    await a.box.take('peer-joined');
    const c = await enter(url, join(), 'second guest');
    await a.box.take('peer-joined');

    // The host drops out: the guests are told, and neither becomes the owner.
    a.ws.close();
    assert.strictEqual((await b.box.take('peer-left')).peerId, a.reply.peerId);
    assert.strictEqual((await c.box.take('peer-left')).peerId, a.reply.peerId);
    await nothingArrives(b.box, 'room-owner-changed');
    b.send({ type: 'room-seats', seats: 4 });
    assert.strictEqual((await b.box.take('error')).message, 'Owner privileges required');
    // Its seat is kept: no other guest gets in, with or without a wrong host key.
    assert.strictEqual((await enter(url, join(), 'stranger')).reply.message, 'Join unavailable');
    assert.strictEqual((await enter(url, join({ hostKey: 'wrong-key-0123456789abcd' }), 'wrong key')).reply.message, 'Join unavailable');

    // Back with its key, it is the owner again, and the guests' signals reach it.
    const a2 = await enter(url, join({ hostKey: HOST_KEY }), 'host back');
    assert.strictEqual(a2.reply.type, 'room-joined');
    assert.strictEqual(a2.reply.role, 'owner');
    assert.strictEqual(a2.reply.roomOwnerPeerId, a2.reply.peerId);
    for (const g of [b, c]) {
      assert.strictEqual((await g.box.take('peer-joined')).peerId, a2.reply.peerId);
      assert.strictEqual((await g.box.take('room-owner-changed')).roomOwnerPeerId, a2.reply.peerId);
    }
    // It hears of the guests that are there, which may have come back while it was away.
    const present = new Map();
    for (let i = 0; i < 2; i += 1) {
      const m = await a2.box.take('peer-joined');
      present.set(m.peerId, m.sid);
    }
    assert.deepStrictEqual([...present.keys()].sort(), [b.reply.peerId, c.reply.peerId].sort());
    assert.strictEqual(present.get(b.reply.peerId), sid);
    assert.strictEqual(present.get(c.reply.peerId), undefined);
    b.send({ type: 'signal', payload: { back: true } });
    assert.strictEqual((await a2.box.take('signal')).from, b.reply.peerId);
    // Its key does not make a second owner while it is there.
    assert.strictEqual((await enter(url, join({ hostKey: HOST_KEY }), 'second host')).reply.message, 'Join unavailable');

    const bad = await enter(url, { type: 'create-room', roomId: 'bad-host-key', hostKey: 'short' }, 'bad key');
    assert.strictEqual(bad.reply.message, 'Invalid hostKey');
    await closeAll([a2.ws, b.ws, c.ws, bad.ws]);
  });
}

// A room of two with a host key behaves as before: when its host drops out, the guest
// becomes the owner, and the host comes back as a guest.
async function testRoomOfTwoPassesToTheGuest() {
  await withServer({ joinDenyDelayMs: 0 }, async ({ url }) => {
    const a = await enter(url, { type: 'create-room', roomId: 'two-room', hostKey: HOST_KEY }, 'host');
    const join = (extra) => ({ type: 'join-room', roomId: 'two-room', roomJoinKey: a.reply.roomJoinKey, ...extra });
    const b = await enter(url, join(), 'guest');
    await a.box.take('peer-joined');
    a.ws.close();
    assert.strictEqual((await b.box.take('room-owner-changed')).roomOwnerPeerId, b.reply.peerId);
    const a2 = await enter(url, join({ hostKey: HOST_KEY }), 'host back');
    assert.strictEqual(a2.reply.role, 'peer');
    assert.strictEqual(a2.reply.roomOwnerPeerId, b.reply.peerId);
    await closeAll([a2.ws, b.ws]);
  });
}

async function testSessionMarkerReachesTheOwner() {
  await withServer({ joinDenyDelayMs: 0 }, async ({ url }) => {
    const sid = crypto.randomBytes(16).toString('hex');
    const a = await enter(url, { type: 'create-room', roomId: 'marker-room', hostKey: HOST_KEY }, 'host');
    a.send({ type: 'room-seats', seats: 3 });
    await a.box.take('room-seats');
    const join = (extra) => ({ type: 'join-room', roomId: 'marker-room', roomJoinKey: a.reply.roomJoinKey, ...extra });
    const b = await enter(url, join({ sid }), 'with marker');
    assert.strictEqual((await a.box.take('peer-joined')).sid, sid);
    const c = await enter(url, join({ sid: 'NOT-A-MARKER' }), 'bad marker');
    assert.strictEqual((await a.box.take('peer-joined')).sid, undefined);
    await closeAll([a.ws, b.ws, c.ws]);
  });
}

async function runSignalingTestSuite() {
  // Keep output terse; failures will throw.
  await testRelaySignal();
  await testRoomFull();
  await testCreateRoomCollision();
  await testInvalidRoomId();
  await testInvalidRoomJoinKey();
  await testSignalWithoutRoom();
  await testAllowedOrigins();
  await testEnforceSameOrigin();
  await testLeaveRoomNotifiesPeer();
  await testWaitingTtlExpiresSoloPeer();
  await testWaitingTtlDoesNotKillActivePair();
  await testMaxPayloadCloses();
  await testMaxConnectionsRejectsExcess();
  await testMaxConnectionsPerIpRejectsExcess();
  await testMessageRateLimitClosesFlood();
  await testPerIpMessageRateLimitAcrossSockets();
  await testTrustProxyPerIpControls();
  await testForwardedForIgnoredWithoutTrustProxy();
  await testRoomOpsBudgetAndCooldown();
  await testRoomOpsBudgetUsesTrustProxy();
  await testJoinUnavailableShaping();
  await testRoomJoinKeyAuth();
  await testCreateRoomAcceptsCustomJoinKey();
  await testPeerIdentityAndOwnerContract();
  await testOwnerOnlyRotateRoomJoinKey();
  await testOwnerOpsBudgetAndCooldown();
  await testOwnerOpsBudgetBlocksNonOwnerAbuseWithTrustProxy();
  await testOwnerCloseBudgetAndCooldown();
  await testOwnerTransferAfterOwnerLeaves();
  await testOwnerTransferAfterOwnerDisconnects();
  await testOwnerOnlyCloseRoom();
  await testMaxRoomsRejectsCreateWhenServerBusy();
  await testRefusedSocketCannotCrashServer();
  await testRefusedSocketsDoNotUseUpCapacity();
  await testKickedSocketIsDroppedAndFreesItsSeat();
  await testAddressBudgetSparesLightSockets();
  await testTrustProxyIgnoresForgedAddresses();
  await testRoomOpsCooldownSurvivesReconnect();
  await testNearbyFindsDevicesOnTheSameNetwork();
  await testNearbyRequestAndRoomHandover();
  await testNearbyDeclineBusyLapseAndLimits();
  await testNearbyIsOffThroughTor();
  await testJoinCodeWorksOnce();
  await testJoinCodeEndsWithItsRoom();
  await testJoinCodeCostsMore();
  testNameplatesGrowWhenCrowded();
  await testOwnerAddsSeats();
  await testHostKeepsItsRoom();
  await testRoomOfTwoPassesToTheGuest();
  await testSessionMarkerReachesTheOwner();
}

module.exports = {
  runSignalingTestSuite,
};
