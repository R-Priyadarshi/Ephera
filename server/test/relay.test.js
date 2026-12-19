/**
 * EPHERA — Ephera's relay on the app server (Stage 43)
 *
 * The desk (relay-desk.js): tickets that work once per side and run out, the waiting cap,
 * the daily allowance and its UTC day. The rooms (signaling-core.js 'relay'): tickets for the
 * owner and a guest, and why there are none. The relay (relay.js): two sockets with the
 * tickets of one session are joined and pass binary messages as they are; anything else, a
 * ticket shown twice, the other device leaving and today's allowance end it.
 */

'use strict';

const assert = require('assert');
const WebSocket = require('ws');

const { createSignalingServer } = require('../signaling');
const {
  createRelayDesk,
  isRelaySession,
  isRelayToken,
  MAX_WAITING_SESSIONS,
  RELAY_CLOSE_LIMIT,
  RELAY_CLOSE_PEER_GONE,
  RELAY_CLOSE_REFUSED,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_READY,
  RELAY_REPORT_EVERY,
  TICKET_TTL_MS,
} = require('../relay-desk');

function withTimeout(promise, ms, label) {
  let timer = null;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms); }),
  ]);
}

function testDesk() {
  let clock = Date.UTC(2026, 11, 19, 23, 59, 0);
  const desk = createRelayDesk({ now: () => clock });
  const t = desk.issue('host', 'guest');
  assert.ok(isRelaySession(t.session) && isRelayToken(t.a) && isRelayToken(t.b) && t.a !== t.b, 'ticket shapes');
  assert.strictEqual(desk.admit(t.session, 'x'.repeat(32)), null, 'a wrong token is refused');
  assert.strictEqual(desk.admit(t.session, t.b), 'b', 'b admitted');
  assert.strictEqual(desk.admit(t.session, t.b), null, 'b only once');
  assert.strictEqual(desk.admit(t.session, t.a), 'a', 'a admitted');
  assert.strictEqual(desk.usage().waiting, 0, 'a session taken up is forgotten');
  assert.strictEqual(desk.admit(t.session, t.a), null, 'gone once both came');

  // A pair asking again replaces its session; tickets run out; a device leaving takes its
  // sessions along.
  const first = desk.issue('host', 'guest');
  const second = desk.issue('host', 'guest');
  assert.strictEqual(desk.admit(first.session, first.a), null, 'replaced session refused');
  clock += TICKET_TTL_MS;
  assert.strictEqual(desk.admit(second.session, second.a), null, 'expired ticket refused');
  const third = desk.issue('host', 'other');
  desk.forgetPeer('other');
  assert.strictEqual(desk.admit(third.session, third.a), null, 'forgotten with its device');

  // The waiting cap.
  for (let i = 0; i < MAX_WAITING_SESSIONS; i += 1) assert.ok(desk.issue(`p${i}`, 'q'), `waiting session ${i}`);
  assert.strictEqual(desk.issue('one', 'more'), null, 'full');
  clock += TICKET_TTL_MS;
  assert.ok(desk.issue('one', 'more'), 'expired sessions make room');

  // The daily allowance, counted in UTC days.
  clock = Date.UTC(2026, 11, 19, 23, 0, 0);
  const limited = createRelayDesk({ messagesPerDay: 100, now: () => clock });
  assert.ok(limited.count(60) && limited.open(), 'under the allowance');
  assert.ok(limited.count(40) && !limited.open(), 'exactly at it: what was carried counts, no new session');
  assert.strictEqual(limited.issue('a', 'b'), null, 'no session once spent');
  assert.ok(!limited.count(1), 'past it');
  clock = Date.UTC(2026, 11, 20, 0, 0, 1);
  assert.ok(limited.open() && limited.issue('a', 'b'), 'a new UTC day starts again');
  assert.strictEqual(createRelayDesk().count(1e9), true, 'no allowance means no limit');
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', (data, isBinary) => messages.push(isBinary ? Buffer.from(data) : String(data)));
    ws.on('close', (code) => { ws.closeCode = code; });
    ws.messages = messages;
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
}

function closed(ws) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) resolve(ws.closeCode);
    else ws.once('close', (code) => resolve(code));
  });
}

