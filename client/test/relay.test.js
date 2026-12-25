/**
 * EPHERA — Ephera's relay, the devices' side (Stage 43)
 *
 * GOAL:
 * Two RelayChannels (client/relay.js) joined by a relay that is played here: they agree on
 * keys, carry frames both ways intact and in order, and give each other matching
 * certificates for the security code. Whatever a relay does to the traffic ends the
 * connection rather than getting through:
 *
 * - a changed, dropped, repeated or reordered record;
 * - a reveal that does not keep the commitment, or two sessions joined together;
 * - text other than the one "ready", or a second one.
 *
 * Sound and pictures of a call (Stage 49) come sealed the same way, in order with the frames,
 * to whoever takes them; while they go, files wait for a nearly empty queue.
 *
 * Also: a ping is answered at once, a socket that drains says so, what was handed over
 * before close() still goes, the relay's close code is kept, the transport's relay mode
 * (openRelay, awaitRelay, certificates, quietMs), and the rules shared with the server.
 */

import { createRequire } from 'node:module';
import {
  RelayChannel,
  readRelayTicket,
  RELAY_CLOSE_LIMIT,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_QUIET_MS,
  RELAY_READY,
} from '../relay.js';
import { EpheraTransport, LinkLiveness } from '../transport.js';

const require = createRequire(import.meta.url);
const desk = require('../../server/relay-desk.js');

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, label, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`FAIL: timed out waiting for ${label}`);
    await tick(2);
  }
}

const SESSION = 'AAAAAAAAAAAAAAAAAAAAAA';
const OTHER_SESSION = 'BBBBBBBBBBBBBBBBBBBBBB';
const ticket = (role, session = SESSION) => ({ session, role, token: (role === 'a' ? 'A' : 'B').repeat(32) });
const URL_BASE = 'wss://relay.test/relay';

function toBuffer(data) {
  if (data instanceof ArrayBuffer) return data.slice(0);
  if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  return data;
}

/**
 * The relay, played: sockets of one session are joined in the order they come, told "ready"
 * once both are there, and each message is passed on as it is unless `alter` says otherwise
 * (it gets the message, its number among the binary ones, and the sending socket; it returns
 * what to pass on, an array of messages, or null). `join` can pair sockets of different
 * sessions.
 */
class PlayedRelay {
  constructor({ alter = null, join = (session) => session } = {}) {
    this.pipes = new Map();
    this.alter = alter;
    this.joinBy = join;
    this.binary = 0;
    this.messages = [];
    const relay = this;
    this.Socket = class {
      constructor(url) {
        const target = new URL(url);
        this.binaryType = 'blob';
        this.bufferedAmount = 0;
        this.readyState = 1;
        this.onmessage = null;
        this.onclose = null;
        this.closedWith = 0;
        relay.join(this, target.searchParams.get('s'));
      }

      send(data) {
        relay.forward(this, data);
      }

      close(code = 1005) {
        relay.leave(this, code);
      }
    };
  }

  join(socket, session) {
    const key = this.joinBy(session);
    if (!this.pipes.has(key)) this.pipes.set(key, []);
    const pipe = this.pipes.get(key);
    pipe.push(socket);
    socket.pipe = pipe;
    if (pipe.length === 2) for (const s of pipe) this.deliver(s, RELAY_READY);
  }

  peerOf(socket) {
    return socket.pipe.find((s) => s !== socket) || null;
  }

  deliver(socket, data) {
    setTimeout(() => {
      if (socket.readyState === 1 && socket.onmessage) socket.onmessage({ data });
    });
  }

  forward(from, data) {
    const to = this.peerOf(from);
    if (!to || to.readyState !== 1) return;
    let out = toBuffer(data);
    if (typeof out !== 'string') {
      this.messages.push(out.byteLength);
      if (this.alter) out = this.alter(out, this.binary, from);
      this.binary += 1;
    }
    for (const message of [].concat(out || [])) this.deliver(to, message);
  }

  leave(socket, code) {
    if (socket.readyState !== 1) return;
    socket.readyState = 2;
    socket.closedWith = code;
    this.ended(socket, 1000);
    const peer = this.peerOf(socket);
    if (peer) this.drop(peer, desk.RELAY_CLOSE_PEER_GONE);
  }

  // The relay closes a socket itself, with `code`, after what it passed on before.
  drop(socket, code) {
    if (socket.readyState === 1) this.ended(socket, code);
  }

  ended(socket, code) {
    setTimeout(() => {
      if (socket.readyState === 3) return;
      socket.readyState = 3;
      if (socket.onclose) socket.onclose({ code });
    });
  }
}

async function withRelay(relay, run) {
  const before = globalThis.WebSocket;
  globalThis.WebSocket = relay.Socket;
  try {
    return await run();
  } finally {
    globalThis.WebSocket = before;
  }
}

