const assert = require('assert');
const http = require('http');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const SERVE_ENTRY = path.join(__dirname, '..', 'serve.js');

function withTimeout(promise, timeoutMs, label = 'timeout') {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label)), timeoutMs)),
  ]);
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.end();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

async function waitForPort(port, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    // eslint-disable-next-line no-await-in-loop
    if (await canConnect(port)) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timeout waiting for port ${port}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(() => resolve(addr.port));
    });
    s.on('error', reject);
  });
}

function httpGet(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: pathname,
    }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers || {},
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function startAppServer(extraEnv = null) {
  const port = await getFreePort();
  const out = [];
  const err = [];

  const proc = spawn(process.execPath, [SERVE_ENTRY], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      VERBOSE: '0',
      ICE_SERVERS_JSON: '',
      ICE_TRANSPORT_POLICY: '',
      TURN_URLS_JSON: '',
      TURN_AUTH_SECRET: '',
      TURN_TTL_SECONDS: '',
      ENFORCE_SAME_ORIGIN: '',
      RELAY: '',
      ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
    },
  });

  proc.stdout.on('data', (d) => {
    out.push(String(d));
    if (out.join('').length > 4096) out.shift();
  });
  proc.stderr.on('data', (d) => {
    err.push(String(d));
    if (err.join('').length > 4096) err.shift();
  });

  const exited = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));

  const ready = (async () => {
    await waitForPort(port, 5000);
    return null;
  })();

  const first = await Promise.race([exited, ready]);
  if (typeof first === 'number') {
    const msg = [
      `App server exited early with code ${first}.`,
      out.length ? `stdout:\n${out.join('')}` : '',
      err.length ? `stderr:\n${err.join('')}` : '',
    ].filter(Boolean).join('\n');
    throw new Error(msg);
  }

  async function stop() {
    if (proc.exitCode !== null) return;
    try { proc.kill('SIGINT'); } catch {}
    try {
      await withTimeout(exited, 5000, 'app server SIGINT timeout');
      return;
    } catch {}

    try { proc.kill('SIGKILL'); } catch {}
    await withTimeout(exited, 2000, 'app server SIGKILL timeout');
  }

  return { port, proc, stop };
}

async function assertStartFails(extraEnv = null) {
  let failed = false;
  try {
    const app = await startAppServer(extraEnv);
    await app.stop();
  } catch (err) {
    failed = true;
    assert.ok(String(err && err.message).includes('exited early'));
  }
  assert.strictEqual(failed, true);
}

