/**
 * The Cloudflare copy against the app server (Stage 35).
 *
 * Runs the site as Cloudflare Pages serves it, with the Worker that keeps the rooms behind it,
 * in Cloudflare's own runtime on this machine (`wrangler pages dev` and `wrangler dev`, no
 * account needed) next to server/serve.js, and checks that a visitor cannot tell them apart:
 * the same files with the same bytes and headers, the same answers, and the same rooms over
 * /signal, down to the close codes. The signaling rules themselves are tested in server/test.
 */

'use strict';

const assert = require('assert');
const { execFileSync } = require('child_process');
const http = require('http');
const path = require('path');
const WebSocket = require('../../server/node_modules/ws');
const { listStaticFiles } = require('../../server/static');
const { SECURITY_HEADERS, STRICT_TRANSPORT_SECURITY } = require('../../server/security-headers');
const {
  RELAY_CLOSE_LIMIT,
  RELAY_CLOSE_PEER_GONE,
  RELAY_CLOSE_REFUSED,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_READY,
  RELAY_REPORT_EVERY,
} = require('../../server/relay-desk');
const { sleep, startSite, startNode, stop } = require('./servers.cjs');

const ROOT = path.join(__dirname, '..', '..');
const PING_MS = 1200;
// Today's relay allowance in these tests: one report to the rooms passes, the next is over.
const RELAY_ALLOWANCE = Math.floor(RELAY_REPORT_EVERY * 1.5);
const ICE = JSON.stringify([{ urls: 'stun:stun.example.org:3478' }, { urls: ['turn:turn.example.org:3478'], username: 'u', credential: 'c' }]);

function securityHeadersOf(res) {
  return Object.fromEntries(Object.keys(SECURITY_HEADERS).map((name) => [name, res.headers.get(name)]));
}

async function checkFiles(cf, node) {
  const files = listStaticFiles(path.join(ROOT, 'client'));
  assert.ok(files.length >= 40, `only ${files.length} files`);
  // Every file, and the Privacy and Terms pages at the addresses Pages gives them (Stage 44).
  const urls = [...files.map((file) => (file === 'index.html' ? '/' : `/${file}`)), '/privacy', '/terms'];
  for (const url of urls) {
    const [a, b] = await Promise.all([fetch(cf.base + url), fetch(node.base + url)]);
    assert.strictEqual(a.status, 200, `${url} on Cloudflare: ${a.status}`);
    assert.strictEqual(b.status, 200, `${url} on Node: ${b.status}`);
    assert.ok(Buffer.from(await a.arrayBuffer()).equals(Buffer.from(await b.arrayBuffer())), `${url}: bytes differ`);
    assert.strictEqual(a.headers.get('content-type'), b.headers.get('content-type'), `${url}: content type`);
    assert.deepStrictEqual(securityHeadersOf(a), SECURITY_HEADERS, `${url}: headers on Cloudflare`);
    assert.deepStrictEqual(securityHeadersOf(b), SECURITY_HEADERS, `${url}: headers on Node`);
    assert.strictEqual(a.headers.get('strict-transport-security'), STRICT_TRANSPORT_SECURITY, `${url}: HSTS`);
    assert.strictEqual(a.headers.get('access-control-allow-origin'), b.headers.get('access-control-allow-origin'), `${url}: CORS`);
  }
  return files.length;
}

async function checkNotServed(cf) {
  // `wrangler pages deploy` leaves _headers, _routes.json and _worker.js out of what it uploads,
  // but `pages dev` answers for them all the same, so they are not asked for here.
  for (const url of ['/nope', '/test/run-all.js', '/premium-dashboard/package.json', '/package.json', '/.gitignore', '/signal']) {
    const res = await fetch(cf.base + url);
    assert.strictEqual(res.status, 404, `${url}: ${res.status}`);
    assert.strictEqual(await res.text(), 'Not Found', url);
    assert.deepStrictEqual(securityHeadersOf(res), SECURITY_HEADERS, `${url}: headers`);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), null, `${url}: CORS`);
  }
  assert.strictEqual((await fetch(`${cf.base}/nope`, { method: 'POST' })).status, 405);
}