function collect(channel) {
  const got = [];
  channel.onmessage = (e) => got.push(Uint8Array.from(e.data));
  return got;
}

function watchClose(channel) {
  const state = { closed: false };
  channel.onclose = () => { state.closed = true; };
  return state;
}

async function openPair(relay, { a = ticket('a'), b = ticket('b') } = {}) {
  const A = new RelayChannel(URL_BASE, a);
  const B = new RelayChannel(URL_BASE, b);
  const opened = { a: false, b: false };
  A.onopen = () => { opened.a = true; };
  B.onopen = () => { opened.b = true; };
  return { A, B, opened };
}

const bytes = (n, seed) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);
const same = (x, y) => x.byteLength === y.byteLength && x.every((v, i) => v === y[i]);

async function testRoundTrip() {
  const relay = new PlayedRelay();
  await withRelay(relay, async () => {
    const { A, B, opened } = await openPair(relay);
    assert(A.readyState === 'connecting' && B.readyState === 'connecting', 'both start connecting');
    await until(() => opened.a && opened.b, 'both open');
    assert(A.readyState === 'open' && B.readyState === 'open', 'both open');
    assert(A.certificates.local === B.certificates.remote && A.certificates.remote === B.certificates.local, 'certificates match crosswise');
    assert(A.certificates.local !== A.certificates.remote, 'each side has its own certificate');
    assert(/^ephera-relay [0-9a-f]{64}$/.test(A.certificates.local), 'certificate form');

    const atB = collect(B);
    const atA = collect(A);
    const max = RELAY_MAX_MESSAGE_BYTES - 17;
    const sent = [bytes(1, 1), bytes(64 * 1024, 2), new Uint8Array(0), bytes(max, 3), bytes(300, 4)];
    for (const frame of sent) A.send(frame);
    B.send(bytes(5, 9));
    await until(() => atB.length === sent.length && atA.length === 1, 'frames both ways');
    sent.forEach((frame, i) => assert(same(atB[i], frame), `frame ${i} intact and in order`));
    assert(same(atA[0], bytes(5, 9)), 'frame the other way');

    let threw = false;
    try { A.send(bytes(max + 1, 5)); } catch { threw = true; }
    assert(threw, 'a frame too large for the relay is refused');
    // One message per frame, each at most the relay's limit.
    assert(relay.messages.every((n) => n <= RELAY_MAX_MESSAGE_BYTES), 'no message over the relay limit');

    // A second pair gets other certificates.
    const second = await openPair(relay, { a: ticket('a', OTHER_SESSION), b: ticket('b', OTHER_SESSION) });
    await until(() => second.opened.a && second.opened.b, 'second pair open');
    assert(second.A.certificates.local !== A.certificates.local, 'new certificates for a new session');

    for (const c of [A, B, second.A, second.B]) c.close();
    await tick(10);
  });
}

// What a relay does to a sealed record (the fourth binary message on, after HELLO, REPLY and
// REVEAL) ends the connection on the side it was sent to.
async function expectRecordRefused(label, alter) {
  const relay = new PlayedRelay({ alter });
  await withRelay(relay, async () => {
    const { A, B, opened } = await openPair(relay);
    await until(() => opened.a && opened.b, `${label}: open`);
    const got = collect(B);
    const ended = watchClose(B);
    for (let i = 0; i < 4; i += 1) A.send(bytes(100, i));
    await until(() => ended.closed, `${label}: closed`);
    assert(B.readyState === 'closed' && B.closeCode === 0, `${label}: ended by the device itself`);
    assert(got.length < 4, `${label}: not everything got through`);
    A.close();
    await tick(10);
  });
}

async function testTampering() {
  const HANDSHAKE = 3;
  await expectRecordRefused('changed', (m, n) => {
    if (n === HANDSHAKE + 1) new Uint8Array(m)[5] ^= 1;
    return m;
  });
  await expectRecordRefused('dropped', (m, n) => (n === HANDSHAKE + 1 ? null : m));
  let held = null;
  await expectRecordRefused('reordered', (m, n) => {
    if (n === HANDSHAKE + 1) {
      held = m;
      return null;
    }
    return n === HANDSHAKE + 2 ? [m, held] : m;
  });
  await expectRecordRefused('repeated', (m, n) => (n === HANDSHAKE + 1 ? [m, m.slice(0)] : m));
}