async function until(check, label, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function next(ws, type) {
  return until(() => ws.messages.some((m) => typeof m === 'string' && JSON.parse(m).type === type), type)
    .then(() => {
      const i = ws.messages.findIndex((m) => typeof m === 'string' && JSON.parse(m).type === type);
      return JSON.parse(ws.messages.splice(i, 1)[0]);
    });
}

async function withServer(options, run) {
  const server = createSignalingServer({ host: '127.0.0.1', port: 0, pingIntervalMs: 0, ...options });
  await server.ready;
  const base = `ws://127.0.0.1:${server.port}`;
  const sockets = [];
  const open = async (path) => {
    const ws = await openSocket(`${base}${path}`);
    sockets.push(ws);
    return ws;
  };
  try {
    await run({ server, base, open });
  } finally {
    for (const ws of sockets) {
      try { ws.terminate(); } catch {}
    }
    await server.close();
  }
}

// An owner and a guest in one room.
async function pair(open) {
  const host = await open('/signal');
  const guest = await open('/signal');
  host.send(JSON.stringify({ type: 'create-room', roomId: 'relay-room' }));
  const created = await next(host, 'room-created');
  guest.send(JSON.stringify({ type: 'join-room', roomId: 'relay-room', roomJoinKey: created.roomJoinKey }));
  const joined = await next(guest, 'room-joined');
  await next(host, 'peer-joined');
  return { host, guest, hostId: created.peerId, guestId: joined.peerId };
}

async function tickets(open) {
  const p = await pair(open);
  p.host.send(JSON.stringify({ type: 'relay', to: p.guestId }));
  const a = await next(p.host, 'relay');
  const b = await next(p.guest, 'relay');
  return { ...p, a, b };
}

const relayPath = (t) => `/relay?s=${t.session}&t=${t.token}`;

async function testRooms() {
  await withServer({}, async ({ open }) => {
    const { host, guest, hostId, guestId, a, b } = await tickets(open);
    assert.strictEqual(a.role, 'a');
    assert.strictEqual(b.role, 'b');
    assert.strictEqual(a.session, b.session);
    assert.strictEqual(a.peer, guestId);
    assert.strictEqual(b.peer, hostId);
    assert.ok(isRelayToken(a.token) && isRelayToken(b.token) && a.token !== b.token);

    // The guest may ask the owner too; nobody may ask for a device that is not there.
    guest.send(JSON.stringify({ type: 'relay', to: hostId }));
    assert.strictEqual((await next(guest, 'relay')).role, 'a');
    assert.strictEqual((await next(host, 'relay')).role, 'b');
    host.send(JSON.stringify({ type: 'relay', to: 'nobody' }));
    const gone = await next(host, 'relay-unavailable');
    assert.strictEqual(gone.reason, 'gone');

    // Outside a room: an error.
    const stranger = await open('/signal');
    stranger.send(JSON.stringify({ type: 'relay', to: hostId }));
    assert.strictEqual((await next(stranger, 'error')).message, 'Not in a room');
  });

  // Without a relay, both devices hear so.
  await withServer({ relay: false }, async ({ open, base }) => {
    const { host, guest, guestId } = await pair(open);
    host.send(JSON.stringify({ type: 'relay', to: guestId }));
    assert.strictEqual((await next(host, 'relay-unavailable')).reason, 'off');
    assert.strictEqual((await next(guest, 'relay-unavailable')).reason, 'off');
    await assert.rejects(openSocket(`${base}/relay?s=${'A'.repeat(22)}&t=${'B'.repeat(32)}`), /HTTP 404/);
  });
}

async function testPipe() {
  await withServer({}, async ({ open, base }) => {
    const { a, b } = await tickets(open);
    await assert.rejects(openSocket(`${base}/relay?s=${a.session}&t=${'x'.repeat(32)}`), /HTTP 403/, 'wrong ticket');
    const A = await open(relayPath(a));
    await assert.rejects(openSocket(`${base}${relayPath(a)}`), /HTTP 403/, 'a ticket shown twice');
    const B = await open(relayPath(b));
    await until(() => A.messages[0] === RELAY_READY && B.messages[0] === RELAY_READY, 'ready on both');

    A.send(Buffer.from([1, 2, 3]));
    B.send(Buffer.alloc(RELAY_MAX_MESSAGE_BYTES, 7));
    await until(() => B.messages.length === 2 && A.messages.length === 2, 'passed both ways');
    assert.deepStrictEqual([...B.messages[1]], [1, 2, 3]);
    assert.strictEqual(A.messages[1].length, RELAY_MAX_MESSAGE_BYTES);

    // Text is not carried: both are closed.
    A.send('hello');
    assert.strictEqual(await withTimeout(closed(A), 2000, 'text closes a'), RELAY_CLOSE_REFUSED);
    assert.strictEqual(await withTimeout(closed(B), 2000, 'text closes b'), RELAY_CLOSE_REFUSED);
  });

  await withServer({}, async ({ open }) => {
    // A message too large ends the session; the other device hears it has gone.
    const { a, b } = await tickets(open);
    const A = await open(relayPath(a));
    const B = await open(relayPath(b));
    await until(() => A.messages.length && B.messages.length, 'ready');
    A.send(Buffer.alloc(RELAY_MAX_MESSAGE_BYTES + 1));
    assert.strictEqual(await withTimeout(closed(A), 2000, 'oversized'), 1009);
    assert.strictEqual(await withTimeout(closed(B), 2000, 'peer gone'), RELAY_CLOSE_PEER_GONE);
  });

  await withServer({}, async ({ open }) => {
    // Nothing is passed before the other device is there.
    const { a } = await tickets(open);
    const A = await open(relayPath(a));
    A.send(Buffer.from([9]));
    assert.strictEqual(await withTimeout(closed(A), 2000, 'early message'), RELAY_CLOSE_REFUSED);
  });

  // Today's allowance: past it, the session ends with RELAY_CLOSE_LIMIT, and no new one starts.
  const allowance = Math.floor(RELAY_REPORT_EVERY * 1.5);
  await withServer({ relayMessagesPerDay: allowance }, async ({ open }) => {
    const { host, guest, guestId, a, b } = await tickets(open);
    const A = await open(relayPath(a));
    const B = await open(relayPath(b));
    await until(() => A.messages.length && B.messages.length, 'ready');
    for (let i = 0; i < 2 * RELAY_REPORT_EVERY; i += 1) A.send(Buffer.from([i & 0xff]));
    assert.strictEqual(await withTimeout(closed(A), 5000, 'limit a'), RELAY_CLOSE_LIMIT);
    assert.strictEqual(await withTimeout(closed(B), 5000, 'limit b'), RELAY_CLOSE_LIMIT);
    assert.ok(B.messages.length - 1 >= RELAY_REPORT_EVERY, 'what was allowed went through');
    host.send(JSON.stringify({ type: 'relay', to: guestId }));
    assert.strictEqual((await next(host, 'relay-unavailable')).reason, 'limit');
    assert.strictEqual((await next(guest, 'relay-unavailable')).reason, 'limit');
  });
}

async function runRelayTestSuite() {
  testDesk();
  await testRooms();
  await testPipe();
}

module.exports = { runRelayTestSuite };

if (require.main === module) {
  runRelayTestSuite().then(() => console.log('relay tests passed'), (err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
