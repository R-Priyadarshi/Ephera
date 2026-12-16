/**
 * The Cloudflare copy against the app server (Stage 35).
 *
 * Runs the Worker in Cloudflare's own runtime on this machine (`wrangler dev`, no account
 * needed) next to server/serve.js, and checks that a visitor cannot tell them apart: the same
 * files with the same bytes and headers, the same answers, and the same rooms over /signal,
 * down to the close codes. The signaling rules themselves are tested in server/test.
 */

'use strict';

const assert = require('assert');
const { execFileSync } = require('child_process');
const path = require('path');
const WebSocket = require('../../server/node_modules/ws');
const { listStaticFiles } = require('../../server/static');
const { SECURITY_HEADERS, STRICT_TRANSPORT_SECURITY } = require('../../server/security-headers');
const { sleep, startWorker, startNode, stop } = require('./servers.cjs');

const ROOT = path.join(__dirname, '..', '..');
const PING_MS = 1200;
const ICE = JSON.stringify([{ urls: 'stun:stun.example.org:3478' }, { urls: ['turn:turn.example.org:3478'], username: 'u', credential: 'c' }]);

function securityHeadersOf(res) {
  return Object.fromEntries(Object.keys(SECURITY_HEADERS).map((name) => [name, res.headers.get(name)]));
}

async function checkFiles(cf, node) {
  const files = listStaticFiles(path.join(ROOT, 'client'));
  assert.ok(files.length >= 40, `only ${files.length} files`);
  for (const file of files) {
    const url = file === 'index.html' ? '/' : `/${file}`;
    const [a, b] = await Promise.all([fetch(cf.base + url), fetch(node.base + url)]);
    assert.strictEqual(a.status, 200, `${url} on Cloudflare: ${a.status}`);
    assert.strictEqual(b.status, 200, `${url} on Node: ${b.status}`);
    assert.ok(Buffer.from(await a.arrayBuffer()).equals(Buffer.from(await b.arrayBuffer())), `${url}: bytes differ`);
    assert.strictEqual(a.headers.get('content-type'), b.headers.get('content-type'), `${url}: content type`);
    assert.deepStrictEqual(securityHeadersOf(a), SECURITY_HEADERS, `${url}: headers on Cloudflare`);
    assert.deepStrictEqual(securityHeadersOf(b), SECURITY_HEADERS, `${url}: headers on Node`);
    assert.strictEqual(a.headers.get('strict-transport-security'), STRICT_TRANSPORT_SECURITY, `${url}: HSTS`);
  }
  return files.length;
}

async function checkNotServed(cf) {
  for (const url of ['/nope', '/test/run-all.js', '/premium-dashboard/package.json', '/package.json', '/_headers', '/.gitignore', '/signal']) {
    const res = await fetch(cf.base + url);
    assert.strictEqual(res.status, 404, `${url}: ${res.status}`);
    assert.strictEqual(await res.text(), 'Not Found', url);
    assert.deepStrictEqual(securityHeadersOf(res), SECURITY_HEADERS, `${url}: headers`);
  }
  const post = await fetch(`${cf.base}/nope`, { method: 'POST' });
  assert.strictEqual(post.status, 405);
  assert.strictEqual(post.headers.get('allow'), 'GET, HEAD');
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

// A page's socket, with every message it receives kept in order.
function open(cf, { origin = cf.base, answerPings = true } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${cf.base.replace('http', 'ws')}/signal`, { headers: { Origin: origin } });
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

async function checkNearby(cf) {
  const a = await open(cf);
  const b = await open(cf);
  a.ws.send(JSON.stringify({ type: 'nearby-join', device: 'phone' }));
  const me = await take(a, 'nearby-you');
  b.ws.send(JSON.stringify({ type: 'nearby-join', device: 'computer' }));
  await take(b, 'nearby-you');
  let seen = [];
  const deadline = Date.now() + 5000;
  while (!seen.length && Date.now() < deadline) {
    seen = ((await take(b, 'nearby-peers')).peers || []).filter((p) => p.id === me.id);
  }
  assert.strictEqual(seen.length, 1, 'the other device on this network');
  a.ws.close();
  b.ws.close();
}

async function checkBadSettings() {
  const cf = await startWorker({ ICE_SERVERS_JSON: 'not json' });
  try {
    assert.strictEqual((await fetch(`${cf.base}/healthz`)).status, 200);
    assert.strictEqual((await fetch(`${cf.base}/readyz`)).status, 503);
    assert.strictEqual((await fetch(`${cf.base}/runtime-config`)).status, 503);
  } finally {
    stop(cf.proc);
  }
}

async function main() {
  console.log('--- STARTING CLOUDFLARE WORKER TESTS ---');
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-cloudflare.cjs'), '--worktree'], { stdio: 'inherit' });
  const cf = await startWorker({ ICE_SERVERS_JSON: ICE, PING_INTERVAL_MS: String(PING_MS) });
  const node = await startNode({ ICE_SERVERS_JSON: ICE });
  try {
    const count = await checkFiles(cf, node);
    console.log(`  same ${count} files, bytes and headers as the app server`);
    await checkNotServed(cf);
    await checkEndpoints(cf, node);
    console.log('  same answers to /healthz, /readyz, /runtime-config; nothing else served');
    await checkRooms(cf);
    console.log('  rooms, signals, refusals and departures over /signal');
    await checkRefusals(cf);
    console.log('  another site, a message too large and a flood are refused with the same codes');
    await checkPings(cf);
    console.log('  a page that stops answering pings is let go; one that answers stays');
    await checkNearby(cf);
    console.log('  devices on one network see each other');
  } finally {
    stop(cf.proc);
    stop(node.proc);
  }
  await checkBadSettings();
  console.log('  a relay setting that cannot be read makes /readyz fail');
  console.log('--- CLOUDFLARE WORKER TESTS PASSED ---');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