async function testExchangeRefused() {
  // The reveal (third binary message, from 'a') does not keep the commitment.
  const relay = new PlayedRelay({ alter: (m, n) => {
    if (n === 2) new Uint8Array(m)[7] ^= 1;
    return m;
  } });
  await withRelay(relay, async () => {
    const { A, B, opened } = await openPair(relay);
    const ended = watchClose(B);
    await until(() => ended.closed, 'broken commitment closes');
    assert(!opened.b, 'a broken commitment never opens');
    A.close();
    await tick(10);
  });

  // Two sessions joined by the relay: the keys differ, so nothing opens past the first record.
  const joined = new PlayedRelay({ join: () => 'one' });
  await withRelay(joined, async () => {
    const { A, B, opened } = await openPair(joined, { a: ticket('a'), b: ticket('b', OTHER_SESSION) });
    await until(() => opened.a && opened.b, 'joined sessions open');
    assert(A.certificates.local === B.certificates.remote, 'the exchange itself went through');
    const got = collect(B);
    const ended = watchClose(B);
    A.send(bytes(10, 1));
    await until(() => ended.closed, 'joined sessions close on the first record');
    assert(got.length === 0, 'nothing got through between joined sessions');
    A.close();
    await tick(10);
  });

  // Text: only one "ready".
  for (const extra of ['{"type":"other"}', RELAY_READY]) {
    const relay2 = new PlayedRelay();
    await withRelay(relay2, async () => {
      const { A, B, opened } = await openPair(relay2);
      await until(() => opened.a && opened.b, 'open before text');
      const ended = watchClose(A);
      relay2.deliver(relay2.pipes.get(SESSION)[0], extra);
      await until(() => ended.closed, `text ${extra} closes`);
      B.close();
      await tick(10);
    });
  }
}

async function testPingDrainClose() {
  const relay = new PlayedRelay();
  await withRelay(relay, async () => {
    const { A, B, opened } = await openPair(relay);
    await until(() => opened.a && opened.b, 'open');

    // Not quiet yet: no ping. Quiet: one ping, answered.
    const before = relay.binary;
    A.ping();
    await tick(10);
    assert(relay.binary === before, 'no ping while the other device was heard from lately');
    A._heardAt -= 11_000;
    const heard = A.bytesReceived;
    A.ping();
    A.ping();
    await until(() => A.bytesReceived > heard, 'the ping is answered');
    assert(relay.binary === before + 2, 'one ping and one answer');

    // A socket that drains says so.
    const socketA = relay.pipes.get(SESSION)[0];
    A.bufferedAmountLowThreshold = 1024;
    let low = 0;
    A.onbufferedamountlow = () => { low += 1; };
    socketA.bufferedAmount = 4096;
    A.send(bytes(10, 1));
    await tick(40);
    assert(A.bufferedAmount >= 4096 && low === 0, 'full: no event');
    socketA.bufferedAmount = 0;
    await until(() => low === 1, 'drained: one event');

    // What was handed over before close() still goes; the other device then hears the relay
    // say it has gone.
    const got = collect(B);
    const ended = watchClose(B);
    A.send(bytes(20, 2));
    A.close();
    assert(A.readyState === 'closing', 'closing at once');
    await until(() => ended.closed, 'peer told');
    assert(got.length === 1 && same(got[0], bytes(20, 2)), 'the last frame arrived first');
    assert(B.closeCode === desk.RELAY_CLOSE_PEER_GONE, 'the relay said the other device went');
  });

  // The relay's own reason is kept: today's allowance.
  const limited = new PlayedRelay();
  await withRelay(limited, async () => {
    const { A, B, opened } = await openPair(limited);
    await until(() => opened.a && opened.b, 'open');
    const ended = watchClose(A);
    limited.drop(limited.pipes.get(SESSION)[0], RELAY_CLOSE_LIMIT);
    await until(() => ended.closed, 'closed by the relay');
    assert(A.closeCode === RELAY_CLOSE_LIMIT, 'limit close code kept');
    B.close();
    await tick(10);
  });
}

// Stage 49: what client/live-relay.js sends and takes.
async function testLive() {
  const relay = new PlayedRelay();
  await withRelay(relay, async () => {
    const { A, B, opened } = await openPair(relay);
    await until(() => opened.a && opened.b, 'open');
    const got = [];
    B.onlive = (data) => got.push(['live', Uint8Array.from(data)]);
    B.onmessage = (e) => got.push(['frame', Uint8Array.from(e.data)]);
    const largest = bytes(A.maxLiveBytes, 1);
    A.sendLive(largest);
    A.send(bytes(50, 2));
    A.sendLive(bytes(4, 3));
    await until(() => got.length === 3, 'live records and frames');
    assert(got.map(([kind]) => kind).join() === 'live,frame,live', 'in the order they went');
    assert(same(got[0][1], largest) && same(got[1][1], bytes(50, 2)) && same(got[2][1], bytes(4, 3)), 'and intact');
    assert(relay.messages.every((n) => n <= RELAY_MAX_MESSAGE_BYTES), 'no message over the relay limit');
    let threw = false;
    try { A.sendLive(bytes(A.maxLiveBytes + 1, 4)); } catch { threw = true; }
    assert(threw, 'one that is too large for the relay is refused');

    // Nobody takes them yet: they are left, and the connection goes on.
    B.onlive = null;
    A.sendLive(bytes(9, 5));
    A.send(bytes(6, 6));
    await until(() => got.length === 4, 'the frame after it');
    assert(B.readyState === 'open' && same(got[3][1], bytes(6, 6)), 'a live record nobody takes does no harm');

    // Files hear that there is room later than they would without a call.
    const socket = relay.pipes.get(SESSION)[0];
    A.bufferedAmountLowThreshold = 1 << 20;
    A.live = true;
    let low = 0;
    A.onbufferedamountlow = () => { low += 1; };
    socket.bufferedAmount = 100 << 10;
    A.send(bytes(10, 1));
    await tick(60);
    assert(low === 0, 'during a call 100 KB are too much to wait');
    socket.bufferedAmount = 0;
    await until(() => low === 1, 'drained: one event');
    A.close();
    B.close();
    await tick(10);
  });
}