// The Worker's own workers.dev address sends each visitor on to the same path of the site.
function checkMoved(cf) {
  const { hostname, port } = new URL(cf.workerBase);
  return new Promise((resolve, reject) => {
    http.get({ hostname, port, path: '/some/path?x=1', headers: { Host: 'ephera.example.workers.dev' } }, (res) => {
      res.resume();
      try {
        assert.strictEqual(res.statusCode, 308);
        assert.strictEqual(res.headers.location, 'https://ephera.pages.dev/some/path?x=1');
        resolve();
      } catch (err) {
        reject(err);
      }
    }).on('error', reject);
  });
}

async function checkEndpoints(cf, node) {
  for (const url of ['/healthz', '/readyz', '/runtime-config']) {
    const [a, b] = await Promise.all([fetch(cf.base + url), fetch(node.base + url)]);
    assert.strictEqual(a.status, 200, url);
    assert.strictEqual(a.headers.get('content-type'), b.headers.get('content-type'), `${url}: content type`);
    assert.deepStrictEqual(await a.json(), await b.json(), `${url}: body`);
    assert.deepStrictEqual(securityHeadersOf(a), SECURITY_HEADERS, `${url}: headers`);
  }
}

// A page's socket, with every message it receives kept in order. `address` stands in for the
// visitor's address, which Cloudflare's network puts in CF-Connecting-IP. `base` is the site's
// address unless the test speaks to the Worker itself, as the site's _worker.js does.
function open(cf, { base = cf.base, origin = base, answerPings = true, address, headers: more = {} } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Origin: origin, ...(address ? { 'CF-Connecting-IP': address } : {}), ...more };
    const ws = new WebSocket(`${base.replace('http', 'ws')}/signal`, { headers });
    const page = { ws, inbox: [], waiters: [], pings: 0, closed: null };
    const deliver = () => {
      for (const w of page.waiters.slice()) {
        const i = page.inbox.findIndex((m) => m.type === w.type);
        if (i >= 0) {
          page.waiters.splice(page.waiters.indexOf(w), 1);
          w.resolve(page.inbox.splice(i, 1)[0]);
        }
      }
    };
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data));
      if (msg.type === 'ping') {
        page.pings += 1;
        if (answerPings) ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      page.inbox.push(msg);
      deliver();
    });
    ws.on('close', (code) => { page.closed = code; });
    ws.once('open', () => resolve(page));
    ws.once('error', reject);
  });
}

function take(page, type, ms = 5000) {
  const i = page.inbox.findIndex((m) => m.type === type);
  if (i >= 0) return Promise.resolve(page.inbox.splice(i, 1)[0]);
  return new Promise((resolve, reject) => {
    const waiter = { type, resolve };
    page.waiters.push(waiter);
    setTimeout(() => {
      const at = page.waiters.indexOf(waiter);
      if (at >= 0) {
        page.waiters.splice(at, 1);
        reject(new Error(`no ${type} (have ${JSON.stringify(page.inbox.map((m) => m.type))})`));
      }
    }, ms);
  });
}

async function closedWith(page, ms = 5000) {
  const deadline = Date.now() + ms;
  while (page.closed === null && Date.now() < deadline) await sleep(25);
  return page.closed;
}