function openClientRaw(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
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

function originFromWsUrl(url) {
  const parsed = new URL(url);
  const protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
  return `${protocol}//${parsed.host}`;
}

function openClient(url, options = {}) {
  const headers = {
    ...(options && options.headers ? options.headers : {}),
  };
  if (!Object.prototype.hasOwnProperty.call(headers, 'Origin') && !Object.prototype.hasOwnProperty.call(headers, 'origin')) {
    headers.Origin = originFromWsUrl(url);
  }

  return openClientRaw(url, {
    ...options,
    headers,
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

function waitForClose(ws) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve({ code: 1000, reason: '' });
    ws.once('close', (code, reason) => resolve({ code, reason: String(reason || '') }));
  });
}

function waitForSocketClose(socket) {
  return new Promise((resolve) => {
    if (!socket || socket.destroyed) return resolve();
    socket.once('close', () => resolve());
  });
}

async function createRoom(ws, roomId, label = 'create ack') {
  ws.send(JSON.stringify({ type: 'create-room', roomId }));
  const created = await withTimeout(nextJsonMessage(ws), 2000, label);
  assert.strictEqual(created.type, 'room-created');
  assert.strictEqual(created.roomId, roomId);
  assert.strictEqual(typeof created.roomJoinKey, 'string');
  assert.ok(created.roomJoinKey.length >= 16);
  return created;
}

async function testStaticHeadersAndPathGuards() {
  const app = await startAppServer();
  try {
    const index = await httpGet(app.port, '/');
    assert.strictEqual(index.status, 200);
    assert.ok((index.headers['content-type'] || '').includes('text/html'));
    assert.strictEqual(index.headers['cache-control'], 'no-store');
    assert.strictEqual(index.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(index.headers['referrer-policy'], 'no-referrer');

    const csp = String(index.headers['content-security-policy'] || '');
    assert.ok(csp.includes("default-src 'self'"));
    assert.ok(csp.includes("connect-src 'self' ws: wss:"));

    const missing = await httpGet(app.port, '/does-not-exist.js');
    assert.strictEqual(missing.status, 404);
    assert.strictEqual(missing.headers['cache-control'], 'no-store');
    assert.strictEqual(missing.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(missing.headers['referrer-policy'], 'no-referrer');

    const traversal = await httpGet(app.port, '/%2e%2e/%2e%2e/etc/passwd');
    // Depending on path normalization details this can be rejected as 400
    // or normalized to a missing in-root path as 404. Either is safe.
    assert.ok(traversal.status === 400 || traversal.status === 404);
    assert.strictEqual(traversal.headers['cache-control'], 'no-store');
    assert.strictEqual(traversal.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(traversal.headers['referrer-policy'], 'no-referrer');
  } finally {
    await app.stop();
  }
}

function httpRequest(port, method, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers || {},
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// Regression: `GET /%00` used to throw inside the request handler and take the
// whole process (and every RAM-only room with it) down.
async function testHostileStaticPathsNeverCrashServer() {
  const app = await startAppServer();
  try {
    const hostile = [
      '/%00',
      '/app.js%00',
      '/%E0%A4%A',
      '/%',
      '/..%2f..%2fpackage.json',
      '/..%5c..%5cserver%5cserve.js',
      `/${'a'.repeat(4000)}`,
    ];

    for (const p of hostile) {
      // eslint-disable-next-line no-await-in-loop
      const res = await httpGet(app.port, p);
      assert.strictEqual(res.status, 400, `${p} should be rejected as a bad request`);
      assert.strictEqual(res.headers['cache-control'], 'no-store');
      assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
      assert.strictEqual(app.proc.exitCode, null, `app server died after ${p}`);
    }

    for (const p of ['/test/run-all.js', '/premium-dashboard/src/App.jsx', '/package.json', '/.env']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await httpGet(app.port, p);
      assert.strictEqual(res.status, 404, `${p} must not be public`);
    }

    const post = await httpRequest(app.port, 'POST', '/');
    assert.strictEqual(post.status, 405);
    assert.strictEqual(post.headers.allow, 'GET, HEAD');

    const head = await httpRequest(app.port, 'HEAD', '/app.js');
    assert.strictEqual(head.status, 200);
    assert.strictEqual(head.body, '');
    assert.ok(Number(head.headers['content-length']) > 0);

    // Still alive and still serving the app after all of the above.
    const health = await httpGet(app.port, '/healthz');
    assert.strictEqual(health.status, 200);
    const appJs = await httpGet(app.port, '/app.js');
    assert.strictEqual(appJs.status, 200);
    assert.ok((appJs.headers['content-type'] || '').includes('text/javascript'));
    assert.strictEqual(app.proc.exitCode, null);
  } finally {
    await app.stop();
  }
}

async function testGracefulShutdownWithHungConnection() {
  const app = await startAppServer({ SHUTDOWN_GRACE_MS: '200' });
  const socket = net.connect({ host: '127.0.0.1', port: app.port });

  try {
    await withTimeout(new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    }), 2000, 'hung socket connect');

    // Deliberately keep an incomplete request open so graceful shutdown must force-close.
    socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${app.port}\r\nConnection: keep-alive\r\n`);

    const startedAt = Date.now();
    await app.stop();
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 4000, `Expected forced shutdown under 4000ms, got ${elapsed}ms`);

    await withTimeout(waitForSocketClose(socket), 2000, 'hung socket close');
  } finally {
    try { socket.destroy(); } catch {}
  }
}

async function testSameOriginSignalingOverAppServer() {
  const app = await startAppServer();
  const url = `ws://127.0.0.1:${app.port}`;

  try {
    const a = await openClient(url);
    const b = await openClient(url);

    const created = await createRoom(a, 'room-app-server', 'create ack');
    assert.strictEqual(created.peerCount, 1);

    const joinedP = withTimeout(nextJsonMessage(b), 2000, 'join ack');
    const peerJoinedP = withTimeout(nextJsonMessage(a), 2000, 'peer joined notify');
    b.send(JSON.stringify({ type: 'join-room', roomId: 'room-app-server', roomJoinKey: created.roomJoinKey }));

    const joined = await joinedP;
    assert.strictEqual(joined.type, 'room-joined');
    assert.strictEqual(joined.peerCount, 2);

    const peerJoined = await peerJoinedP;
    assert.strictEqual(peerJoined.type, 'peer-joined');

    a.send(JSON.stringify({ type: 'signal', payload: { sdp: 'fake-offer' } }));
    const relayed = await withTimeout(nextJsonMessage(b), 2000, 'signal relay');
    assert.strictEqual(relayed.type, 'signal');
    assert.deepStrictEqual(relayed.payload, { sdp: 'fake-offer' });

    try { a.close(); } catch {}
    try { b.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'close a');
    await withTimeout(waitForClose(b), 1000, 'close b');
  } finally {
    await app.stop();
  }
}

async function testDefaultSameOriginPolicyOnAppServer() {
  const app = await startAppServer();
  const url = `ws://127.0.0.1:${app.port}`;

  try {
    const noOrigin = new WebSocket(url);
    const noOriginClosed = await withTimeout(waitForClose(noOrigin), 2000, 'app-server no-origin close');
    assert.ok(noOriginClosed.code === 1008 || noOriginClosed.code === 1006);

    const bad = new WebSocket(url, { headers: { Origin: 'http://evil.example' } });
    const badClosed = await withTimeout(waitForClose(bad), 2000, 'app-server bad-origin close');
    assert.ok(badClosed.code === 1008 || badClosed.code === 1006);

    const ok = await openClient(url);
    await createRoom(ok, 'room-origin-policy', 'origin-policy create');
    try { ok.close(); } catch {}
    await withTimeout(waitForClose(ok), 1000, 'origin-policy close');
  } finally {
    await app.stop();
  }
}

function httpGetWithHeaders(port, pathname, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathname, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers || {} }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function testStrictTransportOnlyForRealHttpsHosts() {
  const app = await startAppServer();
  const hsts = 'strict-transport-security';

  try {
    // Behind a TLS-terminating proxy, on a real host name: keep the browser on HTTPS.
    const proxied = await httpGetWithHeaders(app.port, '/index.html', { Host: 'files.example', 'X-Forwarded-Proto': 'https' });
    assert.strictEqual(proxied.status, 200);
    assert.strictEqual(proxied.headers[hsts], 'max-age=31536000');

    // Plain HTTP: the header would be ignored, and must not be claimed.
    const plain = await httpGetWithHeaders(app.port, '/index.html', { Host: 'files.example' });
    assert.strictEqual(plain.headers[hsts], undefined);

    // Never for localhost or an address: it would apply to every other port there.
    for (const host of ['localhost:8443', `127.0.0.1:${app.port}`, '[::1]:8443', 'dev.localhost']) {
      const local = await httpGetWithHeaders(app.port, '/index.html', { Host: host, 'X-Forwarded-Proto': 'https' });
      assert.strictEqual(local.headers[hsts], undefined, `unexpected HSTS for ${host}`);
    }

    // Error responses carry it too.
    const missing = await httpGetWithHeaders(app.port, '/nope.txt', { Host: 'files.example', 'X-Forwarded-Proto': 'https' });
    assert.strictEqual(missing.status, 404);
    assert.strictEqual(missing.headers[hsts], 'max-age=31536000');
  } finally {
    await app.stop();
  }
}

async function testOldAddressMovesOn() {
  // Stage 35: a visitor to the old address is sent to the new one with the same path and
  // query, and only there; the health checks still answer at the old address.
  const app = await startAppServer();
  const old = { Host: 'ephera.onrender.com', 'X-Forwarded-Proto': 'https' };
  const newHome = /^https:\/\/(?!ephera\.onrender\.com)[a-z0-9.-]+\//;

  try {
    const moved = await httpGetWithHeaders(app.port, '/?role=join&roomId=e2e-1', old);
    assert.strictEqual(moved.status, 308);
    assert.match(moved.headers.location, newHome);
    assert.ok(moved.headers.location.endsWith('/?role=join&roomId=e2e-1'), moved.headers.location);
    assert.strictEqual(moved.headers['cache-control'], 'no-store');
    assert.strictEqual(moved.headers['strict-transport-security'], 'max-age=31536000');

    const file = await httpGetWithHeaders(app.port, '/app.js', { Host: 'EPHERA.ONRENDER.COM:443' });
    assert.strictEqual(file.status, 308);
    assert.ok(file.headers.location.endsWith('/app.js'), file.headers.location);

    // A request that names a whole address does not choose where it is sent.
    const sneaky = await httpGetWithHeaders(app.port, 'http://elsewhere.example/x', old);
    assert.strictEqual(sneaky.status, 308);
    assert.match(sneaky.headers.location, newHome);
    assert.ok(!sneaky.headers.location.includes('elsewhere'), sneaky.headers.location);

    for (const pathname of ['/healthz', '/readyz']) {
      const health = await httpGetWithHeaders(app.port, pathname, old);
      assert.strictEqual(health.status, 200, pathname);
    }
    const elsewhere = await httpGetWithHeaders(app.port, '/index.html', { Host: 'files.example' });
    assert.strictEqual(elsewhere.status, 200);
  } finally {
    await app.stop();
  }
}

async function testRefusedWebSocketCannotStopAppServer() {
  // The default policy refuses a WebSocket without a same-origin Origin header. A refused
  // socket that then sends a frame with a reserved opcode used to stop the whole process.
  const app = await startAppServer();

  try {
    const socket = net.connect({ host: '127.0.0.1', port: app.port });
    socket.on('error', () => {});
    const closed = waitForSocketClose(socket);

    const statusLine = await withTimeout(new Promise((resolve) => {
      let head = '';
      socket.on('data', (chunk) => {
        head += chunk.toString('latin1');
        if (head.includes('\r\n\r\n')) resolve(head.split('\r\n')[0]);
      });
      socket.once('connect', () => {
        socket.write([
          'GET / HTTP/1.1',
          `Host: 127.0.0.1:${app.port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'));
      });
    }), 2000, 'refused upgrade response');
    assert.ok(statusLine.includes(' 101 '), `expected an upgrade, got "${statusLine}"`);

    // Masked frame, FIN set, reserved opcode 0x3, one byte of payload.
    socket.write(Buffer.from([0x83, 0x81, 0x00, 0x00, 0x00, 0x00, 0x78]));

    // The server drops the connection itself, and keeps running.
    await withTimeout(closed, 2500, 'refused socket was not dropped');
    assert.strictEqual(app.proc.exitCode, null, 'app server exited after a refused WebSocket sent a bad frame');
    const health = await httpGet(app.port, '/healthz');
    assert.strictEqual(health.status, 200);

    const ok = await openClient(`ws://127.0.0.1:${app.port}`);
    await createRoom(ok, 'room-after-refused-frame', 'create after refused frame');
    try { ok.close(); } catch {}
    await withTimeout(waitForClose(ok), 1000, 'close after refused frame');
  } finally {
    await app.stop();
  }
}

async function testDisableSameOriginPolicyOverride() {
  const app = await startAppServer({ ENFORCE_SAME_ORIGIN: '0' });
  const url = `ws://127.0.0.1:${app.port}`;

  try {
    const a = await openClientRaw(url);
    await createRoom(a, 'room-origin-override', 'origin-override create');

    try { a.close(); } catch {}
    await withTimeout(waitForClose(a), 1000, 'origin-override close');
  } finally {
    await app.stop();
  }
}

// Stage 43: /relay is served next to /signal, and RELAY=off takes it away along with the
// relay flag in /runtime-config.
async function relayAnswer(port) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/relay?s=${'A'.repeat(22)}&t=${'B'.repeat(32)}`);
    ws.once('unexpected-response', (_req, res) => { resolve(res.statusCode); ws.terminate(); });
    ws.once('open', () => { resolve(101); ws.terminate(); });
    ws.once('error', () => resolve(0));
  });
}

async function testRelaySwitch() {
  const on = await startAppServer();
  try {
    assert.strictEqual(JSON.parse((await httpGet(on.port, '/runtime-config')).body).relay, true);
    assert.strictEqual(await relayAnswer(on.port), 403, 'an unknown ticket is refused');
  } finally {
    await on.stop();
  }
  const off = await startAppServer({ RELAY: 'off' });
  try {
    assert.ok(!('relay' in JSON.parse((await httpGet(off.port, '/runtime-config')).body)));
    assert.strictEqual(await relayAnswer(off.port), 404, 'no relay');
  } finally {
    await off.stop();
  }
}

async function testHealthAndRuntimeConfigEndpoints() {
  const app = await startAppServer({
    ICE_SERVERS_JSON: JSON.stringify([
      { urls: 'stun:stun.example.net:3478' },
      {
        urls: ['turn:turn.example.net:3478', 'turns:turn.example.net:5349'],
        username: 'alpha-user',
        credential: 'alpha-pass',
      },
    ]),
    ICE_TRANSPORT_POLICY: 'relay',
  });

  try {
    const health = await httpGet(app.port, '/healthz');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.headers['cache-control'], 'no-store');
    assert.strictEqual(health.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(health.headers['referrer-policy'], 'no-referrer');
    assert.ok((health.headers['content-type'] || '').includes('application/json'));

    const healthObj = JSON.parse(health.body || '{}');
    assert.strictEqual(healthObj.ok, true);
    assert.strictEqual(healthObj.service, 'ephera-app');

    const ready = await httpGet(app.port, '/readyz');
    assert.strictEqual(ready.status, 200);
    assert.ok((ready.headers['content-type'] || '').includes('application/json'));
    const readyObj = JSON.parse(ready.body || '{}');
    assert.strictEqual(readyObj.ok, true);
    assert.strictEqual(readyObj.signalingReady, true);
    assert.strictEqual(readyObj.stopping, false);

    const runtime = await httpGet(app.port, '/runtime-config');
    assert.strictEqual(runtime.status, 200);
    assert.strictEqual(runtime.headers['cache-control'], 'no-store');
    assert.strictEqual(runtime.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(runtime.headers['referrer-policy'], 'no-referrer');
    assert.ok((runtime.headers['content-type'] || '').includes('application/json'));

    const runtimeObj = JSON.parse(runtime.body || '{}');
    assert.strictEqual(runtimeObj.v, 1);
    // Stage 43: Ephera's own relay is on unless RELAY=off.
    assert.strictEqual(runtimeObj.relay, true);
    assert.strictEqual(runtimeObj.icePolicy, 'relay');
    assert.ok(Array.isArray(runtimeObj.iceServers));
    assert.strictEqual(runtimeObj.iceServers.length, 2);
    assert.strictEqual(runtimeObj.iceServers[0].urls, 'stun:stun.example.net:3478');
    assert.deepStrictEqual(runtimeObj.iceServers[1].urls, [
      'turn:turn.example.net:3478',
      'turns:turn.example.net:5349',
    ]);
    assert.strictEqual(runtimeObj.iceServers[1].username, 'alpha-user');
    assert.strictEqual(runtimeObj.iceServers[1].credential, 'alpha-pass');
  } finally {
    await app.stop();
  }
}

async function testRuntimeConfigDynamicTurnCredentials() {
  const turnSecret = 'turn-shared-secret-alpha';
  const ttlSeconds = 120;
  const app = await startAppServer({
    ICE_SERVERS_JSON: JSON.stringify([
      { urls: 'stun:stun.example.net:3478' },
    ]),
    TURN_URLS_JSON: JSON.stringify([
      'turn:turn.example.net:3478?transport=udp',
      'turns:turn.example.net:5349?transport=tcp',
    ]),
    TURN_AUTH_SECRET: turnSecret,
    TURN_TTL_SECONDS: String(ttlSeconds),
    ICE_TRANSPORT_POLICY: 'relay',
  });

  try {
    const first = await httpGet(app.port, '/runtime-config');
    const second = await httpGet(app.port, '/runtime-config');

    assert.strictEqual(first.status, 200);
    assert.strictEqual(second.status, 200);

    const cfgA = JSON.parse(first.body || '{}');
    const cfgB = JSON.parse(second.body || '{}');

    assert.strictEqual(cfgA.v, 1);
    assert.strictEqual(cfgA.icePolicy, 'relay');
    assert.ok(Array.isArray(cfgA.iceServers));
    assert.strictEqual(cfgA.iceServers.length, 2);
    assert.strictEqual(cfgA.iceServers[0].urls, 'stun:stun.example.net:3478');

    const turnA = cfgA.iceServers[1];
    const turnB = cfgB.iceServers[1];
    assert.deepStrictEqual(turnA.urls, [
      'turn:turn.example.net:3478?transport=udp',
      'turns:turn.example.net:5349?transport=tcp',
    ]);

    assert.ok(typeof turnA.username === 'string');
    assert.ok(/^\d+:[0-9a-f]{16}$/.test(turnA.username));

    const expectedCredA = crypto.createHmac('sha1', turnSecret).update(turnA.username).digest('base64');
    assert.strictEqual(turnA.credential, expectedCredA);

    const nowSeconds = Math.floor(Date.now() / 1000);
    const expiresA = Number(turnA.username.split(':')[0]);
    assert.ok(Number.isFinite(expiresA));
    assert.ok(expiresA >= (nowSeconds + ttlSeconds - 3));
    assert.ok(expiresA <= (nowSeconds + ttlSeconds + 3));

    // Fresh runtime-config calls should rotate username/credential.
    assert.notStrictEqual(turnB.username, turnA.username);
    assert.notStrictEqual(turnB.credential, turnA.credential);
    const expectedCredB = crypto.createHmac('sha1', turnSecret).update(turnB.username).digest('base64');
    assert.strictEqual(turnB.credential, expectedCredB);
  } finally {
    await app.stop();
  }
}

async function testInvalidDynamicTurnEnvFailsFast() {
  await assertStartFails({
    TURN_AUTH_SECRET: 'secret-only',
  });

  await assertStartFails({
    TURN_URLS_JSON: JSON.stringify(['turn:turn.example.net:3478']),
  });

  await assertStartFails({
    TURN_URLS_JSON: JSON.stringify(['turn:turn.example.net:3478']),
    TURN_AUTH_SECRET: 'secret',
    TURN_TTL_SECONDS: '10',
  });

  await assertStartFails({
    TURN_URLS_JSON: JSON.stringify(['stun:stun.example.net:3478']),
    TURN_AUTH_SECRET: 'secret',
  });

  await assertStartFails({
    TURN_URLS_JSON: JSON.stringify(['turn:turn.example.net:3478']),
    TURN_AUTH_SECRET: 'change-me-secret',
  });

  await assertStartFails({
    TURN_URLS_JSON: JSON.stringify(['turn:turn.example.net:3478']),
    TURN_AUTH_SECRET: 'short-secret',
  });

  await assertStartFails({
    SHUTDOWN_GRACE_MS: '-1',
  });

  await assertStartFails({
    RELAY: 'maybe',
  });

  await assertStartFails({
    SHUTDOWN_GRACE_MS: 'not-a-number',
  });
}

async function runServeTestSuite() {
  await testStaticHeadersAndPathGuards();
  await testHostileStaticPathsNeverCrashServer();
  await testGracefulShutdownWithHungConnection();
  await testDefaultSameOriginPolicyOnAppServer();
  await testStrictTransportOnlyForRealHttpsHosts();
  await testOldAddressMovesOn();
  await testRefusedWebSocketCannotStopAppServer();
  await testDisableSameOriginPolicyOverride();
  await testHealthAndRuntimeConfigEndpoints();
  await testRelaySwitch();
  await testRuntimeConfigDynamicTurnCredentials();
  await testInvalidDynamicTurnEnvFailsFast();
  await testSameOriginSignalingOverAppServer();
}

module.exports = {
  runServeTestSuite,
};