async function testTransport() {
  const relay = new PlayedRelay();
  await withRelay(relay, async () => {
    const A = new EpheraTransport(null);
    const B = new EpheraTransport(null);
    assert(!A.relay && A.quietMs < RELAY_QUIET_MS, 'direct until told otherwise');
    B.awaitRelay();
    assert(B.relay && !B.channel && B.certificates() === null, 'waiting for a ticket');
    await B.addIceCandidate({ candidate: 'x' });
    assert(B._pendingIce.length === 0, 'candidates are not kept once on the relay');

    let open = 0;
    A.onOpen = () => { open += 1; };
    B.onOpen = () => { open += 1; };
    A.openRelay(URL_BASE, ticket('a'));
    B.openRelay(URL_BASE, ticket('b'));
    await until(() => open === 2, 'transports open');
    assert(A.quietMs === RELAY_QUIET_MS, 'a relayed link waits longer before it is called quiet');
    const ca = A.certificates();
    const cb = B.certificates();
    assert(ca && cb && ca.local === cb.remote && ca.remote === cb.local, 'transport certificates match');

    const got = [];
    B.addEventListener('chunk', (frame) => got.push(frame));
    await A.send(bytes(1000, 7));
    await A.sendAtOnce(bytes(3, 8));
    await until(() => got.length === 2, 'frames through the transport');
    assert(same(got[0], bytes(1000, 7)) && same(got[1], bytes(3, 8)), 'transport frames intact');
    await A.flushed(500);
    assert(A.channel.bufferedAmount === 0, 'flushed');

    let closed = 0;
    B.onClose = () => { closed += 1; };
    A.destroy();
    await until(() => closed === 1, 'the other transport closes');
    assert(B.destroyed, 'and is destroyed');
  });

  const quiet = new LinkLiveness(0, RELAY_QUIET_MS);
  const at = (n) => new Map([['relay', n]]);
  assert(quiet.sample(at(10), 1000), 'heard');
  assert(quiet.sample(at(10), 1000 + RELAY_QUIET_MS - 1), 'not yet quiet');
  assert(!quiet.sample(at(10), 1000 + RELAY_QUIET_MS), 'quiet');
}

function testSharedRules() {
  assert(RELAY_MAX_MESSAGE_BYTES === desk.RELAY_MAX_MESSAGE_BYTES, 'message limit shared with the server');
  assert(RELAY_READY === desk.RELAY_READY, 'ready shared with the server');
  assert(RELAY_CLOSE_LIMIT === desk.RELAY_CLOSE_LIMIT, 'limit close code shared with the server');

  const d = desk.createRelayDesk();
  const issued = d.issue('host', 'guest');
  for (const role of ['a', 'b']) {
    const t = readRelayTicket({ type: 'relay', session: issued.session, token: issued[role], role });
    assert(t && t.session === issued.session && t.token === issued[role] && t.role === role, `ticket ${role} read`);
  }
  for (const bad of [
    null,
    { session: issued.session, token: issued.a, role: 'c' },
    { session: `${issued.session}x`, token: issued.a, role: 'a' },
    { session: issued.session, token: issued.a.slice(1), role: 'a' },
    { session: issued.session, token: 7, role: 'a' },
  ]) {
    assert(readRelayTicket(bad) === null, `not a ticket: ${JSON.stringify(bad)}`);
  }
}

export async function runRelayTest() {
  console.log('\n=== EPHERA RELAY TEST (Stage 43) ===\n');
  testSharedRules();
  await testRoundTrip();
  await testTampering();
  await testExchangeRefused();
  await testPingDrainClose();
  await testLive();
  await testTransport();
  console.log('PASS: relay channel, exchange, sealing, tampering, ping, drain, close, live records, transport\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runRelayTest().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