async function checkRooms(cf) {
  const a = await open(cf);
  const b = await open(cf);
  a.ws.send(JSON.stringify({ type: 'create-room', roomId: 'cloudflare-room' }));
  const created = await take(a, 'room-created');
  assert.strictEqual(created.role, 'owner');
  b.ws.send(JSON.stringify({ type: 'join-room', roomId: 'cloudflare-room', roomJoinKey: created.roomJoinKey }));
  const joined = await take(b, 'room-joined');
  const arrived = await take(a, 'peer-joined');
  assert.strictEqual(arrived.peerId, joined.peerId);

  a.ws.send(JSON.stringify({ type: 'signal', payload: { sdp: 'from the owner' } }));
  const atB = await take(b, 'signal');
  assert.deepStrictEqual([atB.from, atB.payload], [created.peerId, { sdp: 'from the owner' }]);
  // Sent as a binary message: read as text, like the app server does.
  b.ws.send(Buffer.from(JSON.stringify({ type: 'signal', payload: { sdp: 'from the guest' } })));
  const atA = await take(a, 'signal');
  assert.deepStrictEqual([atA.from, atA.payload], [joined.peerId, { sdp: 'from the guest' }]);

  // A wrong key is turned away as on the app server.
  const c = await open(cf);
  c.ws.send(JSON.stringify({ type: 'join-room', roomId: 'cloudflare-room', roomJoinKey: 'x'.repeat(32) }));
  assert.strictEqual((await take(c, 'error')).message, 'Join unavailable');

  b.ws.close();
  assert.strictEqual((await take(a, 'peer-left')).peerId, joined.peerId);
  a.ws.close();
  c.ws.close();
}

// Stage 43: Ephera's relay through the site, as on the app server (server/test/relay.test.js):
// each session its own object, the tickets checked by the rooms that handed them out.
function openRelay(cf, ticket) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${cf.base.replace('http', 'ws')}/relay?s=${ticket.session}&t=${ticket.token}`);
    const pipe = { ws, got: [], closed: null };
    ws.on('message', (data, isBinary) => pipe.got.push(isBinary ? Buffer.from(data) : String(data)));
    ws.on('close', (code) => { pipe.closed = code; });
    ws.once('open', () => resolve(pipe));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
}

// Run locally, workerd ends the connection of a socket its Durable Object closed about ten
// seconds later (Cloudflare itself, within a few tens of milliseconds), and ws reports the
// close only once the connection has ended.
const RELAY_CLOSED_MS = 15_000;
// Long enough for workerd to put a quiet Durable Object to sleep.
const PIPE_ASLEEP_MS = 12_000;

async function waitFor(check, label, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await sleep(20);
  }
}

async function relaySession(cf, host, guest, guestId) {
  host.ws.send(JSON.stringify({ type: 'relay', to: guestId }));
  const a = await take(host, 'relay');
  const b = await take(guest, 'relay');
  assert.deepStrictEqual([a.role, b.role, a.session], ['a', 'b', b.session]);
  return { a, b };
}

async function checkRelay(cf) {
  const host = await open(cf);
  const guest = await open(cf);
  host.ws.send(JSON.stringify({ type: 'create-room', roomId: 'cloudflare-relay' }));
  const created = await take(host, 'room-created');
  guest.ws.send(JSON.stringify({ type: 'join-room', roomId: 'cloudflare-relay', roomJoinKey: created.roomJoinKey }));
  const joined = await take(guest, 'room-joined');
  await take(host, 'peer-joined');

  // Passed on as it is, both ways; text ends the session for both.
  let { a, b } = await relaySession(cf, host, guest, joined.peerId);
  assert.strictEqual((await fetch(`${cf.base}/relay?s=${a.session}&t=${a.token}`)).status, 404, 'not a socket');
  await assert.rejects(openRelay(cf, { session: a.session, token: 'x'.repeat(32) }), /HTTP 403/, 'unknown ticket');
  const A = await openRelay(cf, a);
  await assert.rejects(openRelay(cf, a), /HTTP 403/, 'a ticket shown twice');
  const B = await openRelay(cf, b);
  await waitFor(() => A.got[0] === RELAY_READY && B.got[0] === RELAY_READY, 'ready');
  A.ws.send(Buffer.from([1, 2, 3]));
  B.ws.send(Buffer.alloc(RELAY_MAX_MESSAGE_BYTES, 7));
  await waitFor(() => A.got.length === 2 && B.got.length === 2, 'both ways');
  assert.deepStrictEqual([...B.got[1]], [1, 2, 3]);
  assert.strictEqual(A.got[1].length, RELAY_MAX_MESSAGE_BYTES);
  A.ws.send('text');
  await waitFor(() => A.closed !== null && B.closed !== null, 'text refused', RELAY_CLOSED_MS);
  assert.deepStrictEqual([A.closed, B.closed], [RELAY_CLOSE_REFUSED, RELAY_CLOSE_REFUSED]);

  // One device leaves: the other hears it has gone.
  ({ a, b } = await relaySession(cf, host, guest, joined.peerId));
  const C = await openRelay(cf, a);
  const D = await openRelay(cf, b);
  await waitFor(() => C.got.length && D.got.length, 'ready again');
  D.ws.close();
  await waitFor(() => C.closed !== null, 'peer gone', RELAY_CLOSED_MS);
  assert.strictEqual(C.closed, RELAY_CLOSE_PEER_GONE);

  // Today's allowance: past it, the session ends and no new one starts. What was passed
  // before the session went quiet still counts after the pipe has been put to sleep: only
  // with it does the second report go past the allowance.
  ({ a, b } = await relaySession(cf, host, guest, joined.peerId));
  const E = await openRelay(cf, a);
  const F = await openRelay(cf, b);
  await waitFor(() => E.got.length && F.got.length, 'ready for the allowance');
  const beforeQuiet = RELAY_REPORT_EVERY - 100;
  for (let i = 0; i < beforeQuiet; i += 1) E.ws.send(Buffer.from([i & 0xff]));
  await waitFor(() => F.got.length === 1 + beforeQuiet, 'passed before the quiet');
  await sleep(PIPE_ASLEEP_MS);
  for (let i = 0; i < RELAY_REPORT_EVERY + 100; i += 1) F.ws.send(Buffer.from([i & 0xff]));
  await waitFor(() => E.closed !== null && F.closed !== null, 'allowance spent', 30_000);
  assert.deepStrictEqual([E.closed, F.closed], [RELAY_CLOSE_LIMIT, RELAY_CLOSE_LIMIT]);
  host.ws.send(JSON.stringify({ type: 'relay', to: joined.peerId }));
  assert.strictEqual((await take(host, 'relay-unavailable')).reason, 'limit');
  assert.strictEqual((await take(guest, 'relay-unavailable')).reason, 'limit');
  host.ws.close();
  guest.ws.close();
}

async function checkRefusals(cf) {
  const stranger = await open(cf, { origin: 'https://elsewhere.example' });
  assert.strictEqual(await closedWith(stranger), 1008, 'another site');

  const big = await open(cf);
  big.ws.send('x'.repeat(300 * 1024));
  assert.strictEqual(await closedWith(big), 1009, 'too large');

  const flood = await open(cf);
  for (let i = 0; i < 300; i += 1) flood.ws.send('{"type":"leave-room"}');
  assert.strictEqual(await closedWith(flood), 1008, 'too many messages');
}

async function checkPings(cf) {
  const alive = await open(cf);
  const silent = await open(cf, { answerPings: false });
  assert.strictEqual(await closedWith(silent, PING_MS * 4), 1001, 'a page that stopped answering');
  await sleep(PING_MS);
  assert.strictEqual(alive.closed, null, 'a page that answers stays');
  assert.ok(alive.pings >= 2, `pinged ${alive.pings} times`);
  alive.ws.close();
}

// The address reaches the rooms through Pages: devices behind one are grouped, and a device
// behind another is not.
async function checkNearby(cf) {
  const pages = [];
  for (const address of ['203.0.113.1', '203.0.113.2', '203.0.113.1']) pages.push(await open(cf, { address }));
  const ids = [];
  for (const page of pages) {
    page.ws.send(JSON.stringify({ type: 'nearby-join', device: 'computer' }));
    ids.push((await take(page, 'nearby-you')).id);
  }
  let peers = [];
  const deadline = Date.now() + 5000;
  while (!peers.includes(ids[0]) && Date.now() < deadline) {
    peers = ((await take(pages[2], 'nearby-peers')).peers || []).map((p) => p.id);
  }
  assert.deepStrictEqual(peers, [ids[0]], 'only the other device on this network');
  for (const page of pages) page.ws.close();
}

// Stage 46: the site says a visitor came through Tor in Ephera-Tor, from Cloudflare's own mark
// (country T1), and a visitor cannot say so itself: the header it writes is taken off. Told
// so, the rooms show that device to nobody nearby.
async function checkTor(cf) {
  const address = '203.0.113.9';
  const said = { 'Ephera-Tor': '1' };
  const pages = [await open(cf, { address, headers: said }), await open(cf, { address })];
  const ids = [];
  for (const page of pages) {
    page.ws.send(JSON.stringify({ type: 'nearby-join', device: 'phone' }));
    ids.push((await take(page, 'nearby-you')).id);
  }
  let peers = [];
  const deadline = Date.now() + 5000;
  while (!peers.includes(ids[0]) && Date.now() < deadline) {
    peers = ((await take(pages[1], 'nearby-peers')).peers || []).map((p) => p.id);
  }
  assert.deepStrictEqual(peers, [ids[0]], 'a visitor that says it came through Tor is grouped as any other');

  const tor = await open(cf, { base: cf.workerBase, address, headers: said });
  tor.ws.send(JSON.stringify({ type: 'nearby-join', device: 'phone' }));
  assert.deepStrictEqual(await take(tor, 'nearby-off'), { type: 'nearby-off', reason: 'tor' });
  await sleep(300);
  assert.ok(!tor.inbox.some((m) => m.type === 'nearby-you' || m.type === 'nearby-peers'), 'a device through Tor was grouped');
  pages[1].ws.send(JSON.stringify({ type: 'nearby-leave' }));
  pages[1].ws.send(JSON.stringify({ type: 'nearby-join', device: 'phone' }));
  await take(pages[1], 'nearby-you');
  peers = ((await take(pages[1], 'nearby-peers')).peers || []).map((p) => p.id);
  assert.ok(!peers.some((id) => !ids.includes(id)), 'a device through Tor was shown nearby');
  for (const page of [...pages, tor]) page.ws.close();
}

async function checkBadSettings() {
  const cf = await startSite({ ICE_SERVERS_JSON: 'not json' });
  try {
    assert.strictEqual((await fetch(`${cf.base}/healthz`)).status, 200);
    assert.strictEqual((await fetch(`${cf.base}/readyz`)).status, 503);
    assert.strictEqual((await fetch(`${cf.base}/runtime-config`)).status, 503);
  } finally {
    stop(cf);
  }
}

async function main() {
  console.log('--- STARTING CLOUDFLARE WORKER TESTS ---');
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-cloudflare.cjs'), '--worktree'], { stdio: 'inherit' });
  const cf = await startSite({ ICE_SERVERS_JSON: ICE, PING_INTERVAL_MS: String(PING_MS), RELAY_MESSAGES_PER_DAY: String(RELAY_ALLOWANCE) });
  const node = await startNode({ ICE_SERVERS_JSON: ICE });
  try {
    const count = await checkFiles(cf, node);
    console.log(`  same ${count} files, bytes and headers as the app server`);
    await checkNotServed(cf);
    await checkEndpoints(cf, node);
    console.log('  same answers to /healthz, /readyz, /runtime-config; nothing else served');
    await checkRooms(cf);
    console.log('  rooms, signals, refusals and departures over /signal');
    await checkRelay(cf);
    console.log('  the relay: tickets once each, messages both ways as they are, text, departures, the allowance');
    await checkRefusals(cf);
    console.log('  another site, a message too large and a flood are refused with the same codes');
    await checkPings(cf);
    console.log('  a page that stops answering pings is let go; one that answers stays');
    await checkNearby(cf);
    console.log('  devices on one network see each other, and only them');
    await checkTor(cf);
    console.log('  a device through Tor, as Cloudflare marks it, is shown to nobody nearby; nobody can claim it');
    await checkMoved(cf);
    console.log("  the Worker's own address sends visitors on to the site");
  } finally {
    stop(cf);
    stop(node);
  }
  await checkBadSettings();
  console.log('  a relay setting that cannot be read makes /readyz fail');
  console.log('--- CLOUDFLARE WORKER TESTS PASSED ---');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
