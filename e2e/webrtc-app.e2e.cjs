/* eslint-disable no-console */
/**
 * Ephera WebRTC E2E (headless Chrome)
 *
 * Verifies:
 * - server/index.js signaling works
 * - client/index.html + client/app.js wiring works
 * - real WebRTC DataChannel opens between two browser pages
 * - a file can be streamed from sender to receiver (receiver discards)
 *
 * This is a local automation check. No GitHub push.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createSignalingServer } = require('../server/signaling');
const { hears, letWorkletsRun, speaksEvenly } = require('./browsers.cjs');
const { attachTextProbe, writeTextProbe } = require('./text-probe.cjs');

const ROOT = path.join(__dirname, '..');
const CLIENT_DIR = path.join(ROOT, 'client');
const SERVER_ENTRY = path.join(ROOT, 'server', 'index.js');
const APP_SERVER_ENTRY = path.join(ROOT, 'server', 'serve.js');
const DEV_SECURE_ENTRY = path.join(ROOT, 'dev-secure.js');

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html': return 'text/html; charset=utf-8';
    case '.js': return 'text/javascript; charset=utf-8';
    case '.css': return 'text/css; charset=utf-8';
    case '.json': return 'application/json; charset=utf-8';
    case '.svg': return 'image/svg+xml';
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.wasm': return 'application/wasm';
    default: return 'application/octet-stream';
  }
}

function safeResolve(urlPath) {
  const raw = decodeURIComponent((urlPath || '/').split('?')[0] || '/');
  const rel = raw === '/' ? '/index.html' : raw;
  const p = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
  const full = path.join(CLIENT_DIR, p);
  if (!full.startsWith(CLIENT_DIR)) return null;
  return full;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseBool(raw, fallback = false) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (value === '1' || value === 'true' || value === 'yes' || value === 'on') return true;
  if (value === '0' || value === 'false' || value === 'no' || value === 'off') return false;
  return fallback;
}

function normalizeHttpBaseUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid E2E_APP_BASE_URL: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`E2E_APP_BASE_URL must start with http:// or https:// (got ${parsed.protocol})`);
  }
  parsed.hash = '';
  parsed.search = '';
  const normalized = parsed.toString();
  return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

function normalizeSignalUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid E2E_SIGNAL_URL: ${value}`);
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`E2E_SIGNAL_URL must start with ws:// or wss:// (got ${parsed.protocol})`);
  }
  parsed.hash = '';
  return parsed.toString();
}

function generateRoomJoinKey(seed = '') {
  const entropy = `${Date.now()}-${Math.random().toString(16).slice(2)}-${seed}`;
  return `e2ejoin-${Buffer.from(entropy, 'utf8').toString('hex').slice(0, 48)}`;
}

async function createCdp(page) {
  const cdp = await page.context().newCDPSession(page);
  try { await cdp.send('Runtime.enable'); } catch {}
  return cdp;
}

async function getHeapUsedBytes(cdp) {
  try {
    const res = await cdp.send('Runtime.getHeapUsage');
    const used = res && Number.isFinite(res.usedSize) ? res.usedSize : 0;
    return used > 0 ? used : 0;
  } catch {
    return 0;
  }
}

async function forceGc(page) {
  const cdp = await page.context().newCDPSession(page);
  try { await cdp.send('Runtime.enable'); } catch {}
  try { await cdp.send('HeapProfiler.enable'); } catch {}

  for (let i = 0; i < 3; i++) {
    try { await cdp.send('HeapProfiler.collectGarbage'); } catch {}
    try { await cdp.send('Runtime.collectGarbage'); } catch {}
    // eslint-disable-next-line no-await-in-loop
    await sleep(50);
  }

  try { await cdp.detach(); } catch {}
}

function withTimeout(promise, timeoutMs) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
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
    await sleep(50);
  }
  throw new Error(`Timeout waiting for port ${port}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function startStaticServer() {
  const server = http.createServer((req, res) => {
    const filePath = safeResolve(req.url || '/');
    if (!filePath) {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }

      res.statusCode = 200;
      res.setHeader('Content-Type', contentType(filePath));
      res.setHeader('Cache-Control', 'no-store');
      res.end(data);
    });
  });

  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', resolve);
    server.on('error', reject);
  });

  const { port } = server.address();
  return { server, port };
}

async function startSignalingServer(port) {
  const out = [];
  const err = [];

  const proc = spawn(process.execPath, [SERVER_ENTRY], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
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

  // Wait for port open or early exit.
  const ready = (async () => {
    await waitForPort(port, 5000);
    return null;
  })();

  let first;
  try {
    first = await Promise.race([exited, ready]);
  } catch (e) {
    try { proc.kill('SIGKILL'); } catch {}
    throw e;
  }
  if (typeof first === 'number') {
    const msg = [
      `Signaling server exited early with code ${first}.`,
      out.length ? `stdout:\n${out.join('')}` : '',
      err.length ? `stderr:\n${err.join('')}` : '',
    ].filter(Boolean).join('\n');
    throw new Error(msg);
  }

  return { proc, exited };
}

async function startAppServer(port, extraEnv = null) {
  const out = [];
  const err = [];

  const proc = spawn(process.execPath, [APP_SERVER_ENTRY], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
      HOST: '127.0.0.1',
      PORT: String(port),
      VERBOSE: '0',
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

  let first;
  try {
    first = await Promise.race([exited, ready]);
  } catch (e) {
    try { proc.kill('SIGKILL'); } catch {}
    throw e;
  }
  if (typeof first === 'number') {
    const msg = [
      `App server exited early with code ${first}.`,
      out.length ? `stdout:\n${out.join('')}` : '',
      err.length ? `stderr:\n${err.join('')}` : '',
    ].filter(Boolean).join('\n');
    throw new Error(msg);
  }

  return { proc, exited };
}

async function startSecureDevServer(port) {
  const out = [];
  const err = [];

  const proc = spawn(process.execPath, [DEV_SECURE_ENTRY], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CLIENT_PORT: String(port),
      SIGNALING_PORT: String(port),
    },
  });

  proc.stdout.on('data', (d) => {
    out.push(String(d));
    if (out.join('').length > 8192) out.shift();
  });

  proc.stderr.on('data', (d) => {
    err.push(String(d));
    if (err.join('').length > 8192) err.shift();
  });

  const exited = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));

  const ready = (async () => {
    await waitForPort(port, 10_000);
    return null;
  })();

  let first;
  try {
    first = await Promise.race([exited, ready]);
  } catch (e) {
    try { proc.kill('SIGKILL'); } catch {}
    throw e;
  }
  if (typeof first === 'number') {
    const msg = [
      `Secure dev server exited early with code ${first}.`,
      out.length ? `stdout:\n${out.join('')}` : '',
      err.length ? `stderr:\n${err.join('')}` : '',
    ].filter(Boolean).join('\n');
    throw new Error(msg);
  }

  return { proc, exited };
}

// Filled in by watchPage() inside run(); read when the run fails.
const lastWaitFailure = { at: null, error: null, pages: null };

async function run() {
  const { chromium } = require('playwright-core');

  const chromePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
  if (!fs.existsSync(chromePath)) {
    throw new Error(`Chrome not found at ${chromePath} (set CHROME_PATH)`);
  }

  const PERF = process.env.E2E_PERF === '1' || process.env.E2E_PERF === 'true';
  const SOAK = process.env.E2E_SOAK === '1' || process.env.E2E_SOAK === 'true';
  const FAST = process.env.E2E_FAST === '1' || process.env.E2E_FAST === 'true';
  const remoteFlag = parseBool(process.env.E2E_REMOTE, false);
  const REMOTE_APP_BASE_URL = normalizeHttpBaseUrl(process.env.E2E_APP_BASE_URL || process.env.E2E_BASE_URL || '');
  const REMOTE_SIGNAL_URL = normalizeSignalUrl(process.env.E2E_SIGNAL_URL || '');
  const REMOTE_IGNORE_HTTPS_ERRORS = parseBool(process.env.E2E_REMOTE_IGNORE_HTTPS_ERRORS, true);
  const REMOTE_MODE = remoteFlag || !!REMOTE_APP_BASE_URL;
  const REMOTE_WAIT_TIMEOUT_MS = (() => {
    const raw = Number(process.env.E2E_REMOTE_WAIT_TIMEOUT_MS || 60_000);
    if (!Number.isFinite(raw) || raw <= 0) return 60_000;
    return Math.min(5 * 60_000, Math.max(20_000, Math.floor(raw)));
  })();
  const e2eTimeout = (localTimeoutMs) => REMOTE_MODE
    ? Math.max(localTimeoutMs, REMOTE_WAIT_TIMEOUT_MS)
    : localTimeoutMs;
  const RELAY_RUNTIME = process.env.E2E_RELAY_RUNTIME === '1' || process.env.E2E_RELAY_RUNTIME === 'true';
  const RELAY_REQUIRED = process.env.E2E_RELAY_REQUIRED === '1' || process.env.E2E_RELAY_REQUIRED === 'true';
  const RELAY_TURN_URL = String(process.env.E2E_TURN_URL || '').trim();
  const RELAY_TURN_URL_TCP = String(process.env.E2E_TURN_URL_TCP || '').trim();
  const RELAY_TURN_USERNAME = String(process.env.E2E_TURN_USERNAME || process.env.E2E_TURN_USER || '').trim();
  const RELAY_TURN_CREDENTIAL = String(process.env.E2E_TURN_CREDENTIAL || process.env.E2E_TURN_PASS || '').trim();
  const RELAY_TURN_AUTH_SECRET = String(process.env.E2E_TURN_AUTH_SECRET || '').trim();
  const RELAY_TURN_TTL_SECONDS_RAW = String(process.env.E2E_TURN_TTL_SECONDS || '').trim();
  const relayHasStaticCreds = !!(RELAY_TURN_USERNAME && RELAY_TURN_CREDENTIAL);
  const relayHasDynamicSecret = !!RELAY_TURN_AUTH_SECRET;
  const relayUseDynamicCredentials = relayHasDynamicSecret;
  const relayUseStaticCredentials = !relayUseDynamicCredentials && relayHasStaticCreds;

  const relayTurnTtlSeconds = (() => {
    if (!RELAY_TURN_TTL_SECONDS_RAW) return 600;
    const raw = Number(RELAY_TURN_TTL_SECONDS_RAW);
    if (!Number.isFinite(raw)) {
      throw new Error('Invalid E2E_TURN_TTL_SECONDS (must be a number between 30 and 86400).');
    }
    const n = Math.floor(raw);
    if (n < 30 || n > 86400) {
      throw new Error('Invalid E2E_TURN_TTL_SECONDS (must be between 30 and 86400).');
    }
    return n;
  })();

  if (RELAY_REQUIRED && !RELAY_RUNTIME) {
    throw new Error('E2E_RELAY_REQUIRED=1 requires E2E_RELAY_RUNTIME=1.');
  }

  if (REMOTE_MODE && !REMOTE_APP_BASE_URL) {
    throw new Error('Remote E2E requires E2E_APP_BASE_URL.');
  }

  if (REMOTE_MODE && RELAY_RUNTIME) {
    throw new Error('Remote E2E does not support E2E_RELAY_RUNTIME. Run relay validation locally.');
  }

  if (RELAY_RUNTIME) {
    if (!RELAY_TURN_URL) {
      throw new Error([
        'Relay runtime E2E requested but E2E_TURN_URL is missing.',
        'Required: E2E_TURN_URL.',
      ].join(' '));
    }
    if (relayHasDynamicSecret && relayHasStaticCreds) {
      throw new Error([
        'Relay runtime E2E config is ambiguous.',
        'Use dynamic TURN auth (E2E_TURN_AUTH_SECRET) OR static TURN auth',
        '(E2E_TURN_USERNAME + E2E_TURN_CREDENTIAL), not both.',
      ].join(' '));
    }
    if (!relayUseDynamicCredentials && !relayUseStaticCredentials) {
      throw new Error([
        'Relay runtime E2E requested but TURN auth config is incomplete.',
        'Use one mode:',
        '- Dynamic: E2E_TURN_AUTH_SECRET (recommended)',
        '- Static: E2E_TURN_USERNAME + E2E_TURN_CREDENTIAL',
      ].join(' '));
    }
  }
  const SOAK_IDLE_MS = (() => {
    if (!SOAK) return 0;
    const raw = Number(process.env.E2E_IDLE_MS || 60_000);
    if (!Number.isFinite(raw) || raw <= 0) return 60_000;
    return Math.min(30 * 60_000, Math.max(1000, Math.floor(raw)));
  })();
  const SOAK_CYCLES = (() => {
    if (!SOAK) return 0;
    const raw = Number(process.env.E2E_CYCLES || 20);
    if (!Number.isFinite(raw) || raw <= 0) return 20;
    return Math.min(200, Math.max(1, Math.floor(raw)));
  })();

  let staticServer = null;
  let sameOriginSignaling = null;
  let signaling = null;
  let appServer = null;
  let relayAppServer = null;
  let hideAppServer = null;
  let hideAppBaseUrl = '';
  let secureServer = null;
  let signalPort = null;
  let baseUrl = REMOTE_APP_BASE_URL;
  let signalUrl = REMOTE_SIGNAL_URL;
  let appBaseUrl = REMOTE_APP_BASE_URL;
  let relayAppBaseUrl = '';
  let secureBaseUrl = REMOTE_APP_BASE_URL;

  if (!REMOTE_MODE) {
    staticServer = await startStaticServer();
    sameOriginSignaling = createSignalingServer({ server: staticServer.server, pingIntervalMs: 0 });
    signalPort = await getFreePort();
    signaling = await startSignalingServer(signalPort);
    const appPort = await getFreePort();
    appServer = await startAppServer(appPort);
    const securePort = await getFreePort();
    secureServer = await startSecureDevServer(securePort);

    baseUrl = `http://127.0.0.1:${staticServer.port}`;
    signalUrl = `ws://127.0.0.1:${signalPort}`;
    appBaseUrl = `http://127.0.0.1:${appPort}`;
    secureBaseUrl = `https://127.0.0.1:${securePort}`;

    if (RELAY_RUNTIME) {
      const relayPort = await getFreePort();
      const relayUrls = [RELAY_TURN_URL];
      if (RELAY_TURN_URL_TCP) relayUrls.push(RELAY_TURN_URL_TCP);
      const relayEnv = {
        ICE_TRANSPORT_POLICY: 'relay',
      };
      if (relayUseDynamicCredentials) {
        relayEnv.TURN_URLS_JSON = JSON.stringify(relayUrls);
        relayEnv.TURN_AUTH_SECRET = RELAY_TURN_AUTH_SECRET;
        relayEnv.TURN_TTL_SECONDS = String(relayTurnTtlSeconds);
      } else {
        const relayIceServers = [
          {
            urls: relayUrls.length === 1 ? relayUrls[0] : relayUrls,
            username: RELAY_TURN_USERNAME,
            credential: RELAY_TURN_CREDENTIAL,
          },
        ];
        relayEnv.ICE_SERVERS_JSON = JSON.stringify(relayIceServers);
      }

      relayAppServer = await startAppServer(relayPort, relayEnv);
      relayAppBaseUrl = `http://127.0.0.1:${relayPort}`;

      // Stage 37: the same relay, offered but not forced and next to a STUN server, as on
      // the public site, so hiding has to leave the STUN server out.
      const hidePort = await getFreePort();
      const { ICE_TRANSPORT_POLICY: _forced, ...offeredEnv } = relayEnv;
      offeredEnv.ICE_SERVERS_JSON = JSON.stringify([
        { urls: String(relayUrls[0]).replace(/^turns?:/i, 'stun:').replace(/\?.*$/, '') },
        ...(offeredEnv.ICE_SERVERS_JSON ? JSON.parse(offeredEnv.ICE_SERVERS_JSON) : []),
      ]);
      hideAppServer = await startAppServer(hidePort, offeredEnv);
      hideAppBaseUrl = `http://127.0.0.1:${hidePort}`;
    }
  } else {
    console.log(`--- E2E MODE: REMOTE (${REMOTE_APP_BASE_URL}) ---`);
    if (REMOTE_SIGNAL_URL) {
      console.log(`--- E2E REMOTE SIGNAL OVERRIDE: ${REMOTE_SIGNAL_URL} ---`);
    } else {
      console.log('--- E2E REMOTE SIGNALING: same-origin default ---');
    }
  }

  const fileSize = 512 * 1024; // 512 KB
  const fileBuf = Buffer.allocUnsafe(fileSize);
  for (let i = 0; i < fileSize; i++) fileBuf[i] = i & 0xff;

  const fileSize2 = 128 * 1024; // 128 KB
  const fileBuf2 = Buffer.allocUnsafe(fileSize2);
  for (let i = 0; i < fileSize2; i++) fileBuf2[i] = (i * 7) & 0xff;

  function computeBufferDigest(buf) {
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum = (sum + buf[i]) >>> 0;
    return {
      size: buf.length >>> 0,
      sum: sum >>> 0,
      first16: Array.from(buf.subarray(0, 16)),
      last16: Array.from(buf.subarray(Math.max(0, buf.length - 16))),
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ephera-e2e-'));
  const filePathSingle = path.join(tmpDir, 'e2e.bin');
  const filePathA = path.join(tmpDir, 'a.bin');
  const filePathB = path.join(tmpDir, 'b.bin');
  const filePathCrash = path.join(tmpDir, 'crash.bin');
  const filePathPerfLarge = path.join(tmpDir, 'perf-large.bin');
  const folderBatchRoot = path.join(tmpDir, 'payload-folder');
  const folderBatchFileAPath = path.join(folderBatchRoot, 'docs', 'guide.bin');
  const folderBatchFileBPath = path.join(folderBatchRoot, 'media', 'clip.bin');
  const folderBatchRelA = 'payload-folder/docs/guide.bin';
  const folderBatchRelB = 'payload-folder/media/clip.bin';
  const folderBatchDigestA = computeBufferDigest(fileBuf);
  const folderBatchDigestB = computeBufferDigest(fileBuf2);
  fs.writeFileSync(filePathSingle, fileBuf);
  fs.writeFileSync(filePathA, fileBuf);
  fs.writeFileSync(filePathB, fileBuf2);
  fs.mkdirSync(path.dirname(folderBatchFileAPath), { recursive: true });
  fs.mkdirSync(path.dirname(folderBatchFileBPath), { recursive: true });
  fs.writeFileSync(folderBatchFileAPath, fileBuf);
  fs.writeFileSync(folderBatchFileBPath, fileBuf2);
  // Larger file to ensure the transfer is in-flight when signaling is killed.
  fs.writeFileSync(filePathCrash, Buffer.alloc(32 * 1024 * 1024, 0x5a));
  if (PERF) {
    // Manual gates ask for 100MB transfers. Keep this behind PERF mode
    // so default `npm run e2e` stays fast.
    fs.writeFileSync(filePathPerfLarge, Buffer.alloc(100 * 1024 * 1024, 0x33));
  }

  const browser = await chromium.launch({
    headless: true,
    executablePath: chromePath,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
    ],
  });

  try {
    const defaultContextOptions = (REMOTE_MODE && REMOTE_IGNORE_HTTPS_ERRORS)
      ? { ignoreHTTPSErrors: true }
      : {};

    // Test-only. The app catches a connection step that fails and ends that attempt
    // cleanly, so what the browser said is lost. Keep it, for the printout below.
    function recordConnectionErrors() {
      const errors = [];
      Object.defineProperty(window, '__epheraRtcErrors', { value: errors });
      const proto = window.RTCPeerConnection && window.RTCPeerConnection.prototype;
      if (!proto) return;
      for (const method of ['createOffer', 'createAnswer', 'setLocalDescription', 'setRemoteDescription']) {
        const original = proto[method];
        if (typeof original !== 'function') continue;
        proto[method] = function recorded(...args) {
          const result = original.apply(this, args);
          if (result && typeof result.catch === 'function') {
            const state = this.signalingState;
            result.catch((err) => {
              if (errors.length >= 20) return;
              errors.push(`${Math.round(performance.now())} ${method} in ${state}: ${err && err.name}: ${String(err && err.message).slice(0, 240)}`);
            });
          }
          return result;
        };
      }
    }

    async function newContext(extraOptions = null) {
      const merged = {
        ...defaultContextOptions,
        ...(extraOptions && typeof extraOptions === 'object' ? extraOptions : {}),
      };
      const context = await browser.newContext(merged);
      await context.addInitScript(recordConnectionErrors);
      await attachTextProbe(context);
      context.on('page', watchPage);
      return context;
    }

    // A wait that times out says nothing about why. Keep what every open page believed
    // at that moment; it is printed only if the run fails, so a timeout that a scenario
    // expects costs nothing.
    const openPages = new Set();
    const failedRequests = new WeakMap();
    function watchPage(page) {
      openPages.add(page);
      page.on('close', () => openPages.delete(page));
      const failed = [];
      failedRequests.set(page, failed);
      page.on('requestfailed', (request) => failed.push(`${request.url()}: ${request.failure()?.errorText}`));
      page.on('response', (response) => { if (response.status() >= 400) failed.push(`${response.url()}: ${response.status()}`); });
      const waitForFunction = page.waitForFunction.bind(page);
      page.waitForFunction = async (...args) => {
        try {
          return await waitForFunction(...args);
        } catch (err) {
          const pages = [];
          for (const open of openPages) {
            // eslint-disable-next-line no-await-in-loop
            pages.push(await describePageState(open));
          }
          lastWaitFailure.at = new Date().toISOString();
          lastWaitFailure.error = String(err && err.message ? err.message : err).split('\n')[0];
          lastWaitFailure.pages = pages;
          throw err;
        }
      };
    }

    // The pill may say "directly" or "through a relay" only when the connection's own
    // statistics show it. `exact`: a page whose session is verified has to say which.
    async function assertConnectionRoute(label, pages, want, { exact = false } = {}) {
      const wanted = want === 'relay' ? 'Connected through a relay' : 'Connected directly';
      for (const [who, page] of pages) {
        try {
          await page.waitForFunction(({ route, text, strict }) => {
            const st = window.__epheraE2E;
            const pill = document.getElementById('product-signal-label').textContent;
            if (!st || st.route !== route) return false;
            const verified = ['verified', 'sealed', 'plain'].includes(st.securityState) && st.capabilitiesCompatible === true;
            return strict && verified ? pill === text : (pill === text || !/directly|relay/i.test(pill));
          }, { route: want, text: wanted, strict: exact }, { timeout: 15_000 });
        } catch {
          const seen = await page.evaluate(() => ({
            route: (window.__epheraE2E || {}).route,
            pill: document.getElementById('product-signal-label').textContent,
          }));
          throw new Error(`${label}: ${who} should be connected ${want === 'relay' ? 'through a relay' : 'directly'}, but knows "${seen.route}" and says "${seen.pill}"`);
        }
      }
    }

    // Snapshot of what a page believes is going on: session flags plus the
    // tail of its in-memory activity log. Used only to explain a failed wait.
    async function describePageState(page) {
      try {
        const state = await page.evaluate(() => {
          const s = window.__epheraE2E || {};
          const log = Array.from(document.querySelectorAll('#activity-timeline .activity-item'))
            .slice(-18)
            .map((row) => row.textContent.replace(/\s+/g, ' ').trim());
          return {
            signaling: s.signaling || null,
            signalingConnected: !!s.signalingConnected,
            transportOpen: !!s.transportOpen,
            ice: s.iceConnectionState || null,
            role: s.localRole || null,
            error: s.error || null,
            notice: s.notice || null,
            guide: s.guideTitle || null,
            status: (document.getElementById('status') || {}).textContent || '',
            log,
            connectionErrors: Array.from(window.__epheraRtcErrors || []),
            notLoaded: Boolean(document.querySelector('.no-app')),
          };
        });
        return { ...state, failedRequests: failedRequests.get(page) };
      } catch (err) {
        return { unavailable: String(err && err.message ? err.message : err) };
      }
    }

    async function stagePayloadsViaDrop(page, selector, files) {
      const payloads = [];
      const list = Array.isArray(files) ? files : [];

      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (typeof item === 'string') {
          payloads.push({
            name: path.basename(item),
            mimeType: 'application/octet-stream',
            bytes: Array.from(fs.readFileSync(item)),
          });
          continue;
        }

        if (item && typeof item === 'object' && item.buffer) {
          payloads.push({
            name: item.name || `drop-${i}.bin`,
            mimeType: item.mimeType || 'application/octet-stream',
            bytes: Array.from(item.buffer),
          });
        }
      }

      const dt = await page.evaluateHandle((items) => {
        const data = new DataTransfer();
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const bytes = new Uint8Array(Array.isArray(item.bytes) ? item.bytes : []);
          const file = new File([bytes], item.name || `drop-${i}.bin`, {
            type: item.mimeType || 'application/octet-stream',
          });
          data.items.add(file);
        }
        return data;
      }, payloads);

      try {
        await watchDropEffect(dt);
        const drag = (type) => page.dispatchEvent(selector, type, { dataTransfer: dt });
        await drag('dragenter');
        await drag('dragover');
        // Taken, and the box and the whole window say so.
        const shown = await dt.evaluate((data) => ({
          effect: data.dropEffect,
          window: document.body.dataset.drop || '',
          box: document.getElementById('send-dropzone').classList.contains('send-dropzone-drag'),
        }));
        if (shown.effect !== 'copy' || shown.window !== 'Release to add' || !shown.box) {
          throw new Error(`files dragged over the page were not taken: ${JSON.stringify(shown)}`);
        }
        // It ends when the drag leaves, even when an element it entered was replaced meanwhile;
        // and when it leaves from that element, out of the page's reach, once the pointer moves.
        const ended = await dt.evaluate((data, sel) => {
          const fire = (target, type) => target.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
          const showing = () => 'drop' in document.body.dataset;
          const enterReplaced = () => {
            const el = document.body.appendChild(document.createElement('div'));
            fire(el, 'dragenter');
            el.remove();
          };
          enterReplaced();
          fire(document.querySelector(sel), 'dragleave');
          const left = !showing();
          enterReplaced();
          const leftFromReplaced = showing();
          document.dispatchEvent(new PointerEvent('pointermove'));
          return { left, leftFromReplaced, moved: !showing() };
        }, selector);
        if (!ended.left || !ended.leftFromReplaced || !ended.moved) {
          throw new Error(`a drag that left the page was not ended: ${JSON.stringify(ended)}`);
        }
        await drag('dragenter');
        await drag('dragover');
        await drag('drop');
        if (await page.evaluate(() => 'drop' in document.body.dataset)) {
          throw new Error('the window still showed the drop after it');
        }
      } finally {
        try { await dt.dispose(); } catch {}
      }
    }

    // A DataTransfer made by a script keeps "none" whatever the page sets, so what the page
    // sets is kept on the object itself.
    async function watchDropEffect(dt) {
      await dt.evaluate((data) => {
        let effect = 'none';
        Object.defineProperty(data, 'dropEffect', { get: () => effect, set: (value) => { effect = value; } });
      });
    }

    // With nowhere to send, a file dragged over the page is refused, and its drop cancelled so
    // the browser does not open the file in Ephera's place.
    async function checkDropRefused(page) {
      const dt = await page.evaluateHandle(() => {
        const data = new DataTransfer();
        data.items.add(new File(['x'], 'x.txt', { type: 'text/plain' }));
        return data;
      });
      try {
        await watchDropEffect(dt);
        const seen = await dt.evaluate((data) => {
          const fire = (type) => {
            const event = new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true });
            document.querySelector('.topbar').dispatchEvent(event);
            return event.defaultPrevented;
          };
          fire('dragenter');
          const over = fire('dragover');
          const effect = data.dropEffect;
          const shown = 'drop' in document.body.dataset;
          const dropped = fire('drop');
          const summary = (document.getElementById('send-selection-summary') || {}).textContent || '';
          return { over, effect, shown, dropped, summary };
        });
        if (!seen.over || seen.effect !== 'none' || seen.shown || !seen.dropped || seen.summary.toLowerCase() !== 'no files chosen yet.') {
          throw new Error(`a file dragged over the start screen was not refused: ${JSON.stringify(seen)}`);
        }
      } finally {
        try { await dt.dispose(); } catch {}
      }
    }

    async function readTransferLedgerSnapshot(page) {
      return page.evaluate(() => {
        const parseCount = (id) => {
          const el = document.getElementById(id);
          const text = el ? String(el.textContent || '') : '';
          const match = text.match(/(\d+)/);
          return match ? Number(match[1]) : 0;
        };

        const cards = Array.from(document.querySelectorAll('#transfer-ledger-list .ledger-entry'));
        return {
          count: cards.length,
          active: parseCount('transfer-ledger-active-count'),
          complete: parseCount('transfer-ledger-complete-count'),
          attention: parseCount('transfer-ledger-attention-count'),
          text: cards.map((card) => String(card.textContent || '')).join('\n'),
        };
      });
    }

    function assertLedgerContainsPayloads(label, ledger, expectedNames) {
      const text = String(ledger && ledger.text ? ledger.text : '');
      const allNamesPresent = expectedNames.every((name) => text.includes(name));
      if (allNamesPresent) return;

      const visibleNames = expectedNames.slice(0, Math.min(3, expectedNames.length));
      let headVisible = true;
      for (const name of visibleNames) {
        if (!text.includes(name)) {
          headVisible = false;
          break;
        }
      }

      if (headVisible && expectedNames.length > visibleNames.length) {
        const moreLabel = `+${expectedNames.length - visibleNames.length} more`;
        if (!text.includes(moreLabel)) {
          throw new Error(`${label} ledger missing collapsed payload indicator ${JSON.stringify(moreLabel)}: ${JSON.stringify(ledger)}`);
        }
      }
      if (headVisible) return;

      // Receiver ledger may retain only the newest settled entries once the cap
      // is reached. In that case, assert visibility of tail payload names.
      const ledgerCount = Math.max(0, Number(ledger && ledger.count) || 0);
      if (ledgerCount > 0 && expectedNames.length > ledgerCount) {
        const tailVisible = expectedNames
          .slice(-Math.min(3, expectedNames.length))
          .every((name) => text.includes(name));
        if (tailVisible) return;
      }

      throw new Error(`${label} ledger missing visible payload names for expected batch: ${JSON.stringify(ledger)}`);
    }

    async function runScenario({
      label,
      passphrase,
      files,
      selectionMode = 'input',
      dropAnywhere = false,
      folderInputPath = '',
      expectSelectionSummaryIncludes = '',
      expectSelectionSummaryExcludes = '',
      expectSenderFolderUploadCapable = null,
      expectAutoPassphrase = false,
      mismatchPassphrase = false,
      expectSendDisabled = false,
      expectDisabledReason = '',
      skipPeerReadyWait = false,
      closeReceiverSignaling = false,
      killSignaling = false,
      restartSignaling = false,
      sameOrigin = false,
      baseUrlOverride = '',
      signalUrlOverride = '',
      senderExtraQuery = '',
      receiverExtraQuery = '',
      recvDelayMs = 0,
      checkGc = false,
      expectReceipt = false,
      transferTimeoutMs = 60_000,
      perf = null,
      idleMsBeforeSend = 0,
      contextOptions = null,
      expectRelayPolicy = false,
      onSendStarted = null,
      expectSecurity = '',
    }) {
      const activeBaseUrl = baseUrlOverride || baseUrl;
      const activeSignalUrl = signalUrlOverride || signalUrl;
      const shouldUseSameOrigin = sameOrigin || !activeSignalUrl;
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretParams = new URLSearchParams();
      secretParams.set('roomJoinKey', roomJoinKey);
      if (passphrase) secretParams.set('passphrase', passphrase);
      const secretHash = secretParams.toString() ? `#${secretParams.toString()}` : '';

      const sigQ = shouldUseSameOrigin ? '' : `&signalUrl=${encodeURIComponent(activeSignalUrl)}`;
      const normalizeExtraQuery = (value) => {
        const s = String(value || '').trim();
        if (!s) return '';
        return s.startsWith('&') ? s : `&${s}`;
      };
      const senderExtraQ = normalizeExtraQuery(senderExtraQuery);
      const receiverExtraQ = normalizeExtraQuery(receiverExtraQuery);

      const senderUrl = `${activeBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${sigQ}${senderExtraQ}${secretHash}`;
      const recvDelay = Number.isFinite(recvDelayMs) && recvDelayMs > 0 ? `&recvDelayMs=${Math.floor(recvDelayMs)}` : '';
      const receiverUrl = `${activeBaseUrl}/index.html?e2e=1&role=join&autoReady=1&roomId=${encodeURIComponent(roomId)}${sigQ}${recvDelay}${receiverExtraQ}${secretHash}`;

      const fileList = (Array.isArray(files) && files.length > 0) ? files : [filePathSingle];
      const expectedCount = fileList.length;
      const expectedNames = fileList.map((f) => (typeof f === 'string' ? path.basename(f) : f.name));
      const expectedTotalBytes = fileList.reduce((sum, f) => {
        if (typeof f === 'string') return sum + fs.statSync(f).size;
        return sum + (f && f.buffer ? f.buffer.length : 0);
      }, 0);

      const senderCtx = await newContext(contextOptions || {});
      const receiverCtx = await newContext(contextOptions || {});

      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      let senderCdp = null;
      let receiverCdp = null;
      let perfState = null;
      let stopPerf = null;
      let perfPromise = null;
      const shortWaitMs = REMOTE_MODE ? 20_000 : 10_000;
      const mediumWaitMs = REMOTE_MODE ? 30_000 : 20_000;
      const receiptWaitMs = REMOTE_MODE ? 25_000 : 15_000;

      try {
        console.log(`--- E2E (${label}): launching pages ---`);
        await sender.goto(senderUrl, { waitUntil: 'domcontentloaded' });
        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created',
          null,
          { timeout: shortWaitMs }
        );

        await receiver.goto(receiverUrl, { waitUntil: 'domcontentloaded' });
        await receiver.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-joined',
          null,
          { timeout: shortWaitMs }
        );

        if (expectRelayPolicy) {
          console.log(`--- E2E (${label}): verifying relay policy from runtime config ---`);
          await Promise.all([
            sender.waitForFunction(() => {
              const c = document.getElementById('ice-relay-only');
              return !!(c && c.checked === true);
            }, null, { timeout: shortWaitMs }),
            receiver.waitForFunction(() => {
              const c = document.getElementById('ice-relay-only');
              return !!(c && c.checked === true);
            }, null, { timeout: shortWaitMs }),
          ]);
        }

        console.log(`--- E2E (${label}): waiting for WebRTC transport open ---`);
        try {
          await Promise.all([
            sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: mediumWaitMs }),
            receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: mediumWaitMs }),
          ]);
        } catch (err) {
          // A channel that never opens is the hardest failure to triage after
          // the fact, so capture what both pages saw before the contexts close.
          const [senderView, receiverView] = await Promise.all([describePageState(sender), describePageState(receiver)]);
          throw new Error([
            `${label}: WebRTC transport did not open (${err && err.message ? err.message.split('\n')[0] : err})`,
            `sender: ${JSON.stringify(senderView)}`,
            `receiver: ${JSON.stringify(receiverView)}`,
          ].join('\n'));
        }
        await assertConnectionRoute(label, [['sender', sender], ['receiver', receiver]], expectRelayPolicy ? 'relay' : 'direct');
        console.log(`--- E2E (${label}): checking preflight contract ---`);
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.preflightWebRTC === true, null, { timeout: shortWaitMs }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.preflightWebRTC === true, null, { timeout: shortWaitMs }),
        ]);
        const [senderPreflight, receiverPreflight] = await Promise.all([
          sender.evaluate(() => {
            const s = window.__epheraE2E;
            const btn = document.getElementById('pick-receive-folder');
            return {
              folderSaveCapable: s ? s.preflightFolderSaveCapable : null,
              hasFolderSaveField: !!(s && typeof s.preflightFolderSaveCapable === 'boolean'),
              senderFolderUploadCapable: s ? s.preflightSenderFolderUploadCapable : null,
              hasSenderFolderUploadField: !!(s && typeof s.preflightSenderFolderUploadCapable === 'boolean'),
              buttonDisabled: !!(btn && btn.disabled),
            };
          }),
          receiver.evaluate(() => {
            const s = window.__epheraE2E;
            const btn = document.getElementById('pick-receive-folder');
            return {
              folderSaveCapable: s ? s.preflightFolderSaveCapable : null,
              hasFolderSaveField: !!(s && typeof s.preflightFolderSaveCapable === 'boolean'),
              senderFolderUploadCapable: s ? s.preflightSenderFolderUploadCapable : null,
              hasSenderFolderUploadField: !!(s && typeof s.preflightSenderFolderUploadCapable === 'boolean'),
              buttonDisabled: !!(btn && btn.disabled),
            };
          }),
        ]);
        for (const side of [
          { name: 'sender', data: senderPreflight },
          { name: 'receiver', data: receiverPreflight },
        ]) {
          if (!side.data || side.data.hasFolderSaveField !== true) {
            throw new Error(`Missing preflightFolderSaveCapable boolean on ${side.name}: ${JSON.stringify(side.data)}`);
          }
          if (!side.data || side.data.hasSenderFolderUploadField !== true) {
            throw new Error(`Missing preflightSenderFolderUploadCapable boolean on ${side.name}: ${JSON.stringify(side.data)}`);
          }
          const expectedDisabled = !side.data.folderSaveCapable;
          if (side.data.buttonDisabled !== expectedDisabled) {
            throw new Error(
              `Preflight/button mismatch on ${side.name}: folderSaveCapable=${side.data.folderSaveCapable}, buttonDisabled=${side.data.buttonDisabled}`
            );
          }
        }
        if (typeof expectSenderFolderUploadCapable === 'boolean') {
          if (senderPreflight.senderFolderUploadCapable !== expectSenderFolderUploadCapable) {
            throw new Error(
              `Sender folder upload capability mismatch: expected ${expectSenderFolderUploadCapable}, got ${senderPreflight.senderFolderUploadCapable}`
            );
          }
        }
        console.log(`--- E2E (${label}): checking quick-mode defaults ---`);
        await Promise.all([
          sender.waitForFunction(() => {
            const d = document.getElementById('transfer-advanced');
            return !!(d && d.open === false);
          }, null, { timeout: shortWaitMs }),
          receiver.waitForFunction(() => {
            const d = document.getElementById('transfer-advanced');
            return !!(d && d.open === false);
          }, null, { timeout: shortWaitMs }),
        ]);
        console.log(`--- E2E (${label}): checking role-aware onboarding hints ---`);
        await Promise.all([
          sender.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.onboardingRole === 'owner' && String(window.__epheraE2E.onboardingHint || '').toLowerCase().includes('owner hint'),
            null,
            { timeout: shortWaitMs }
          ),
          receiver.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.onboardingRole === 'peer' && String(window.__epheraE2E.onboardingHint || '').toLowerCase().includes('peer hint'),
            null,
            { timeout: shortWaitMs }
          ),
        ]);
        console.log(`--- E2E (${label}): checking receive destination default ---`);
        await receiver.waitForFunction(
          () => {
            const s = window.__epheraE2E;
            if (!s) return false;
            const modeOk = s.receiveDestinationMode === 'discard';
            const label = String(s.receiveDestinationLabel || '').toLowerCase();
            return modeOk && label.includes('discard mode');
          },
          null,
          { timeout: shortWaitMs }
        );

        if (!skipPeerReadyWait) {
          console.log(`--- E2E (${label}): waiting for peer ready ---`);
          await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.peerReady === true, null, { timeout: shortWaitMs });
        }

        if (!passphrase && expectAutoPassphrase) {
          console.log(`--- E2E (${label}): using auto-generated passphrase ---`);
          const autoPass = await sender.evaluate(() => (document.getElementById('passphrase') || {}).value || '');
          if (!autoPass) throw new Error('Expected sender passphrase to be auto-generated');

          const recvPass = mismatchPassphrase ? `${autoPass}-mismatch` : autoPass;
          await receiver.evaluate((p) => {
            const el = document.getElementById('passphrase');
            if (!el) throw new Error('passphrase input not found');
            el.value = p;
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }, recvPass);

          await sender.waitForFunction(
            () => /Passphrase on (both devices|the other device only)/.test((document.getElementById('crypto-state') || {}).textContent),
            null,
            { timeout: shortWaitMs }
          );
        }

        if (!passphrase && !expectAutoPassphrase) {
          // Stage 6/UX hardening: initiator auto-generates a passphrase. For the
          // plain scenario we intentionally clear it to validate non-passphrase mode.
          await sender.evaluate(() => {
            const btn = document.getElementById('clear-passphrase');
            if (btn) btn.click();
          });
        }

        console.log(`--- E2E (${label}): ICE restart (renegotiation) ---`);
        await sender.evaluate(() => window.__epheraE2E && window.__epheraE2E.restartIce && window.__epheraE2E.restartIce());
        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.restartCount >= 1 && window.__epheraE2E.restartInFlight === false,
          null,
          { timeout: mediumWaitMs }
        );

        if (restartSignaling) {
          if (!signaling || !signaling.proc) {
            throw new Error(`Scenario ${label} requires a local signaling process and cannot run in remote mode.`);
          }
          console.log(`--- E2E (${label}): restarting signaling server ---`);
          try { signaling.proc.kill('SIGKILL'); } catch {}
          await withTimeout(signaling.exited, 5000);

          await Promise.all([
            sender.waitForFunction(
              () => window.__epheraE2E && window.__epheraE2E.signalingConnected === false,
              null,
              { timeout: shortWaitMs }
            ),
            receiver.waitForFunction(
              () => window.__epheraE2E && window.__epheraE2E.signalingConnected === false,
              null,
              { timeout: shortWaitMs }
            ),
          ]);

          signaling = await startSignalingServer(signalPort);

          await Promise.all([
            sender.waitForFunction(
              () => window.__epheraE2E && window.__epheraE2E.signalingConnected === true,
              null,
              { timeout: mediumWaitMs }
            ),
            receiver.waitForFunction(
              () => window.__epheraE2E && window.__epheraE2E.signalingConnected === true,
              null,
              { timeout: mediumWaitMs }
            ),
          ]);

          console.log(`--- E2E (${label}): ICE restart after signaling reconnect ---`);
          await sender.evaluate(() => window.__epheraE2E && window.__epheraE2E.restartIce && window.__epheraE2E.restartIce());
          await sender.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.restartCount >= 2 && window.__epheraE2E.restartInFlight === false,
            null,
            { timeout: mediumWaitMs }
          );
        }

        if (closeReceiverSignaling) {
          console.log(`--- E2E (${label}): closing receiver signaling (peer-left) ---`);
          await receiver.evaluate(() => window.__epheraE2E && window.__epheraE2E.closeSignaling && window.__epheraE2E.closeSignaling());
          await sleep(150);
        }

        if (Number.isFinite(idleMsBeforeSend) && idleMsBeforeSend > 0) {
          console.log(`--- E2E (${label}): idling for ${idleMsBeforeSend}ms ---`);
          // What is tested here is the connection, not the page that clears itself (Stage 38).
          for (const page of [sender, receiver]) {
            await page.evaluate((ms) => { window.__e2eIdle = { idleMs: ms + 600_000, warnMs: 60_000 }; }, idleMsBeforeSend);
          }
          await sleep(Math.floor(idleMsBeforeSend));
        }

        if (!expectSendDisabled) {
          console.log(`--- E2E (${label}): validating guided flow pre-send state ---`);
          await sender.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.flowStep === 5 && window.__epheraE2E.flowReady === false,
            null,
            { timeout: shortWaitMs }
          );
        }

        console.log(`--- E2E (${label}): selecting payloads + sending ---`);
        if (selectionMode === 'drop') {
          if (dropAnywhere) {
            console.log(`--- E2E (${label}): a file dragged over the start screen is refused ---`);
            const start = await sender.context().newPage();
            try {
              await start.goto(`${activeBaseUrl}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });
              await start.waitForFunction(() => !!window.__epheraE2E, null, { timeout: shortWaitMs });
              await checkDropRefused(start);
            } finally {
              await start.close();
            }
          }
          await stagePayloadsViaDrop(sender, dropAnywhere ? '.topbar' : '#send-dropzone', fileList);
          await sender.waitForFunction(
            () => {
              const txt = (document.getElementById('send-selection-summary') || {}).textContent || '';
              return String(txt).toLowerCase() !== 'no files chosen yet.';
            },
            null,
            { timeout: 10_000 }
          );
          console.log(`--- E2E (${label}): payloads dropped into send bay ---`);
        } else if (selectionMode === 'folder-input') {
          const folderTarget = String(folderInputPath || '').trim();
          await sender.setInputFiles('#folder-input', folderTarget || fileList);
          console.log(`--- E2E (${label}): folder input selected ---`);
        } else {
          await sender.setInputFiles('#file-input', fileList);
          console.log(`--- E2E (${label}): files selected ---`);
        }

        if (expectSelectionSummaryIncludes) {
          const needle = String(expectSelectionSummaryIncludes).toLowerCase();
          await sender.waitForFunction(
            (n) => {
              const txt = (document.getElementById('send-selection-summary') || {}).textContent || '';
              return String(txt).toLowerCase().includes(String(n || ''));
            },
            needle,
            { timeout: shortWaitMs }
          );
        }
        if (expectSelectionSummaryExcludes) {
          const needle = String(expectSelectionSummaryExcludes).toLowerCase();
          await sender.waitForFunction(
            (n) => {
              const txt = (document.getElementById('send-selection-summary') || {}).textContent || '';
              return !String(txt).toLowerCase().includes(String(n || ''));
            },
            needle,
            { timeout: shortWaitMs }
          );
        }

        if (!expectSendDisabled) {
          await sender.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.flowReady === true,
            null,
            { timeout: 10_000 }
          );
          await sender.waitForFunction(
            () => window.__epheraE2E && String(window.__epheraE2E.quickSummary || '').toLowerCase().includes('ready to send'),
            null,
            { timeout: shortWaitMs }
          );
          await sender.waitForFunction(
            () => window.__epheraE2E && String(window.__epheraE2E.onboardingHint || '').toLowerCase().includes('ready to send'),
            null,
            { timeout: shortWaitMs }
          );
        }

        if (expectSendDisabled) {
          const disabledNow = await sender.evaluate(() => document.getElementById('send-file').disabled);
          if (!disabledNow) throw new Error('Expected send to remain disabled (likely passphrase mismatch gate failed)');
          await sleep(1500);
          const stillDisabled = await sender.evaluate(() => document.getElementById('send-file').disabled);
          if (!stillDisabled) throw new Error('Expected send to remain disabled (button became enabled unexpectedly)');
          if (expectDisabledReason) {
            const needle = String(expectDisabledReason).toLowerCase();
            await sender.waitForFunction(
              (n) => {
                const txt = (document.getElementById('send-gate-reason') || {}).textContent || '';
                return String(txt).toLowerCase().includes(String(n || ''));
              },
              needle,
              { timeout: shortWaitMs }
            );
            const reason = await sender.evaluate(() => (document.getElementById('send-gate-reason') || {}).textContent || '');
            if (!String(reason).toLowerCase().includes(needle)) {
              throw new Error(`Expected disabled reason to include "${expectDisabledReason}", got "${reason}"`);
            }
          }
          console.log(`--- E2E (${label}) PASS: send stayed disabled as expected ---`);
          return;
        }

          await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: shortWaitMs });
          console.log(`--- E2E (${label}): send enabled ---`);

        if (perf && perf.enabled) {
          // Force GC so baselines are comparable.
          await Promise.allSettled([forceGc(sender), forceGc(receiver)]);

          senderCdp = await createCdp(sender);
          receiverCdp = await createCdp(receiver);

          const baseSender = await getHeapUsedBytes(senderCdp);
          const baseReceiver = await getHeapUsedBytes(receiverCdp);
          perfState = {
            baseSender,
            baseReceiver,
            maxSender: baseSender,
            maxReceiver: baseReceiver,
            maxBufferedAmount: 0,
          };

          const pollMs = Number.isFinite(perf.pollMs) ? Math.max(25, Math.floor(perf.pollMs)) : 100;
          const getBuffered = async () => {
            try {
              const n = await sender.evaluate(() => {
                const s = window.__epheraE2E;
                if (!s || typeof s.getBufferedAmount !== 'function') return 0;
                return s.getBufferedAmount();
              });
              return Number.isFinite(n) ? n : 0;
            } catch {
              return 0;
            }
          };

          let stop = false;
          stopPerf = () => { stop = true; };
          perfPromise = (async () => {
            while (!stop) {
              // Sample heap + bufferedAmount.
              const [hs, hr, ba] = await Promise.all([
                getHeapUsedBytes(senderCdp),
                getHeapUsedBytes(receiverCdp),
                getBuffered(),
              ]);

              if (hs > perfState.maxSender) perfState.maxSender = hs;
              if (hr > perfState.maxReceiver) perfState.maxReceiver = hr;
              if (ba > perfState.maxBufferedAmount) perfState.maxBufferedAmount = ba;

              // eslint-disable-next-line no-await-in-loop
              await sleep(pollMs);
            }
          })();
        }

        await sender.evaluate(() => document.getElementById('send-file').click());
        console.log(`--- E2E (${label}): send clicked ---`);

        if (typeof onSendStarted === 'function') {
          await onSendStarted({
            sender,
            receiver,
            label,
            expectedCount,
            expectedNames,
            expectedTotalBytes,
            readTransferLedgerSnapshot,
          });
        }

        if (killSignaling) {
          if (!signaling || !signaling.proc) {
            throw new Error(`Scenario ${label} requires a local signaling process and cannot run in remote mode.`);
          }
          // Try to ensure the transfer actually started, then kill the signaling server.
          try {
            await sender.waitForFunction(
              () => window.__epheraE2E && window.__epheraE2E.sentBytes > 0 && window.__epheraE2E.sentDoneCount === 0,
              null,
              { timeout: shortWaitMs }
            );
          } catch {}

          console.log(`--- E2E (${label}): killing signaling server ---`);
          try { signaling.proc.kill('SIGKILL'); } catch {}
          await sleep(50);
        }

        console.log(`--- E2E (${label}): waiting for send/receive completion ---`);
        try {
          await Promise.all([
            sender.waitForFunction(
              (n) => window.__epheraE2E && window.__epheraE2E.sentDoneCount >= n,
              expectedCount,
              { timeout: transferTimeoutMs }
            ),
            receiver.waitForFunction(
              (n) => window.__epheraE2E && window.__epheraE2E.recvDoneCount >= n,
              expectedCount,
              { timeout: transferTimeoutMs }
            ),
          ]);
        } catch (err) {
          const senderState = await withTimeout(sender.evaluate(() => window.__epheraE2E).catch(() => null), 2000);
          const receiverState = await withTimeout(receiver.evaluate(() => window.__epheraE2E).catch(() => null), 2000);
          const msg = [
            `E2E wait timed out (${label}).`,
            senderState ? `senderState=${JSON.stringify(senderState)}` : 'senderState=<unavailable>',
            receiverState ? `receiverState=${JSON.stringify(receiverState)}` : 'receiverState=<unavailable>',
            err && err.message ? `error=${err.message}` : String(err),
          ].join('\n');
          throw new Error(msg);
        }

        const senderState = await sender.evaluate(() => window.__epheraE2E);
        const receiverState = await receiver.evaluate(() => window.__epheraE2E);

        if (senderState.error) throw new Error(`Sender error: ${senderState.error}`);
        if (receiverState.error) throw new Error(`Receiver error: ${receiverState.error}`);

        if (senderState.sentTotalBytes !== expectedTotalBytes) {
          throw new Error(`Sender sentTotalBytes mismatch: expected ${expectedTotalBytes}, got ${senderState.sentTotalBytes}`);
        }

        if (receiverState.recvTotalBytes !== expectedTotalBytes) {
          throw new Error(`Receiver recvTotalBytes mismatch: expected ${expectedTotalBytes}, got ${receiverState.recvTotalBytes}`);
        }

        if (receiverState.receiveDestinationMode !== 'discard') {
          throw new Error(`Expected discard destination mode, got ${receiverState.receiveDestinationMode}`);
        }

        if (expectedCount === 1) {
          const expectedName = expectedNames[0];

          if (senderState.sentBytes !== expectedTotalBytes) {
            throw new Error(`Sender sentBytes mismatch: expected ${expectedTotalBytes}, got ${senderState.sentBytes}`);
          }

          if (receiverState.recvBytes !== expectedTotalBytes) {
            throw new Error(`Receiver recvBytes mismatch: expected ${expectedTotalBytes}, got ${receiverState.recvBytes}`);
          }

          if (receiverState.recvTitle !== expectedName) {
            throw new Error(`Receiver recvTitle mismatch: expected ${JSON.stringify(expectedName)}, got ${JSON.stringify(receiverState.recvTitle)}`);
          }

          const inboundOutcome = String(receiverState.lastInboundOutcome || '').toLowerCase();
          if (!inboundOutcome.includes('discarded ->')) {
            throw new Error(`Expected discard inbound outcome, got ${JSON.stringify(receiverState.lastInboundOutcome)}`);
          }
        } else {
          const titles = Array.isArray(receiverState.recvTitles) ? receiverState.recvTitles : [];
          for (const name of expectedNames) {
            if (!titles.includes(name)) {
              throw new Error(`Receiver recvTitles missing: ${JSON.stringify(name)} (got ${JSON.stringify(titles)})`);
            }
          }
        }

        const [senderLedger, receiverLedger] = await Promise.all([
          readTransferLedgerSnapshot(sender),
          readTransferLedgerSnapshot(receiver),
        ]);

        if (!senderLedger || senderLedger.count < 1) {
          throw new Error(`Sender ledger missing entries: ${JSON.stringify(senderLedger)}`);
        }
        if (!receiverLedger || receiverLedger.count < 1) {
          throw new Error(`Receiver ledger missing entries: ${JSON.stringify(receiverLedger)}`);
        }
        if (receiverLedger.complete < 1) {
          throw new Error(`Receiver ledger did not mark completion: ${JSON.stringify(receiverLedger)}`);
        }
        assertLedgerContainsPayloads('Sender', senderLedger, expectedNames);
        assertLedgerContainsPayloads('Receiver', receiverLedger, expectedNames);

        // Stage 37: every file went under keys that include the quantum-safe secret.
        if (senderState.pqAgreed !== true || receiverState.pqAgreed !== true) {
          throw new Error(`${label}: quantum-safe keys not agreed (sender ${senderState.pqAgreed}, receiver ${receiverState.pqAgreed})`);
        }
        if (expectSecurity && (senderState.securityState !== expectSecurity || receiverState.securityState !== expectSecurity)) {
          throw new Error(`${label}: expected security "${expectSecurity}", got ${senderState.securityState} / ${receiverState.securityState}`);
        }

        console.log(`--- E2E (${label}) PASS: ${expectedTotalBytes} bytes transferred over WebRTC P2P (${expectedCount} file(s)) ---`);

        if (stopPerf) stopPerf();
        if (perfPromise) await Promise.allSettled([perfPromise]);

        if (perfState && senderCdp && receiverCdp && perf && perf.enabled) {
          await Promise.allSettled([forceGc(sender), forceGc(receiver)]);
          const postSender = await getHeapUsedBytes(senderCdp);
          const postReceiver = await getHeapUsedBytes(receiverCdp);

          const maxBuffered = perfState.maxBufferedAmount;
          const maxBufferedLimit = Number.isFinite(perf.maxBufferedAmountBytes) ? perf.maxBufferedAmountBytes : 0;

          const maxHeapGrowth = Number.isFinite(perf.maxHeapGrowthBytes) ? perf.maxHeapGrowthBytes : 0;
          const postSlack = Number.isFinite(perf.postGcHeapSlackBytes) ? perf.postGcHeapSlackBytes : 0;

          const senderGrowth = perfState.maxSender - perfState.baseSender;
          const receiverGrowth = perfState.maxReceiver - perfState.baseReceiver;

          console.log(`--- E2E (${label}): perf baseline heap sender=${perfState.baseSender} receiver=${perfState.baseReceiver} ---`);
          console.log(`--- E2E (${label}): perf max heap sender=${perfState.maxSender} receiver=${perfState.maxReceiver} ---`);
          console.log(`--- E2E (${label}): perf post-GC heap sender=${postSender} receiver=${postReceiver} ---`);
          console.log(`--- E2E (${label}): perf max bufferedAmount=${maxBuffered} ---`);

          if (maxBufferedLimit > 0 && maxBuffered > maxBufferedLimit) {
            throw new Error(`Perf FAIL (${label}): max bufferedAmount ${maxBuffered} > limit ${maxBufferedLimit}`);
          }
          if (maxHeapGrowth > 0) {
            if (senderGrowth > maxHeapGrowth) {
              throw new Error(`Perf FAIL (${label}): sender heap growth ${senderGrowth} > limit ${maxHeapGrowth}`);
            }
            if (receiverGrowth > maxHeapGrowth) {
              throw new Error(`Perf FAIL (${label}): receiver heap growth ${receiverGrowth} > limit ${maxHeapGrowth}`);
            }
          }
          if (postSlack > 0) {
            if (postSender > perfState.baseSender + postSlack) {
              throw new Error(`Perf FAIL (${label}): sender post-GC heap ${postSender} > baseline+slack ${perfState.baseSender + postSlack}`);
            }
            if (postReceiver > perfState.baseReceiver + postSlack) {
              throw new Error(`Perf FAIL (${label}): receiver post-GC heap ${postReceiver} > baseline+slack ${perfState.baseReceiver + postSlack}`);
            }
          }
        }

        if (expectReceipt) {
          console.log(`--- E2E (${label}): waiting for delivery receipts ---`);
          await sender.waitForFunction(
            (n) => window.__epheraE2E && window.__epheraE2E.deliveredCount >= n,
            expectedCount,
            { timeout: receiptWaitMs }
          );

          await assertConnectionRoute(label, [['sender', sender], ['receiver', receiver]], expectRelayPolicy ? 'relay' : 'direct', { exact: true });

          const s = await sender.evaluate(() => window.__epheraE2E);
          if (!s) throw new Error('Missing sender __epheraE2E state');
          if (s.deliveredCount !== expectedCount) {
            throw new Error(`Receipt count mismatch: expected ${expectedCount}, got ${s.deliveredCount}`);
          }
          // E2E receiver runs in discard mode (autoReady, no folder picker).
          if (s.deliveredDiscardCount !== expectedCount) {
            throw new Error(`Receipt sink mismatch: expected discard=${expectedCount}, got discard=${s.deliveredDiscardCount}`);
          }

          const senderLedgerAfterReceipt = await readTransferLedgerSnapshot(sender);
          if (!senderLedgerAfterReceipt || senderLedgerAfterReceipt.complete < 1) {
            throw new Error(`Sender ledger did not mark completion after receipt: ${JSON.stringify(senderLedgerAfterReceipt)}`);
          }
        }

        if (checkGc) {
          console.log(`--- E2E (${label}): disconnect + forced GC ---`);

          await Promise.allSettled([
            sender.evaluate(() => window.__epheraE2E && window.__epheraE2E.disconnect && window.__epheraE2E.disconnect()),
            receiver.evaluate(() => window.__epheraE2E && window.__epheraE2E.disconnect && window.__epheraE2E.disconnect()),
          ]);

          await sleep(200);

          // Receiver owns TransferSession instances; force GC there and assert collectability.
          await forceGc(receiver);

          const gcState = await receiver.evaluate(() => {
            const s = window.__epheraE2E;
            if (!s) return null;
            const refs = Array.isArray(s.sessionWeakRefs) ? s.sessionWeakRefs : [];
            const alive = refs.filter((r) => r && typeof r.deref === 'function' && r.deref() !== undefined).length;
            return { totalRefs: refs.length, alive };
          });

          if (!gcState) throw new Error('GC check: missing __epheraE2E state');
          if (gcState.totalRefs < expectedCount) {
            throw new Error(`GC check: expected >=${expectedCount} session WeakRefs, got ${gcState.totalRefs}`);
          }
          if (gcState.alive !== 0) {
            throw new Error(`GC check: expected 0 live TransferSession refs after GC, got ${gcState.alive}`);
          }

          console.log(`--- E2E (${label}): GC PASS (sessions collectible) ---`);
        }
      } finally {
        if (stopPerf) stopPerf();
        if (perfPromise) await Promise.allSettled([perfPromise]);
        try { if (senderCdp) await senderCdp.detach(); } catch {}
        try { if (receiverCdp) await receiverCdp.detach(); } catch {}
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
    }

    // A sender that goes away in the middle of a transfer, twice:
    // - 'unload': the page's own way out. Its pagehide handler says goodbye and closes the
    //   connection, and the receiver has to end the transfer at once.
    // - 'destroyed': the page is destroyed without warning. How much of that way out still
    //   runs is up to the browser, so the receiver may be told (as above), may be told only
    //   by the goodbye and learn the rest from the browser's ICE timers (about 16 s), or may
    //   be told nothing. A page that vanishes without a word looks like a dropped network:
    //   the file is paused and the receiver waits for the other device to come back.
    // Never a completed file, and never a transfer left running.
    async function runSenderCloseMidTransferScenario() {
      const label = 'sender-close-mid-transfer';
      await runSenderGoneMidTransfer(label, 'unload');
      await runSenderGoneMidTransfer(label, 'destroyed');
      console.log(`--- E2E (${label}) PASS: receiver aborted and did not hang ---`);
    }

    async function runSenderGoneMidTransfer(label, how) {
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}-${how}`;
      const roomJoinKey = generateRoomJoinKey(`${label}-${how}`);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}`;

      // Use the deploy path (server/serve.js) and same-origin signaling.
      const senderUrl = `${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`;
      const receiverUrl = `${appBaseUrl}/index.html?e2e=1&role=join&autoReady=1&roomId=${encodeURIComponent(roomId)}${secretHash}`;

      const senderCtx = await newContext();
      const receiverCtx = await newContext();
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      try {
        console.log(`--- E2E (${label}): launching pages (${how}) ---`);
        await sender.goto(senderUrl, { waitUntil: 'domcontentloaded' });
        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created',
          null,
          { timeout: 10_000 }
        );

        await receiver.goto(receiverUrl, { waitUntil: 'domcontentloaded' });
        await receiver.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-joined',
          null,
          { timeout: 10_000 }
        );

        console.log(`--- E2E (${label}): waiting for WebRTC transport open ---`);
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
        ]);

        console.log(`--- E2E (${label}): waiting for peer ready ---`);
        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): syncing auto-generated passphrase ---`);
        const autoPass = await sender.evaluate(() => (document.getElementById('passphrase') || {}).value || '');
        if (!autoPass) throw new Error('Expected sender passphrase to be auto-generated');

        await receiver.evaluate((p) => {
          const el = document.getElementById('passphrase');
          if (!el) throw new Error('passphrase input not found');
          el.value = p;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }, autoPass);

        await sender.waitForFunction(
          () => /Passphrase on (both devices|the other device only)/.test((document.getElementById('crypto-state') || {}).textContent),
          null,
          { timeout: 10_000 }
        );

        console.log(`--- E2E (${label}): selecting file + sending ---`);
        await sender.setInputFiles('#file-input', [filePathCrash]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());

        // Ensure the receiver is actually receiving before the sender goes.
        try {
          await receiver.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.recvBytes > 0 && window.__epheraE2E.recvDoneCount === 0,
            null,
            { timeout: 10_000 }
          );
        } catch {}

        if (how === 'unload') {
          console.log(`--- E2E (${label}): the sender page takes its own way out mid-transfer ---`);
          // What the browser fires when a tab closes or navigates away. Fired here, where
          // the page is certain to get through all of it.
          await sender.evaluate(() => { window.dispatchEvent(new Event('pagehide')); });
        } else {
          console.log(`--- E2E (${label}): closing sender page mid-transfer ---`);
          try { await senderCtx.close(); } catch {}
        }

        console.log(`--- E2E (${label}): waiting for receiver abort ---`);
        // Over: the receive loop was aborted, or the file was paused first (the close
        // overtook the goodbye) and the goodbye then ended the pause.
        // Waiting: the file is paused and the receiver is reconnecting.
        await receiver.waitForFunction((mayWait) => {
          const s = window.__epheraE2E;
          if (!s) return false;
          if (s.recvAbortCount >= 1 || s.error) return true;
          if ((s.inboundPartialsKept || 0) < 1 || s.transportOpen !== false) return false;
          return s.linkRecoveryActive === false || (mayWait && s.linkRecoveryActive === true);
        }, how === 'destroyed', { timeout: how === 'unload' ? 20_000 : 60_000 });

        // One look at everything, so a goodbye that is still on its way cannot fall
        // between two reads.
        const seen = await receiver.evaluate(() => {
          const s = window.__epheraE2E;
          return {
            recvDoneCount: s.recvDoneCount || 0,
            recvAbortCount: s.recvAbortCount || 0,
            partialsKept: s.inboundPartialsKept || 0,
            reconnecting: s.linkRecoveryActive === true,
            notice: s.notice || '',
            rows: Array.from(document.querySelectorAll('#transfers .transfer-in'))
              .map((row) => row.textContent.replace(/\s+/g, ' ').trim()),
          };
        });
        if (seen.recvDoneCount !== 0) {
          throw new Error(`Expected recvDoneCount=0, got ${seen.recvDoneCount}`);
        }

        if (seen.reconnecting) {
          // Told nothing: paused and reconnecting, and the person can still get out.
          if (seen.notice !== 'Connection lost. Reconnecting…') {
            throw new Error(`Expected the receiver to say it is reconnecting, got "${seen.notice}"`);
          }
          if (seen.rows.length !== 1 || !/Paused at \d+% · connection lost/.test(seen.rows[0]) || !/Discard/.test(seen.rows[0])) {
            throw new Error(`Expected one paused file with a Discard button, got ${JSON.stringify(seen.rows)}`);
          }
          await receiver.evaluate(() => window.__epheraE2E.disconnect());
          await receiver.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.linkRecoveryActive === false && window.__epheraE2E.signalingConnected === false,
            null,
            { timeout: 10_000 }
          );
        } else {
          const pausedFirst = seen.recvAbortCount < 1 && seen.partialsKept >= 1;
          if (!pausedFirst && seen.recvAbortCount < 1) {
            throw new Error(`Expected recvAbortCount>=1, got ${seen.recvAbortCount}`);
          }
          if (seen.notice !== 'The connection to the other device ended') {
            throw new Error(`Expected the receiver to be told the connection ended, got "${seen.notice}"`);
          }
        }

        // Whichever way it went, no row of the unfinished file is left on screen.
        const rowsLeft = await receiver.evaluate(() => document.querySelectorAll('#transfers > *').length);
        if (rowsLeft !== 0) {
          throw new Error(`Expected no transfer row after the session ended, got ${rowsLeft}`);
        }
        console.log(`--- E2E (${label}): ${how}: the receiver ${seen.reconnecting ? 'paused the file and waited, and leaving ended it' : 'ended the transfer'} ---`);
      } finally {
        try { await receiverCtx.close(); } catch {}
        try { await senderCtx.close(); } catch {}
      }
    }

    async function runReceiverCancelMidTransferScenario() {
      const label = 'receiver-cancel-mid-transfer';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}`;

      // Use the deploy path (server/serve.js) and same-origin signaling.
      const senderUrl = `${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`;
      const receiverUrl = `${appBaseUrl}/index.html?e2e=1&role=join&autoReady=1&roomId=${encodeURIComponent(roomId)}${secretHash}`;

      const senderCtx = await newContext();
      const receiverCtx = await newContext();
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      try {
        console.log(`--- E2E (${label}): launching pages ---`);
        await sender.goto(senderUrl, { waitUntil: 'domcontentloaded' });
        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created',
          null,
          { timeout: 10_000 }
        );

        await receiver.goto(receiverUrl, { waitUntil: 'domcontentloaded' });
        await receiver.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-joined',
          null,
          { timeout: 10_000 }
        );

        console.log(`--- E2E (${label}): waiting for WebRTC transport open ---`);
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
        ]);

        console.log(`--- E2E (${label}): waiting for peer ready ---`);
        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        // Plain mode: receiver autoReady advertises crypto=none, so clear the auto-generated passphrase on the initiator.
        await sender.evaluate(() => {
          const btn = document.getElementById('clear-passphrase');
          if (btn) btn.click();
        });

        console.log(`--- E2E (${label}): selecting file + sending ---`);
        await sender.setInputFiles('#file-input', [filePathCrash]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());

        // Ensure the transfer is in-flight.
        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.sentBytes > 0 && window.__epheraE2E.sentDoneCount === 0,
          null,
          { timeout: 10_000 }
        );
        await receiver.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.recvBytes > 0 && window.__epheraE2E.recvDoneCount === 0,
          null,
          { timeout: 10_000 }
        );

        console.log(`--- E2E (${label}): cancelling on receiver ---`);
        await receiver.waitForFunction(() => {
          const btn = document.querySelector('.transfer-in .transfer-cancel');
          return btn && !btn.disabled && !btn.hidden;
        }, null, { timeout: 10_000 });
        await receiver.evaluate(() => {
          const btn = document.querySelector('.transfer-in .transfer-cancel');
          if (btn) btn.click();
        });

        console.log(`--- E2E (${label}): waiting for sender abort ---`);
        await sender.waitForFunction(
          () => window.__epheraE2E && (window.__epheraE2E.sentAbortCount >= 1 || window.__epheraE2E.error),
          null,
          { timeout: 20_000 }
        );

        const senderState = await sender.evaluate(() => window.__epheraE2E);
        if (senderState.sentDoneCount !== 0) {
          throw new Error(`Expected sentDoneCount=0, got ${senderState.sentDoneCount}`);
        }
        if (senderState.sentAbortCount < 1) {
          throw new Error(`Expected sentAbortCount>=1, got ${senderState.sentAbortCount}`);
        }
        if (senderState.error) {
          throw new Error(`Receiver cancellation must not report a sender error: ${senderState.error}`);
        }
        if (senderState.lastOutboundOutcome !== 'receiver-cancelled') {
          throw new Error(`Expected lastOutboundOutcome=receiver-cancelled, got ${senderState.lastOutboundOutcome}`);
        }

        console.log(`--- E2E (${label}) PASS: receiver cancel aborted sender ---`);
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
    }

    async function runConnectDisconnectCyclesScenario({ cycles = 5 } = {}) {
      const label = 'connect-disconnect-cycles';

      // One pair of pages; no reload. This catches cleanup regressions.
      const senderCtx = await newContext();
      const receiverCtx = await newContext();
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      // Use the deploy path (server/serve.js) and same-origin signaling.
      const senderUrl = `${appBaseUrl}/index.html?e2e=1`;
      const receiverUrl = `${appBaseUrl}/index.html?e2e=1&autoReady=1`;

      try {
        console.log(`--- E2E (${label}): launching pages ---`);
        await sender.goto(senderUrl, { waitUntil: 'domcontentloaded' });
        await receiver.goto(receiverUrl, { waitUntil: 'domcontentloaded' });

        let sentBase = await sender.evaluate(() => (window.__epheraE2E && window.__epheraE2E.sentDoneCount) || 0);
        let recvBase = await receiver.evaluate(() => (window.__epheraE2E && window.__epheraE2E.recvDoneCount) || 0);

        for (let i = 0; i < cycles; i++) {
          const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}-${i}`;
          const roomJoinKey = generateRoomJoinKey(`${label}-${i}`);

          console.log(`--- E2E (${label}): cycle ${i + 1}/${cycles} ---`);

          await Promise.all([
            sender.evaluate(({ rid, rkey }) => {
              const el = document.getElementById('room-id');
              if (!el) throw new Error('room-id input missing');
              el.value = rid;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              const key = document.getElementById('room-join-key');
              if (!key) throw new Error('room-join-key input missing');
              key.value = rkey;
              key.dispatchEvent(new Event('input', { bubbles: true }));
            }, { rid: roomId, rkey: roomJoinKey }),
            receiver.evaluate(({ rid, rkey }) => {
              const el = document.getElementById('room-id');
              if (!el) throw new Error('room-id input missing');
              el.value = rid;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              const key = document.getElementById('room-join-key');
              if (!key) throw new Error('room-join-key input missing');
              key.value = rkey;
              key.dispatchEvent(new Event('input', { bubbles: true }));
            }, { rid: roomId, rkey: roomJoinKey }),
          ]);

          // Reset per-cycle signaling markers so we can await cleanly.
          await Promise.all([
            sender.evaluate(() => { if (window.__epheraE2E) window.__epheraE2E.signaling = null; }),
            receiver.evaluate(() => { if (window.__epheraE2E) window.__epheraE2E.signaling = null; }),
          ]);

          // Create must happen before join; otherwise join can race and fail "Join unavailable".
          await sender.evaluate(() => document.getElementById('create-room').click());
          await sender.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created',
            null,
            { timeout: e2eTimeout(10_000) }
          );

          await receiver.evaluate(() => document.getElementById('join-room').click());
          await receiver.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-joined',
            null,
            { timeout: e2eTimeout(10_000) }
          );

          await Promise.all([
            sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: e2eTimeout(20_000) }),
            receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: e2eTimeout(20_000) }),
          ]);

          await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.peerReady === true, null, { timeout: e2eTimeout(10_000) });

          // Sync auto-generated passphrase.
          const autoPass = await sender.evaluate(() => (document.getElementById('passphrase') || {}).value || '');
          if (!autoPass) throw new Error('Expected sender passphrase to be auto-generated');

          await receiver.evaluate((p) => {
            const el = document.getElementById('passphrase');
            if (!el) throw new Error('passphrase input not found');
            el.value = p;
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }, autoPass);

          await sender.waitForFunction(
            () => /Passphrase on (both devices|the other device only)/.test((document.getElementById('crypto-state') || {}).textContent),
            null,
            { timeout: e2eTimeout(10_000) }
          );

          // One small file per cycle.
          const file = {
            name: `cycle-${i}.bin`,
            mimeType: 'application/octet-stream',
            buffer: Buffer.alloc(64 * 1024, i & 0xff),
          };

          await sender.setInputFiles('#file-input', [file]);
          await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: e2eTimeout(10_000) });
          await sender.evaluate(() => document.getElementById('send-file').click());

          sentBase += 1;
          recvBase += 1;

          await Promise.all([
            sender.waitForFunction((n) => window.__epheraE2E && window.__epheraE2E.sentDoneCount >= n, sentBase, { timeout: e2eTimeout(30_000) }),
            receiver.waitForFunction((n) => window.__epheraE2E && window.__epheraE2E.recvDoneCount >= n, recvBase, { timeout: e2eTimeout(30_000) }),
          ]);

          // Disconnect both; ensure state is reset for next cycle.
          await Promise.allSettled([
            sender.evaluate(() => window.__epheraE2E && window.__epheraE2E.disconnect && window.__epheraE2E.disconnect()),
            receiver.evaluate(() => window.__epheraE2E && window.__epheraE2E.disconnect && window.__epheraE2E.disconnect()),
          ]);

          await Promise.all([
            sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === false, null, { timeout: e2eTimeout(10_000) }),
            receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === false, null, { timeout: e2eTimeout(10_000) }),
          ]);
        }

        // Forced GC leak check after repeated cycles.
        await forceGc(receiver);
        const gcState = await receiver.evaluate(() => {
          const s = window.__epheraE2E;
          if (!s) return null;
          const refs = Array.isArray(s.sessionWeakRefs) ? s.sessionWeakRefs : [];
          const alive = refs.filter((r) => r && typeof r.deref === 'function' && r.deref() !== undefined).length;
          return { totalRefs: refs.length, alive };
        });

        if (!gcState) throw new Error('GC check: missing __epheraE2E state');
        if (gcState.alive !== 0) {
          throw new Error(`GC check after cycles: expected 0 live TransferSession refs, got ${gcState.alive}`);
        }

        console.log(`--- E2E (${label}) PASS: ${cycles} cycles completed (sessions collectible) ---`);
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
    }

    async function runJoinLinkAutojoinScenario() {
      const label = 'join-link-autojoin';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;

      const senderCtx = await newContext();
      const receiverCtx = await newContext();
      // A page opened from a join link begins to join before it would look for devices
      // nearby: it is never listed, and opens no socket for it (Firefox logs one cut early).
      await receiverCtx.addInitScript(() => {
        window.__nearbySockets = 0;
        const Native = window.WebSocket;
        window.WebSocket = class extends Native {
          constructor(...args) {
            super(...args);
            if (/nearby\.js/.test(new Error().stack || '')) window.__nearbySockets += 1;
          }
        };
      });

      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      try {
        console.log(`--- E2E (${label}): launching pages ---`);
        // Use normal mode here (no e2e=1) to exercise the real join-link flow, from a
        // dashboard link (a bare address opens the landing page, behind the intro).
        // Use same-origin signaling so this scenario stays independent from the
        // external signaling process (which is intentionally killed earlier).
        await sender.goto(`${baseUrl}/index.html?dashboard=1`, { waitUntil: 'domcontentloaded' });

        // Set room ID and ensure join link will include passphrase.
        await sender.evaluate((id) => {
          const room = document.getElementById('room-id');
          if (!room) throw new Error('room-id input not found');
          room.value = id;
          room.dispatchEvent(new Event('input', { bubbles: true }));

          const includePass = document.getElementById('include-passphrase-link');
          if (includePass) {
            includePass.checked = true;
            includePass.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }, roomId);

        await sender.evaluate(() => {
          const btn = document.getElementById('create-room');
          if (!btn) throw new Error('create-room button not found');
          btn.click();
        });

        await sender.waitForFunction(() => {
          const dis = document.getElementById('disconnect');
          const create = document.getElementById('create-room');
          return dis && create && dis.disabled === false && create.disabled === true;
        }, null, { timeout: 20_000 });

        const joinLink = await sender.evaluate(() => (document.getElementById('join-link') || {}).value || '');
        if (!joinLink) throw new Error('Expected join link to be populated');
        const parsedJoinLink = new URL(joinLink);
        if (parsedJoinLink.searchParams.get('autojoin') !== '1') throw new Error('Expected join link to include autojoin=1');
        if (!parsedJoinLink.searchParams.get('roomId')) throw new Error('Expected join link to include roomId');
        if (parsedJoinLink.searchParams.has('roomJoinKey') || parsedJoinLink.searchParams.has('joinKey')) {
          throw new Error('Expected join link to keep roomJoinKey out of query params');
        }
        if (parsedJoinLink.searchParams.has('passphrase')) {
          throw new Error('Expected join link to keep passphrase out of query params');
        }
        const joinHash = new URLSearchParams(parsedJoinLink.hash.replace(/^#/, ''));
        if (!joinHash.get('roomJoinKey')) throw new Error('Expected join link hash to include roomJoinKey');
        if (!joinHash.get('passphrase')) throw new Error('Expected join link hash to include passphrase (test sets checkbox)');

        console.log(`--- E2E (${label}): opening join link on receiver (should auto-join) ---`);
        await receiver.goto(joinLink, { waitUntil: 'domcontentloaded' });
        await receiver.waitForFunction(() => {
          const u = new URL(location.href);
          const h = new URLSearchParams(String(u.hash || '').replace(/^#/, ''));
          const secrets = ['roomJoinKey', 'joinKey', 'passphrase'];
          for (const k of secrets) {
            if (u.searchParams.has(k)) return false;
            if (h.has(k)) return false;
          }
          return true;
        }, null, { timeout: 10_000 });

        await receiver.waitForFunction(() => {
          const dis = document.getElementById('disconnect');
          const join = document.getElementById('join-room');
          return dis && join && dis.disabled === false && join.disabled === true;
        }, null, { timeout: 20_000 });

        console.log(`--- E2E (${label}): waiting for WebRTC transport open ---`);
        await Promise.all([
          sender.waitForFunction(() => (document.getElementById('status') || {}).textContent === 'Connected', null, { timeout: 20_000 }),
          receiver.waitForFunction(() => (document.getElementById('status') || {}).textContent === 'Connected', null, { timeout: 20_000 }),
        ]);
        const nearbySockets = await receiver.evaluate(() => window.__nearbySockets);
        if (nearbySockets !== 0) throw new Error(`The page opened from the join link opened ${nearbySockets} nearby socket(s)`);

        // Receiver becomes ready (discard mode). This is still user action, even in auto-join flow.
        await receiver.evaluate(() => {
          const btn = document.getElementById('ready-discard');
          if (!btn) throw new Error('ready-discard button not found');
          btn.click();
        });

        console.log(`--- E2E (${label}): selecting file + sending ---`);
        await sender.setInputFiles('#file-input', [filePathSingle]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 20_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        // A device opened from a join link asks before each batch: accept, as a person would.
        await waitOfferRows(receiver, 'in', (r) => r.length === 1 && r[0].actions.join() === 'Accept,Decline', 'Offer on the joined device', 20_000);
        await clickOfferAction(receiver, 0, 'Accept');

        // Receiver is in test mode, so its row ends on "Checked" and the sender's on "Delivered".
        await receiver.waitForFunction(
          () => (document.getElementById('transfers') || {}).textContent.includes('Checked · test mode'),
          null,
          { timeout: 60_000 }
        );
        await sender.waitForFunction(
          () => (document.getElementById('transfers') || {}).textContent.includes('Delivered'),
          null,
          { timeout: 60_000 }
        );

        console.log(`--- E2E (${label}) PASS: join link auto-joined and transfer succeeded ---`);
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
    }

    async function runInvitePackageApplyScenario() {
      const label = 'invite-package-apply-join';
      const senderCtx = await newContext();
      const receiverCtx = await newContext();
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      try {
        console.log(`--- E2E (${label}): launching pages ---`);
        await sender.goto(`${appBaseUrl}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });
        await receiver.goto(`${appBaseUrl}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });

        console.log(`--- E2E (${label}): host creates room from launchpad ---`);
        await sender.evaluate(() => {
          const host = document.getElementById('launchpad-host');
          if (!host) throw new Error('launchpad-host button not found');
          host.click();
        });

        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created',
          null,
          { timeout: 20_000 }
        );
        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.invitePackageReady === true,
          null,
          { timeout: 10_000 }
        );

        const senderContract = await sender.evaluate(() => {
          const roomId = (document.getElementById('room-id') || {}).value || '';
          const roomJoinKey = (document.getElementById('room-join-key') || {}).value || '';
          const joinLink = (document.getElementById('join-link') || {}).value || '';
          const passphrase = (document.getElementById('passphrase') || {}).value || '';
          if (!roomId || !roomJoinKey || !joinLink || !passphrase) return null;
          return { roomId, roomJoinKey, joinLink, passphrase };
        });
        if (!senderContract) throw new Error('Sender contract fields missing');

        const invitePackage = [
          'Ephera Invite Package',
          `Room ID: ${senderContract.roomId}`,
          `Room Auth Key: ${senderContract.roomJoinKey}`,
          `Join Link: ${senderContract.joinLink}`,
          `Passphrase: ${senderContract.passphrase}`,
        ].join('\n');

        console.log(`--- E2E (${label}): receiver applies invite package and joins ---`);
        await receiver.evaluate((text) => {
          const input = document.getElementById('invite-package-input');
          const applyJoin = document.getElementById('apply-join-invite-package');
          if (!input) throw new Error('invite-package-input not found');
          if (!applyJoin) throw new Error('apply-join-invite-package button not found');
          input.value = text;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          applyJoin.click();
        }, invitePackage);

        await receiver.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-joined',
          null,
          { timeout: 20_000 }
        );
        await receiver.waitForFunction(() => {
          const u = new URL(location.href);
          const h = new URLSearchParams(String(u.hash || '').replace(/^#/, ''));
          const secrets = ['roomJoinKey', 'joinKey', 'passphrase'];
          for (const k of secrets) {
            if (u.searchParams.has(k)) return false;
            if (h.has(k)) return false;
          }
          return true;
        }, null, { timeout: 10_000 });
        await receiver.waitForFunction(
          () => window.__epheraE2E
            && window.__epheraE2E.invitePackageAppliedCount >= 1
            && window.__epheraE2E.invitePackageParseState === 'ok',
          null,
          { timeout: 10_000 }
        );

        const receiverContract = await receiver.evaluate(() => {
          const roomId = (document.getElementById('room-id') || {}).value || '';
          const roomJoinKey = (document.getElementById('room-join-key') || {}).value || '';
          const passphrase = (document.getElementById('passphrase') || {}).value || '';
          return { roomId, roomJoinKey, passphrase };
        });
        if (receiverContract.roomId !== senderContract.roomId) {
          throw new Error(`Receiver roomId mismatch: expected ${senderContract.roomId}, got ${receiverContract.roomId}`);
        }
        if (receiverContract.roomJoinKey !== senderContract.roomJoinKey) {
          throw new Error('Receiver roomJoinKey mismatch');
        }
        if (receiverContract.passphrase !== senderContract.passphrase) {
          throw new Error('Receiver passphrase mismatch');
        }

        console.log(`--- E2E (${label}): waiting for WebRTC transport open ---`);
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
        ]);

        await receiver.evaluate(() => {
          const btn = document.getElementById('ready-discard');
          if (!btn) throw new Error('ready-discard button not found');
          btn.click();
        });
        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.peerReady === true,
          null,
          { timeout: 15_000 }
        );

        console.log(`--- E2E (${label}): selecting file + sending ---`);
        await sender.setInputFiles('#file-input', [filePathSingle]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 20_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());

        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.sentDoneCount >= 1, null, { timeout: 60_000 }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.recvDoneCount >= 1, null, { timeout: 60_000 }),
        ]);

        console.log(`--- E2E (${label}) PASS: invite package apply+join path transferred successfully ---`);
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
    }

    async function runInviteQrPairingScenario({
      label = 'invite-qr-pairing',
      senderExtraQuery = '',
      receiverExtraQuery = '',
      expectedEngine = '',
    } = {}) {
      const senderCtx = await newContext();
      const receiverCtx = await newContext();
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      try {
        const normalizeExtraQuery = (value) => {
          const s = String(value || '').trim();
          if (!s) return '';
          return s.startsWith('&') ? s : `&${s}`;
        };
        const senderExtraQ = normalizeExtraQuery(senderExtraQuery);
        const receiverExtraQ = normalizeExtraQuery(receiverExtraQuery);

        console.log(`--- E2E (${label}): launching pages ---`);
        await sender.goto(`${appBaseUrl}/index.html?e2e=1${senderExtraQ}`, { waitUntil: 'domcontentloaded' });
        await receiver.goto(`${appBaseUrl}/index.html?e2e=1${receiverExtraQ}`, { waitUntil: 'domcontentloaded' });

        console.log(`--- E2E (${label}): host creates room and renders invite QR ---`);
        await sender.evaluate(() => {
          const host = document.getElementById('launchpad-host');
          if (!host) throw new Error('launchpad-host button not found');
          host.click();
        });

        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created',
          null,
          { timeout: 20_000 }
        );

        await sender.evaluate(() => {
          const show = document.getElementById('show-invite-qr');
          if (!show) throw new Error('show-invite-qr button not found');
          show.click();
        });
        // What draws the code is fetched on first use, so the code is not there at once.
        await sender.waitForFunction(() => {
          const canvas = document.getElementById('invite-qr-canvas');
          return !!(canvas && !canvas.hidden);
        }, null, { timeout: 10_000 });

        const qr = await sender.evaluate(() => {
          const e2e = window.__epheraE2E || {};
          const canvas = document.getElementById('invite-qr-canvas');
          const dataUrl = canvas && !canvas.hidden && typeof canvas.toDataURL === 'function'
            ? canvas.toDataURL('image/png')
            : '';
          return {
            payload: String(e2e.qrPayload || ''),
            visible: !!(canvas && !canvas.hidden),
            dataUrl,
          };
        });

        if (!qr || !qr.visible || !qr.payload || !qr.dataUrl) {
          throw new Error(`Expected visible invite QR with payload, got ${JSON.stringify(qr)}`);
        }

        // A phone's camera app or Google Lens opens whatever the QR holds, so it must be a
        // plain link to this app that joins by itself, with the secrets only in the fragment.
        let qrLink = null;
        try { qrLink = new URL(qr.payload); } catch {}
        if (!qrLink || qrLink.origin !== new URL(appBaseUrl).origin) {
          throw new Error(`Expected the invite QR to hold a link to the app, got ${String(qr.payload).slice(0, 40)}...`);
        }
        if (qrLink.searchParams.get('autojoin') !== '1' || !qrLink.searchParams.get('roomId')) {
          throw new Error('Expected the invite QR link to carry roomId and autojoin=1');
        }
        for (const k of ['roomJoinKey', 'joinKey', 'passphrase']) {
          if (qrLink.searchParams.has(k)) throw new Error(`Expected ${k} to stay out of the invite QR link's query`);
        }
        const qrSecrets = new URLSearchParams(qrLink.hash.replace(/^#/, ''));
        if (!qrSecrets.get('roomJoinKey')) throw new Error('Expected the invite QR link fragment to carry roomJoinKey');
        const senderPass = await sender.evaluate(() => String((document.getElementById('passphrase') || {}).value || '').trim());
        if (senderPass && qrSecrets.get('passphrase') !== senderPass) {
          throw new Error('Expected the invite QR link fragment to carry the passphrase');
        }

        const m = String(qr.dataUrl || '').match(/^data:image\/png;base64,(.+)$/);
        if (!m || !m[1]) throw new Error('Invite QR data URL is not PNG base64');
        const qrPath = path.join(tmpDir, `${label}.png`);
        fs.writeFileSync(qrPath, Buffer.from(m[1], 'base64'));

        const receiverScanContract = await receiver.evaluate(() => {
          const s = window.__epheraE2E || {};
          return {
            supported: !!s.qrScanSupported,
          };
        });

        console.log(`--- E2E (${label}): receiver scanning QR ---`);
        if (receiverScanContract.supported) {
          await receiver.setInputFiles('#scan-qr-image-input', [qrPath]);
        } else {
          // Fallback for environments without BarcodeDetector: exercise the same
          // QR apply path via test hook so flow stays deterministic.
          await receiver.evaluate((raw) => {
            const s = window.__epheraE2E;
            if (!s || typeof s.applyQrRaw !== 'function') throw new Error('applyQrRaw hook unavailable');
            const ok = s.applyQrRaw(raw);
            if (!ok) throw new Error('applyQrRaw failed');
          }, qr.payload);
        }

        await receiver.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-joined',
          null,
          { timeout: 20_000 }
        );

        if (receiverScanContract.supported) {
          if (expectedEngine) {
            await receiver.waitForFunction(
              (engine) => {
                const s = window.__epheraE2E;
                return !!(s && s.qrLastScanStatus === 'ok' && s.qrScanEngine === engine);
              },
              expectedEngine,
              { timeout: 10_000 }
            );
          } else {
            await receiver.waitForFunction(
              () => window.__epheraE2E && window.__epheraE2E.qrLastScanStatus === 'ok',
              null,
              { timeout: 10_000 }
            );
          }
        }

        console.log(`--- E2E (${label}): waiting for WebRTC transport open ---`);
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
        ]);

        await receiver.evaluate(() => {
          const btn = document.getElementById('ready-discard');
          if (!btn) throw new Error('ready-discard button not found');
          btn.click();
        });
        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.peerReady === true,
          null,
          { timeout: 15_000 }
        );

        console.log(`--- E2E (${label}): selecting file + sending ---`);
        await sender.setInputFiles('#file-input', [filePathSingle]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 20_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());

        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.sentDoneCount >= 1, null, { timeout: 60_000 }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.recvDoneCount >= 1, null, { timeout: 60_000 }),
        ]);

        console.log(`--- E2E (${label}) PASS: invite QR pairing path transferred successfully ---`);
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
    }

    // Neither QR library is part of the page. Each is fetched from the site once the connect
    // screen is up, or the first time it is needed; a fetch that fails says so and leaves
    // nothing half done, and asking again fetches again.
    async function runQrOnDemandScenario() {
      const label = 'qr-on-demand';
      const senderCtx = await newContext();
      const receiverCtx = await newContext();
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      try {
        const fetched = { sender: [], receiver: [] };
        for (const [name, page] of [['sender', sender], ['receiver', receiver]]) {
          page.on('request', (request) => {
            const pathname = new URL(request.url()).pathname;
            if (pathname.includes('/vendor/')) fetched[name].push(pathname);
          });
        }
        // The generator's fetch fails, is held back, or goes through; the reader's fails or goes through.
        const blocked = { generator: 'fail', reader: true };
        let letGeneratorThrough;
        const generatorHeld = new Promise((resolve) => { letGeneratorThrough = resolve; });
        await sender.route('**/vendor/qrcode-generator.js', async (route) => {
          if (blocked.generator === 'fail') return route.abort();
          if (blocked.generator === 'hold') await generatorHeld;
          return route.continue();
        });
        await receiver.route('**/vendor/jsQR.js', (route) => (blocked.reader ? route.abort() : route.continue()));

        console.log(`--- E2E (${label}): launching pages ---`);
        for (const [name, page, extra] of [['sender', sender, ''], ['receiver', receiver, '&qrScanMode=jsqr']]) {
          // As the page's load ends: a moment later it fetches them on purpose.
          await page.addInitScript(() => window.addEventListener('load', () => {
            window.__atLoad = {
              generator: typeof window.qrcode,
              reader: typeof window.jsQR,
              tags: document.querySelectorAll('script[src*="vendor/"]').length,
              fetched: performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/vendor/')).length,
            };
          }));
          await page.goto(`${appBaseUrl}/index.html?e2e=1${extra}`, { waitUntil: 'load' });
          const state = await page.evaluate(() => window.__atLoad);
          if (state.generator !== 'undefined' || state.reader !== 'undefined' || state.tags !== 0 || state.fetched !== 0) {
            throw new Error(`${name}: a QR library was part of the page load: ${JSON.stringify(state)}`);
          }
        }

        // Once the connect screen has been up a moment, each page fetches what draws and reads
        // QR codes (Stage 36: connecting without internet cannot fetch them later), once. The
        // blocked fetches fail; what follows is about fetching again on first use.
        for (const [name, page, blockedScript, other] of [
          ['sender', sender, 'qrcode-generator', 'jsQR'],
          ['receiver', receiver, 'jsQR', 'qrcode'],
        ]) {
          const detector = await page.evaluate(() => typeof BarcodeDetector === 'function' && !/qrScanMode=jsqr/.test(location.search));
          const expected = detector ? ['qrcode-generator.js'] : ['jsQR.js', 'qrcode-generator.js'];
          const deadline = Date.now() + 10_000;
          while (fetched[name].length < expected.length && Date.now() < deadline) await page.waitForTimeout(50);
          await page.waitForFunction(({ s, o, d }) => !document.querySelector(`script[src*="${s}"]`) && (d || typeof window[o] === 'function'), { s: blockedScript, o: other, d: detector }, { timeout: 10_000 });
          const names = fetched[name].map((pathname) => pathname.slice(pathname.lastIndexOf('/') + 1)).sort();
          if (names.join() !== expected.join()) throw new Error(`${name}: the connect screen fetched ${JSON.stringify(fetched[name])} for QR codes`);
          fetched[name].length = 0;
        }

        console.log(`--- E2E (${label}): the generator cannot be fetched ---`);
        await sender.evaluate(() => document.getElementById('launchpad-host').click());
        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created',
          null,
          { timeout: 20_000 }
        );
        await sender.evaluate(() => document.getElementById('show-invite-qr').click());
        await sender.waitForFunction(
          () => /Could not load the QR code generator/.test(document.getElementById('invite-qr-state').textContent || ''),
          null,
          { timeout: 10_000 }
        );
        const refused = await sender.evaluate(() => ({
          canvasHidden: document.getElementById('invite-qr-canvas').hidden,
          showHidden: document.getElementById('show-invite-qr').hidden,
          showDisabled: document.getElementById('show-invite-qr').disabled,
          payload: String((window.__epheraE2E || {}).qrPayload || ''),
          generator: typeof window.qrcode,
        }));
        if (!refused.canvasHidden || refused.showHidden || refused.showDisabled || refused.payload || refused.generator !== 'undefined') {
          throw new Error(`A code that could not be drawn left something behind: ${JSON.stringify(refused)}`);
        }

        console.log(`--- E2E (${label}): the room is left while the generator is on its way ---`);
        blocked.generator = 'hold';
        const failedFetches = fetched.sender.length;
        await sender.evaluate(() => document.getElementById('show-invite-qr').click());
        await sender.waitForFunction(
          () => /Preparing the code/.test(document.getElementById('invite-qr-state').textContent || ''),
          null,
          { timeout: 10_000 }
        );
        await sender.evaluate(() => document.getElementById('disconnect').click());
        await sender.waitForFunction(() => {
          const host = document.getElementById('launchpad-host');
          return !!(host && !host.disabled && document.getElementById('invite-card').hidden);
        }, null, { timeout: 15_000 });
        letGeneratorThrough();
        await sender.waitForFunction(() => typeof window.qrcode === 'function', null, { timeout: 10_000 });
        await sender.waitForTimeout(400);
        const overtaken = await sender.evaluate(() => ({
          canvasHidden: document.getElementById('invite-qr-canvas').hidden,
          payload: String((window.__epheraE2E || {}).qrPayload || ''),
          state: document.getElementById('invite-qr-state').textContent || '',
        }));
        if (!overtaken.canvasHidden || overtaken.payload || /Point the other device|Could not load/.test(overtaken.state)) {
          throw new Error(`The invite code of a room that was left was drawn, or its fetch was reported: ${JSON.stringify(overtaken)}`);
        }

        console.log(`--- E2E (${label}): a new room shows its code from what is already there ---`);
        await sender.evaluate(() => document.getElementById('launchpad-host').click());
        await sender.waitForFunction(() => {
          const link = document.getElementById('join-link');
          const show = document.getElementById('show-invite-qr');
          return !!(link && link.value.length > 20 && show && !show.disabled && !document.getElementById('invite-card').hidden);
        }, null, { timeout: 20_000 });
        await sender.evaluate(() => document.getElementById('show-invite-qr').click());
        await sender.waitForFunction(() => {
          const canvas = document.getElementById('invite-qr-canvas');
          return !!(canvas && !canvas.hidden);
        }, null, { timeout: 10_000 });
        const qr = await sender.evaluate(() => ({
          payload: String((window.__epheraE2E || {}).qrPayload || ''),
          dataUrl: document.getElementById('invite-qr-canvas').toDataURL('image/png'),
          state: document.getElementById('invite-qr-state').textContent || '',
        }));
        if (!qr.payload || /Could not load/.test(qr.state)) {
          throw new Error(`Expected the invite code after the generator arrived, got ${JSON.stringify({ payload: qr.payload, state: qr.state })}`);
        }
        // Asked for again after the failure, fetched once more, and never after that.
        if (failedFetches < 1 || fetched.sender.length !== failedFetches + 1) {
          throw new Error(`Expected one more fetch of the generator after ${failedFetches} failed, got ${JSON.stringify(fetched.sender)}`);
        }

        // Hiding the code and showing it again draws from what is already there.
        await sender.evaluate(() => document.getElementById('clear-invite-qr').click());
        await sender.evaluate(() => document.getElementById('show-invite-qr').click());
        await sender.waitForFunction(() => {
          const canvas = document.getElementById('invite-qr-canvas');
          return !!(canvas && !canvas.hidden);
        }, null, { timeout: 10_000 });
        if (fetched.sender.length !== failedFetches + 1 || fetched.sender.some((pathname) => !pathname.endsWith('/qrcode-generator.js'))) {
          throw new Error(`The generator was fetched again, or something else was: ${JSON.stringify(fetched.sender)}`);
        }

        const match = String(qr.dataUrl || '').match(/^data:image\/png;base64,(.+)$/);
        if (!match) throw new Error('Invite QR data URL is not PNG base64');
        const qrPath = path.join(tmpDir, `${label}.png`);
        fs.writeFileSync(qrPath, Buffer.from(match[1], 'base64'));

        console.log(`--- E2E (${label}): the reader cannot be fetched ---`);
        await receiver.setInputFiles('#scan-qr-image-input', [qrPath]);
        await receiver.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.qrLastScanStatus === 'unavailable',
          null,
          { timeout: 10_000 }
        );
        const unread = await receiver.evaluate(() => ({
          source: String(window.__epheraE2E.qrLastScanSource || ''),
          signaling: String(window.__epheraE2E.signaling || ''),
          state: document.getElementById('qr-pairing-state').textContent || '',
          reader: typeof window.jsQR,
        }));
        if (unread.source !== 'image' || unread.signaling === 'room-joined' || !/Could not load the QR code reader/.test(unread.state) || unread.reader !== 'undefined') {
          throw new Error(`Expected a scan that says the reader could not be loaded, got ${JSON.stringify(unread)}`);
        }

        console.log(`--- E2E (${label}): scanning again fetches the reader and joins ---`);
        blocked.reader = false;
        await receiver.setInputFiles('#scan-qr-image-input', [qrPath]);
        await receiver.waitForFunction(() => {
          const s = window.__epheraE2E;
          return !!(s && s.qrLastScanStatus === 'ok' && s.qrScanEngine === 'jsqr');
        }, null, { timeout: 10_000 });
        await receiver.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-joined',
          null,
          { timeout: 20_000 }
        );
        if (fetched.receiver.length !== 2 || fetched.receiver.some((pathname) => !pathname.endsWith('/jsQR.js'))) {
          throw new Error(`Expected the reader to be fetched once more after one failure and nothing else, got ${JSON.stringify(fetched.receiver)}`);
        }

        console.log(`--- E2E (${label}) PASS: QR libraries are fetched on first use, and a failed fetch is said and retried ---`);
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
    }

    async function runInviteQrInvalidImageScenario({
      label = 'invite-qr-invalid-image',
      receiverExtraQuery = '',
    } = {}) {
      const ctx = await newContext();
      const page = await ctx.newPage();

      try {
        const normalizeExtraQuery = (value) => {
          const s = String(value || '').trim();
          if (!s) return '';
          return s.startsWith('&') ? s : `&${s}`;
        };
        const receiverExtraQ = normalizeExtraQuery(receiverExtraQuery);

        console.log(`--- E2E (${label}): launching page ---`);
        await page.goto(`${appBaseUrl}/index.html?e2e=1${receiverExtraQ}`, { waitUntil: 'domcontentloaded' });

        const scanSupported = await page.evaluate(() => {
          const s = window.__epheraE2E || {};
          return !!s.qrScanSupported;
        });
        if (!scanSupported) {
          console.log(`--- E2E (${label}): SKIP (QR scan unsupported in this browser/runtime) ---`);
          return;
        }

        const invalidPngPath = path.join(tmpDir, `${label}.png`);
        // 1x1 white PNG; valid image but no QR payload.
        fs.writeFileSync(
          invalidPngPath,
          Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO6QxuoAAAAASUVORK5CYII=', 'base64')
        );

        console.log(`--- E2E (${label}): scanning non-QR image ---`);
        await page.setInputFiles('#scan-qr-image-input', [invalidPngPath]);

        await page.waitForFunction(() => {
          const s = window.__epheraE2E;
          if (!s) return false;
          return s.qrLastScanStatus === 'empty' || s.qrLastScanStatus === 'error';
        }, null, { timeout: 10_000 });

        const scanState = await page.evaluate(() => {
          const s = window.__epheraE2E || {};
          return {
            source: String(s.qrLastScanSource || ''),
            status: String(s.qrLastScanStatus || ''),
            signaling: String(s.signaling || ''),
          };
        });

        if (scanState.source !== 'image') {
          throw new Error(`Expected QR scan source=image, got ${JSON.stringify(scanState)}`);
        }
        if (scanState.status !== 'empty' && scanState.status !== 'error') {
          throw new Error(`Expected QR invalid-image status empty|error, got ${JSON.stringify(scanState)}`);
        }
        if (scanState.signaling === 'room-joined') {
          throw new Error('Invalid QR image must not join room');
        }

        console.log(`--- E2E (${label}) PASS: invalid image rejected without session side effects ---`);
      } finally {
        try { await ctx.close(); } catch {}
      }
    }

    async function runInviteQrCameraScanScenario({
      label = 'invite-qr-camera-scan',
      senderExtraQuery = '',
      receiverExtraQuery = '',
      expectedEngine = '',
    } = {}) {
      const senderCtx = await newContext();
      const receiverCtx = await newContext();
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      try {
        const normalizeExtraQuery = (value) => {
          const s = String(value || '').trim();
          if (!s) return '';
          return s.startsWith('&') ? s : `&${s}`;
        };
        const senderExtraQ = normalizeExtraQuery(senderExtraQuery);
        const receiverExtraQ = normalizeExtraQuery(receiverExtraQuery);

        console.log(`--- E2E (${label}): launching pages ---`);
        await sender.goto(`${appBaseUrl}/index.html?e2e=1${senderExtraQ}`, { waitUntil: 'domcontentloaded' });
        await receiver.goto(`${appBaseUrl}/index.html?e2e=1${receiverExtraQ}`, { waitUntil: 'domcontentloaded' });

        console.log(`--- E2E (${label}): host creates room and renders invite QR ---`);
        await sender.evaluate(() => {
          const host = document.getElementById('launchpad-host');
          if (!host) throw new Error('launchpad-host button not found');
          host.click();
        });

        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created',
          null,
          { timeout: 20_000 }
        );

        await sender.evaluate(() => {
          const show = document.getElementById('show-invite-qr');
          if (!show) throw new Error('show-invite-qr button not found');
          show.click();
        });
        // What draws the code is fetched on first use, so the code is not there at once.
        await sender.waitForFunction(() => {
          const canvas = document.getElementById('invite-qr-canvas');
          return !!(canvas && !canvas.hidden);
        }, null, { timeout: 10_000 });

        const qr = await sender.evaluate(() => {
          const e2e = window.__epheraE2E || {};
          const canvas = document.getElementById('invite-qr-canvas');
          const dataUrl = canvas && !canvas.hidden && typeof canvas.toDataURL === 'function'
            ? canvas.toDataURL('image/png')
            : '';
          return {
            payload: String(e2e.qrPayload || ''),
            visible: !!(canvas && !canvas.hidden),
            dataUrl,
          };
        });

        if (!qr || !qr.visible || !qr.payload || !qr.dataUrl) {
          throw new Error(`Expected visible invite QR with payload, got ${JSON.stringify(qr)}`);
        }

        console.log(`--- E2E (${label}): installing fake camera QR stream ---`);
        const cameraContract = await receiver.evaluate(async (qrDataUrl) => {
          const e2e = window.__epheraE2E || {};
          const scanSupported = !!e2e.qrScanSupported;
          const hasMedia = !!(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
          const canCapture = !!(
            typeof HTMLCanvasElement !== 'undefined'
            && HTMLCanvasElement.prototype
            && typeof HTMLCanvasElement.prototype.captureStream === 'function'
          );
          if (!scanSupported || !hasMedia || !canCapture) {
            return {
              ok: false,
              reason: 'unsupported-runtime',
              scanSupported,
              hasMedia,
              canCapture,
            };
          }

          const img = await new Promise((resolve, reject) => {
            const v = new Image();
            v.onload = () => resolve(v);
            v.onerror = () => reject(new Error('failed to load QR image'));
            v.src = qrDataUrl;
          });

          const canvas = document.createElement('canvas');
          canvas.width = 420;
          canvas.height = 420;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            return { ok: false, reason: 'canvas-context-unavailable' };
          }

          let raf = 0;
          const drawFrame = () => {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 20, 20, canvas.width - 40, canvas.height - 40);
            raf = requestAnimationFrame(drawFrame);
          };
          drawFrame();

          const stream = canvas.captureStream(12);
          const tracks = stream && typeof stream.getTracks === 'function' ? stream.getTracks() : [];
          if (!stream || tracks.length < 1) {
            if (raf) cancelAnimationFrame(raf);
            return { ok: false, reason: 'stream-unavailable' };
          }

          const media = navigator.mediaDevices;
          const original = media.getUserMedia.bind(media);
          media.getUserMedia = async () => stream;
          window.__epheraFakeCamera = { media, original, stream, raf };
          return { ok: true };
        }, qr.dataUrl);

        if (!cameraContract || !cameraContract.ok) {
          console.log(`--- E2E (${label}): SKIP (${cameraContract ? cameraContract.reason : 'unknown'}) ---`);
          return;
        }

        console.log(`--- E2E (${label}): start camera scan and wait for auto-join ---`);
        await receiver.evaluate(() => {
          const btn = document.getElementById('start-qr-camera');
          if (!btn) throw new Error('start-qr-camera button not found');
          btn.click();
        });

        if (expectedEngine) {
          await receiver.waitForFunction(
            (engine) => {
              const s = window.__epheraE2E;
              return !!(s && s.qrLastScanSource === 'camera' && s.qrLastScanStatus === 'ok' && s.qrScanEngine === engine);
            },
            expectedEngine,
            { timeout: e2eTimeout(20_000) }
          );
        } else {
          await receiver.waitForFunction(
            () => {
              const s = window.__epheraE2E;
              return !!(s && s.qrLastScanSource === 'camera' && s.qrLastScanStatus === 'ok');
            },
            null,
            { timeout: e2eTimeout(20_000) }
          );
        }

        await receiver.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-joined',
          null,
          { timeout: e2eTimeout(20_000) }
        );

        console.log(`--- E2E (${label}): waiting for WebRTC transport open ---`);
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: e2eTimeout(20_000) }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: e2eTimeout(20_000) }),
        ]);

        await receiver.evaluate(() => {
          const btn = document.getElementById('ready-discard');
          if (!btn) throw new Error('ready-discard button not found');
          btn.click();
        });
        await sender.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.peerReady === true,
          null,
          { timeout: e2eTimeout(15_000) }
        );

        console.log(`--- E2E (${label}): selecting file + sending ---`);
        await sender.setInputFiles('#file-input', [filePathSingle]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: e2eTimeout(20_000) });
        await sender.evaluate(() => document.getElementById('send-file').click());

        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.sentDoneCount >= 1, null, { timeout: 60_000 }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.recvDoneCount >= 1, null, { timeout: 60_000 }),
        ]);

        console.log(`--- E2E (${label}) PASS: camera QR scan path transferred successfully ---`);
      } finally {
        try {
          await receiver.evaluate(() => {
            const s = window.__epheraFakeCamera;
            if (!s) return;
            try {
              if (s.media && typeof s.original === 'function') s.media.getUserMedia = s.original;
            } catch {}
            try {
              if (s.stream && typeof s.stream.getTracks === 'function') {
                const tracks = s.stream.getTracks();
                for (const t of tracks) {
                  try { t.stop(); } catch {}
                }
              }
            } catch {}
            try {
              if (s.raf) cancelAnimationFrame(s.raf);
            } catch {}
            try { delete window.__epheraFakeCamera; } catch {}
          });
        } catch {}
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
    }

    async function runInviteQrCameraDeniedScenario({
      label = 'invite-qr-camera-denied',
      receiverExtraQuery = '',
    } = {}) {
      const ctx = await newContext();
      const page = await ctx.newPage();

      try {
        const normalizeExtraQuery = (value) => {
          const s = String(value || '').trim();
          if (!s) return '';
          return s.startsWith('&') ? s : `&${s}`;
        };
        const receiverExtraQ = normalizeExtraQuery(receiverExtraQuery);

        console.log(`--- E2E (${label}): launching page ---`);
        await page.goto(`${appBaseUrl}/index.html?e2e=1${receiverExtraQ}`, { waitUntil: 'domcontentloaded' });

        const cameraContract = await page.evaluate(() => {
          const s = window.__epheraE2E || {};
          const scanSupported = !!s.qrScanSupported;
          const hasMedia = !!(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
          const btn = document.getElementById('start-qr-camera');
          return {
            scanSupported,
            hasMedia,
            startEnabled: !!(btn && !btn.disabled),
          };
        });

        if (!cameraContract.scanSupported || !cameraContract.hasMedia || !cameraContract.startEnabled) {
          console.log(`--- E2E (${label}): SKIP (unsupported-runtime) ---`);
          return;
        }

        console.log(`--- E2E (${label}): forcing getUserMedia denial ---`);
        await page.evaluate(() => {
          const media = navigator.mediaDevices;
          const original = media.getUserMedia.bind(media);
          media.getUserMedia = async () => {
            throw new Error('NotAllowedError');
          };
          window.__epheraFakeDeniedCamera = { media, original };
        });

        await page.evaluate(() => {
          const btn = document.getElementById('start-qr-camera');
          if (!btn) throw new Error('start-qr-camera button not found');
          btn.click();
        });

        await page.waitForFunction(
          () => {
            const s = window.__epheraE2E;
            return !!(s && s.qrLastScanSource === 'camera' && s.qrLastScanStatus === 'denied');
          },
          null,
          { timeout: 10_000 }
        );

        const deniedState = await page.evaluate(() => {
          const s = window.__epheraE2E || {};
          const preview = document.getElementById('qr-camera-preview');
          const stop = document.getElementById('stop-qr-camera');
          return {
            source: String(s.qrLastScanSource || ''),
            status: String(s.qrLastScanStatus || ''),
            signaling: String(s.signaling || ''),
            previewVisible: !!(preview && !preview.hidden),
            stopEnabled: !!(stop && !stop.disabled),
          };
        });

        if (deniedState.source !== 'camera' || deniedState.status !== 'denied') {
          throw new Error(`Expected camera denied state, got ${JSON.stringify(deniedState)}`);
        }
        if (deniedState.signaling === 'room-joined') {
          throw new Error('Camera denial path must not join room');
        }
        if (deniedState.previewVisible) {
          throw new Error('Camera preview must stay hidden when permission is denied');
        }
        if (deniedState.stopEnabled) {
          throw new Error('Stop camera button must stay disabled after permission denial');
        }

        console.log(`--- E2E (${label}) PASS: permission denial handled fail-safe ---`);
      } finally {
        try {
          await page.evaluate(() => {
            const s = window.__epheraFakeDeniedCamera;
            if (!s) return;
            try {
              if (s.media && typeof s.original === 'function') s.media.getUserMedia = s.original;
            } catch {}
            try { delete window.__epheraFakeDeniedCamera; } catch {}
          });
        } catch {}
        try { await ctx.close(); } catch {}
      }
    }

    async function runInvitePackageInvalidScenario() {
      const label = 'invite-package-invalid';
      const ctx = await newContext();
      const page = await ctx.newPage();

      try {
        console.log(`--- E2E (${label}): launching page ---`);
        await page.goto(`${appBaseUrl}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });

        console.log(`--- E2E (${label}): applying invalid package via apply+join ---`);
        await page.evaluate(() => {
          const input = document.getElementById('invite-package-input');
          const applyJoin = document.getElementById('apply-join-invite-package');
          if (!input) throw new Error('invite-package-input not found');
          if (!applyJoin) throw new Error('apply-join-invite-package button not found');
          input.value = [
            'Ephera Invite Package',
            'Room ID: invalid-room',
            'Room Auth Key: bad@key',
          ].join('\n');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          applyJoin.click();
        });

        await page.waitForFunction(
          () => window.__epheraE2E && window.__epheraE2E.invitePackageParseState === 'invalid',
          null,
          { timeout: 10_000 }
        );

        const state = await page.evaluate(() => {
          const s = window.__epheraE2E || null;
          const status = (document.getElementById('status') || {}).textContent || '';
          const inviteState = (document.getElementById('invite-package-state') || {}).textContent || '';
          const disconnect = document.getElementById('disconnect');
          const join = document.getElementById('join-room');
          return {
            signaling: s ? s.signaling || null : null,
            status: String(status || ''),
            inviteState: String(inviteState || ''),
            disconnectDisabled: !!(disconnect && disconnect.disabled),
            joinDisabled: !!(join && join.disabled),
          };
        });

        const text = `${state.status} ${state.inviteState}`.toLowerCase();
        if (!text.includes('that invite is missing its join key')) {
          throw new Error(`Expected invalid package reason in UI, got: ${JSON.stringify(state)}`);
        }
        if (state.signaling === 'room-joined' || state.signaling === 'room-created') {
          throw new Error(`Invalid package must not start signaling session, got signaling=${state.signaling}`);
        }
        if (state.disconnectDisabled !== true) {
          throw new Error('Invalid package must not enable disconnect/session state');
        }
        if (state.joinDisabled !== false) {
          throw new Error('Invalid package must not disable Join control');
        }

        console.log(`--- E2E (${label}) PASS: invalid invite package failed safely without join ---`);
      } finally {
        try { await ctx.close(); } catch {}
      }
    }

    async function runOwnerAuthorityScenario() {
      const label = 'owner-authority-ui';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}`;

      const senderUrl = `${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`;
      const receiverUrl = `${appBaseUrl}/index.html?e2e=1&role=join&autoReady=1&roomId=${encodeURIComponent(roomId)}${secretHash}`;

      const senderCtx = await newContext();
      const receiverCtx = await newContext();
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      try {
        console.log(`--- E2E (${label}): launching pages ---`);
        await sender.goto(senderUrl, { waitUntil: 'domcontentloaded' });
        await receiver.goto(receiverUrl, { waitUntil: 'domcontentloaded' });

        await Promise.all([
          sender.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created',
            null,
            { timeout: 10_000 }
          ),
          receiver.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-joined',
            null,
            { timeout: 10_000 }
          ),
        ]);

        console.log(`--- E2E (${label}): waiting for WebRTC transport open ---`);
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
        ]);

        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): validating owner/peer role contract ---`);
        const readIdentity = async (page) => page.evaluate(() => {
          const s = window.__epheraE2E;
          if (!s) return null;
          return {
            peerId: s.peerId || null,
            roomOwnerPeerId: s.roomOwnerPeerId || null,
            localRole: s.localRole || null,
          };
        });

        const waitIdentityPair = async (timeoutMs) => {
          const startedAt = Date.now();
          let lastPair = null;
          while ((Date.now() - startedAt) < timeoutMs) {
            // eslint-disable-next-line no-await-in-loop
            const senderState = await readIdentity(sender);
            // eslint-disable-next-line no-await-in-loop
            const receiverState = await readIdentity(receiver);
            const senderOwner = !!(senderState && senderState.peerId && senderState.roomOwnerPeerId && senderState.peerId === senderState.roomOwnerPeerId);
            const receiverOwner = !!(receiverState && receiverState.peerId && receiverState.roomOwnerPeerId && receiverState.peerId === receiverState.roomOwnerPeerId);
            const hasBoth = !!(
              senderState && receiverState &&
              senderState.peerId && senderState.roomOwnerPeerId &&
              receiverState.peerId && receiverState.roomOwnerPeerId
            );
            lastPair = { senderState, receiverState, senderOwner, receiverOwner };
            if (hasBoth && (senderOwner !== receiverOwner)) {
              return lastPair;
            }
            // eslint-disable-next-line no-await-in-loop
            await sleep(120);
          }
          throw new Error(`identity contract timeout (last=${JSON.stringify(lastPair)})`);
        };

        const identity = await waitIdentityPair(10_000);
        const ownerPage = identity.senderOwner ? sender : receiver;
        const peerPage = identity.senderOwner ? receiver : sender;

        const ownerControls = await ownerPage.evaluate(() => {
          const rotate = document.getElementById('rotate-room-key');
          const close = document.getElementById('close-room');
          return {
            rotateDisabled: !rotate || !!rotate.disabled,
            closeDisabled: !close || !!close.disabled,
          };
        });
        if (ownerControls.rotateDisabled || ownerControls.closeDisabled) {
          throw new Error(`Expected owner controls enabled on owner peer (identity=${JSON.stringify(identity)})`);
        }

        const peerControls = await peerPage.evaluate(() => {
          const rotate = document.getElementById('rotate-room-key');
          const close = document.getElementById('close-room');
          return {
            rotateDisabled: !rotate || !!rotate.disabled,
            closeDisabled: !close || !!close.disabled,
          };
        });
        if (!peerControls.rotateDisabled || !peerControls.closeDisabled) {
          throw new Error(`Expected owner controls disabled on non-owner peer (identity=${JSON.stringify(identity)})`);
        }

        const nextKey = generateRoomJoinKey(`${label}-next`);
        console.log(`--- E2E (${label}): rotating room auth key via owner control ---`);
        await ownerPage.evaluate((k) => {
          const keyInput = document.getElementById('room-join-key');
          const rotateBtn = document.getElementById('rotate-room-key');
          if (!keyInput) throw new Error('room-join-key input not found');
          if (!rotateBtn) throw new Error('rotate-room-key button not found');
          keyInput.value = k;
          keyInput.dispatchEvent(new Event('input', { bubbles: true }));
          rotateBtn.click();
        }, nextKey);

        await Promise.all([
          sender.waitForFunction((k) => {
            const input = document.getElementById('room-join-key');
            return !!(input && input.value === k);
          }, nextKey, { timeout: e2eTimeout(10_000) }),
          receiver.waitForFunction((k) => {
            const input = document.getElementById('room-join-key');
            return !!(input && input.value === k);
          }, nextKey, { timeout: e2eTimeout(10_000) }),
        ]);

        console.log(`--- E2E (${label}): closing room via owner control ---`);
        await ownerPage.evaluate(() => {
          const closeBtn = document.getElementById('close-room');
          if (!closeBtn) throw new Error('close-room button not found');
          closeBtn.click();
        });

        await Promise.all([
          sender.waitForFunction(() => {
            const dis = document.getElementById('disconnect');
            const create = document.getElementById('create-room');
            const status = (document.getElementById('status') || {}).textContent || '';
            return !!(dis && create && dis.disabled === true && create.disabled === false && status.includes('Room closed by owner'));
          }, null, { timeout: e2eTimeout(12_000) }),
          receiver.waitForFunction(() => {
            const dis = document.getElementById('disconnect');
            const create = document.getElementById('create-room');
            const status = (document.getElementById('status') || {}).textContent || '';
            return !!(dis && create && dis.disabled === true && create.disabled === false && status.includes('Room closed by owner'));
          }, null, { timeout: e2eTimeout(12_000) }),
        ]);

        console.log(`--- E2E (${label}) PASS: owner controls enforced + rotate/close flow succeeded ---`);
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
    }

    async function runOwnerDisconnectTransferScenario() {
      const label = 'owner-disconnect-transfer-ui';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}`;

      const ownerUrl = `${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`;
      const peerUrl = `${appBaseUrl}/index.html?e2e=1&role=join&autoReady=1&roomId=${encodeURIComponent(roomId)}${secretHash}`;

      const ownerCtx = await newContext();
      const peerCtx = await newContext();
      const owner = await ownerCtx.newPage();
      const peer = await peerCtx.newPage();

      try {
        console.log(`--- E2E (${label}): launching pages ---`);
        await owner.goto(ownerUrl, { waitUntil: 'domcontentloaded' });
        await peer.goto(peerUrl, { waitUntil: 'domcontentloaded' });

        await Promise.all([
          owner.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created',
            null,
            { timeout: 10_000 }
          ),
          peer.waitForFunction(
            () => window.__epheraE2E && window.__epheraE2E.signaling === 'room-joined',
            null,
            { timeout: 10_000 }
          ),
        ]);

        console.log(`--- E2E (${label}): waiting for initial role contract ---`);
        await Promise.all([
          owner.waitForFunction(() => {
            const s = window.__epheraE2E;
            if (!s) return false;
            return !!(
              s.localRole === 'owner' &&
              s.peerId &&
              s.roomOwnerPeerId &&
              s.peerId === s.roomOwnerPeerId
            );
          }, null, { timeout: 10_000 }),
          peer.waitForFunction(() => {
            const s = window.__epheraE2E;
            if (!s) return false;
            return !!(
              s.localRole === 'peer' &&
              s.peerId &&
              s.roomOwnerPeerId &&
              s.peerId !== s.roomOwnerPeerId
            );
          }, null, { timeout: 10_000 }),
        ]);

        console.log(`--- E2E (${label}): waiting for WebRTC transport open ---`);
        await Promise.all([
          owner.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          peer.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
        ]);

        const preTransferControls = await peer.evaluate(() => {
          const rotate = document.getElementById('rotate-room-key');
          const close = document.getElementById('close-room');
          return {
            rotateDisabled: !rotate || !!rotate.disabled,
            closeDisabled: !close || !!close.disabled,
          };
        });
        if (!preTransferControls.rotateDisabled || !preTransferControls.closeDisabled) {
          throw new Error(`Expected non-owner controls to be disabled before owner disconnect (${JSON.stringify(preTransferControls)})`);
        }

        console.log(`--- E2E (${label}): closing owner signaling to force ownership transfer ---`);
        // The owner's client reconnects to signaling by itself 250-450 ms after
        // the drop. If that lands before the key rotation below, the two-peer
        // room is full again and the late joiner can never get in, which made
        // this scenario fail about one run in twenty. Keep the owner's
        // signaling down for good: that is the situation under test.
        await owner.routeWebSocket(/.*/, (ws) => {
          ws.close({ code: 1001, reason: 'e2e: signaling stays down for the original owner' });
        });
        await owner.evaluate(() => {
          const e = window.__epheraE2E;
          if (!e || typeof e.closeSignaling !== 'function') {
            throw new Error('e2e closeSignaling hook not available');
          }
          e.closeSignaling();
        });

        await peer.waitForFunction(() => {
          const s = window.__epheraE2E;
          const rotate = document.getElementById('rotate-room-key');
          const close = document.getElementById('close-room');
          if (!s) return false;
          const nowOwner = !!(
            s.localRole === 'owner' &&
              s.peerId &&
              s.roomOwnerPeerId &&
              s.peerId === s.roomOwnerPeerId
          );
          const controlsEnabled = !!(rotate && close && !rotate.disabled && !close.disabled);
          return nowOwner && controlsEnabled;
        }, null, { timeout: 20_000 });

        console.log(`--- E2E (${label}): rotating room key as transferred owner ---`);
        const nextJoinKey = generateRoomJoinKey(`${label}-rotated`);
        const rotatedBaseline = await peer.evaluate(() => {
          const s = window.__epheraE2E;
          return s ? (s.roomKeyRotatedCount || 0) : 0;
        });

        await peer.evaluate((k) => {
          const keyInput = document.getElementById('room-join-key');
          const rotateBtn = document.getElementById('rotate-room-key');
          if (!keyInput) throw new Error('room-join-key input not found');
          if (!rotateBtn) throw new Error('rotate-room-key button not found');
          keyInput.value = k;
          keyInput.dispatchEvent(new Event('input', { bubbles: true }));
          rotateBtn.click();
        }, nextJoinKey);

        await peer.waitForFunction(({ k, baseline }) => {
          const s = window.__epheraE2E;
          const keyInput = document.getElementById('room-join-key');
          if (!s || !keyInput) return false;
          return (
            keyInput.value === k &&
            (s.roomKeyRotatedCount || 0) > baseline
          );
        }, { k: nextJoinKey, baseline: rotatedBaseline }, { timeout: 10_000 });

        console.log(`--- E2E (${label}): validating old key denied / rotated key accepted ---`);
        const lateJoinerCtx = await newContext();
        const lateJoiner = await lateJoinerCtx.newPage();
        try {
          const staleHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}`;
          const staleUrl = `${appBaseUrl}/index.html?e2e=1&role=join&roomId=${encodeURIComponent(roomId)}${staleHash}`;
          await lateJoiner.goto(staleUrl, { waitUntil: 'domcontentloaded' });

          await lateJoiner.waitForFunction(() => {
            const status = (document.getElementById('status') || {}).textContent || '';
            return status.includes('Join unavailable');
          }, null, { timeout: 12_000 });

          await lateJoiner.evaluate((k) => {
            const keyInput = document.getElementById('room-join-key');
            const joinBtn = document.getElementById('join-room');
            if (!keyInput) throw new Error('room-join-key input not found');
            if (!joinBtn) throw new Error('join-room button not found');
            keyInput.value = k;
            keyInput.dispatchEvent(new Event('input', { bubbles: true }));
            joinBtn.click();
          }, nextJoinKey);

          await lateJoiner.waitForFunction(() => {
            const s = window.__epheraE2E;
            return !!(s && s.signaling === 'room-joined');
          }, null, { timeout: 12_000 });
        } finally {
          try { await lateJoinerCtx.close(); } catch {}
        }

        console.log(`--- E2E (${label}) PASS: ownership transferred on disconnect and owner controls remained correct ---`);
      } finally {
	        try { await ownerCtx.close(); } catch {}
	        try { await peerCtx.close(); } catch {}
	      }
	    }

	    async function installFakeFolderPicker(page) {
	      await page.evaluate(() => {
	        const files = Object.create(null); // relative path -> { chunks, size, data, sum, first16, last16 }

	        function normalizeChunk(v) {
	          if (v instanceof Uint8Array) return v;
	          if (v instanceof ArrayBuffer) return new Uint8Array(v);
	          if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
	          throw new Error('unsupported writable chunk type');
	        }

	        function computeDigest(u8) {
	          const size = u8.byteLength >>> 0;
	          let sum = 0;
	          for (let i = 0; i < u8.byteLength; i++) sum = (sum + u8[i]) >>> 0;
	          const first16 = Array.from(u8.slice(0, 16));
	          const last16 = Array.from(u8.slice(Math.max(0, u8.byteLength - 16)));
	          return { size, sum, first16, last16 };
	        }

	        function joinPath(prefix, name) {
	          const safeName = String(name || '').trim();
	          if (!safeName) throw new Error('Invalid path segment');
	          return prefix ? `${prefix}/${safeName}` : safeName;
	        }

	        function createDirHandle(prefix = '') {
	          return {
	            name: prefix ? prefix.split('/').slice(-1)[0] : 'ephera-e2e',
	            async requestPermission() { return 'granted'; },
	            async getDirectoryHandle(name) {
	              return createDirHandle(joinPath(prefix, name));
	            },
	            async removeEntry(name) {
	              const key = joinPath(prefix, name);
	              if (!files[key]) {
	                const err = new Error('NotFoundError');
	                err.name = 'NotFoundError';
	                throw err;
	              }
	              delete files[key];
	            },
	            async getFileHandle(name, opts) {
	              // A real folder answers after a moment, not within the same tick. Without
	              // that, two transfers could never be caught looking up one name together.
	              await new Promise((resolve) => setTimeout(resolve, 5));
	              const key = joinPath(prefix, name);
	              const create = !!(opts && opts.create);
	              if (!files[key]) {
	                if (!create) {
	                  const err = new Error('NotFoundError');
	                  err.name = 'NotFoundError';
	                  throw err;
	                }
	                files[key] = { chunks: [], size: 0, data: null, sum: 0, first16: [], last16: [] };
	              }
	              const entry = files[key];
	              return {
	                // As a real handle does: the file as it was last closed.
	                async getFile() {
	                  return new File(entry.data ? [entry.data] : [], name);
	                },
	                async createWritable() {
	                  entry.chunks = [];
	                  entry.size = 0;
	                  entry.data = null;
	                  entry.sum = 0;
	                  entry.first16 = [];
	                  entry.last16 = [];

	                  entry.seeks = 0;

	                  let aborted = false;
	                  let closed = false;
	                  // Where the next write goes; null means at the end. Like the real
	                  // stream, a write behind the end overwrites what is there.
	                  let cursor = null;

	                  const flatten = () => {
	                    if (entry.chunks.length === 1) return entry.chunks[0];
	                    const flat = new Uint8Array(entry.size);
	                    let off = 0;
	                    for (const c of entry.chunks) {
	                      flat.set(c, off);
	                      off += c.byteLength;
	                    }
	                    entry.chunks = [flat];
	                    return flat;
	                  };

	                  return {
	                    async write(v) {
	                      if (aborted) throw new Error('writable aborted');
	                      if (closed) throw new Error('writable closed');
	                      const u8 = normalizeChunk(v);
	                      const copy = new Uint8Array(u8.byteLength);
	                      copy.set(u8);
	                      if (cursor === null || cursor === entry.size) {
	                        entry.chunks.push(copy);
	                        entry.size += copy.byteLength;
	                        if (cursor !== null) cursor = entry.size;
	                        return;
	                      }
	                      if (cursor > entry.size) throw new Error('fake folder: write past the end of the file');
	                      const end = cursor + copy.byteLength;
	                      let flat = flatten();
	                      if (end > flat.byteLength) {
	                        const grown = new Uint8Array(end);
	                        grown.set(flat, 0);
	                        flat = grown;
	                      }
	                      flat.set(copy, cursor);
	                      entry.chunks = [flat];
	                      entry.size = flat.byteLength;
	                      cursor = end;
	                    },
	                    async seek(position) {
	                      if (aborted) throw new Error('writable aborted');
	                      if (closed) throw new Error('writable closed');
	                      if (!Number.isSafeInteger(position) || position < 0) throw new TypeError('invalid seek position');
	                      cursor = position;
	                      entry.seeks += 1;
	                    },
	                    async close() {
	                      if (aborted) throw new Error('writable aborted');
	                      if (closed) return;
	                      closed = true;

	                      const out = new Uint8Array(entry.size);
	                      let off = 0;
	                      for (const c of entry.chunks) {
	                        out.set(c, off);
	                        off += c.byteLength;
	                      }
	                      entry.data = out;
	                      const d = computeDigest(out);
	                      entry.size = d.size >>> 0;
	                      entry.sum = d.sum >>> 0;
	                      entry.first16 = d.first16;
	                      entry.last16 = d.last16;
	                    },
	                    abort() { aborted = true; },
	                  };
	                },
	              };
	            },
	          };
	        }

	        window.__epheraFakeFs = {
	          list() { return Object.keys(files).sort(); },
	          digest(name) {
	            const e = files[name];
	            if (!e || !e.data) return null;
	            return { name, size: e.size >>> 0, sum: e.sum >>> 0, first16: e.first16, last16: e.last16 };
	          },
	          // Finished files only. The sum above does not depend on byte order; this does.
	          async sha256(name) {
	            const e = files[name];
	            if (!e || !e.data) return null;
	            const d = await crypto.subtle.digest('SHA-256', e.data);
	            return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
	          },
	          seeks(name) {
	            const e = files[name];
	            return e ? (e.seeks || 0) : 0;
	          },
	        };

	        window.showDirectoryPicker = async () => createDirHandle('');
	      });

	      await page.evaluate(() => {
	        const s = window.__epheraE2E;
	        if (s && typeof s.refreshPreflight === 'function') s.refreshPreflight();
	      });

	      await page.waitForFunction(() => {
	        const s = window.__epheraE2E;
	        const btn = document.getElementById('pick-receive-folder');
	        if (!s || !btn) return false;
	        return s.preflightFolderSaveCapable === true && btn.disabled === false;
	      }, null, { timeout: 10_000 });
	    }

	    async function runFolderSavePolyfillScenario() {
      const label = 'folder-save-polyfill';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}`;

      // Use the deploy path (server/serve.js) and same-origin signaling.
      const senderUrl = `${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`;
      // Disable autoReady so the "ready" event is produced only by the folder picker path.
      const receiverUrl = `${appBaseUrl}/index.html?e2e=1&role=join&roomId=${encodeURIComponent(roomId)}${secretHash}`;

      const senderCtx = await newContext();
      const receiverCtx = await newContext();
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      try {
        console.log(`--- E2E (${label}): launching pages ---`);
        await sender.goto(senderUrl, { waitUntil: 'domcontentloaded' });
        await receiver.goto(receiverUrl, { waitUntil: 'domcontentloaded' });

        console.log(`--- E2E (${label}): waiting for WebRTC transport open ---`);
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
        ]);

        console.log(`--- E2E (${label}): syncing auto-generated passphrase ---`);
        const senderPass = await sender.evaluate(() => (document.getElementById('passphrase') || {}).value || '');
        if (!senderPass) throw new Error('Expected sender passphrase to be populated');

        await receiver.evaluate((p) => {
          const input = document.getElementById('passphrase');
          if (!input) throw new Error('passphrase input not found');
          input.value = p;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }, senderPass);

	        console.log(`--- E2E (${label}): installing in-memory folder picker polyfill ---`);
	        await installFakeFolderPicker(receiver);

        console.log(`--- E2E (${label}): picking receive folder (polyfilled) ---`);
        await receiver.evaluate(() => {
          const btn = document.getElementById('pick-receive-folder');
          if (!btn) throw new Error('pick-receive-folder button not found');
          btn.click();
        });

        // Wait for sender to observe receiver readiness (requires signaling).
        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.peerReady === true, null, { timeout: 15_000 });
        await receiver.waitForFunction(() => {
          const s = window.__epheraE2E;
          if (!s) return false;
          const modeOk = s.receiveDestinationMode === 'saved';
          const label = String(s.receiveDestinationLabel || '').toLowerCase();
          return modeOk && label.includes('save to folder');
        }, null, { timeout: 15_000 });

        console.log(`--- E2E (${label}): selecting file + sending ---`);
        await sender.setInputFiles('#file-input', [filePathSingle]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 20_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());

        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.sentDoneCount >= 1, null, { timeout: 60_000 }),
          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.recvDoneCount >= 1, null, { timeout: 60_000 }),
        ]);

        console.log(`--- E2E (${label}): waiting for saved delivery receipt ---`);
        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.deliveredSavedCount >= 1, null, { timeout: 15_000 });

        const digest = await receiver.evaluate(() => {
          const fs = window.__epheraFakeFs;
          if (!fs || typeof fs.list !== 'function' || typeof fs.digest !== 'function') return null;
          const names = fs.list();
          if (!Array.isArray(names) || names.length !== 1) return { names };
          return fs.digest(names[0]);
        });

        if (!digest) throw new Error('Expected fake FS digest to be available');
        if (!digest.name || typeof digest.size !== 'number') throw new Error(`Bad fake FS digest: ${JSON.stringify(digest)}`);
        if (digest.name !== 'e2e.bin') throw new Error(`Expected saved name e2e.bin, got ${digest.name}`);
        if (digest.size !== fileSize) throw new Error(`Saved size mismatch: expected ${fileSize}, got ${digest.size}`);
        if (digest.sum !== 66846720) throw new Error(`Saved checksum mismatch: expected 66846720, got ${digest.sum}`);
        if (JSON.stringify(digest.first16) !== JSON.stringify([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])) {
          throw new Error(`Saved first16 mismatch: ${JSON.stringify(digest.first16)}`);
        }
        if (JSON.stringify(digest.last16) !== JSON.stringify([240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255])) {
          throw new Error(`Saved last16 mismatch: ${JSON.stringify(digest.last16)}`);
        }

        const receiverState = await receiver.evaluate(() => window.__epheraE2E);
        if (!receiverState) throw new Error('Missing receiver __epheraE2E state');
        if (receiverState.receiveDestinationMode !== 'saved') {
          throw new Error(`Expected saved destination mode, got ${receiverState.receiveDestinationMode}`);
        }
        const inboundOutcome = String(receiverState.lastInboundOutcome || '').toLowerCase();
        if (!inboundOutcome.includes('saved -> ephera-e2e/e2e.bin')) {
          throw new Error(`Expected saved inbound outcome, got ${JSON.stringify(receiverState.lastInboundOutcome)}`);
        }

	        console.log(`--- E2E (${label}) PASS: saved receipt + saved bytes verified (polyfill) ---`);
	      } finally {
	        try { await senderCtx.close(); } catch {}
	        try { await receiverCtx.close(); } catch {}
	      }
	    }

	    async function runFolderSendPolyfillScenario() {
	      const label = 'folder-send-polyfill';
	      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
	      const roomJoinKey = generateRoomJoinKey(label);
	      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}`;

	      const senderUrl = `${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`;
	      const receiverUrl = `${appBaseUrl}/index.html?e2e=1&role=join&roomId=${encodeURIComponent(roomId)}${secretHash}`;

	      const senderCtx = await newContext();
	      const receiverCtx = await newContext();
	      const sender = await senderCtx.newPage();
	      const receiver = await receiverCtx.newPage();

	      try {
	        console.log(`--- E2E (${label}): launching pages ---`);
	        await sender.goto(senderUrl, { waitUntil: 'domcontentloaded' });
	        await receiver.goto(receiverUrl, { waitUntil: 'domcontentloaded' });

	        await Promise.all([
	          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
	          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
	        ]);

	        console.log(`--- E2E (${label}): syncing auto-generated passphrase ---`);
	        const senderPass = await sender.evaluate(() => (document.getElementById('passphrase') || {}).value || '');
	        if (!senderPass) throw new Error('Expected sender passphrase to be populated');

	        await receiver.evaluate((p) => {
	          const input = document.getElementById('passphrase');
	          if (!input) throw new Error('passphrase input not found');
	          input.value = p;
	          input.dispatchEvent(new Event('input', { bubbles: true }));
	        }, senderPass);

	        console.log(`--- E2E (${label}): installing nested fake folder picker ---`);
	        await installFakeFolderPicker(receiver);

	        await receiver.evaluate(() => {
	          const btn = document.getElementById('pick-receive-folder');
	          if (!btn) throw new Error('pick-receive-folder button not found');
	          btn.click();
	        });

	        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.peerReady === true, null, { timeout: 15_000 });

	        console.log(`--- E2E (${label}): selecting sender folder + sending ---`);
	        await sender.setInputFiles('#folder-input', folderBatchRoot);
	        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 20_000 });
	        await sender.evaluate(() => document.getElementById('send-file').click());

	        await Promise.all([
	          sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.sentDoneCount >= 2, null, { timeout: 60_000 }),
	          receiver.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.recvDoneCount >= 2, null, { timeout: 60_000 }),
	        ]);

	        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.deliveredSavedCount >= 2, null, { timeout: 20_000 });

	        const fsState = await receiver.evaluate(() => {
	          const fs = window.__epheraFakeFs;
	          if (!fs || typeof fs.list !== 'function' || typeof fs.digest !== 'function') return null;
	          const names = fs.list();
	          return {
	            names,
	            docs: fs.digest('payload-folder/docs/guide.bin'),
	            media: fs.digest('payload-folder/media/clip.bin'),
	          };
	        });

	        if (!fsState || !Array.isArray(fsState.names)) {
	          throw new Error(`Expected fake FS state, got ${JSON.stringify(fsState)}`);
	        }

	        for (const expected of [folderBatchRelA, folderBatchRelB]) {
	          if (!fsState.names.includes(expected)) {
	            throw new Error(`Saved folder listing missing ${expected}: ${JSON.stringify(fsState.names)}`);
	          }
	        }

	        const docs = fsState.docs;
	        const media = fsState.media;
	        if (!docs || docs.name !== folderBatchRelA) throw new Error(`Bad docs digest: ${JSON.stringify(docs)}`);
	        if (!media || media.name !== folderBatchRelB) throw new Error(`Bad media digest: ${JSON.stringify(media)}`);

	        for (const [actual, expected, labelPart] of [
	          [docs, folderBatchDigestA, 'docs'],
	          [media, folderBatchDigestB, 'media'],
	        ]) {
	          if (actual.size !== expected.size) throw new Error(`${labelPart} size mismatch: expected ${expected.size}, got ${actual.size}`);
	          if (actual.sum !== expected.sum) throw new Error(`${labelPart} checksum mismatch: expected ${expected.sum}, got ${actual.sum}`);
	          if (JSON.stringify(actual.first16) !== JSON.stringify(expected.first16)) {
	            throw new Error(`${labelPart} first16 mismatch: ${JSON.stringify(actual.first16)}`);
	          }
	          if (JSON.stringify(actual.last16) !== JSON.stringify(expected.last16)) {
	            throw new Error(`${labelPart} last16 mismatch: ${JSON.stringify(actual.last16)}`);
	          }
	        }

	        const receiverState = await receiver.evaluate(() => window.__epheraE2E);
	        if (!receiverState) throw new Error('Missing receiver __epheraE2E state');
	        const recvTitles = Array.isArray(receiverState.recvTitles) ? receiverState.recvTitles : [];
	        for (const expected of [folderBatchRelA, folderBatchRelB]) {
	          if (!recvTitles.includes(expected)) {
	            throw new Error(`Expected recvTitles to include ${expected}, got ${JSON.stringify(recvTitles)}`);
	          }
	        }

	        console.log(`--- E2E (${label}) PASS: folder hierarchy preserved across sender metadata + receiver save path ---`);
	      } finally {
	        try { await senderCtx.close(); } catch {}
	        try { await receiverCtx.close(); } catch {}
	      }
	    }

    async function runFolderInputFallbackScenario() {
      const label = 'folder-input-fallback';
      await runScenario({
        label,
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        senderExtraQuery: 'noFolderUpload=1',
        selectionMode: 'folder-input',
        folderInputPath: folderBatchRoot,
        files: [
          {
            name: 'guide.bin',
            mimeType: 'application/octet-stream',
            buffer: fileBuf,
          },
          {
            name: 'clip.bin',
            mimeType: 'application/octet-stream',
            buffer: fileBuf2,
          },
        ],
        expectSenderFolderUploadCapable: false,
        expectSelectionSummaryIncludes: 'files ready to send',
        expectSelectionSummaryExcludes: 'folder “',
        expectReceipt: true,
      });
      console.log(`--- E2E (${label}) PASS: unsupported folder runtime downgraded to file payload mode ---`);
    }

    async function runLedgerClearActiveScenario() {
      const label = 'ledger-clear-active';
      await runScenario({
        label,
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        files: [filePathCrash],
        transferTimeoutMs: 120_000,
        expectReceipt: true,
        onSendStarted: async ({ sender, readTransferLedgerSnapshot: readLedger }) => {
          await sender.waitForFunction(() => {
            const el = document.getElementById('transfer-ledger-active-count');
            const text = el ? String(el.textContent || '') : '';
            const m = text.match(/(\d+)/);
            return !!(m && Number(m[1]) > 0);
          }, null, { timeout: 20_000 });

          await sender.evaluate(() => {
            const btn = document.getElementById('clear-transfer-ledger');
            if (!btn) throw new Error('clear-transfer-ledger button not found');
            btn.click();
          });

          const snapshot = await readLedger(sender);
          if (!snapshot || snapshot.count < 1 || snapshot.active < 1) {
            throw new Error(`Active ledger entry disappeared after clear: ${JSON.stringify(snapshot)}`);
          }
        },
      });
      console.log(`--- E2E (${label}) PASS: clear action preserved active in-flight ledger entries ---`);
    }

    async function runLedgerOverflowRetentionScenario() {
      const label = 'ledger-overflow-active-retention';
      const overflowFiles = [];
      for (let i = 0; i < 48; i++) {
        overflowFiles.push({
          name: `overflow-${i}.bin`,
          mimeType: 'application/octet-stream',
          buffer: Buffer.alloc(512 * 1024, i & 0xff),
        });
      }

      await runScenario({
        label,
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        files: overflowFiles,
        // Slow enough for the list, drawn now and then, to show the moment that is waited for.
        recvDelayMs: 30,
        transferTimeoutMs: 120_000,
        expectReceipt: true,
        onSendStarted: async ({ receiver, readTransferLedgerSnapshot: readLedger }) => {
          await receiver.waitForFunction(() => {
            const parse = (id) => {
              const el = document.getElementById(id);
              const txt = el ? String(el.textContent || '') : '';
              const m = txt.match(/(\d+)/);
              return m ? Number(m[1]) : 0;
            };
            const cards = document.querySelectorAll('#transfer-ledger-list .ledger-entry').length;
            const active = parse('transfer-ledger-active-count');
            const s = window.__epheraE2E;
            const recvDone = s ? Number(s.recvDoneCount || 0) : 0;
            return recvDone >= 41 && recvDone < 48 && cards >= 40 && active > 0;
          }, null, { timeout: 90_000 });

          const snapshot = await readLedger(receiver);
          if (!snapshot || snapshot.count < 40) {
            throw new Error(`Receiver ledger did not retain active overflow entries: ${JSON.stringify(snapshot)}`);
          }
        },
      });
      console.log(`--- E2E (${label}) PASS: active inbound entries were retained beyond settled cap during overflow ---`);
    }

    // A host that is still waiting for its peer must get its room back after a
    // signaling outage, so the invite it already shared keeps working.
    async function runWaitingHostSurvivesSignalingRestartScenario() {
      const label = 'waiting-host-survives-signaling-restart';
      if (!signaling || !signaling.proc) {
        console.log(`--- E2E (${label}): SKIP (needs the local signaling process) ---`);
        return;
      }
      // An earlier scenario (signaling-crash) kills this process on purpose
      // and leaves it down; this one needs it running to begin with.
      if (!(await canConnect(signalPort))) {
        signaling = await startSignalingServer(signalPort);
      }
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const sigQ = `&signalUrl=${encodeURIComponent(signalUrl)}`;
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=e2e-passphrase`;

      const hostCtx = await newContext();
      const guestCtx = await newContext();
      const host = await hostCtx.newPage();
      const guest = await guestCtx.newPage();

      try {
        console.log(`--- E2E (${label}): host creates the room and waits ---`);
        await host.goto(`${baseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${sigQ}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await host.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
        const linkBefore = await host.evaluate(() => document.getElementById('join-link').value);

        console.log(`--- E2E (${label}): signaling server dies ---`);
        try { signaling.proc.kill('SIGKILL'); } catch {}
        await withTimeout(signaling.exited, 5000);
        await host.waitForFunction(() => window.__epheraE2E.signalingConnected === false, null, { timeout: 10_000 });

        const whileDown = await host.evaluate(() => ({
          inviteVisible: !document.getElementById('invite-card').hidden,
          startHidden: document.getElementById('room-controls').hidden,
          link: document.getElementById('join-link').value,
          meta: document.getElementById('product-signal-meta').textContent,
          noticeHidden: document.getElementById('notice').hidden,
        }));
        if (!whileDown.inviteVisible || !whileDown.startHidden || whileDown.link !== linkBefore
          || !whileDown.meta.includes('Reconnecting') || !whileDown.noticeHidden) {
          throw new Error(`Waiting host gave up its room when signaling dropped: ${JSON.stringify(whileDown)}`);
        }

        console.log(`--- E2E (${label}): signaling server returns; the room is recreated ---`);
        signaling = await startSignalingServer(signalPort);
        await host.waitForFunction(
          () => window.__epheraE2E.signalingConnected === true && window.__epheraE2E.signalingReconnects >= 1 && window.__epheraE2E.localRole === 'owner',
          null,
          { timeout: 30_000 }
        );

        console.log(`--- E2E (${label}): the original invite still connects ---`);
        await guest.goto(`${baseUrl}/index.html?e2e=1&role=join&autoReady=1&roomId=${encodeURIComponent(roomId)}${sigQ}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await Promise.all([
          host.waitForFunction(() => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
          guest.waitForFunction(() => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
        ]);
        await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await host.setInputFiles('#file-input', [filePathSingle]);
        await host.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await host.evaluate(() => document.getElementById('send-file').click());
        await guest.waitForFunction(() => window.__epheraE2E.recvDone === true, null, { timeout: 30_000 });
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: the waiting room came back and the invite still worked ---`);
    }

    // A receiver that is slower than the sender must slow the sender down
    // (Stage 22 flow control) instead of overflowing and aborting.
    async function runSlowReceiverFlowControlScenario() {
      const label = 'slow-receiver-flow-control';
      await runScenario({
        label,
        passphrase: 'e2e-passphrase',
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        files: [{
          name: 'slow-receiver.bin',
          mimeType: 'application/octet-stream',
          buffer: Buffer.alloc(16 * 1024 * 1024, 0x2c), // 4x the receiver's bounded queue
        }],
        recvDelayMs: 3,
        transferTimeoutMs: 120_000,
        expectReceipt: true,
      });
      console.log(`--- E2E (${label}) PASS: slow receiver paced the sender and received every byte ---`);
    }

    // A rejected join must leave the page usable: no stale socket, controls
    // enabled, a plain-language explanation, and a second attempt that works.
    async function runFailedJoinRecoversScenario() {
      const label = 'failed-join-recovers';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);

      const hostCtx = await newContext();
      const guestCtx = await newContext();
      const host = await hostCtx.newPage();
      const guest = await guestCtx.newPage();

      try {
        console.log(`--- E2E (${label}): joining a room that does not exist ---`);
        await guest.goto(`${appBaseUrl}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });
        await guest.evaluate(({ rid, key }) => {
          document.getElementById('room-id').value = rid;
          document.getElementById('room-join-key').value = key;
          document.getElementById('join-room').click();
        }, { rid: roomId, key: roomJoinKey });

        await guest.waitForFunction(() => {
          const status = (document.getElementById('status') || {}).textContent || '';
          return status.includes('Join unavailable');
        }, null, { timeout: 12_000 });

        const afterFailure = await guest.evaluate(() => ({
          noticeVisible: !document.getElementById('notice').hidden,
          noticeTitle: document.getElementById('notice-title').textContent,
          signalingChip: document.getElementById('state-signaling').textContent,
          hostDisabled: document.getElementById('launchpad-host').disabled,
          joinDisabled: document.getElementById('apply-join-invite-package').disabled,
          manualJoinDisabled: document.getElementById('join-room').disabled,
          startStageHidden: document.getElementById('room-controls').hidden,
          keptRoomId: document.getElementById('room-id').value,
          keptKey: document.getElementById('room-join-key').value,
          signalingConnected: window.__epheraE2E.signalingConnected,
        }));
        const expected = {
          noticeVisible: true,
          noticeTitle: 'Could not join that room',
          signalingChip: 'signaling: offline',
          hostDisabled: false,
          joinDisabled: false,
          manualJoinDisabled: false,
          startStageHidden: false,
          keptRoomId: roomId,
          keptKey: roomJoinKey,
          signalingConnected: false,
        };
        for (const [key, value] of Object.entries(expected)) {
          if (afterFailure[key] !== value) {
            throw new Error(`After a rejected join, ${key} was ${JSON.stringify(afterFailure[key])} (expected ${JSON.stringify(value)}): ${JSON.stringify(afterFailure)}`);
          }
        }

        console.log(`--- E2E (${label}): the room appears; the same page joins without a reload ---`);
        const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=e2e-passphrase`;
        await host.goto(`${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await host.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });

        await guest.evaluate(() => {
          document.getElementById('passphrase').value = 'e2e-passphrase';
          document.getElementById('passphrase').dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('join-room').click();
        });

        await Promise.all([
          host.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          guest.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
        ]);
        await Promise.all([
          host.waitForFunction(() => window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
          guest.waitForFunction(() => window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
        ]);
        const noticeGone = await guest.evaluate(() => document.getElementById('notice').hidden);
        if (!noticeGone) throw new Error('The failure notice was still showing after a successful connection');
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: rejected join explained itself and the retry connected ---`);
    }

    // If the other device drops out before a channel exists, the host keeps
    // its room, so the invite it already shared still works. The device that drops out will
    // only connect through a relay, and this server runs without Ephera's, so it never can.
    async function runHostKeepsRoomAfterEarlyLeaveScenario() {
      const label = 'host-keeps-room-after-early-leave';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=e2e-passphrase`;
      const port = await getFreePort();
      const server = await startAppServer(port, { RELAY: 'off' });
      const base = `http://127.0.0.1:${port}`;

      const hostCtx = await newContext();
      const firstCtx = await newContext();
      const secondCtx = await newContext();
      const host = await hostCtx.newPage();
      const first = await firstCtx.newPage();
      const second = await secondCtx.newPage();

      try {
        console.log(`--- E2E (${label}): host creates the room ---`);
        await host.goto(`${base}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await host.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
        const linkBefore = await host.evaluate(() => document.getElementById('join-link').value);

        console.log(`--- E2E (${label}): a device joins but can never connect (relay-only, no relay), then leaves ---`);
        await first.goto(`${base}/index.html?e2e=1&role=join&icePolicy=relay&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await first.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-joined', null, { timeout: 10_000 });
        // The host has started negotiating with it.
        await host.waitForFunction(() => document.getElementById('product-signal-label').textContent.includes('Connecting'), null, { timeout: 10_000 });
        await firstCtx.close();

        await host.waitForFunction(() => {
          const status = (document.getElementById('status') || {}).textContent || '';
          return status.includes('left before connecting');
        }, null, { timeout: 15_000 });

        const hostState = await host.evaluate(() => ({
          inviteVisible: !document.getElementById('invite-card').hidden,
          link: document.getElementById('join-link').value,
          signalingChip: document.getElementById('state-signaling').textContent,
          pill: document.getElementById('product-signal-label').textContent,
          transportOpen: window.__epheraE2E.transportOpen,
          role: window.__epheraE2E.localRole,
        }));
        if (!hostState.inviteVisible || hostState.link !== linkBefore || hostState.signalingChip !== 'signaling: connected'
          || hostState.transportOpen !== false || hostState.role !== 'owner' || hostState.pill !== 'Waiting for the other device') {
          throw new Error(`Host did not keep its room after an early leave: ${JSON.stringify(hostState)}`);
        }

        console.log(`--- E2E (${label}): a second device uses the same invite and connects ---`);
        await second.goto(`${base}/index.html?e2e=1&role=join&autoReady=1&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await Promise.all([
          host.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          second.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
        ]);
        await host.waitForFunction(() => window.__epheraE2E.peerReady === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 });

        await host.setInputFiles('#file-input', [filePathSingle]);
        await host.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await host.evaluate(() => document.getElementById('send-file').click());
        await second.waitForFunction(() => window.__epheraE2E.recvDone === true, null, { timeout: 30_000 });
        const got = await second.evaluate(() => window.__epheraE2E.recvTotalBytes);
        if (got !== fileSize) throw new Error(`Second device received ${got} bytes, expected ${fileSize}`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await firstCtx.close(); } catch {}
        try { await secondCtx.close(); } catch {}
        try { server.proc.kill('SIGINT'); } catch {}
        await Promise.race([server.exited, sleep(3000)]);
      }
      console.log(`--- E2E (${label}) PASS: the invite survived an early drop-out ---`);
    }

    // Download mode: the receive path every browser has. The file must reach
    // the browser's download manager byte-for-byte, and the sender must learn
    // how it was delivered.
    async function runDownloadModeScenario() {
      const label = 'download-mode';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=e2e-passphrase`;

      const senderCtx = await newContext();
      const receiverCtx = await newContext({ acceptDownloads: true });
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      try {
        console.log(`--- E2E (${label}): connecting ---`);
        await sender.goto(`${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
        // 1 MiB budget so the limit can be exercised cheaply afterwards.
        await receiver.goto(`${appBaseUrl}/index.html?e2e=1&role=join&downloadLimitMb=1&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
          receiver.waitForFunction(() => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
        ]);

        console.log(`--- E2E (${label}): receiver picks download mode ---`);
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await receiver.waitForFunction(() => window.__epheraE2E.receiveDestinationMode === 'download', null, { timeout: 5_000 });
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): a file inside the limit downloads intact ---`);
        const downloadPromise = receiver.waitForEvent('download', { timeout: 30_000 });
        await sender.setInputFiles('#file-input', [filePathSingle]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        const download = await downloadPromise;
        if (download.suggestedFilename() !== path.basename(filePathSingle)) {
          throw new Error(`Download was named ${download.suggestedFilename()}, expected ${path.basename(filePathSingle)}`);
        }
        const savedPath = await download.path();
        const saved = fs.readFileSync(savedPath);
        if (!saved.equals(fileBuf)) {
          throw new Error(`Downloaded bytes differ from the sent file (${saved.length} vs ${fileBuf.length} bytes)`);
        }
        await sender.waitForFunction(() => window.__epheraE2E.deliveredDownloadCount === 1, null, { timeout: 15_000 });
        const senderRow = await sender.evaluate(() => document.getElementById('transfers').textContent);
        if (!senderRow.includes('Delivered') || !senderRow.includes('offered it as a download')) throw new Error(`Sender row did not report a download delivery: ${senderRow}`);

        console.log(`--- E2E (${label}): the held file counts against the limit until it is removed ---`);
        const heldActions = await receiver.evaluate(() => Array.from(document.querySelectorAll('#transfers .transfer-action')).map((b) => b.textContent));
        if (heldActions.join('|') !== 'Save again|Remove') throw new Error(`Unexpected row actions: ${heldActions.join('|')}`);

        console.log(`--- E2E (${label}): a file over the limit is refused, with the reason, on both sides ---`);
        const tooBigBytes = 12 * 1024 * 1024;
        await sender.setInputFiles('#file-input', [{
          name: 'too-big.bin',
          mimeType: 'application/octet-stream',
          buffer: Buffer.alloc(tooBigBytes, 0x41),
        }]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        await sender.waitForFunction(() => document.getElementById('transfers').textContent.includes('Refused · too large for the other device'), null, { timeout: 20_000 });
        await receiver.waitForFunction(() => {
          const notice = document.getElementById('notice');
          return !notice.hidden && document.getElementById('notice-title').textContent.includes('too large for download mode');
        }, null, { timeout: 10_000 });
        // The refusal must actually stop the stream: at most one flow window
        // (about 3 MiB) of the 12 MiB file may have left the sender.
        const sentBytesAfterRefusal = await sender.evaluate(() => window.__epheraE2E.sentTotalBytes);
        if (sentBytesAfterRefusal > fileSize + 6 * 1024 * 1024) {
          throw new Error(`Sender kept streaming a refused file (${sentBytesAfterRefusal - fileSize} of ${tooBigBytes} bytes read)`);
        }
        const stillOpen = await sender.evaluate(() => window.__epheraE2E.transportOpen);
        if (!stillOpen) throw new Error('A refused file tore down the whole session');

        console.log(`--- E2E (${label}): a small file over what is left is refused with the reason too ---`);
        // Small enough to be handed over in one go, so the refusal arrives after the sender
        // has finished sending. The row must say why, not "sent".
        await sender.setInputFiles('#file-input', [{
          name: 'small-over-limit.bin',
          mimeType: 'application/octet-stream',
          buffer: Buffer.alloc(768 * 1024, 0x42),
        }]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        const smallRow = () => sender.evaluate(() => Array.from(document.querySelectorAll('#transfers .transfer-out'))
          .map((row) => row.textContent).find((text) => text.includes('small-over-limit.bin')) || '');
        try {
          await sender.waitForFunction(() => Array.from(document.querySelectorAll('#transfers .transfer-out'))
            .some((row) => row.textContent.includes('small-over-limit.bin') && row.textContent.includes('Refused · too large for the other device')), null, { timeout: 15_000 });
        } catch {
          throw new Error(`The sender did not say why the small file was refused: ${(await smallRow()).slice(0, 140)}`);
        }
        if (!(await smallRow()).includes('download mode')) throw new Error('The sender was not told what to do about the small refused file');

        console.log(`--- E2E (${label}): removing the held file frees the budget for the next one ---`);
        await receiver.evaluate(() => {
          const remove = Array.from(document.querySelectorAll('#transfers .transfer-action')).find((b) => b.textContent === 'Remove');
          if (!remove) throw new Error('Remove button not found');
          remove.click();
        });
        const secondDownload = receiver.waitForEvent('download', { timeout: 30_000 });
        await sender.setInputFiles('#file-input', [filePathB]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        const second = await secondDownload;
        const secondSaved = fs.readFileSync(await second.path());
        if (!secondSaved.equals(fileBuf2)) throw new Error('Second download differs from the sent file');
        await sender.waitForFunction(() => window.__epheraE2E.deliveredDownloadCount === 2, null, { timeout: 15_000 });
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: download mode delivered intact files and enforced its memory limit ---`);
    }

    // Runs in the page before the app does. It lets a test act at the level of single
    // DataChannel frames, underneath the app: drop or rewrite what a page sends (what a
    // man-in-the-middle could do to it), send frames of its own, and answer incoming
    // frames. Nothing in the app knows about it.
    const CHANNEL_TAP_SCRIPT = () => {
      const channels = [];
      window.__e2eSentFrames = [];
      window.__e2eRecord = false;
      window.__e2eTamper = null;
      window.__e2eEchoed = 0;

      const originalSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function send(data) {
        let frame = null;
        if (data instanceof ArrayBuffer) frame = new Uint8Array(data);
        else if (ArrayBuffer.isView(data)) frame = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (!frame) return originalSend.call(this, data);

        if (!channels.includes(this)) {
          channels.push(this);
          const channel = this;
          channel.addEventListener('message', (event) => {
            if (!window.__e2eEchoReserved || !(event.data instanceof ArrayBuffer)) return;
            const incoming = new Uint8Array(event.data);
            // Reserved-domain META: the greeting and the passphrase proof.
            if (incoming[0] === 0x05 && (incoming[1] & 0x80) === 0x80) {
              window.__e2eEchoed += 1;
              originalSend.call(channel, incoming.slice());
            }
          });
        }

        const copy = frame.slice();
        if (window.__e2eRecord) window.__e2eSentFrames.push(copy.slice());
        // Stage 33: an offer goes ahead of every batch. The tampering is meant for the files.
        const offerIds = window.__epheraE2E && window.__epheraE2E.offerTransferIds;
        const offerFrame = Array.isArray(offerIds) && copy.length >= 9
          && offerIds.includes(Array.from(copy.subarray(1, 9), (b) => b.toString(16).padStart(2, '0')).join(''));
        if (typeof window.__e2eTamper === 'function' && !offerFrame) {
          const out = window.__e2eTamper(copy);
          if (out === null) return undefined;
          return originalSend.call(this, out);
        }
        return originalSend.call(this, copy);
      };

      window.__e2eRawSend = (bytes) => {
        const channel = channels[channels.length - 1];
        if (!channel) throw new Error('no data channel to send on');
        originalSend.call(channel, new Uint8Array(bytes));
      };
      window.__e2eRawSendText = (text) => {
        const channel = channels[channels.length - 1];
        if (!channel) throw new Error('no data channel to send on');
        originalSend.call(channel, String(text));
      };
    };

    async function sendOneFile(page, name, buffer) {
      await page.setInputFiles('#file-input', [{ name, mimeType: 'application/octet-stream', buffer }]);
      await page.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
      await page.evaluate(() => document.getElementById('send-file').click());
    }

    async function runHostilePeerScenario() {
      const label = 'hostile-peer';
      const passphrase = 'e2e-passphrase';

      // ---- 1. A device without the passphrase echoes the proof back ----
      {
        const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}-echo`;
        const roomJoinKey = generateRoomJoinKey(`${label}-echo`);
        const victimCtx = await newContext();
        const attackerCtx = await newContext();
        await attackerCtx.addInitScript(CHANNEL_TAP_SCRIPT);
        await attackerCtx.addInitScript(() => { window.__e2eEchoReserved = true; });
        const victim = await victimCtx.newPage();
        const attacker = await attackerCtx.newPage();

        try {
          console.log(`--- E2E (${label}): a device without the passphrase echoes the proof back ---`);
          await victim.goto(`${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=${passphrase}`, { waitUntil: 'domcontentloaded' });
          await victim.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
          await attacker.goto(`${appBaseUrl}/index.html?e2e=1&role=join&roomId=${encodeURIComponent(roomId)}#roomJoinKey=${encodeURIComponent(roomJoinKey)}`, { waitUntil: 'domcontentloaded' });
          await Promise.all([
            victim.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
            attacker.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          ]);

          // The victim offers its proof again and again; every one of them comes back.
          // (If an echo were accepted the victim would stop offering, so watch for that
          // instead of only counting echoes.)
          const echoDeadline = Date.now() + 15_000;
          while (Date.now() < echoDeadline) {
            if (await victim.evaluate(() => window.__epheraE2E.passphraseVerified === true)) {
              throw new Error('An echoed proof was accepted: the victim shows the passphrase as verified');
            }
            if (await attacker.evaluate(() => window.__e2eEchoed >= 3)) break;
            await sleep(250);
          }
          if (!(await attacker.evaluate(() => window.__e2eEchoed >= 3))) throw new Error('The echoing device never saw a proof to echo');
          await sleep(1500);
          const state = await victim.evaluate(() => ({
            verified: window.__epheraE2E.passphraseVerified,
            chip: (document.getElementById('security-chip') || {}).textContent || '',
            sendDisabled: document.getElementById('send-file').disabled,
          }));
          if (state.verified) throw new Error('An echoed proof was accepted: the victim shows the passphrase as verified');
          if (/verified/i.test(state.chip) && !/not verified|unverified/i.test(state.chip)) {
            throw new Error(`The victim's security chip claims verification: ${JSON.stringify(state.chip)}`);
          }
          if (!state.sendDisabled) throw new Error('The victim could send to a device that never proved the passphrase');
        } finally {
          try { await victimCtx.close(); } catch {}
          try { await attackerCtx.close(); } catch {}
        }
      }

      // ---- 2. Two honest devices with somebody on the wire between them ----
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}-wire`;
      const roomJoinKey = generateRoomJoinKey(`${label}-wire`);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=${passphrase}`;
      const senderCtx = await newContext();
      const receiverCtx = await newContext({ acceptDownloads: true });
      await senderCtx.addInitScript(CHANNEL_TAP_SCRIPT);
      await receiverCtx.addInitScript(CHANNEL_TAP_SCRIPT);
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();
      let downloads = 0;
      receiver.on('download', () => { downloads += 1; });

      try {
        await sender.goto(`${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
        await receiver.goto(`${appBaseUrl}/index.html?e2e=1&role=join&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
          receiver.waitForFunction(() => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
        ]);
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): a transfer cut short on the wire is not accepted as the file ---`);
        await sender.evaluate(() => {
          let chunks = 0;
          window.__e2eTamper = (frame) => {
            if (frame[0] === 0x02) {
              chunks += 1;
              return chunks <= 2 ? frame : null;
            }
            if (frame[0] === 0x03) {
              // END says "2 chunks", matching what was let through.
              frame[9] = 0; frame[10] = 0; frame[11] = 0; frame[12] = 2;
            }
            return frame;
          };
        });
        await sendOneFile(sender, 'cut-short.bin', crypto.randomBytes(1024 * 1024));
        await receiver.waitForFunction(() => (window.__epheraE2E.recvAbortCount || 0) >= 1, null, { timeout: 20_000 });
        await sender.waitForFunction(() => document.getElementById('transfers').textContent.includes('Stopped by the other device'), null, { timeout: 20_000 });
        const afterCut = {
          receiver: await receiver.evaluate(() => ({ done: window.__epheraE2E.recvDoneCount || 0, rows: document.getElementById('transfers').textContent })),
          sender: await sender.evaluate(() => ({ delivered: window.__epheraE2E.deliveredCount || 0 })),
        };
        if (afterCut.receiver.done !== 0 || downloads !== 0) throw new Error(`A truncated file was accepted (done=${afterCut.receiver.done}, downloads=${downloads})`);
        if (afterCut.sender.delivered !== 0) throw new Error('The sender was told a truncated file was delivered');

        console.log(`--- E2E (${label}): a forged plaintext receipt does not confirm an encrypted transfer ---`);
        await sender.evaluate(() => {
          window.__e2eDroppedId = null;
          window.__e2eTamper = (frame) => {
            if (frame[0] === 0x01) window.__e2eDroppedId = Array.from(frame.slice(1, 9));
            if (frame[0] >= 0x01 && frame[0] <= 0x04) return null;
            if (frame[0] === 0x05 && (frame[1] & 0x80) === 0) return null;
            return frame;
          };
        });
        const vanishedBytes = 64 * 1024;
        await sendOneFile(sender, 'vanished.bin', crypto.randomBytes(vanishedBytes));
        await sender.waitForFunction(() => document.getElementById('transfers').textContent.includes('waiting for the other device to confirm'), null, { timeout: 20_000 });
        const droppedId = await sender.evaluate(() => window.__e2eDroppedId);
        if (!Array.isArray(droppedId) || droppedId.length !== 8) throw new Error('Could not capture the transfer id');
        await receiver.evaluate(({ id, bytes }) => {
          const body = new TextEncoder().encode(JSON.stringify({ v: 1, kind: 'receipt', status: 'ok', sink: 'saved', bytes }));
          const frame = new Uint8Array(12 + body.length);
          frame[0] = 0x05;
          frame.set(id, 1);
          frame[9] = 0;
          frame[10] = (body.length >> 8) & 0xff;
          frame[11] = body.length & 0xff;
          frame.set(body, 12);
          window.__e2eRawSend(frame);
        }, { id: droppedId, bytes: vanishedBytes });
        await sleep(1200);
        const afterForgery = await sender.evaluate(() => ({
          delivered: window.__epheraE2E.deliveredCount || 0,
          rows: document.getElementById('transfers').textContent,
        }));
        if (afterForgery.delivered !== 0 || afterForgery.rows.includes('Delivered')) {
          throw new Error('A forged plaintext receipt was accepted as proof of delivery');
        }

        console.log(`--- E2E (${label}): a recorded transfer played back is refused ---`);
        await sender.evaluate(() => {
          window.__e2eTamper = null;
          window.__e2eSentFrames = [];
          window.__e2eRecord = true;
        });
        const replayBuf = crypto.randomBytes(200 * 1024);
        const firstDownload = receiver.waitForEvent('download', { timeout: 30_000 });
        await sendOneFile(sender, 'played-back.bin', replayBuf);
        const delivered = await firstDownload;
        if (!fs.readFileSync(await delivered.path()).equals(replayBuf)) throw new Error('The honest transfer did not arrive intact');
        await sender.waitForFunction(() => window.__epheraE2E.deliveredDownloadCount === 1, null, { timeout: 15_000 });
        const beforeReplay = await receiver.evaluate(() => ({
          done: window.__epheraE2E.recvDoneCount || 0,
          refused: window.__epheraE2E.refusedInboundCount || 0,
        }));
        const downloadsBeforeReplay = downloads;
        await sender.evaluate(() => {
          window.__e2eRecord = false;
          for (const frame of window.__e2eSentFrames) {
            const isTransferFrame = frame[0] >= 0x01 && frame[0] <= 0x05 && (frame[1] & 0x80) === 0;
            if (isTransferFrame) window.__e2eRawSend(frame);
          }
        });
        await receiver.waitForFunction((n) => (window.__epheraE2E.refusedInboundCount || 0) > n, beforeReplay.refused, { timeout: 10_000 });
        await sleep(800);
        const afterReplay = await receiver.evaluate(() => window.__epheraE2E.recvDoneCount || 0);
        if (afterReplay !== beforeReplay.done || downloads !== downloadsBeforeReplay) {
          throw new Error(`A replayed transfer was accepted (done ${beforeReplay.done} -> ${afterReplay}, downloads ${downloadsBeforeReplay} -> ${downloads})`);
        }
        if (!(await receiver.evaluate(() => window.__epheraE2E.transportOpen))) throw new Error('The replay tore the connection down');

        console.log(`--- E2E (${label}): a text message is ignored ---`);
        // Frames are binary. A text message used to be read as a length, so this one
        // asked the receiving tab for a gigabyte.
        await sender.evaluate(() => window.__e2eRawSendText('1000000000'));
        await sleep(600);
        const afterText = await receiver.evaluate(() => ({
          open: window.__epheraE2E.transportOpen,
          protocolErrors: window.__epheraE2E.protocolErrorCount || 0,
        }));
        if (!afterText.open || afterText.protocolErrors !== 0) {
          throw new Error(`A text message disturbed the connection: ${JSON.stringify(afterText)}`);
        }

        console.log(`--- E2E (${label}): a frame that makes no sense ends the connection with an explanation ---`);
        await sender.evaluate(() => window.__e2eRawSend(new Uint8Array([0x7f, 1, 2, 3, 4, 5, 6, 7, 8])));
        await receiver.waitForFunction(() => {
          const notice = document.getElementById('notice');
          return window.__epheraE2E.protocolErrorCount === 1
            && !notice.hidden
            && document.getElementById('notice-title').textContent.includes('connection was closed');
        }, null, { timeout: 10_000 });
        await sender.waitForFunction(() => window.__epheraE2E.transportOpen === false, null, { timeout: 15_000 });
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: echo, truncation, forged receipt, replay, text and garbage were all refused ---`);
    }

    async function runPlainDownloadKeepsNameScenario() {
      const label = 'plain-download-name';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}`;
      const senderCtx = await newContext();
      const receiverCtx = await newContext({ acceptDownloads: true });
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      try {
        console.log(`--- E2E (${label}): connecting without a passphrase ---`);
        await sender.goto(`${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('clear-passphrase').click());
        await receiver.goto(`${appBaseUrl}/index.html?e2e=1&role=join&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          receiver.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
        ]);
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        // Without a passphrase nothing delays the receiver, so it used to pick the file
        // name before the sender's metadata had arrived and saved "ephera-<id>.bin".
        console.log(`--- E2E (${label}): the file keeps its name, and an empty file arrives too ---`);
        const body = crypto.randomBytes(300 * 1024);
        const first = receiver.waitForEvent('download', { timeout: 30_000 });
        await sendOneFile(sender, 'plain name – 測試.txt', body);
        const download = await first;
        if (download.suggestedFilename() !== 'plain name – 測試.txt') {
          throw new Error(`Without a passphrase the file was saved as ${JSON.stringify(download.suggestedFilename())}`);
        }
        if (!fs.readFileSync(await download.path()).equals(body)) throw new Error('Plain-mode download differs from the sent file');
        await sender.waitForFunction(() => window.__epheraE2E.deliveredDownloadCount === 1, null, { timeout: 15_000 });

        const second = receiver.waitForEvent('download', { timeout: 30_000 });
        await sendOneFile(sender, 'empty.txt', Buffer.alloc(0));
        const empty = await second;
        if (empty.suggestedFilename() !== 'empty.txt') throw new Error(`Empty file was saved as ${JSON.stringify(empty.suggestedFilename())}`);
        if (fs.readFileSync(await empty.path()).length !== 0) throw new Error('Empty file arrived with content');
        await sender.waitForFunction(() => window.__epheraE2E.deliveredDownloadCount === 2, null, { timeout: 15_000 });
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: names and empty files survive a transfer without a passphrase ---`);
    }

    async function runDoubleJoinScenario() {
      const label = 'double-join';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=e2e-passphrase`;
      const hostCtx = await newContext();
      const joinerCtx = await newContext();
      const host = await hostCtx.newPage();
      const joiner = await joinerCtx.newPage();

      try {
        console.log(`--- E2E (${label}): pressing Join twice still makes one connection ---`);
        await host.goto(`${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await host.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });

        // No role parameter: the page waits for a press. A second press used to open a
        // second signaling socket that took the seat this device needed.
        await joiner.goto(`${appBaseUrl}/index.html?e2e=1&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await joiner.waitForFunction(() => window.__epheraE2E && document.getElementById('room-id').value.length > 0, null, { timeout: 10_000 });
        await joiner.evaluate(() => {
          const button = document.getElementById('join-room');
          button.click();
          button.click();
        });
        await Promise.all([
          host.waitForFunction(() => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
          joiner.waitForFunction(() => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
        ]);
        const joinerError = await joiner.evaluate(() => window.__epheraE2E.error || '');
        if (joinerError) throw new Error(`The second press produced an error: ${joinerError}`);

        console.log(`--- E2E (${label}): files chosen for this session are gone when it ends ---`);
        await host.setInputFiles('#file-input', [{ name: 'staged.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(1024, 7) }]);
        await host.waitForFunction(() => !document.getElementById('send-selection-summary').textContent.includes('No files chosen'), null, { timeout: 5_000 });
        await host.evaluate(() => window.__epheraE2E.disconnect());
        await host.waitForFunction(() => window.__epheraE2E.transportOpen === false, null, { timeout: 10_000 });
        const summaryAfter = await host.evaluate(() => document.getElementById('send-selection-summary').textContent);
        if (!summaryAfter.includes('No files chosen')) {
          throw new Error(`A file chosen for the ended session is still staged: ${JSON.stringify(summaryAfter)}`);
        }
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await joinerCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: one connection, no stray socket ---`);
    }

    async function runReceiveFolderNamesScenario() {
      const label = 'receive-folder-names';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=e2e-passphrase`;
      const senderCtx = await newContext();
      const receiverCtx = await newContext();
      await senderCtx.addInitScript(CHANNEL_TAP_SCRIPT);
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();

      const sumOf = (buffer) => {
        let sum = 0;
        for (const byte of buffer) sum = (sum + byte) >>> 0;
        return sum;
      };
      const savedFiles = () => receiver.evaluate(() => window.__epheraFakeFs.list().map((name) => {
        const d = window.__epheraFakeFs.digest(name);
        return { name, size: d ? d.size : null, sum: d ? d.sum : null };
      }));
      const waitDelivered = (count) => sender.waitForFunction((n) => (window.__epheraE2E.deliveredSavedCount || 0) >= n, count, { timeout: 20_000 });

      try {
        console.log(`--- E2E (${label}): connecting and choosing a receive folder ---`);
        await sender.goto(`${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
        await receiver.goto(`${appBaseUrl}/index.html?e2e=1&role=join&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
          receiver.waitForFunction(() => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 }),
        ]);
        await installFakeFolderPicker(receiver);
        await receiver.evaluate(() => document.getElementById('pick-receive-folder').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): a name at the length limit never overwrites the file already there ---`);
        const longName = `${'x'.repeat(116)}.txt`;
        const firstBody = crypto.randomBytes(40 * 1024);
        const secondBody = crypto.randomBytes(50 * 1024);
        await sendOneFile(sender, longName, firstBody);
        await waitDelivered(1);
        await sendOneFile(sender, longName, secondBody);
        await waitDelivered(2);
        let saved = await savedFiles();
        const original = saved.find((f) => f.name === longName);
        if (!original || original.size !== firstBody.length || original.sum !== sumOf(firstBody)) {
          throw new Error(`The first file was overwritten or lost: ${JSON.stringify(saved.map((f) => [f.name.length, f.size]))}`);
        }
        const second = saved.find((f) => f.name !== longName && f.size === secondBody.length && f.sum === sumOf(secondBody));
        if (!second) throw new Error('The second file with the same long name was not saved under a name of its own');
        if (second.name.length > 120 || !second.name.endsWith('.txt')) throw new Error(`Unexpected name for the second file: ${second.name}`);

        console.log(`--- E2E (${label}): two files with the same name in one batch both arrive ---`);
        const twinA = crypto.randomBytes(30 * 1024);
        const twinB = crypto.randomBytes(31 * 1024);
        await sender.setInputFiles('#file-input', [
          { name: 'twin.bin', mimeType: 'application/octet-stream', buffer: twinA },
          { name: 'twin.bin', mimeType: 'application/octet-stream', buffer: twinB },
        ]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        await waitDelivered(4);
        saved = await savedFiles();
        for (const twin of [twinA, twinB]) {
          const hit = saved.find((f) => f.name.startsWith('twin') && f.size === twin.length && f.sum === sumOf(twin));
          if (!hit) throw new Error(`One of two same-named files was lost: ${JSON.stringify(saved.filter((f) => f.name.startsWith('twin')))}`);
        }

        console.log(`--- E2E (${label}): characters a file system may refuse are replaced, not fatal ---`);
        await sendOneFile(sender, 'what is this?: a|b*.txt', Buffer.from('portable'));
        await waitDelivered(5);
        saved = await savedFiles();
        if (!saved.some((f) => f.name === 'what is this__ a_b_.txt' && f.size === 8)) {
          throw new Error(`Expected a cleaned-up name, got ${JSON.stringify(saved.map((f) => f.name).filter((n) => n.startsWith('what')))}`);
        }

        console.log(`--- E2E (${label}): a transfer that fails leaves no empty file behind ---`);
        await sender.evaluate(() => {
          let chunks = 0;
          window.__e2eTamper = (frame) => {
            if (frame[0] !== 0x02 && frame[0] !== 0x03) return frame;
            chunks += 1;
            if (chunks === 3) {
              // In place of the third chunk the receiver gets an ABORT for this transfer.
              const abort = new Uint8Array(9);
              abort[0] = 0x04;
              abort.set(frame.slice(1, 9), 1);
              return abort;
            }
            return chunks < 3 ? frame : null;
          };
        });
        const abortsBefore = await receiver.evaluate(() => window.__epheraE2E.recvAbortCount || 0);
        await sendOneFile(sender, 'never-finished.bin', crypto.randomBytes(1024 * 1024));
        await receiver.waitForFunction((n) => (window.__epheraE2E.recvAbortCount || 0) > n, abortsBefore, { timeout: 20_000 });
        await sleep(300);
        const leftovers = await receiver.evaluate(() => window.__epheraFakeFs.list().filter((name) => name.startsWith('never-finished')));
        if (leftovers.length !== 0) throw new Error(`A failed transfer left a file behind: ${leftovers.join(', ')}`);
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: no overwrite, no lost twin, portable names, no leftovers ---`);
    }

    /* ---------- Stage 26: resume after a dropped connection, screen wake lock ---------- */

    const sha256Hex = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
    const MIB = 1024 * 1024;

    function waitLinkVerified(...pages) {
      return Promise.all(pages.map((page) => page.waitForFunction(
        () => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true,
        null,
        { timeout: 25_000 }
      )));
    }

    // A host and a guest connected in one room with the same passphrase.
    async function connectPair({ label, hostExtra = '', guestExtra = '', hostHash = '', guestHash = '', hostCtxOptions = null, guestCtxOptions = null, initScript = null, hostInit = null, guestInit = null, verify = true, base = appBaseUrl }) {
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=e2e-passphrase`;
      const hostCtx = await newContext(hostCtxOptions || {});
      const guestCtx = await newContext(guestCtxOptions || {});
      if (initScript) {
        await hostCtx.addInitScript(initScript);
        await guestCtx.addInitScript(initScript);
      }
      // One side's own, such as a browser with WebRTC turned off: one script, or a list.
      for (const script of [].concat(hostInit || [])) await hostCtx.addInitScript(script);
      for (const script of [].concat(guestInit || [])) await guestCtx.addInitScript(script);
      const host = await hostCtx.newPage();
      const guest = await guestCtx.newPage();
      await host.goto(`${base}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${hostExtra}${secretHash}${hostHash}`, { waitUntil: 'domcontentloaded' });
      await host.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
      await guest.goto(`${base}/index.html?e2e=1&role=join&roomId=${encodeURIComponent(roomId)}${guestExtra}${secretHash}${guestHash}`, { waitUntil: 'domcontentloaded' });
      if (verify) await waitLinkVerified(host, guest);
      return { host, guest, hostCtx, guestCtx, roomId, roomJoinKey };
    }

    function waitRowText(page, direction, text, timeout = 8_000) {
      return page.waitForFunction(
        ({ d, t }) => Array.from(document.querySelectorAll(`#transfers .transfer-${d}`)).some((r) => !r.hidden && r.textContent.includes(t)),
        { d: direction, t: text },
        { timeout }
      );
    }

    function resumeState(page) {
      return page.evaluate(() => {
        const s = window.__epheraE2E;
        return {
          error: s.error || '',
          linkRecoveries: s.linkRecoveries || 0,
          resumedOut: s.resumedOutboundCount || 0,
          resumedIn: s.resumedInboundCount || 0,
          outOffset: s.lastOutboundResumeOffset || 0,
          inOffset: s.lastResumeOffset || 0,
          partialsKept: s.inboundPartialsKept || 0,
          refused: s.resumeRefusedCount || 0,
          wakeLockWanted: !!s.wakeLockWanted,
          recvBytes: s.recvBytes || 0,
          noticeVisible: !document.getElementById('notice').hidden,
          outRows: Array.from(document.querySelectorAll('#transfers .transfer-out')).map((r) => r.textContent),
          inRows: Array.from(document.querySelectorAll('#transfers .transfer-in')).map((r) => r.textContent),
        };
      });
    }

    async function runResumeAfterDropScenario() {
      const label = 'resume-after-drop';
      // The host sends; the guest saves into a folder, slowly enough for the test to cut in.
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, guestExtra: '&recvDelayMs=6' });
      const name = 'resume-me.bin';
      const body = crypto.randomBytes(16 * MIB);

      // Stored so far of the file being received, across resumes.
      const waitStored = (target) => receiver.waitForFunction((t) => {
        const s = window.__epheraE2E;
        const base = s.resumedInboundCount ? (s.lastResumeOffset || 0) : 0;
        return base + (s.recvBytes || 0) >= t;
      }, target, { timeout: 40_000 });

      try {
        await installFakeFolderPicker(receiver);
        await receiver.evaluate(() => document.getElementById('pick-receive-folder').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        const idle = [await resumeState(sender), await resumeState(receiver)];
        if (idle.some((s) => s.wakeLockWanted)) throw new Error('The screen lock was wanted before any transfer');

        console.log(`--- E2E (${label}): the link drops a third of the way in ---`);
        await sendOneFile(sender, name, body);
        await waitStored(5 * MIB);
        await sender.evaluate(() => window.__epheraE2E.dropLink());
        await Promise.all([waitRowText(sender, 'out', 'Paused at'), waitRowText(receiver, 'in', 'Paused at')]);

        const pausedSender = await resumeState(sender);
        const pausedReceiver = await resumeState(receiver);
        // The paused transfer has to stay on screen: it is where the person sees what is
        // happening, and where the Cancel and Discard buttons are.
        const rowsOnScreen = await Promise.all([[sender, 'out'], [receiver, 'in']].map(([page, dir]) => page.evaluate((d) => {
          const row = document.querySelector(`#transfers .transfer-${d}`);
          const button = row ? row.querySelector('.transfer-cancel') : null;
          return !!(row && row.getClientRects().length > 0 && button && !button.hidden && button.getClientRects().length > 0);
        }, dir)));
        if (rowsOnScreen.some((shown) => !shown)) throw new Error('A paused transfer was not on screen while the devices reconnected');
        if (pausedReceiver.partialsKept !== 1) throw new Error(`Receiver kept ${pausedReceiver.partialsKept} partial files, expected 1`);
        if (!pausedSender.wakeLockWanted || !pausedReceiver.wakeLockWanted) throw new Error('The screen lock was let go while a transfer was waiting to continue');
        if (pausedSender.outRows.length !== 1 || pausedReceiver.inRows.length !== 1) {
          throw new Error(`Expected one row per device while paused, got ${pausedSender.outRows.length}/${pausedReceiver.inRows.length}`);
        }
        const storedAtFirstDrop = pausedReceiver.recvBytes;
        const unfinished = await receiver.evaluate((n) => ({ list: window.__epheraFakeFs.list(), done: !!window.__epheraFakeFs.digest(n) }), name);
        if (unfinished.list.join('|') !== name || unfinished.done) throw new Error(`Unexpected folder state while paused: ${JSON.stringify(unfinished)}`);

        console.log(`--- E2E (${label}): it continues on a new connection, from what the receiver confirmed ---`);
        await waitLinkVerified(sender, receiver);
        await sender.waitForFunction(() => (window.__epheraE2E.resumedOutboundCount || 0) === 1, null, { timeout: 20_000 });
        await receiver.waitForFunction(() => (window.__epheraE2E.resumedInboundCount || 0) === 1, null, { timeout: 20_000 });
        const first = { sender: await resumeState(sender), receiver: await resumeState(receiver) };
        if (first.sender.outOffset !== first.receiver.inOffset) {
          throw new Error(`Devices disagree on the resume point: ${first.sender.outOffset} vs ${first.receiver.inOffset}`);
        }
        if (first.sender.outOffset < 1 * MIB || first.sender.outOffset > storedAtFirstDrop) {
          throw new Error(`Resume point ${first.sender.outOffset} is not within what was stored (${storedAtFirstDrop})`);
        }

        console.log(`--- E2E (${label}): it drops again, this time from the other device ---`);
        await waitStored(11 * MIB);
        await receiver.evaluate(() => window.__epheraE2E.dropLink());
        await Promise.all([waitRowText(sender, 'out', 'Paused at'), waitRowText(receiver, 'in', 'Paused at')]);
        await waitLinkVerified(sender, receiver);
        await sender.waitForFunction(() => (window.__epheraE2E.resumedOutboundCount || 0) === 2, null, { timeout: 20_000 });
        await receiver.waitForFunction(() => (window.__epheraE2E.resumedInboundCount || 0) === 2, null, { timeout: 20_000 });
        const second = { sender: await resumeState(sender), receiver: await resumeState(receiver) };
        if (second.sender.outOffset !== second.receiver.inOffset) {
          throw new Error(`Devices disagree on the second resume point: ${second.sender.outOffset} vs ${second.receiver.inOffset}`);
        }
        if (second.sender.outOffset <= first.sender.outOffset) {
          throw new Error(`The second resume did not start later than the first (${second.sender.outOffset} vs ${first.sender.outOffset})`);
        }

        console.log(`--- E2E (${label}): the saved file is byte-identical ---`);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 1, null, { timeout: 60_000 });
        const saved = await receiver.evaluate(async (n) => ({
          list: window.__epheraFakeFs.list(),
          digest: window.__epheraFakeFs.digest(n),
          sha256: await window.__epheraFakeFs.sha256(n),
          seeks: window.__epheraFakeFs.seeks(n),
        }), name);
        if (saved.list.join('|') !== name) throw new Error(`Expected exactly one saved file, got ${saved.list.join(', ')}`);
        if (!saved.digest || saved.digest.size !== body.length) throw new Error(`Saved size ${saved.digest && saved.digest.size} differs from ${body.length}`);
        if (saved.sha256 !== sha256Hex(body)) throw new Error('The resumed file differs from the file that was sent');
        if (saved.seeks !== 2) throw new Error(`Expected the file to be repositioned twice, got ${saved.seeks}`);

        const done = { sender: await resumeState(sender), receiver: await resumeState(receiver) };
        if (done.sender.outRows.length !== 1 || !done.sender.outRows[0].includes('saved it to its folder')) {
          throw new Error(`Sender rows after the resume: ${JSON.stringify(done.sender.outRows)}`);
        }
        if (done.receiver.inRows.length !== 1 || !done.receiver.inRows[0].includes('Saved to')) {
          throw new Error(`Receiver rows after the resume: ${JSON.stringify(done.receiver.inRows)}`);
        }
        if (done.sender.error || done.receiver.error) throw new Error(`Unexpected error state: ${done.sender.error || done.receiver.error}`);
        if (done.sender.noticeVisible || done.receiver.noticeVisible) throw new Error('The "connection lost" notice was still showing after the reconnect');
        await Promise.all([sender, receiver].map((page) => page.waitForFunction(() => window.__epheraE2E.wakeLockWanted === false, null, { timeout: 5_000 })));

        console.log(`--- E2E (${label}): the restored connection takes a new file ---`);
        const after = crypto.randomBytes(300 * 1024);
        await sendOneFile(sender, 'after-resume.bin', after);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 2, null, { timeout: 20_000 });
        const afterSha = await receiver.evaluate(() => window.__epheraFakeFs.sha256('after-resume.bin'));
        if (afterSha !== sha256Hex(after)) throw new Error('A file sent after the resume arrived damaged');
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: a transfer cut off twice continued each time and arrived byte-identical ---`);
    }

    async function runResumeAfterNetworkLossScenario() {
      const label = 'resume-after-network-loss';
      // What a phone changing networks looks like: the peer link and the link to the
      // signaling server go at the same moment, and come back a little later.
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, guestExtra: '&recvDelayMs=6' });
      const name = 'network-loss.bin';
      const body = crypto.randomBytes(14 * MIB);

      const waitStored = (target) => receiver.waitForFunction((t) => {
        const s = window.__epheraE2E;
        const base = s.resumedInboundCount ? (s.lastResumeOffset || 0) : 0;
        return base + (s.recvBytes || 0) >= t;
      }, target, { timeout: 40_000 });
      const loseNetwork = (page) => page.evaluate(() => {
        window.__epheraE2E.closeSignaling();
        window.__epheraE2E.dropLink();
      });

      try {
        await installFakeFolderPicker(receiver);
        await receiver.evaluate(() => document.getElementById('pick-receive-folder').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): the device that made the room loses its network ---`);
        await sendOneFile(sender, name, body);
        await waitStored(4 * MIB);
        await loseNetwork(sender);
        await Promise.all([waitRowText(sender, 'out', 'Paused at'), waitRowText(receiver, 'in', 'Paused at')]);
        await waitLinkVerified(sender, receiver);
        await receiver.waitForFunction(() => (window.__epheraE2E.resumedInboundCount || 0) === 1, null, { timeout: 30_000 });

        console.log(`--- E2E (${label}): then the device that joined loses its network ---`);
        await waitStored(9 * MIB);
        await loseNetwork(receiver);
        await Promise.all([waitRowText(sender, 'out', 'Paused at'), waitRowText(receiver, 'in', 'Paused at')]);
        await waitLinkVerified(sender, receiver);
        await receiver.waitForFunction(() => (window.__epheraE2E.resumedInboundCount || 0) === 2, null, { timeout: 30_000 });

        console.log(`--- E2E (${label}): the saved file is byte-identical ---`);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 1, null, { timeout: 60_000 });
        const saved = await receiver.evaluate(async (n) => ({
          list: window.__epheraFakeFs.list(),
          sha256: await window.__epheraFakeFs.sha256(n),
        }), name);
        if (saved.list.join('|') !== name) throw new Error(`Expected exactly one saved file, got ${saved.list.join(', ')}`);
        if (saved.sha256 !== sha256Hex(body)) throw new Error('The file differs from the file that was sent');
        const s = await resumeState(sender);
        const r = await resumeState(receiver);
        if (s.error || r.error) throw new Error(`Unexpected error state: ${s.error || r.error}`);
        if (s.outRows.length !== 1 || r.inRows.length !== 1) throw new Error(`Expected one row per device, got ${s.outRows.length}/${r.inRows.length}`);
        const signaling = await Promise.all([sender, receiver].map((page) => page.evaluate(() => window.__epheraE2E.signalingConnected === true)));
        if (signaling.some((ok) => !ok)) throw new Error('A device did not get its signaling connection back');
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: a transfer continued after each device in turn lost its whole network ---`);
    }

    async function runResumeManyFilesScenario() {
      const label = 'resume-many-files';
      // Twelve files in one go: when the link drops, some are done, several are in flight,
      // some have barely started and the rest are still queued. Each has to arrive once.
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, guestExtra: '&recvDelayMs=60' });
      const files = [];
      for (let i = 0; i < 12; i++) {
        files.push({
          name: `batch-${String(i).padStart(2, '0')}.bin`,
          mimeType: 'application/octet-stream',
          buffer: crypto.randomBytes(300 * 1024 * (i + 1)),
        });
      }
      const names = files.map((f) => f.name);

      try {
        await installFakeFolderPicker(receiver);
        await receiver.evaluate(() => document.getElementById('pick-receive-folder').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): the link drops with files done, in flight, and still queued ---`);
        await sender.setInputFiles('#file-input', files);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) >= 2, null, { timeout: 40_000 });
        await receiver.evaluate(() => window.__epheraE2E.dropLink());
        await Promise.all([sender, receiver].map((page) => page.waitForFunction(() => (window.__epheraE2E.linkRecoveries || 0) >= 1, null, { timeout: 8_000 })));
        const deliveredAtDrop = await sender.evaluate(() => window.__epheraE2E.deliveredSavedCount || 0);
        if (deliveredAtDrop >= files.length) throw new Error('The link dropped too late to interrupt anything');

        console.log(`--- E2E (${label}): every file arrives exactly once (${deliveredAtDrop} were done before the drop) ---`);
        await waitLinkVerified(sender, receiver);
        await sender.waitForFunction((n) => (window.__epheraE2E.deliveredSavedCount || 0) === n, files.length, { timeout: 120_000 });
        const saved = await receiver.evaluate(async () => {
          const out = {};
          for (const name of window.__epheraFakeFs.list()) out[name] = await window.__epheraFakeFs.sha256(name);
          return out;
        });
        if (Object.keys(saved).sort().join('|') !== names.join('|')) {
          throw new Error(`Saved files differ from the files sent: ${Object.keys(saved).sort().join(', ')}`);
        }
        for (const f of files) {
          if (saved[f.name] !== sha256Hex(f.buffer)) throw new Error(`${f.name} arrived damaged`);
        }

        const s = await resumeState(sender);
        const r = await resumeState(receiver);
        if (s.error || r.error) throw new Error(`Unexpected error state: ${s.error || r.error}`);
        if (s.outRows.length !== files.length || !s.outRows.every((t) => t.includes('saved it to its folder'))) {
          throw new Error(`Sender rows: ${JSON.stringify(s.outRows.map((t) => t.slice(0, 60)))}`);
        }
        if (r.inRows.length !== files.length || !r.inRows.every((t) => t.includes('Saved to'))) {
          throw new Error(`Receiver rows: ${JSON.stringify(r.inRows.map((t) => t.slice(0, 60)))}`);
        }
        const delivered = await sender.evaluate(() => window.__epheraE2E.deliveredCount || 0);
        if (delivered !== files.length) throw new Error(`Sender counted ${delivered} deliveries for ${files.length} files`);
        if (s.resumedOut < 1) throw new Error('Nothing was continued');
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: twelve files interrupted at different stages each arrived exactly once ---`);
    }

    async function runResumeSlowReceiverScenario() {
      const label = 'resume-slow-receiver';
      // The drop has to land while the receiver is still writing what it has received. On
      // a busy machine the receiving page can take seconds to act on it, and then the run
      // tests an ordinary resume instead: the receiver continues each file from what it has.
      // Every check below still applies to such a run; it is then run again, up to three
      // times, until one has tested the wait.
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        const waited = await runResumeSlowReceiverAttempt(label);
        if (waited) {
          console.log(`--- E2E (${label}) PASS: files the receiver was still writing were confirmed once, not refused and not saved twice ---`);
          return;
        }
        console.log(`--- E2E (${label}): attempt ${attempt} did not test the wait (the drop landed late); running it again ---`);
      }
      throw new Error('No continuation had to wait for a first attempt in three runs');
    }

    // One run. True when a continuation had to wait for the first attempt.
    async function runResumeSlowReceiverAttempt(label) {
      // A slow receiver is still writing a file after the sender has handed all of it over.
      // The link drops then and is back before the receiver has finished. The first attempt
      // completes the file by itself, so its continuation must neither be refused nor be
      // saved as a second copy: it waits for the first attempt and is confirmed.
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, guestExtra: '&recvDelayMs=250' });
      const files = [
        // Fits in one flow window: sent in one go, with nothing confirmed when the link drops.
        { name: 'slow-a.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(44 * 64 * 1024) },
        // Larger than the window: part of it is confirmed by the time all of it has been sent.
        { name: 'slow-b.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(50 * 64 * 1024) },
      ];
      const names = files.map((f) => f.name);

      try {
        await installFakeFolderPicker(receiver);
        await receiver.evaluate(() => document.getElementById('pick-receive-folder').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): everything is sent, the receiver is still writing, and the link drops ---`);
        await sender.setInputFiles('#file-input', files);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        await sender.waitForFunction(() => {
          const rows = Array.from(document.querySelectorAll('#transfers .transfer-out'));
          return rows.length === 2 && rows.every((r) => r.textContent.includes('waiting for the other device to confirm'));
        }, null, { timeout: 40_000 });
        const before = await receiver.evaluate(() => ({
          done: window.__epheraE2E.recvDoneCount || 0,
          saved: window.__epheraFakeFs.list().length,
        }));
        if (before.done !== 0) throw new Error('The receiver finished a file before the link dropped; the scenario tested nothing');
        await receiver.evaluate(() => window.__epheraE2E.dropLink());
        await Promise.all([sender, receiver].map((page) => page.waitForFunction(() => (window.__epheraE2E.linkRecoveries || 0) >= 1, null, { timeout: 8_000 })));

        console.log(`--- E2E (${label}): each file is confirmed once and saved once ---`);
        await waitLinkVerified(sender, receiver);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 2, null, { timeout: 60_000 });
        const saved = await receiver.evaluate(async () => {
          const out = {};
          for (const name of window.__epheraFakeFs.list()) out[name] = await window.__epheraFakeFs.sha256(name);
          return out;
        });
        if (Object.keys(saved).sort().join('|') !== names.join('|')) {
          throw new Error(`Saved files differ from the files sent: ${Object.keys(saved).sort().join(', ')}`);
        }
        for (const f of files) {
          if (saved[f.name] !== sha256Hex(f.buffer)) throw new Error(`${f.name} arrived damaged`);
        }

        const s = await resumeState(sender);
        const r = await resumeState(receiver);
        if (s.error || r.error) throw new Error(`Unexpected error state: ${s.error || r.error}`);
        if (r.refused !== 0) throw new Error('A continuation was refused although the first attempt completed the file');
        if (s.resumedOut !== 2) throw new Error(`Expected both files to be continued, got ${s.resumedOut}`);
        if (s.outRows.length !== 2 || !s.outRows.every((t) => t.includes('saved it to its folder'))) {
          throw new Error(`Sender rows: ${JSON.stringify(s.outRows.map((t) => t.slice(0, 70)))}`);
        }
        if (r.inRows.length !== 2 || !r.inRows.every((t) => t.includes('Saved to'))) {
          throw new Error(`Receiver rows: ${JSON.stringify(r.inRows.map((t) => t.slice(0, 70)))}`);
        }
        const counts = await Promise.all([
          sender.evaluate(() => window.__epheraE2E.deliveredCount || 0),
          receiver.evaluate(() => window.__epheraE2E.inboundAttemptWaits || 0),
        ]);
        if (counts[0] !== 2) throw new Error(`Sender counted ${counts[0]} deliveries for 2 files`);
        // The link has to have come back while the first attempt was still writing, or
        // this run did not test the wait.
        return counts[1] >= 1;
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
    }

    // The line above the transfer rows that speaks for the whole batch, as a person reads it.
    function overallState(page) {
      return page.evaluate(() => {
        const s = window.__epheraE2E || {};
        const box = document.getElementById('transfers-overall');
        const read = (side) => {
          const row = document.getElementById(`overall-${side}`);
          const bar = document.getElementById(`overall-${side}-bar`);
          const fill = document.getElementById(`overall-${side}-fill`);
          return {
            shown: !!box && !box.hidden && !!row && !row.hidden,
            label: document.getElementById(`overall-${side}-label`).textContent,
            text: document.getElementById(`overall-${side}-text`).textContent,
            tone: row ? row.dataset.tone : '',
            now: bar ? Number(bar.getAttribute('aria-valuenow')) : -1,
            width: fill ? fill.style.width : '',
          };
        };
        return {
          out: read('out'),
          in: read('in'),
          outFiles: s.overallOut ? s.overallOut.files : 0,
          inFiles: s.overallIn ? s.overallIn.files : 0,
          guide: (document.getElementById('guide-detail') || {}).textContent || '',
        };
      });
    }

    async function runOverallProgressScenario() {
      const label = 'overall-progress';
      // One line for everything that is moving, at the top of the page on both devices. It
      // is there for a single file, counts up while twelve files go across, says "Paused"
      // while the connection is being restored, ends on the number of files that arrived,
      // and names the ones that did not.
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, guestExtra: '&recvDelayMs=60' });
      const files = [];
      for (let i = 0; i < 12; i++) {
        files.push({
          name: `whole-${String(i).padStart(2, '0')}.bin`,
          mimeType: 'application/octet-stream',
          buffer: crypto.randomBytes(300 * 1024 * (i + 1)),
        });
      }
      const LIVE = /^(\d+) of (\d+) files · (\d+)% · (.+) of (.+)$/;
      const SPEED_AND_TIME_LEFT = / · [\d.]+ (?:B|KB|MB|GB|TB)\/s · (?:a few seconds|\d+ s|about \d+ (?:min|h(?: \d+ min)?)) left(?: · |$)/;
      const describe = (state) => JSON.stringify([state.out, state.in]);
      // A batch is offered first; this receiver takes it at once, so its line follows one
      // round trip after Send.
      const sendingLine = () => sender.waitForFunction(() => {
        const o = window.__epheraE2E.overallOut;
        return !!o && o.label === 'Sending';
      }, null, { timeout: 5_000 });

      try {
        await installFakeFolderPicker(receiver);
        await receiver.evaluate(() => document.getElementById('pick-receive-folder').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): one file has the line too, on the first screen ---`);
        // Two flow windows, to a receiver this slow: for some seconds it is still being
        // handed over, then for some more it has all gone out and is not confirmed yet.
        const ALONE = /^1 file · (\d+)% · (.+) of (.+)$/;
        await sender.setInputFiles('#file-input', [
          { name: 'alone.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(6 * MIB) },
        ]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        await waitRowText(sender, 'out', 'alone.bin');
        const flying = await sender.evaluate(() => ({
          title: window.__epheraE2E.guideTitle,
          handedOver: window.__epheraE2E.sentDoneCount || 0,
          delivered: window.__epheraE2E.deliveredSavedCount || 0,
        }));
        if (flying.handedOver !== 0 || flying.delivered !== 0) throw new Error('The single file had gone out before it could be watched');
        // The sending page used to keep the title it had before Send was pressed.
        if (flying.title !== 'Transferring…') {
          throw new Error(`While its only file was being sent, the sending page said "${flying.title}"`);
        }
        let s = await overallState(sender);
        if (!s.out.shown || s.out.label !== 'Sending' || !ALONE.test(s.out.text) || s.in.shown) {
          throw new Error(`Sender line for a single file: ${describe(s)}`);
        }
        await receiver.waitForFunction(() => {
          const o = window.__epheraE2E.overallIn;
          return !!o && o.visible && o.label === 'Receiving' && /^1 file · /.test(o.text);
        }, null, { timeout: 10_000 });
        for (const [who, page] of [['sender', sender], ['receiver', receiver]]) {
          const where = await page.evaluate(() => {
            const box = document.getElementById('transfers-overall');
            const rect = box.getBoundingClientRect();
            return {
              inGuide: !!box.closest('#guide'),
              bottom: Math.round(rect.bottom + window.scrollY),
              screen: window.innerHeight,
            };
          });
          if (!where.inGuide || where.bottom > where.screen) {
            throw new Error(`${who}: the line is not on the first screen: ${JSON.stringify(where)}`);
          }
        }
        // All of the file went out at once, and the receipt comes when the receiver has
        // stored it. In between the sender's figure moves: it keeps counting what the
        // receiver acknowledges.
        await sender.waitForFunction(() => (window.__epheraE2E.sentDoneCount || 0) >= 1, null, { timeout: 10_000 });
        // The line is repainted at most every 100 ms: let what was acknowledged while the
        // file was still going out reach the page before taking the figure to beat.
        await sender.waitForTimeout(400);
        const handedOver = await sender.evaluate(() => ({
          percent: window.__epheraE2E.overallOut.percent,
          delivered: window.__epheraE2E.deliveredSavedCount || 0,
          title: window.__epheraE2E.guideTitle,
          screenLock: window.__epheraE2E.wakeLockWanted,
          row: Array.from(document.querySelectorAll('#transfers .transfer-out')).map((el) => el.textContent).join(' | '),
        }));
        if (handedOver.delivered !== 0) throw new Error('The single file was confirmed before it could be watched');
        // Handed over is not delivered: the page still says so, and keeps the screen on.
        if (!handedOver.row.includes('waiting for the other device to confirm')) {
          throw new Error(`Row of a file that has gone out and is not confirmed: ${handedOver.row}`);
        }
        if (handedOver.title !== 'Transferring…') {
          throw new Error(`With its only file sent and not confirmed, the sending page said "${handedOver.title}"`);
        }
        if (handedOver.screenLock !== true) throw new Error('The screen lock was let go before the file was confirmed');
        await sender.waitForFunction((before) => {
          const st = window.__epheraE2E;
          return (st.deliveredSavedCount || 0) === 0 && st.overallOut.percent > before;
        }, handedOver.percent, { timeout: 15_000 });

        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 1, null, { timeout: 20_000 });
        await receiver.waitForFunction(() => {
          const o = window.__epheraE2E.overallIn;
          return !!o && o.label === 'Received';
        }, null, { timeout: 10_000 });
        s = await overallState(sender);
        let r = await overallState(receiver);
        if (s.out.label !== 'Sent' || !/^1 file · [\d.]+ MB$/.test(s.out.text) || s.out.tone !== 'done' || s.out.now !== 100) {
          throw new Error(`Sender line when its only file was delivered: ${JSON.stringify(s.out)}`);
        }
        if (r.in.label !== 'Received' || r.in.text !== s.out.text || r.in.tone !== 'done') {
          throw new Error(`Receiver line when its only file arrived: ${JSON.stringify(r.in)} (sender: ${s.out.text})`);
        }

        console.log(`--- E2E (${label}): twelve files: the sender knows the total once they are taken, the receiver is told ---`);
        await sender.setInputFiles('#file-input', files);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        await sendingLine();
        s = await overallState(sender);
        let m = LIVE.exec(s.out.text);
        if (!s.out.shown || s.out.label !== 'Sending' || !m || m[1] !== '0' || m[2] !== '12') {
          throw new Error(`Sender line right after Send: ${describe(s)}`);
        }
        if (s.in.shown) throw new Error('The sender shows a line for files it is not receiving');
        await sender.waitForFunction(() => document.getElementById('guide-detail').textContent.includes('Keep this tab open'), null, { timeout: 10_000 });
        s = await overallState(sender);
        if (!s.guide.includes('continues from where it stopped') || s.guide.includes('from the start')) {
          throw new Error(`The hint during a transfer still predates resume: "${s.guide}"`);
        }
        // Told, not counted: the receiver says twelve while most of them have yet to start.
        await receiver.waitForFunction(() => {
          const o = window.__epheraE2E.overallIn;
          return !!o && o.visible && o.files === 12 && o.label === 'Receiving'
            && document.querySelectorAll('#transfers .transfer-in').length < 12;
        }, null, { timeout: 15_000 });

        console.log(`--- E2E (${label}): both lines count up ---`);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) >= 3, null, { timeout: 40_000 });
        // Speed and time left join a line once the run has gone on for a moment.
        for (const [page, key] of [[sender, 'overallOut'], [receiver, 'overallIn']]) {
          await page.waitForFunction(([k, source]) => {
            const o = window.__epheraE2E[k];
            return !!o && new RegExp(source).test(o.text);
          }, [key, SPEED_AND_TIME_LEFT.source], { timeout: 10_000 });
        }
        s = await overallState(sender);
        r = await overallState(receiver);
        const midway = {};
        for (const [who, side, word] of [['sender', s.out, 'Sending'], ['receiver', r.in, 'Receiving']]) {
          m = LIVE.exec(side.text);
          if (!side.shown || side.label !== word || !m) throw new Error(`${who} line mid-way: ${JSON.stringify(side)}`);
          const done = Number(m[1]);
          const pct = Number(m[3]);
          if (m[2] !== '12' || done < 1 || done > 11 || pct < 1 || pct > 99) throw new Error(`${who} line mid-way: ${JSON.stringify(side)}`);
          if (side.now !== pct || side.width !== `${pct}%` || side.tone !== 'live') {
            throw new Error(`${who} bar does not match its text: ${JSON.stringify(side)}`);
          }
          // Seconds in, the line also says how fast and how long.
          if (!SPEED_AND_TIME_LEFT.test(side.text)) throw new Error(`${who} line mid-way has no speed or time left: ${side.text}`);
          midway[who] = pct;
        }
        if (r.out.shown) throw new Error('The receiver shows a line for files it is not sending');
        // The sender counts what the receiver confirmed. Counting what it handed to the
        // connection would put it near 100% here, with a receiver this slow.
        if (midway.sender > midway.receiver + 5) {
          throw new Error(`The sender claims ${midway.sender}% while the receiver has ${midway.receiver}%`);
        }

        console.log(`--- E2E (${label}): the link drops: both lines say so, then carry on ---`);
        const paused = [
          sender.waitForFunction(() => document.getElementById('overall-out-label').textContent === 'Paused'
            && document.getElementById('overall-out').dataset.tone === 'paused', null, { timeout: 8_000 }),
          receiver.waitForFunction(() => document.getElementById('overall-in-label').textContent === 'Paused'
            && document.getElementById('overall-in').dataset.tone === 'paused', null, { timeout: 8_000 }),
        ];
        await receiver.evaluate(() => window.__epheraE2E.dropLink());
        await Promise.all(paused);
        const deliveredAtDrop = await sender.evaluate(() => window.__epheraE2E.deliveredSavedCount || 0);
        if (deliveredAtDrop >= 13) throw new Error('The link dropped too late to interrupt anything');

        await waitLinkVerified(sender, receiver);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 13, null, { timeout: 120_000 });
        await receiver.waitForFunction(() => {
          const o = window.__epheraE2E.overallIn;
          return !!o && o.label === 'Received';
        }, null, { timeout: 10_000 });
        s = await overallState(sender);
        r = await overallState(receiver);
        const DONE = /^12 of 12 files · [\d.]+ (KB|MB)$/;
        if (!s.out.shown || s.out.label !== 'Sent' || !DONE.test(s.out.text) || s.out.tone !== 'done' || s.out.now !== 100 || s.out.width !== '100%') {
          throw new Error(`Sender line when everything was delivered: ${JSON.stringify(s.out)}`);
        }
        if (!r.in.shown || r.in.label !== 'Received' || r.in.text !== s.out.text || r.in.tone !== 'done' || r.in.now !== 100) {
          throw new Error(`Receiver line when everything arrived: ${JSON.stringify(r.in)} (sender: ${s.out.text})`);
        }
        const resumed = await sender.evaluate(() => window.__epheraE2E.resumedOutboundCount || 0);
        if (resumed < 1) throw new Error('Nothing was continued, so the lines were not tested across a drop');

        console.log(`--- E2E (${label}): a new batch starts a new count, and a file that is stopped is named ---`);
        const second = [
          // Large enough to be still going when the two small ones have been delivered.
          { name: 'stopped.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(16 * MIB) },
          { name: 'kept-a.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(200 * 1024) },
          { name: 'kept-b.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(200 * 1024) },
        ];
        await sender.setInputFiles('#file-input', second);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        await sendingLine();
        s = await overallState(sender);
        m = LIVE.exec(s.out.text);
        if (s.out.label !== 'Sending' || !m || m[1] !== '0' || m[2] !== '3') {
          throw new Error(`Sender line for the second batch: ${JSON.stringify(s.out)}`);
        }
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 15, null, { timeout: 40_000 });
        r = await overallState(receiver);
        if (r.inFiles !== 3 || r.in.label !== 'Receiving') throw new Error(`Receiver line for the second batch: ${JSON.stringify(r.in)}`);
        const stopped = await sender.evaluate(() => {
          const row = Array.from(document.querySelectorAll('#transfers .transfer-out'))
            .find((el) => el.textContent.includes('stopped.bin'));
          const btn = row ? row.querySelector('.transfer-cancel') : null;
          if (!btn || btn.hidden || btn.disabled) return false;
          btn.click();
          return true;
        });
        if (!stopped) throw new Error('The large file could not be cancelled');

        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E.overallOut && window.__epheraE2E.overallOut.label === 'Sent', null, { timeout: 15_000 }),
          receiver.waitForFunction(() => window.__epheraE2E.overallIn && window.__epheraE2E.overallIn.label === 'Received', null, { timeout: 15_000 }),
        ]);
        s = await overallState(sender);
        r = await overallState(receiver);
        if (!/^2 of 3 files · [\d.]+ (KB|MB) · 1 not delivered$/.test(s.out.text) || s.out.tone !== 'attention') {
          throw new Error(`Sender line after a file was stopped: ${JSON.stringify(s.out)}`);
        }
        if (!/^2 of 3 files · [\d.]+ (KB|MB) · 1 not received$/.test(r.in.text) || r.in.tone !== 'attention') {
          throw new Error(`Receiver line after a file was stopped: ${JSON.stringify(r.in)}`);
        }

        console.log(`--- E2E (${label}): files going the other way get a line of their own ---`);
        await installFakeFolderPicker(sender);
        await sender.evaluate(() => document.getElementById('pick-receive-folder').click());
        await receiver.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await receiver.setInputFiles('#file-input', [
          { name: 'back-a.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(150 * 1024) },
          { name: 'back-b.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(150 * 1024) },
        ]);
        await receiver.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await receiver.evaluate(() => document.getElementById('send-file').click());
        await Promise.all([
          receiver.waitForFunction(() => window.__epheraE2E.overallOut && window.__epheraE2E.overallOut.label === 'Sent', null, { timeout: 30_000 }),
          sender.waitForFunction(() => window.__epheraE2E.overallIn && window.__epheraE2E.overallIn.label === 'Received', null, { timeout: 30_000 }),
        ]);
        s = await overallState(sender);
        r = await overallState(receiver);
        const BACK = /^2 of 2 files · [\d.]+ KB$/;
        // Each device now has one line for what it sent and one for what it received.
        if (!s.out.shown || !/^2 of 3 files/.test(s.out.text) || !s.in.shown || s.in.label !== 'Received' || !BACK.test(s.in.text) || s.in.tone !== 'done') {
          throw new Error(`First device with files in both directions: ${describe(s)}`);
        }
        if (!r.in.shown || !/^2 of 3 files/.test(r.in.text) || !r.out.shown || r.out.label !== 'Sent' || r.out.text !== s.in.text || r.out.tone !== 'done') {
          throw new Error(`Second device with files in both directions: ${describe(r)}`);
        }

        console.log(`--- E2E (${label}): leaving the room takes the lines with it ---`);
        await sender.evaluate(() => window.__epheraE2E.disconnect());
        await sender.waitForFunction(() => document.getElementById('transfers-overall').hidden === true, null, { timeout: 10_000 });
        await receiver.waitForFunction(() => document.getElementById('transfers-overall').hidden === true, null, { timeout: 30_000 });
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: one line at the top spoke for one file and for a batch on both devices, through a drop, a stopped file and files going both ways ---`);
    }

    async function runResumeDownloadModeScenario() {
      const label = 'resume-download-mode';
      // The guest sends; the host holds the file in memory (download mode) and is the one
      // that offers the replacement connection.
      const { host: receiver, guest: sender, hostCtx, guestCtx } = await connectPair({
        label,
        hostExtra: '&recvDelayMs=6',
        hostCtxOptions: { acceptDownloads: true },
      });
      const name = 'resume-download.bin';
      const body = crypto.randomBytes(10 * MIB);

      try {
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await receiver.waitForFunction(() => window.__epheraE2E.receiveDestinationMode === 'download', null, { timeout: 5_000 });
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        const downloads = [];
        receiver.on('download', (d) => downloads.push(d));

        console.log(`--- E2E (${label}): the link drops while the file is held in memory ---`);
        await sendOneFile(sender, name, body);
        await receiver.waitForFunction((t) => (window.__epheraE2E.recvBytes || 0) >= t, 4 * MIB, { timeout: 40_000 });
        await receiver.evaluate(() => window.__epheraE2E.dropLink());
        await Promise.all([waitRowText(sender, 'out', 'Paused at'), waitRowText(receiver, 'in', 'Paused at')]);
        if (downloads.length !== 0) throw new Error('A download was offered for an unfinished file');

        console.log(`--- E2E (${label}): it continues and the download is byte-identical ---`);
        await waitLinkVerified(sender, receiver);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredDownloadCount || 0) === 1, null, { timeout: 60_000 });
        for (let i = 0; i < 100 && downloads.length === 0; i++) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, 100));
        }
        if (downloads.length !== 1) throw new Error(`Expected one download, got ${downloads.length}`);
        if (downloads[0].suggestedFilename() !== name) throw new Error(`Download was named ${downloads[0].suggestedFilename()}`);
        const saved = fs.readFileSync(await downloads[0].path());
        if (!saved.equals(body)) throw new Error(`The resumed download differs from the sent file (${saved.length} vs ${body.length} bytes)`);

        const s = await resumeState(sender);
        const r = await resumeState(receiver);
        if (s.resumedOut !== 1 || r.resumedIn !== 1) throw new Error(`Expected one resume on each device, got ${s.resumedOut}/${r.resumedIn}`);
        if (s.outOffset !== r.inOffset || s.outOffset < 1 * MIB) throw new Error(`Unexpected resume point: ${s.outOffset} vs ${r.inOffset}`);
        if (s.error || r.error) throw new Error(`Unexpected error state: ${s.error || r.error}`);
        if (r.inRows.length !== 1) throw new Error(`Receiver shows ${r.inRows.length} rows for one file`);
        await expectFingerprintsMatch(label, [['sender', sender], ['receiver', receiver]], body);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: a file held in memory continued after a drop and downloaded intact, same fingerprint on both ---`);
    }

    // Stage 37: both devices show the file's SHA-256, the same on each, as the same.
    async function expectFingerprintsMatch(label, pages, body) {
      const want = crypto.createHash('sha256').update(body).digest('hex');
      const short = want.slice(0, 16).toUpperCase().match(/.{4}/g).join(' ');
      for (const [who, page] of pages) {
        let seen = null;
        try {
          await page.waitForFunction(
            (hex) => Object.values(window.__epheraE2E.fingerprints || {}).some((f) => f.own === hex && f.peer === hex && f.state === 'match'),
            want,
            { timeout: 30_000 }
          );
          seen = await page.evaluate((hex) => {
            const line = Array.from(document.querySelectorAll('#transfers .transfer-fingerprint')).find((el) => el.dataset.hex === hex);
            return line ? { code: line.querySelector('code').textContent, text: line.textContent, state: line.dataset.state } : null;
          }, want);
        } catch {}
        if (!seen || seen.code !== short || seen.state !== 'match' || !seen.text.includes('Same on both devices')) {
          const all = await page.evaluate(() => window.__epheraE2E.fingerprints || null);
          throw new Error(`${label}: the ${who} should show ${short} as the same on both devices, shows ${JSON.stringify(seen)} (${JSON.stringify(all)})`);
        }
      }
    }

    // What an Ephera from before Stage 37 says it does: no quantum-safe keys, no fingerprints.
    const BEFORE_STAGE_37 = 'capabilities-v1,ready-v1,meaning-v1,receipt-v1,receipt-v2,secure-passphrase-v1,flow-v1,link-binding-v1,resume-v1,text-v1,offer-v1,alive-v1,code-v1';

    // Stage 37: two current devices agree quantum-safe keys and say so, and both show one
    // fingerprint for a file. With an older Ephera there is neither, and files still go.
    async function runQuantumSafeScenario() {
      const label = 'quantum-safe';
      const pair = await connectPair({ label, guestCtxOptions: { acceptDownloads: true } });
      try {
        for (const page of [pair.host, pair.guest]) {
          await page.waitForFunction(
            () => window.__epheraE2E.pqAgreed === true && !document.getElementById('security-pq').hidden,
            null,
            { timeout: 15_000 }
          );
        }
        await pair.guest.evaluate(() => document.getElementById('ready-download').click());
        await pair.host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        const body = crypto.randomBytes(300_000);
        await selectAndSend(pair.host, [{ name: 'checked.bin', mimeType: 'application/octet-stream', buffer: body }]);
        await expectFingerprintsMatch(label, [['sender', pair.host], ['receiver', pair.guest]], body);
      } finally {
        try { await pair.hostCtx.close(); } catch {}
        try { await pair.guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: quantum-safe keys agreed and shown, one fingerprint on both devices ---`);

      // A receiver whose copy is not the sent file (its fingerprint worker answers wrong
      // here): both devices say so.
      const wrong = await connectPair({
        label: `${label}-wrong`,
        guestCtxOptions: { acceptDownloads: true },
        initScript: () => {
          if (!location.search.includes('role=join')) return;
          window.Worker = function FakeFingerprintWorker() {
            const fake = {
              onmessage: null,
              onerror: null,
              terminate() {},
              postMessage({ id }) {
                setTimeout(() => fake.onmessage({ data: { id, digest: new Uint8Array(32).fill(0xee) } }), 0);
              },
            };
            return fake;
          };
        },
      });
      try {
        await wrong.guest.evaluate(() => document.getElementById('ready-download').click());
        await wrong.host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        const body = crypto.randomBytes(100_000);
        const real = crypto.createHash('sha256').update(body).digest('hex');
        await selectAndSend(wrong.host, [{ name: 'changed.bin', mimeType: 'application/octet-stream', buffer: body }]);
        for (const [who, page, own] of [['sender', wrong.host, real], ['receiver', wrong.guest, 'ee'.repeat(32)]]) {
          let seen = null;
          try {
            await page.waitForFunction(
              (hex) => Object.values(window.__epheraE2E.fingerprints || {}).some((f) => f.own === hex && f.peer && f.state === 'mismatch'),
              own,
              { timeout: 30_000 }
            );
            seen = await page.evaluate((hex) => {
              const line = Array.from(document.querySelectorAll('#transfers .transfer-fingerprint')).find((el) => el.dataset.hex === hex);
              return line ? { state: line.dataset.state, text: line.textContent } : null;
            }, own);
          } catch {}
          if (!seen || seen.state !== 'mismatch' || !seen.text.includes('Not the same on the other device') || seen.text.includes('Same on both devices')) {
            const all = await page.evaluate(() => window.__epheraE2E.fingerprints || null);
            throw new Error(`${label}: the ${who} should warn that the fingerprints differ: ${JSON.stringify(seen)} (${JSON.stringify(all)})`);
          }
        }
      } finally {
        try { await wrong.hostCtx.close(); } catch {}
        try { await wrong.guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: a copy that is not the sent file is shown as different on both devices ---`);

      const old = await connectPair({ label: `${label}-old`, hostExtra: `&protoFeatures=${BEFORE_STAGE_37}`, guestCtxOptions: { acceptDownloads: true } });
      try {
        await old.guest.evaluate(() => document.getElementById('ready-download').click());
        await old.host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await selectAndSend(old.host, [{ name: 'from-old.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(50_000) }]);
        await old.host.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 1, null, { timeout: 15_000 });
        for (const [who, page] of [['older', old.host], ['current', old.guest]]) {
          const st = await page.evaluate(() => ({
            pq: window.__epheraE2E.pqAgreed === true,
            shown: !document.getElementById('security-pq').hidden,
            fingerprints: document.querySelectorAll('#transfers .transfer-fingerprint').length,
            security: window.__epheraE2E.securityState,
          }));
          if (st.pq || st.shown || st.fingerprints || st.security !== 'verified') {
            throw new Error(`${label}: the ${who} device with an older one: ${JSON.stringify(st)}`);
          }
        }
      } finally {
        try { await old.hostCtx.close(); } catch {}
        try { await old.guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: with an older Ephera, the passphrase alone, no claim of either ---`);
    }

    // Stage 37: with Hide my address on and no relay, nothing is started, so no direct
    // connection gives the address away; without internet it is refused the same way.
    async function runHideAddressWithoutRelayScenario() {
      const label = 'hide-address-no-relay';
      const port = await getFreePort();
      const server = await startAppServer(port, { RELAY: 'off' });
      const ctx = await newContext();
      const page = await ctx.newPage();
      try {
        await page.goto(`http://127.0.0.1:${port}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });
        await page.evaluate(() => {
          const box = document.getElementById('hide-address');
          box.checked = true;
          box.dispatchEvent(new Event('change'));
        });
        for (const button of ['launchpad-host', 'launchpad-host', 'offline-show']) {
          await page.evaluate(() => { window.__epheraE2E.notice = ''; });
          await page.evaluate((id) => document.getElementById(id).click(), button);
          const want = button === 'offline-show' ? 'Hide my address is on' : 'No relay to hide your address behind';
          await page.waitForFunction((t) => window.__epheraE2E.notice === t, want, { timeout: 10_000 });
        }
        await sleep(1500);
        const st = await page.evaluate(() => ({
          signaling: window.__epheraE2E.signaling,
          connected: window.__epheraE2E.transportOpen === true,
          offline: !document.getElementById('offline-pair-card').hidden,
        }));
        if (st.signaling === 'room-created' || st.connected || st.offline) {
          throw new Error(`${label}: something started with the address to hide: ${JSON.stringify(st)}`);
        }
      } finally {
        try { await ctx.close(); } catch {}
        try { server.proc.kill('SIGINT'); } catch {}
        await Promise.race([server.exited, sleep(3000)]);
      }
      console.log(`--- E2E (${label}) PASS: no relay, no room and no connection ---`);
    }

    // Stage 43: what a device sends the other one through the rooms, by kind, so a test can
    // tell whether it ever gave out a description or an address.
    function watchRouteSignals(page) {
      const sent = [];
      page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
        let msg = null;
        try { msg = JSON.parse(String(payload)); } catch { return; }
        if (msg && msg.type === 'signal' && msg.payload) {
          if (msg.payload.sdp) sent.push('description');
          if (msg.payload.candidate) sent.push('candidate');
        }
      }));
      return sent;
    }

    // Both devices of a pair connected through Ephera's relay, checked, and showing a code
    // other than `old`.
    function waitOnEpheraRelay(pages, old = '') {
      return Promise.all(pages.map((page) => page.waitForFunction((was) => {
        const s = window.__epheraE2E;
        return s.transportOpen === true && s.passphraseVerified === true && s.epheraRelay === true
          && s.route === 'relay' && !!s.securityCode && s.securityCode !== was;
      }, old, { timeout: 25_000 })));
    }

    async function sameSecurityCode(label, pages) {
      const codes = await Promise.all(pages.map((page) => page.evaluate(() => window.__epheraE2E.securityCode)));
      if (codes.some((code) => code !== codes[0])) throw new Error(`${label}: the devices show different codes: ${codes.join(' / ')}`);
      return codes[0];
    }

    // Stage 43: two devices with no direct route meet on Ephera's relay, show the same code
    // and send a file sealed end to end. The link drops partway; the room brings them back,
    // again on the relay, and the file continues from where the receiver had got to.
    async function runRelayFallbackScenario() {
      const label = 'relay-fallback';
      const noDirect = '&noDirect=1&relayFallbackMs=1500';
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, hostExtra: noDirect, guestExtra: `${noDirect}&recvDelayMs=6`, verify: false });
      const name = 'relayed.bin';
      const body = crypto.randomBytes(8 * MIB);
      try {
        await waitOnEpheraRelay([sender, receiver]);
        const first = await sameSecurityCode(label, [sender, receiver]);
        const asked = await sender.evaluate(() => window.__epheraE2E.relayRequests || 0);
        if (asked !== 1) throw new Error(`${label}: the device that made the room asked for the relay ${asked} times`);

        await installFakeFolderPicker(receiver);
        await receiver.evaluate(() => document.getElementById('pick-receive-folder').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await sendOneFile(sender, name, body);
        await receiver.waitForFunction((n) => (window.__epheraE2E.recvBytes || 0) >= n, 2 * MIB, { timeout: 40_000 });
        await receiver.evaluate(() => window.__epheraE2E.dropLink());

        await waitOnEpheraRelay([sender, receiver], first);
        await sameSecurityCode(label, [sender, receiver]);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 1, null, { timeout: 60_000 });
        const after = await Promise.all([sender, receiver].map((page) => resumeState(page)));
        if (after[0].resumedOut !== 1 || after[1].resumedIn !== 1 || after[0].outOffset !== after[1].inOffset || after[0].outOffset < MIB) {
          throw new Error(`${label}: the file did not continue where it stopped: ${JSON.stringify(after.map((s) => [s.resumedOut, s.resumedIn, s.outOffset, s.inOffset]))}`);
        }
        const saved = await receiver.evaluate((n) => window.__epheraFakeFs.sha256(n), name);
        if (saved !== sha256Hex(body)) throw new Error(`${label}: the saved file differs from the one sent`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: on the relay with one code, through a drop and back ---`);
    }

    // Stage 43: hiding an address with no TURN server goes through Ephera's relay, and the
    // hiding device never sends the other one a description or an address: once as the
    // device that made the room, once as the one that joined.
    async function runHideAddressOnEpheraRelayScenario() {
      for (const hiding of ['host', 'guest']) {
        const label = `hide-address-ephera-relay-${hiding}`;
        const hostCtx = await newContext();
        const guestCtx = await newContext({ acceptDownloads: true });
        const host = await hostCtx.newPage();
        const guest = await guestCtx.newPage();
        const hider = hiding === 'host' ? host : guest;
        const sent = watchRouteSignals(hider);
        const hide = (page) => page.evaluate(() => {
          const box = document.getElementById('hide-address');
          box.checked = true;
          box.dispatchEvent(new Event('change'));
        });
        try {
          await host.goto(`${appBaseUrl}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });
          if (hiding === 'host') await hide(host);
          await host.evaluate(() => document.getElementById('launchpad-host').click());
          await host.waitForFunction(() => window.__epheraE2E.signaling === 'room-created', null, { timeout: 20_000 });
          const room = await host.evaluate(() => ({
            roomId: document.getElementById('room-id').value,
            roomJoinKey: document.getElementById('room-join-key').value,
            passphrase: document.getElementById('passphrase').value,
          }));
          await guest.goto(`${appBaseUrl}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });
          if (hiding === 'guest') await hide(guest);
          await guest.evaluate((r) => {
            document.getElementById('room-id').value = r.roomId;
            document.getElementById('room-join-key').value = r.roomJoinKey;
            document.getElementById('passphrase').value = r.passphrase;
            document.getElementById('join-room').click();
          }, room);
          await waitOnEpheraRelay([host, guest]);
          await sameSecurityCode(label, [host, guest]);

          await guest.evaluate(() => document.getElementById('ready-download').click());
          await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
          const body = crypto.randomBytes(300_000);
          await selectAndSend(host, [{ name: 'hidden.bin', mimeType: 'application/octet-stream', buffer: body }]);
          await expectFingerprintsMatch(label, [['host', host], ['guest', guest]], body);
          await hider.waitForFunction(
            () => document.getElementById('product-signal-label').textContent === 'Connected, your address hidden',
            null,
            { timeout: 15_000 }
          );
          if (sent.length) throw new Error(`${label}: the hiding device sent ${sent.join(', ')}`);
        } finally {
          try { await hostCtx.close(); } catch {}
          try { await guestCtx.close(); } catch {}
        }
        console.log(`--- E2E (${label}) PASS: through Ephera's relay, and nothing of its address sent ---`);
      }
    }

    // Stage 43: when the day's allowance is spent, an attempt that needs the relay ends on
    // both devices at once, and both say why and when it is back.
    async function runRelayLimitScenario() {
      const label = 'relay-limit';
      const port = await getFreePort();
      const server = await startAppServer(port, { RELAY_MESSAGES_PER_DAY: '1' });
      const base = `http://127.0.0.1:${port}`;
      const noDirect = '&noDirect=1&relayFallbackMs=1500';
      try {
        // The first pair uses up the allowance; it is counted when their session ends.
        const spent = await connectPair({ label: `${label}-spend`, hostExtra: noDirect, guestExtra: noDirect, verify: false, base });
        await waitOnEpheraRelay([spent.host, spent.guest]);
        await spent.hostCtx.close();
        await spent.guestCtx.close();

        const late = await connectPair({ label, hostExtra: noDirect, guestExtra: noDirect, verify: false, base });
        try {
          const told = (page) => page.waitForFunction(() => {
            const notice = document.getElementById('notice');
            return !notice.hidden && document.getElementById('notice-title').textContent === 'Could not connect to the other device'
              && notice.textContent.includes('carried all it can for today') && notice.textContent.includes('midnight UTC');
          }, null, { timeout: 15_000 });
          const started = Date.now();
          await Promise.all([told(late.host), told(late.guest)]);
          if (Date.now() - started > 10_000) throw new Error(`${label}: the devices were told only after ${Date.now() - started} ms`);
          const kept = await late.host.evaluate(() => window.__epheraE2E.signalingConnected === true && !!document.getElementById('join-link').value);
          if (!kept) throw new Error(`${label}: the host lost its room`);
        } finally {
          try { await late.hostCtx.close(); } catch {}
          try { await late.guestCtx.close(); } catch {}
        }
      } finally {
        try { server.proc.kill('SIGINT'); } catch {}
        await Promise.race([server.exited, sleep(3000)]);
      }
      console.log(`--- E2E (${label}) PASS: both devices told the relay is spent until midnight UTC ---`);
    }

    // Stage 37: the hiding device uses only the relay, and the other device is never told
    // any address of it but the relay's.
    async function runHideAddressScenario() {
      const label = 'hide-address';
      const hostCtx = await newContext();
      const guestCtx = await newContext({ acceptDownloads: true });
      const host = await hostCtx.newPage();
      const guest = await guestCtx.newPage();
      try {
        await host.goto(`${hideAppBaseUrl}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });
        await host.evaluate(() => {
          const box = document.getElementById('hide-address');
          box.checked = true;
          box.dispatchEvent(new Event('change'));
          document.getElementById('launchpad-host').click();
        });
        await host.waitForFunction(() => window.__epheraE2E.signaling === 'room-created', null, { timeout: 20_000 });
        const room = await host.evaluate(() => ({
          roomId: document.getElementById('room-id').value,
          roomJoinKey: document.getElementById('room-join-key').value,
          passphrase: document.getElementById('passphrase').value,
        }));
        const hash = `#roomJoinKey=${encodeURIComponent(room.roomJoinKey)}&passphrase=${encodeURIComponent(room.passphrase)}`;
        await guest.goto(`${hideAppBaseUrl}/index.html?e2e=1&role=join&roomId=${encodeURIComponent(room.roomId)}${hash}`, { waitUntil: 'domcontentloaded' });
        await waitLinkVerified(host, guest);

        const config = await Promise.all([host, guest].map((p) => p.evaluate(() => window.__epheraE2E.connectionConfig)));
        if (config[0].policy !== 'relay' || !config[0].urls.length || !config[0].urls.every((u) => /^turns?:/.test(u))) {
          throw new Error(`${label}: the hiding device should use only relays, uses ${JSON.stringify(config[0])}`);
        }
        if (config[1].policy === 'relay' || !config[1].urls.some((u) => /^stun:/.test(u))) {
          throw new Error(`${label}: the other device should use every server as usual, uses ${JSON.stringify(config[1])}`);
        }

        await guest.evaluate(() => document.getElementById('ready-download').click());
        await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        const body = crypto.randomBytes(200_000);
        await selectAndSend(host, [{ name: 'hidden.bin', mimeType: 'application/octet-stream', buffer: body }]);
        await expectFingerprintsMatch(label, [['hiding', host], ['other', guest]], body);

        await host.waitForFunction(
          () => document.getElementById('product-signal-label').textContent === 'Connected, your address hidden',
          null,
          { timeout: 15_000 }
        );
        await guest.waitForFunction(() => Array.isArray(window.__epheraE2E.remoteCandidateTypes) && window.__epheraE2E.remoteCandidateTypes.length > 0, null, { timeout: 15_000 });
        const seen = await guest.evaluate(() => window.__epheraE2E.remoteCandidateTypes);
        if (!seen.includes('relay') || seen.some((t) => t !== 'relay' && t !== 'prflx')) {
          throw new Error(`${label}: the other device learned candidates of the hiding one: ${JSON.stringify(seen)}`);
        }
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: relay only, the other device saw only the relay ---`);
    }

    async function runResumeRefusedScenario() {
      const label = 'resume-refused';
      // The guest sends; the host saves into a folder. The host is the device that offers
      // the replacement connection, 750 ms after it notices the drop, so what the test does
      // on the host right after the drop happens before any reconnect.
      const { host: receiver, guest: sender, hostCtx, guestCtx } = await connectPair({ label, hostExtra: '&recvDelayMs=6' });
      const name = 'refused.bin';
      const body = crypto.randomBytes(8 * MIB);

      const receivedSince = (before, target) => receiver.waitForFunction(
        ({ b, t }) => (window.__epheraE2E.recvTotalBytes || 0) - b >= t,
        { b: before, t: target },
        { timeout: 40_000 }
      );
      const recvTotal = () => receiver.evaluate(() => window.__epheraE2E.recvTotalBytes || 0);
      // Drop the link, wait for the paused row, then press the button with that label.
      const dropThenPress = (buttonId) => receiver.evaluate(async (id) => {
        window.__epheraE2E.dropLink();
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const discard = Array.from(document.querySelectorAll('#transfers .transfer-in .transfer-cancel'))
            .find((b) => !b.hidden && b.textContent === 'Discard');
          if (discard) {
            if (id) document.getElementById(id).click();
            else discard.click();
            return;
          }
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, 5));
        }
        throw new Error('The paused file never offered Discard');
      }, buttonId);

      try {
        await installFakeFolderPicker(receiver);
        await receiver.evaluate(() => document.getElementById('pick-receive-folder').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): the receiver discards its half while the link is down ---`);
        let before = await recvTotal();
        await sendOneFile(sender, name, body);
        await receivedSince(before, 3 * MIB);
        await dropThenPress('');
        await receiver.waitForFunction(() => window.__epheraFakeFs.list().length === 0, null, { timeout: 5_000 });

        console.log(`--- E2E (${label}): the sender is told it cannot continue, and nothing partial is kept ---`);
        await waitLinkVerified(sender, receiver);
        await receiver.waitForFunction(() => (window.__epheraE2E.resumeRefusedCount || 0) === 1, null, { timeout: 20_000 });
        await waitRowText(sender, 'out', 'Could not continue', 10_000);
        const refused = { sender: await resumeState(sender), receiver: await resumeState(receiver) };
        if (refused.sender.outOffset < 1 * MIB) throw new Error(`The sender did not try to continue (offset ${refused.sender.outOffset})`);
        if (!refused.sender.outRows.some((t) => t.includes('Send the file again'))) throw new Error('The sender was not told to send the file again');
        if (refused.sender.error || refused.receiver.error) throw new Error(`Unexpected error state: ${refused.sender.error || refused.receiver.error}`);
        const leftovers = await receiver.evaluate(() => window.__epheraFakeFs.list());
        if (leftovers.length !== 0) throw new Error(`A refused resume left files behind: ${leftovers.join(', ')}`);
        const delivered = await sender.evaluate(() => window.__epheraE2E.deliveredCount || 0);
        if (delivered !== 0) throw new Error('A refused file was reported as delivered');

        console.log(`--- E2E (${label}): sending it again works ---`);
        await sendOneFile(sender, name, body);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 1, null, { timeout: 60_000 });
        const again = await receiver.evaluate(async (n) => ({ list: window.__epheraFakeFs.list(), sha256: await window.__epheraFakeFs.sha256(n) }), name);
        if (again.list.join('|') !== name || again.sha256 !== sha256Hex(body)) throw new Error(`The file sent again did not arrive intact: ${again.list.join(', ')}`);

        console.log(`--- E2E (${label}): a device that leaves while a transfer is paused ends it at once ---`);
        before = await recvTotal();
        await sendOneFile(sender, 'left-behind.bin', crypto.randomBytes(8 * MIB));
        await receivedSince(before, 3 * MIB);
        await dropThenPress('disconnect');
        // The sender is told, instead of waiting two minutes for a device that is gone.
        await sender.waitForFunction(() => {
          const notice = document.getElementById('notice');
          return !notice.hidden && document.getElementById('notice-text').textContent.includes('left the room');
        }, null, { timeout: 8_000 });
        const gone = await sender.evaluate(() => ({
          rows: document.querySelectorAll('#transfers .transfer').length,
          canCreate: !document.getElementById('create-room').disabled,
          wakeLockWanted: !!window.__epheraE2E.wakeLockWanted,
          recovering: !!window.__epheraE2E.linkRecoveryActive,
        }));
        if (gone.rows !== 0 || !gone.canCreate || gone.wakeLockWanted || gone.recovering) {
          throw new Error(`The sender did not end its session cleanly: ${JSON.stringify(gone)}`);
        }
        await receiver.waitForFunction((n) => window.__epheraFakeFs.list().join('|') === n, name, { timeout: 5_000 });
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: a resume that cannot be honoured is refused cleanly, and leaving ends a paused transfer ---`);
    }

    // The device's network goes away mid-session: it can neither say goodbye nor come back.
    async function vanish(page, ctx) {
      await page.evaluate(() => {
        class OfflineSocket {
          constructor() { throw new Error('offline'); }
        }
        OfflineSocket.CONNECTING = 0;
        OfflineSocket.OPEN = 1;
        OfflineSocket.CLOSING = 2;
        OfflineSocket.CLOSED = 3;
        const live = window.__epheraE2E;
        live.closeSignaling();
        window.WebSocket = OfflineSocket;
        live.dropLink();
      });
      await ctx.close();
    }

    async function runResumeImposterScenario() {
      const label = 'resume-imposter';
      // The host sends. The receiving device's network vanishes mid-transfer, and somebody
      // who has the room link but not the passphrase joins in its place.
      const { host: sender, guest: receiver, hostCtx, guestCtx, roomId, roomJoinKey } = await connectPair({
        label,
        guestExtra: '&autoReady=1&recvDelayMs=6',
      });
      const imposterCtx = await newContext();
      const imposter = await imposterCtx.newPage();

      try {
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await sendOneFile(sender, 'not-for-you.bin', crypto.randomBytes(8 * MIB));
        await receiver.waitForFunction((t) => (window.__epheraE2E.recvBytes || 0) >= t, 3 * MIB, { timeout: 40_000 });

        console.log(`--- E2E (${label}): the receiving device vanishes without a word ---`);
        await vanish(receiver, guestCtx);
        await waitRowText(sender, 'out', 'Paused at');

        console.log(`--- E2E (${label}): a device with the room link but the wrong passphrase joins ---`);
        await imposter.goto(
          `${appBaseUrl}/index.html?e2e=1&role=join&autoReady=1&roomId=${encodeURIComponent(roomId)}#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=not-the-passphrase`,
          { waitUntil: 'domcontentloaded' }
        );
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 25_000 }),
          imposter.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 25_000 }),
        ]);
        // Give a resume every chance to start.
        await new Promise((r) => setTimeout(r, 4000));

        const host = await resumeState(sender);
        const other = await imposter.evaluate(() => ({
          recvTotalBytes: window.__epheraE2E.recvTotalBytes || 0,
          rows: document.querySelectorAll('#transfers .transfer').length,
          verified: !!window.__epheraE2E.passphraseVerified,
        }));
        if (host.resumedOut !== 0) throw new Error('A paused transfer was continued to a device that did not prove the passphrase');
        if (!host.outRows.some((t) => t.includes('Paused at'))) throw new Error(`The paused transfer did not stay paused: ${JSON.stringify(host.outRows)}`);
        if (other.verified || other.recvTotalBytes !== 0 || other.rows !== 0) throw new Error(`The other device received something: ${JSON.stringify(other)}`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
        try { await imposterCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: a paused transfer is not continued to a device that cannot prove the passphrase ---`);
    }

    async function runResumeOtherDeviceScenario() {
      const label = 'resume-other-device';
      // No passphrase: the room link is all it takes to join. The receiving device vanishes
      // mid-transfer and a different device opens the same link.
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}`;
      const hostCtx = await newContext();
      const guestCtx = await newContext();
      const otherCtx = await newContext();
      const sender = await hostCtx.newPage();
      const receiver = await guestCtx.newPage();
      const other = await otherCtx.newPage();
      const joinUrl = (extra) => `${appBaseUrl}/index.html?e2e=1&role=join&autoReady=1${extra}&roomId=${encodeURIComponent(roomId)}${secretHash}`;
      const linkUp = (...pages) => Promise.all(pages.map((page) => page.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 25_000 })));

      try {
        await sender.goto(`${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('clear-passphrase').click());
        await receiver.goto(joinUrl('&recvDelayMs=6'), { waitUntil: 'domcontentloaded' });
        await linkUp(sender, receiver);
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        await sendOneFile(sender, 'for-the-first-device.bin', crypto.randomBytes(8 * MIB));
        await receiver.waitForFunction((t) => (window.__epheraE2E.recvBytes || 0) >= t, 3 * MIB, { timeout: 40_000 });

        console.log(`--- E2E (${label}): the receiving device vanishes and a different one opens the link ---`);
        await vanish(receiver, guestCtx);
        await waitRowText(sender, 'out', 'Paused at');
        await other.goto(joinUrl(''), { waitUntil: 'domcontentloaded' });
        await linkUp(sender, other);

        console.log(`--- E2E (${label}): the paused file is not continued to it ---`);
        await waitRowText(sender, 'out', 'A different device connected', 15_000);
        await new Promise((r) => setTimeout(r, 1500));
        const host = await resumeState(sender);
        const got = await other.evaluate(() => ({
          recvTotalBytes: window.__epheraE2E.recvTotalBytes || 0,
          rows: document.querySelectorAll('#transfers .transfer').length,
        }));
        if (host.resumedOut !== 0) throw new Error('A paused transfer was continued to a different device');
        if (got.recvTotalBytes !== 0 || got.rows !== 0) throw new Error(`The other device was sent something: ${JSON.stringify(got)}`);
        if (host.outRows.length !== 1 || !host.outRows[0].includes('Not sent')) throw new Error(`Unexpected sender rows: ${JSON.stringify(host.outRows)}`);
        const noticeTitle = await sender.evaluate(() => (document.getElementById('notice').hidden ? '' : document.getElementById('notice-title').textContent));
        if (!noticeTitle.includes('different device')) throw new Error(`The sender was not told a different device connected (notice: "${noticeTitle}")`);
        if (host.wakeLockWanted) throw new Error('The screen lock was kept for a transfer that will not continue');

        console.log(`--- E2E (${label}): a file sent to the new device on purpose arrives ---`);
        const onPurpose = crypto.randomBytes(200 * 1024);
        await sendOneFile(sender, 'on-purpose.bin', onPurpose);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 1, null, { timeout: 20_000 });
        const received = await other.evaluate(() => window.__epheraE2E.recvTotalBytes || 0);
        if (received !== onPurpose.length) throw new Error(`The new device received ${received} bytes, expected ${onPurpose.length}`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
        try { await otherCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: a paused transfer is not continued to a different device ---`);
    }

    // Runs in the page before the app: a stand-in for the Screen Wake Lock API that counts.
    const WAKE_LOCK_SCRIPT = () => {
      const state = { requests: 0, releases: 0, active: 0, types: [] };
      window.__e2eWakeLock = state;
      const fake = {
        async request(type) {
          state.requests += 1;
          state.active += 1;
          state.types.push(type);
          const listeners = [];
          const sentinel = {
            released: false,
            addEventListener(name, fn) {
              if (name === 'release') listeners.push(fn);
            },
            async release() {
              if (sentinel.released) return;
              sentinel.released = true;
              state.active -= 1;
              state.releases += 1;
              for (const fn of listeners) fn();
            },
          };
          return sentinel;
        },
      };
      Object.defineProperty(Navigator.prototype, 'wakeLock', { configurable: true, get: () => fake });
    };

    async function runWakeLockScenario() {
      const label = 'wake-lock';
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({
        label,
        guestExtra: '&autoReady=1&recvDelayMs=6',
        initScript: WAKE_LOCK_SCRIPT,
      });
      const lock = (page) => page.evaluate(() => ({ ...window.__e2eWakeLock }));

      try {
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        const idle = [await lock(sender), await lock(receiver)];
        if (idle.some((s) => s.requests !== 0)) throw new Error(`The screen lock was requested while nothing was transferring: ${JSON.stringify(idle)}`);

        console.log(`--- E2E (${label}): both devices keep the screen on while a file moves ---`);
        await sendOneFile(sender, 'awake.bin', crypto.randomBytes(6 * MIB));
        await Promise.all([sender, receiver].map((page) => page.waitForFunction(() => window.__e2eWakeLock.active === 1, null, { timeout: 10_000 })));
        const during = [await lock(sender), await lock(receiver)];
        if (during.some((s) => s.types.some((t) => t !== 'screen'))) throw new Error(`Unexpected wake lock type: ${JSON.stringify(during)}`);

        console.log(`--- E2E (${label}): and let go when it is done ---`);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 1, null, { timeout: 60_000 });
        await Promise.all([sender, receiver].map((page) => page.waitForFunction(
          () => window.__e2eWakeLock.active === 0 && window.__e2eWakeLock.requests >= 1 && window.__e2eWakeLock.releases === window.__e2eWakeLock.requests,
          null,
          { timeout: 10_000 }
        )));
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: the screen lock is held during transfers only ---`);
    }

    async function runTextMessageScenario() {
      const label = 'text-message';
      // Stage 32: a message reaches the other device before it has chosen anything for
      // files, is shown there and never saved, and goes the other way too. One that is a web
      // address can be opened. Pasted files are chosen as if dropped; pasted text goes into
      // the message box.
      const { host, guest, hostCtx, guestCtx } = await connectPair({ label });
      const NOTE = 'Hello from Ephera.\nA second line, with ünïcödé and 👋';
      const LINK = 'https://example.com/path?q=1#top';
      const SHOWN = 'Shown only here and never saved: it is gone when this tab is closed.';
      const sendText = async (page, text) => {
        await page.fill('#message-input', text);
        await page.waitForFunction(() => !document.getElementById('send-message').disabled, null, { timeout: 10_000 });
        await page.click('#send-message');
      };
      const received = (page, text) => page.waitForFunction(
        (t) => (window.__epheraE2E.receivedMessages || []).includes(t),
        text,
        { timeout: 15_000 },
      );
      const rowOf = (page, direction, text) => page.evaluate(({ d, t }) => {
        const row = Array.from(document.querySelectorAll(`#transfers .transfer-${d}`))
          .find((r) => r.querySelector('.transfer-message') && r.querySelector('.transfer-message').textContent === t);
        if (!row) return null;
        return {
          status: row.querySelector('.transfer-status').textContent,
          outcome: row.querySelector('.transfer-outcome').textContent,
          actions: Array.from(row.querySelectorAll('.transfer-action')).map((b) => b.textContent),
          // Goes in one piece, so there is no progress to show.
          bar: !row.querySelector('.transfer-progress').hidden,
        };
      }, { d: direction, t: text });

      try {
        // Both screens show the same security code, worked out from the connection itself.
        const codes = [];
        for (const page of [host, guest]) {
          const handle = await page.waitForFunction(() => window.__epheraE2E.securityCode || false, null, { timeout: 10_000 });
          codes.push(await handle.jsonValue());
        }
        const onScreen = await guest.evaluate(() => (document.getElementById('security-code').hidden ? '' : document.getElementById('security-code-value').textContent));
        if (!/^[0-9A-HJKMNP-TV-Z]{4} [0-9A-HJKMNP-TV-Z]{4}$/.test(codes[0]) || codes[0] !== codes[1] || onScreen !== codes[1]) {
          throw new Error(`Security codes: ${JSON.stringify({ codes, onScreen })}`);
        }

        const before = await host.evaluate(() => ({
          peerReady: window.__epheraE2E.peerReady,
          filesBlocked: document.getElementById('send-file').disabled,
        }));
        if (before.peerReady === true || !before.filesBlocked) throw new Error(`Not the starting point this test needs: ${JSON.stringify(before)}`);

        console.log(`--- E2E (${label}): a message goes before the other device has chosen anything for files ---`);
        await sendText(host, NOTE);
        await received(guest, NOTE);
        await host.waitForFunction(() => (window.__epheraE2E.deliveredTextCount || 0) === 1, null, { timeout: 15_000 });
        const counts = await host.evaluate(() => ({
          delivered: window.__epheraE2E.deliveredCount || 0,
          box: document.getElementById('message-input').value,
        }));
        if (counts.delivered !== 1 || counts.box !== '') throw new Error(`After sending a message: ${JSON.stringify(counts)}`);
        const inRow = await rowOf(guest, 'in', NOTE);
        if (!inRow || inRow.status !== 'Received' || inRow.outcome !== SHOWN || inRow.actions.join() !== 'Copy' || inRow.bar) throw new Error(`Received message: ${JSON.stringify(inRow)}`);
        const outRow = await rowOf(host, 'out', NOTE);
        if (!outRow || outRow.status !== 'Delivered' || outRow.bar) throw new Error(`Sent message: ${JSON.stringify(outRow)}`);

        console.log(`--- E2E (${label}): a web address comes back the other way and can be opened ---`);
        // A device that has chosen downloads for files still only shows a message.
        await host.evaluate(() => document.getElementById('ready-download').click());
        await sendText(guest, LINK);
        await received(host, LINK);
        const linkRow = await rowOf(host, 'in', LINK);
        if (!linkRow || linkRow.outcome !== SHOWN || linkRow.actions.join() !== 'Copy,Open link') throw new Error(`Received link: ${JSON.stringify(linkRow)}`);
        const opened = await host.evaluate((t) => {
          const calls = [];
          window.open = (...args) => { calls.push(args); return null; };
          const row = Array.from(document.querySelectorAll('#transfers .transfer-in'))
            .find((r) => r.querySelector('.transfer-message') && r.querySelector('.transfer-message').textContent === t);
          Array.from(row.querySelectorAll('.transfer-action')).find((b) => b.textContent === 'Open link').click();
          return calls;
        }, LINK);
        if (JSON.stringify(opened) !== JSON.stringify([[LINK, '_blank', 'noopener,noreferrer']])) throw new Error(`Open link: ${JSON.stringify(opened)}`);

        console.log(`--- E2E (${label}): a pasted screenshot is chosen as a file, pasted text goes into the box ---`);
        const pasted = await host.evaluate(() => {
          const paste = (data) => document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
          const files = new DataTransfer();
          files.items.add(new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'screenshot.png', { type: 'image/png' }));
          paste(files);
          const words = new DataTransfer();
          words.setData('text/plain', 'pasted words');
          paste(words);
          return {
            summary: document.getElementById('send-selection-summary').textContent,
            box: document.getElementById('message-input').value,
          };
        });
        if (pasted.summary !== '1 file ready: screenshot.png (8 B).' || pasted.box !== 'pasted words') throw new Error(`Paste: ${JSON.stringify(pasted)}`);

        console.log(`--- E2E (${label}): a message too long for one is stopped before it goes ---`);
        const tooLong = await host.evaluate(() => {
          const box = document.getElementById('message-input');
          box.value = '€'.repeat(30_000);
          box.dispatchEvent(new Event('input', { bubbles: true }));
          return {
            blocked: document.getElementById('send-message').disabled,
            hint: document.getElementById('message-hint').textContent,
          };
        });
        if (!tooLong.blocked || !tooLong.hint.startsWith('Too long for a message')) throw new Error(`Too long: ${JSON.stringify(tooLong)}`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: messages go both ways, encrypted, shown and not saved ---`);
    }

    async function runPreviewScenario() {
      const label = 'previews';
      // Stage 32: a picture has a thumbnail on both devices: the sender's own file, and on
      // the receiver the copy it already holds for the download. Nothing else has one, a
      // file that only claims to be a picture loses it, and Remove takes it away.
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label });
      const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
      const thumbs = (page, direction) => page.evaluate((d) => {
        const seen = {};
        for (const row of document.querySelectorAll(`#transfers .transfer-${d}`)) {
          const img = row.querySelector('.transfer-thumb');
          seen[row.querySelector('.transfer-title').textContent] = img ? (img.complete ? img.naturalWidth : 'loading') : 'none';
        }
        return seen;
      }, direction);
      const WANT = { 'dot.png': 1, 'claims-to-be.png': 'none', 'notes.bin': 'none' };
      try {
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await sender.setInputFiles('#file-input', [
          { name: 'dot.png', mimeType: 'image/png', buffer: DOT },
          { name: 'claims-to-be.png', mimeType: 'image/png', buffer: crypto.randomBytes(2048) },
          { name: 'notes.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(2048) },
        ]);
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 3, null, { timeout: 20_000 });
        for (const [who, page, direction] of [['sender', sender, 'out'], ['receiver', receiver, 'in']]) {
          const deadline = Date.now() + 10_000;
          let seen = await thumbs(page, direction);
          while (JSON.stringify(seen) !== JSON.stringify(WANT) && Date.now() < deadline) {
            await page.waitForTimeout(100);
            seen = await thumbs(page, direction);
          }
          if (JSON.stringify(seen) !== JSON.stringify(WANT)) throw new Error(`${who} thumbnails: ${JSON.stringify(seen)}`);
        }
        await receiver.evaluate(() => {
          const row = Array.from(document.querySelectorAll('#transfers .transfer-in'))
            .find((r) => r.querySelector('.transfer-title').textContent === 'dot.png');
          Array.from(row.querySelectorAll('.transfer-action')).find((b) => b.textContent === 'Remove').click();
        });
        const after = await thumbs(receiver, 'in');
        if (after['dot.png'] !== 'none') throw new Error(`Thumbnail kept after Remove: ${JSON.stringify(after)}`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: pictures have thumbnails on both devices, nothing else does ---`);
    }

    async function runLocationScenario() {
      const label = 'location';
      // Stage 35: a photo goes without where it was taken, unless that is kept. The page's own
      // encoder makes a real JPEG, and an EXIF block with a GPS position goes in after its
      // first two bytes.
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, guestCtxOptions: { acceptDownloads: true } });
      const tiff = Buffer.alloc(128);
      tiff.write('MM\0*', 0, 'latin1');
      tiff.writeUInt32BE(8, 4);
      const entry = (at, tag, type, count, value) => {
        tiff.writeUInt16BE(tag, at);
        tiff.writeUInt16BE(type, at + 2);
        tiff.writeUInt32BE(count, at + 4);
        tiff.writeUInt32BE(value, at + 8);
      };
      tiff.writeUInt16BE(1, 8);
      entry(10, 0x8825, 4, 1, 26);
      tiff.writeUInt16BE(4, 26);
      entry(28, 1, 2, 2, 0x4e000000);
      entry(40, 2, 5, 3, 80);
      entry(52, 3, 2, 2, 0x45000000);
      entry(64, 4, 5, 3, 104);
      [52, 1, 31, 1, 1234, 100, 13, 1, 24, 1, 1890, 100].forEach((v, i) => tiff.writeUInt32BE(v, 80 + i * 4));
      const position = tiff.subarray(80);
      const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 136]), Buffer.from('Exif\0\0', 'latin1'), tiff]);

      const send = async (summaryEnd) => {
        await sender.setInputFiles('#file-input', [{ name: 'where.jpg', mimeType: 'image/jpeg', buffer: photo }]);
        await sender.waitForFunction((end) => document.getElementById('send-selection-summary').textContent.endsWith(end), summaryEnd, { timeout: 10_000 });
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        const download = receiver.waitForEvent('download', { timeout: 30_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        return fs.readFileSync(await (await download).path());
      };

      let photo;
      try {
        const encoded = Buffer.from(await sender.evaluate(async () => {
          const canvas = new OffscreenCanvas(32, 24);
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#2a6';
          ctx.fillRect(0, 0, 32, 24);
          const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
          return Array.from(new Uint8Array(await blob.arrayBuffer()));
        }));
        photo = Buffer.concat([encoded.subarray(0, 2), app1, encoded.subarray(2)]);
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): the position is gone on arrival, every other byte is the same ---`);
        const cleaned = await send(' Location will be removed from 1 photo.');
        const outside = (b) => Buffer.concat([b.subarray(0, 2), b.subarray(2 + app1.length)]);
        if (cleaned.length !== photo.length || cleaned.includes(position) || !outside(cleaned).equals(outside(photo))) {
          throw new Error(`The received photo: ${cleaned.length} bytes, position ${cleaned.includes(position) ? 'still there' : 'gone'}, picture ${outside(cleaned).equals(outside(photo)) ? 'the same' : 'changed'}`);
        }
        const width = await receiver.evaluate(async (bytes) => (await createImageBitmap(new Blob([new Uint8Array(bytes)]))).width, Array.from(cleaned));
        if (width !== 32) throw new Error(`The received photo does not open: width ${width}`);

        console.log(`--- E2E (${label}): unticked, the photo goes as it is ---`);
        await sender.evaluate(() => document.getElementById('strip-location').click());
        const kept = await send(' 1 photo will be sent with where it was taken.');
        if (!kept.equals(photo)) throw new Error('With the box unticked the photo was changed');
        const removed = await sender.evaluate(() => window.__epheraE2E.locationsRemoved || 0);
        if (removed !== 1) throw new Error(`Locations removed: ${removed}`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: a photo's position is removed before sending unless kept ---`);
    }

    // Stage 37: a PDF goes without who made it and when, unless that is kept.
    async function runCleanEveryFileScenario() {
      const label = 'clean-every-file';
      const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
        '<< /Author (Alice Example) /CreationDate (D:20240101120000Z) >>',
      ];
      let text = '%PDF-1.4\n';
      const offsets = objects.map((body, i) => {
        const at = text.length;
        text += `${i + 1} 0 obj\n${body}\nendobj\n`;
        return at;
      });
      const xref = text.length;
      text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
      text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      const pdf = Buffer.from(text, 'latin1');

      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, guestCtxOptions: { acceptDownloads: true } });
      const send = async (summaryEnd) => {
        await sender.setInputFiles('#file-input', [{ name: 'report.pdf', mimeType: 'application/pdf', buffer: pdf }]);
        await sender.waitForFunction((end) => document.getElementById('send-selection-summary').textContent.endsWith(end), summaryEnd, { timeout: 10_000 });
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        const download = receiver.waitForEvent('download', { timeout: 30_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        return fs.readFileSync(await (await download).path());
      };
      try {
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): the author and the date are gone on arrival ---`);
        const cleaned = await send(' will be removed from 1 PDF.');
        const seen = cleaned.toString('latin1');
        if (seen.includes('Alice') || seen.includes('D:2024') || !seen.startsWith('%PDF-') || !seen.includes('/Type /Page')) {
          throw new Error(`The received PDF: ${seen.length} bytes, ${seen.includes('Alice') ? 'author still there' : 'author gone'}`);
        }

        console.log(`--- E2E (${label}): unticked, the PDF goes as it is ---`);
        await sender.evaluate(() => document.getElementById('strip-details').click());
        const kept = await send(' 1 PDF will be sent with its other hidden details.');
        if (!kept.equals(pdf)) throw new Error('With the box unticked the PDF was changed');
        const removed = await sender.evaluate(() => window.__epheraE2E.detailsRemoved || 0);
        if (removed !== 1) throw new Error(`Details removed: ${removed}`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: a PDF's author and dates are removed before sending unless kept ---`);
    }

    async function runAlertsScenario() {
      const label = 'alerts';
      // Stage 35: while nobody looks at the receiving device, what arrives is counted in its
      // tab's title and shown in a pop-up that names nothing; coming back clears both.
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, guestCtxOptions: { permissions: ['notifications'] } });
      const look = (away) => receiver.evaluate((hidden) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
        document.hasFocus = () => !hidden;
        document.dispatchEvent(new Event('visibilitychange'));
      }, away);
      let from = 0;
      const told = (n) => receiver.waitForFunction(({ n, from }) => (window.__epheraE2E.alerts || []).slice(from).filter((a) => a.counted).length === n, { n, from }, { timeout: 15_000 });
      try {
        const offered = await receiver.evaluate(() => !document.getElementById('alert-popups-row').hidden && document.getElementById('alert-popups').checked);
        if (!offered) throw new Error('Pop-ups the browser already allows are not on');
        // The person's own click, which also makes the sound ready.
        await receiver.click('#ready-discard');
        // Looking at it: anything counted while the devices connected is cleared.
        await look(false);
        const title = await receiver.title();
        from = await receiver.evaluate(() => (window.__epheraE2E.alerts || []).length);
        await receiver.evaluate(() => {
          const Real = window.Notification;
          window.__popups = [];
          window.Notification = class extends Real {
            constructor(heading, options) {
              super(heading, options);
              window.__popups.push(`${heading}: ${options.body}`);
            }
          };
          Object.defineProperty(window.Notification, 'permission', { get: () => Real.permission });
        });
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): a message and a file while away are counted, with a chime and a pop-up each ---`);
        await look(true);
        await sender.fill('#message-input', 'meet at the north gate');
        await sender.waitForFunction(() => !document.getElementById('send-message').disabled, null, { timeout: 10_000 });
        await sender.click('#send-message');
        await told(1);
        await sendOneFile(sender, 'plans-north-gate.pdf', crypto.randomBytes(4096));
        await told(2);
        // A second chime within a moment of the first is left out, so only the first is checked.
        const away = await receiver.evaluate((i) => ({
          title: document.title,
          alerts: window.__epheraE2E.alerts.slice(i).filter((a) => a.counted).map((a, n) => `${a.kind}${a.chimed || n ? '' : ' silent'}${a.popup ? ' pop-up' : ''}`),
          popups: window.__popups,
        }), from);
        const want = { title: `(2) ${title}`, alerts: ['message pop-up', 'received pop-up'], popups: ['Ephera: A message arrived', 'Ephera: Files received'] };
        if (JSON.stringify(away) !== JSON.stringify(want)) throw new Error(`While away: ${JSON.stringify(away)}`);

        console.log(`--- E2E (${label}): coming back clears the count ---`);
        await look(false);
        if (await receiver.title() !== title) throw new Error(`Title after coming back: ${await receiver.title()}`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: arrivals are told while away, without names, and cleared on return ---`);
    }

    // Stage 33: the rows of offered batches on one device, as the person sees them.
    function offerRows(page, direction) {
      return page.evaluate((d) => Array.from(document.querySelectorAll(`#transfers .transfer-${d}`))
        .filter((r) => !r.hidden && r.querySelector('.offer'))
        .map((r) => {
          const outcome = r.querySelector('.transfer-outcome');
          return {
            title: r.querySelector('.transfer-title').textContent,
            status: r.querySelector('.transfer-status').textContent,
            outcome: outcome.hidden ? '' : outcome.textContent,
            names: Array.from(r.querySelectorAll('.offer-name')).map((n) => n.textContent),
            thumbs: Array.from(r.querySelectorAll('.offer-thumb')).map((i) => (i.complete ? i.naturalWidth : 'loading')),
            actions: Array.from(r.querySelectorAll('.transfer-action')).map((b) => b.textContent),
            cancel: !r.querySelector('.transfer-cancel').hidden,
          };
        }), direction);
    }

    async function waitOfferRows(page, direction, test, what, timeout = 10_000) {
      const deadline = Date.now() + timeout;
      let rows = await offerRows(page, direction);
      while (!test(rows) && Date.now() < deadline) {
        await page.waitForTimeout(100);
        rows = await offerRows(page, direction);
      }
      if (!test(rows)) throw new Error(`${what}: ${JSON.stringify(rows)}`);
      return rows;
    }

    function clickOfferAction(page, index, label) {
      return page.evaluate(({ i, l }) => {
        const rows = Array.from(document.querySelectorAll('#transfers .transfer-in')).filter((r) => !r.hidden && r.querySelector('.offer'));
        Array.from(rows[i].querySelectorAll('.transfer-action')).find((b) => b.textContent === l).click();
      }, { i: index, l: label });
    }

    async function selectAndSend(page, files) {
      await page.setInputFiles('#file-input', files);
      await page.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
      await page.evaluate(() => document.getElementById('send-file').click());
    }

    function offerCounts(page) {
      return page.evaluate(() => {
        const s = window.__epheraE2E;
        return {
          made: s.offersMade || 0,
          received: s.offersReceived || 0,
          shown: s.offersShown || 0,
          accepted: s.offersAccepted || 0,
          declined: s.offersDeclined || 0,
          withdrawn: s.offersWithdrawn || 0,
          refused: s.offersRefused || 0,
          notAccepted: s.notAcceptedCount || 0,
          outcome: s.lastOfferOutcome || '',
          delivered: s.deliveredCount || 0,
          sentBytes: s.sentTotalBytes || 0,
          recvBytes: s.recvTotalBytes || 0,
          error: s.error || '',
        };
      });
    }

    async function runOfferScenario() {
      const label = 'offers';
      // Stage 33: the receiving device sees each batch first (names, sizes and pictures of
      // the images) and accepts or declines it. It can choose where the files go right
      // there, answer with one press once it has chosen, or stop being asked. Nothing is
      // sent before the answer, a batch can be withdrawn, and only a few wait at once.
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, guestExtra: '&askEachBatch=1' });
      const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
      const NOTES = crypto.randomBytes(3000);
      const batch = [
        { name: 'dot.png', mimeType: 'image/png', buffer: DOT },
        { name: 'notes.bin', mimeType: 'application/octet-stream', buffer: NOTES },
        { name: 'dot-again.png', mimeType: 'image/png', buffer: DOT },
      ];
      const NAMES = ['dot.png', 'notes.bin', 'dot-again.png'];
      try {
        await installFakeFolderPicker(receiver);

        console.log(`--- E2E (${label}): Send is open before the other device has chosen anything ---`);
        const start = await sender.evaluate(() => ({ peerReady: window.__epheraE2E.peerReady }));
        if (start.peerReady !== false) throw new Error(`The receiver should not have chosen yet: ${JSON.stringify(start)}`);
        await selectAndSend(sender, batch);

        console.log(`--- E2E (${label}): the batch is shown with its names and pictures, and nothing is sent ---`);
        let rows = await waitOfferRows(receiver, 'in', (r) => r.length === 1 && r[0].thumbs.every((t) => t === 112) && r[0].thumbs.length === 2, 'Offer on the receiver');
        const card = rows[0];
        if (card.title !== '3 files' || card.names.join() !== NAMES.join() || card.status !== 'Waiting for your answer'
          || card.actions.join() !== 'Save to a folder,Download,Decline') {
          throw new Error(`Offer on the receiver: ${JSON.stringify(card)}`);
        }
        const guide = await receiver.evaluate(() => document.getElementById('guide-title').textContent);
        if (guide !== 'Files are waiting for your answer') throw new Error(`Receiver guide: ${guide}`);
        rows = await waitOfferRows(sender, 'out', (r) => r.length === 1 && r[0].thumbs.length === 2, 'Waiting row on the sender');
        if (rows[0].status !== 'Waiting for the other device to accept' || !rows[0].cancel) throw new Error(`Waiting row: ${JSON.stringify(rows[0])}`);
        let counts = [await offerCounts(sender), await offerCounts(receiver)];
        if (counts[0].sentBytes !== 0 || counts[1].recvBytes !== 0) throw new Error(`Bytes moved before an answer: ${JSON.stringify(counts)}`);

        console.log(`--- E2E (${label}): Decline, and nothing is sent ---`);
        await clickOfferAction(receiver, 0, 'Decline');
        rows = await waitOfferRows(sender, 'out', (r) => r.length === 1 && r[0].status === 'Declined', 'Declined on the sender');
        if (rows[0].outcome !== 'The other device declined these files. Nothing was sent.' || rows[0].cancel) throw new Error(`Declined row: ${JSON.stringify(rows[0])}`);
        rows = await offerRows(receiver, 'in');
        if (rows[0].status !== 'Declined' || rows[0].actions.length !== 0) throw new Error(`Declined card: ${JSON.stringify(rows[0])}`);
        counts = [await offerCounts(sender), await offerCounts(receiver)];
        if (counts[0].sentBytes !== 0 || counts[1].recvBytes !== 0 || counts[0].outcome !== 'declined') throw new Error(`After declining: ${JSON.stringify(counts)}`);

        console.log(`--- E2E (${label}): the receiver chooses a folder in the offer, and the batch is saved ---`);
        await selectAndSend(sender, batch);
        await waitOfferRows(receiver, 'in', (r) => r.length === 2 && r[1].actions.length === 3, 'Second offer');
        await clickOfferAction(receiver, 1, 'Save to a folder');
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 3, null, { timeout: 20_000 });
        const saved = await receiver.evaluate(() => window.__epheraFakeFs.list());
        if (saved.join() !== [...NAMES].sort().join()) throw new Error(`Saved: ${JSON.stringify(saved)}`);
        if (await receiver.evaluate(() => window.__epheraFakeFs.sha256('notes.bin')) !== crypto.createHash('sha256').update(NOTES).digest('hex')) {
          throw new Error('notes.bin arrived changed');
        }
        rows = await offerRows(receiver, 'in');
        if (rows.length !== 1) throw new Error(`An accepted offer leaves its place to the files: ${JSON.stringify(rows)}`);
        if ((await offerRows(sender, 'out')).length !== 1) throw new Error('The accepted batch kept its waiting row on the sender');

        console.log(`--- E2E (${label}): once a folder is chosen, Accept is one press ---`);
        await selectAndSend(sender, [{ name: 'again.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(1000) }]);
        rows = await waitOfferRows(receiver, 'in', (r) => r.length === 2, 'Third offer');
        if (rows[1].title !== 'again.bin' || rows[1].actions.join() !== 'Accept,Decline' || rows[1].outcome !== 'Accepting saves them into “ephera-e2e”.') {
          throw new Error(`Third offer: ${JSON.stringify(rows[1])}`);
        }
        await clickOfferAction(receiver, 1, 'Accept');
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 4, null, { timeout: 20_000 });

        console.log(`--- E2E (${label}): the sender withdraws a batch before the answer ---`);
        await selectAndSend(sender, [{ name: 'withdraw-me.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(1000) }]);
        await waitOfferRows(receiver, 'in', (r) => r.length === 2 && r[1].actions.length === 2, 'Offer to withdraw');
        await waitOfferRows(sender, 'out', (r) => r.length === 2 && r[1].cancel, 'Offer that can be withdrawn');
        await sender.evaluate(() => {
          const rows = Array.from(document.querySelectorAll('#transfers .transfer-out')).filter((r) => !r.hidden && r.querySelector('.offer'));
          rows[rows.length - 1].querySelector('.transfer-cancel').click();
        });
        rows = await waitOfferRows(receiver, 'in', (r) => r.length === 2 && r[1].status === 'Withdrawn', 'Withdrawn on the receiver');
        if (rows[1].actions.length !== 0 || rows[1].outcome !== 'The other device cancelled before anything was sent.') throw new Error(`Withdrawn card: ${JSON.stringify(rows[1])}`);
        rows = await offerRows(sender, 'out');
        if (rows[1].status !== 'Cancelled') throw new Error(`Withdrawn on the sender: ${JSON.stringify(rows[1])}`);

        console.log(`--- E2E (${label}): four batches wait at most; a fifth is refused ---`);
        for (let i = 0; i < 5; i++) {
          await selectAndSend(sender, [{ name: `wait-${i}.bin`, mimeType: 'application/octet-stream', buffer: crypto.randomBytes(100) }]);
          await sender.waitForFunction((n) => (window.__epheraE2E.offersMade || 0) === n, 5 + i, { timeout: 10_000 });
        }
        rows = await waitOfferRows(sender, 'out', (r) => r.length === 7 && r[6].status === 'Not sent', 'The fifth waiting batch');
        if (!rows[6].outcome.startsWith('The other device already has several batches waiting')) throw new Error(`Fifth batch: ${JSON.stringify(rows[6])}`);
        rows = await waitOfferRows(receiver, 'in', (r) => r.length === 6, 'Four waiting batches');
        const waiting = rows.filter((r) => r.status === 'Waiting for your answer').map((r) => r.title);
        if (waiting.join() !== 'wait-0.bin,wait-1.bin,wait-2.bin,wait-3.bin') throw new Error(`Waiting: ${JSON.stringify(waiting)}`);
        for (let i = 2; i < 6; i++) await clickOfferAction(receiver, i, 'Decline');
        await waitOfferRows(sender, 'out', (r) => r.filter((x) => x.status === 'Declined').length === 5, 'Four more declined');

        console.log(`--- E2E (${label}): with asking turned off, a batch is taken at once ---`);
        await receiver.evaluate(() => {
          const box = document.getElementById('ask-each-batch');
          box.checked = false;
          box.dispatchEvent(new Event('change'));
        });
        const shownBefore = (await offerCounts(receiver)).shown;
        await selectAndSend(sender, [{ name: 'auto.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(1000) }]);
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredSavedCount || 0) === 5, null, { timeout: 20_000 });
        counts = [await offerCounts(sender), await offerCounts(receiver)];
        if (counts[1].shown !== shownBefore || counts[1].received !== 9 || counts[1].error || counts[0].error) {
          throw new Error(`Taken without asking: ${JSON.stringify(counts)}`);
        }
        if ((await offerRows(sender, 'out')).length !== 7) throw new Error('A batch taken at once still showed a waiting row');
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: each batch is shown first, then accepted, declined or withdrawn ---`);
    }

    async function runForgedOfferScenario() {
      const label = 'forged-offer';
      // Stage 33: a device that asks first takes only what it accepted. A file sent without
      // an offer, under one never made, or swapped for another after the answer is refused,
      // and so is every file from an older Ephera, which cannot offer, until the receiver
      // stops asking.
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, guestExtra: '&askEachBatch=1&autoReady=1' });
      const refusedRow = (page, direction, name) => page.evaluate(({ d, n }) => {
        const row = Array.from(document.querySelectorAll(`#transfers .transfer-${d}`))
          .find((r) => !r.querySelector('.offer') && r.querySelector('.transfer-title').textContent === n);
        return row ? { status: row.querySelector('.transfer-status').textContent, outcome: row.querySelector('.transfer-outcome').textContent } : null;
      }, { d: direction, n: name });
      const expectRefused = async (name, notAccepted) => {
        // Refusals of one batch can land in the same frame, so wait for at least this many.
        await receiver.waitForFunction((n) => (window.__epheraE2E.notAcceptedCount || 0) >= n, notAccepted, { timeout: 15_000 });
        const deadline = Date.now() + 15_000;
        let outRow = await refusedRow(sender, 'out', name);
        while ((!outRow || outRow.status !== 'Refused · not accepted') && Date.now() < deadline) {
          await sender.waitForTimeout(100);
          outRow = await refusedRow(sender, 'out', name);
        }
        const inRow = await refusedRow(receiver, 'in', name);
        if (!inRow || inRow.status !== 'Refused · not accepted' || inRow.outcome !== 'Not part of a batch you accepted, so it was not taken. Nothing was kept.') {
          throw new Error(`${name} on the receiver: ${JSON.stringify(inRow)}`);
        }
        if (!outRow || outRow.status !== 'Refused · not accepted') throw new Error(`${name} on the sender: ${JSON.stringify(outRow)}`);
      };
      try {
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): a file sent without an offer ---`);
        await sender.evaluate(() => { window.__e2eSkipOffer = true; });
        await selectAndSend(sender, [{ name: 'unasked.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(5000) }]);
        await expectRefused('unasked.bin', 1);

        console.log(`--- E2E (${label}): a file under an offer that was never made ---`);
        await sender.evaluate(() => { window.__e2eSkipOffer = 'f'.repeat(32); });
        await selectAndSend(sender, [{ name: 'made-up.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(5000) }]);
        await expectRefused('made-up.bin', 2);

        console.log(`--- E2E (${label}): other files than the ones accepted ---`);
        await sender.evaluate(() => {
          window.__e2eSkipOffer = undefined;
          window.__e2eOfferSwap = [
            new File([new Uint8Array(100)], 'evil.exe'),
            new File([new Uint8Array(101)], 'innocent.txt'),
          ];
        });
        await selectAndSend(sender, [{ name: 'innocent.txt', mimeType: 'text/plain', buffer: Buffer.alloc(100, 0x61) }]);
        await waitOfferRows(receiver, 'in', (r) => r.length === 1 && r[0].actions.join() === 'Accept,Decline', 'Offer of innocent.txt');
        await clickOfferAction(receiver, 0, 'Accept');
        await expectRefused('evil.exe', 3);
        await expectRefused('innocent.txt', 4);
        const counts = [await offerCounts(sender), await offerCounts(receiver)];
        const refused = await receiver.evaluate(() => window.__epheraE2E.notAcceptedCount || 0);
        if (refused !== 4 || counts[0].delivered !== 0 || counts[1].error) {
          throw new Error(`After the refusals: ${refused} refused, ${JSON.stringify(counts)}`);
        }
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }

      console.log(`--- E2E (${label}): an older Ephera, which cannot offer ---`);
      const OLD = 'capabilities-v1,ready-v1,meaning-v1,receipt-v1,receipt-v2,secure-passphrase-v1,flow-v1,link-binding-v1,resume-v1,text-v1';
      const old = await connectPair({ label: `${label}-old`, hostExtra: `&protoFeatures=${OLD}`, guestExtra: '&askEachBatch=1&autoReady=1' });
      try {
        await old.host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        // It neither says it can offer nor does.
        await old.host.evaluate(() => { window.__e2eSkipOffer = true; });
        await selectAndSend(old.host, [{ name: 'from-old.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(5000) }]);
        await old.guest.waitForFunction(() => (window.__epheraE2E.notAcceptedCount || 0) === 1, null, { timeout: 15_000 });
        const notice = await old.guest.evaluate(() => window.__epheraE2E.notice);
        if (notice !== 'The other device runs an older Ephera') throw new Error(`Notice: ${notice}`);
        if ((await offerCounts(old.host)).made !== 0) throw new Error('The older Ephera made an offer');

        await old.guest.evaluate(() => {
          const box = document.getElementById('ask-each-batch');
          box.checked = false;
          box.dispatchEvent(new Event('change'));
        });
        await selectAndSend(old.host, [{ name: 'from-old-again.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(5000) }]);
        await old.host.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 1, null, { timeout: 15_000 });
      } finally {
        try { await old.hostCtx.close(); } catch {}
        try { await old.guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: only what was accepted is taken ---`);
    }

    async function runVanishedPeerScenario() {
      const label = 'vanished';
      // Stage 33: a device that vanishes without closing anything is noticed in seconds.
      // Here its page crashes: its connections die with it and not a byte more comes, the
      // way a shut lid or a lost network looks from the other side.
      const { host, guest, hostCtx, guestCtx } = await connectPair({ label, guestExtra: '&autoReady=1&recvDelayMs=20' });
      try {
        await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await Promise.all([host, guest].map((p) => p.waitForFunction(() => window.__epheraE2E.liveness === true, null, { timeout: 10_000 })));

        console.log(`--- E2E (${label}): a link with nothing to send stays ---`);
        await host.waitForTimeout(5_000);
        for (const p of [host, guest]) {
          const s = await p.evaluate(() => ({ silent: window.__epheraE2E.silentDrops || 0, open: window.__epheraE2E.transportOpen }));
          if (s.silent !== 0 || s.open !== true) throw new Error(`An idle link did not stay: ${JSON.stringify(s)}`);
        }

        console.log(`--- E2E (${label}): the other device vanishes in the middle of a file ---`);
        await selectAndSend(host, [{ name: 'cut-off.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(24 * MIB) }]);
        await guest.waitForFunction(() => (window.__epheraE2E.recvBytes || 0) > 2 * 1024 * 1024, null, { timeout: 20_000 });
        if ((await host.evaluate(() => window.__epheraE2E.silentDrops || 0)) !== 0) throw new Error('A link carrying a file went quiet');
        const cdp = await guestCtx.newCDPSession(guest);
        const crashedAt = Date.now();
        cdp.send('Page.crash').catch(() => {});
        await host.waitForFunction(() => (window.__epheraE2E.silentDrops || 0) === 1, null, { timeout: 15_000 });
        const took = Date.now() - crashedAt;
        const after = await host.evaluate(() => ({
          recovering: window.__epheraE2E.linkRecoveryActive === true,
          notice: window.__epheraE2E.notice,
        }));
        if (!after.recovering || after.notice !== 'Connection lost. Reconnecting…') throw new Error(`After the other device vanished: ${JSON.stringify(after)}`);
        // Quiet for 3 s, seen at the next beat: well inside the 10 to 30 s the browser takes.
        if (took > 6_000) throw new Error(`The vanished device was noticed after ${took} ms`);
        console.log(`--- E2E (${label}) PASS: noticed ${took} ms after the other device vanished ---`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
    }

    async function runRefusedDescriptionScenario() {
      const label = 'refused-description';
      // Stage 33: Chrome 159 on a CI runner once refused a description it had just made.
      // Here each page's first one is refused the same way, and the two connect anyway, each
      // on a new peer connection.
      const initScript = () => {
        const apply = RTCPeerConnection.prototype.setLocalDescription;
        let refused = false;
        RTCPeerConnection.prototype.setLocalDescription = function setLocalDescription(...args) {
          if (refused) return apply.apply(this, args);
          refused = true;
          return Promise.reject(new DOMException('Failed to set local sdp: Fingerprint provided but no identity available.', 'OperationError'));
        };
      };
      const { host, guest, hostCtx, guestCtx } = await connectPair({ label, guestExtra: '&autoReady=1', initScript });
      try {
        await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 20_000 });
        for (const page of [host, guest]) {
          const retries = await page.evaluate(() => window.__epheraE2E.descriptionRetries || 0);
          if (retries !== 1) throw new Error(`Descriptions made again: ${retries}`);
        }
        await selectAndSend(host, [{ name: 'after-retry.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(200 * 1024) }]);
        await host.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 1, null, { timeout: 20_000 });
        console.log(`--- E2E (${label}) PASS: a refused description was made again on both devices, and they connected ---`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
    }

    // Stage 33: join codes. The host page makes its room and shows a code; a guest page
    // opened with no invite at all types it.
    // Every message a page sends the signaling server, in window.__wsSent.
    function recordSocketSends() {
      const send = WebSocket.prototype.send;
      window.__wsSent = [];
      WebSocket.prototype.send = function recordedSend(data) {
        window.__wsSent.push(String(data));
        return send.call(this, data);
      };
    }

    async function openCodeHost(label, initScript = null) {
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const secretHash = `#roomJoinKey=${encodeURIComponent(generateRoomJoinKey(label))}&passphrase=e2e-passphrase`;
      const hostCtx = await newContext();
      if (initScript) await hostCtx.addInitScript(initScript);
      const host = await hostCtx.newPage();
      await host.goto(`${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
      await host.waitForFunction(() => /^[0-9]{9}$/.test(window.__epheraE2E.joinCode || ''), null, { timeout: 10_000 });
      const code = await host.evaluate(() => window.__epheraE2E.joinCode);
      return { host, hostCtx, code };
    }

    async function openCodeGuest(extra = '', initScript = null) {
      const guestCtx = await newContext();
      if (initScript) await guestCtx.addInitScript(initScript);
      const guest = await guestCtx.newPage();
      await guest.goto(`${appBaseUrl}/index.html?e2e=1${extra}`, { waitUntil: 'domcontentloaded' });
      return { guest, guestCtx };
    }

    async function typeJoinCode(page, text) {
      await page.fill('#join-code-input', text);
      await page.click('#join-with-code');
    }

    function waitNotice(page, title, timeout = 15_000) {
      return page.waitForFunction((t) => window.__epheraE2E.notice === t, title, { timeout });
    }

    async function runJoinCodeScenario() {
      const label = 'join-code';
      // The guest types the code shown on the host. Only the room number reaches the server;
      // the two devices check the rest between them, and the host's passphrase comes across.
      const { host, hostCtx, code } = await openCodeHost(label, recordSocketSends);
      const { guest, guestCtx } = await openCodeGuest('&autoReady=1', recordSocketSends);
      try {
        const shown = await host.textContent('#join-code-value');
        if (shown !== `${code.slice(0, 3)} ${code.slice(3, 6)} ${code.slice(6)}`) throw new Error(`Code shown as ${shown}`);

        console.log(`--- E2E (${label}): a mistyped code is caught before anything is sent ---`);
        await typeJoinCode(guest, `${code.slice(0, 4)}${(Number(code[4]) + 1) % 10}${code.slice(5)}`);
        await guest.waitForFunction(() => document.getElementById('join-code-state').textContent === 'One of the digits looks wrong. Check the code with the other device.', null, { timeout: 5_000 });
        if (await guest.evaluate(() => window.__wsSent.some((m) => /"join-(code|room)"/.test(m)))) throw new Error('A mistyped code reached the server');

        console.log(`--- E2E (${label}): the right code, typed with spaces as shown ---`);
        await typeJoinCode(guest, shown);
        await Promise.all([host, guest].map((p) => p.waitForFunction(() => window.__epheraE2E.joinCodeMatched === 1 && window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 })));
        if (await guest.inputValue('#passphrase') !== 'e2e-passphrase') throw new Error('The host passphrase did not come across');
        if (await host.evaluate(() => window.__epheraE2E.joinCode) !== '') throw new Error('The used code is still shown');

        const asked = await guest.evaluate(() => window.__wsSent.map((m) => JSON.parse(m)).filter((m) => m.type === 'join-code'));
        if (asked.length !== 1 || JSON.stringify(Object.keys(asked[0]).sort()) !== '["nameplate","sid","type"]'
          || asked[0].nameplate !== code.slice(0, 3) || !/^[0-9a-f]{32}$/.test(asked[0].sid)) throw new Error(`Join requests: ${JSON.stringify(asked)}`);
        // Connection descriptions are full of numbers of their own; nothing else may hold the digits.
        for (const [name, page] of [['host', host], ['guest', guest]]) {
          const leaked = await page.evaluate((secret) => window.__wsSent
            .map((m) => JSON.stringify(JSON.parse(m), (k, v) => (k === 'sdp' || k === 'candidate' ? '' : v)))
            .filter((m) => m.includes(secret)), code.slice(3));
          if (leaked.length > 0) throw new Error(`The ${name} sent the code's secret digits to the server: ${leaked[0]}`);
        }

        await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await selectAndSend(host, [{ name: 'by-code.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(300 * 1024) }]);
        await host.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 1, null, { timeout: 20_000 });
        console.log(`--- E2E (${label}) PASS: joined by code; its secret digits never reached the server ---`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
    }

    async function runJoinCodeMismatchScenario() {
      const label = 'join-code-mismatch';
      // A new code retires the old one. A code with the right room number and a wrong rest
      // fails on both devices, nothing is sent, and the code is used up.
      const { host, hostCtx, code: first } = await openCodeHost(label);
      const { guest, guestCtx } = await openCodeGuest('&autoReady=1');
      const { guest: late, guestCtx: lateCtx } = await openCodeGuest();
      try {
        await host.click('#new-join-code');
        await host.waitForFunction((old) => /^[0-9]{9}$/.test(window.__epheraE2E.joinCode || '') && window.__epheraE2E.joinCode !== old, first, { timeout: 10_000 });
        const code = await host.evaluate(() => window.__epheraE2E.joinCode);
        await typeJoinCode(late, first);
        await waitNotice(late, 'No room has that code');

        console.log(`--- E2E (${label}): the right room number with a wrong code ---`);
        const wrong = await guest.evaluate(async (right) => {
          const { makeJoinCode } = await import(new URL('join-code.js', location.href).href);
          let other = right;
          while (other === right) other = makeJoinCode(right.slice(0, 3));
          return other;
        }, code);
        await typeJoinCode(guest, wrong);
        await Promise.all([host, guest].map((p) => waitNotice(p, 'The join code did not match')));
        for (const page of [host, guest]) {
          const s = await page.evaluate(() => ({
            failed: window.__epheraE2E.joinCodeFailed,
            matched: window.__epheraE2E.joinCodeMatched || 0,
            signaling: window.__epheraE2E.signalingConnected,
            delivered: window.__epheraE2E.deliveredCount || 0,
          }));
          if (s.failed !== 1 || s.matched !== 0 || s.signaling !== false || s.delivered !== 0) throw new Error(`After a wrong code: ${JSON.stringify(s)}`);
        }
        if (await guest.inputValue('#passphrase') !== '') throw new Error('A wrong code got the passphrase');

        console.log(`--- E2E (${label}): the code is used up ---`);
        await late.evaluate(() => { window.__epheraE2E.notice = ''; });
        await typeJoinCode(late, code);
        await waitNotice(late, 'No room has that code');
        console.log(`--- E2E (${label}) PASS: a wrong code failed on both devices and used the code up ---`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
        try { await lateCtx.close(); } catch {}
      }
    }

    // Stage 34: several devices at once. The host adds one seat at a time, and a device takes
    // it with the invite or with a code. Files go to the ticked devices, each device answers
    // its own offer, a guest sends back, and a device leaving or being removed leaves the
    // others alone.
    function devicesOf(page) {
      return page.evaluate(() => window.__epheraE2E.devices || []);
    }

    async function waitDevices(page, verified, what, timeout = 25_000) {
      try {
        await page.waitForFunction((n) => (window.__epheraE2E.devices || []).length === n
          && window.__epheraE2E.devices.every((d) => d.verified), verified, { timeout });
      } catch {
        throw new Error(`${what}: ${JSON.stringify(await devicesOf(page))}`);
      }
    }

    async function addSeat(host, seats) {
      await host.click('#add-device');
      await host.waitForFunction((n) => window.__epheraE2E.roomSeats === n && !document.getElementById('invite-card').hidden
        && /^[0-9]{9}$/.test(window.__epheraE2E.joinCode || ''), seats, { timeout: 10_000 });
      return host.evaluate(() => window.__epheraE2E.joinCode);
    }

    async function runSeveralDevicesScenario() {
      const label = 'several-devices';
      const { host, guest: first, hostCtx, guestCtx, roomId, roomJoinKey } = await connectPair({ label, guestExtra: '&autoReady=1&askEachBatch=1' });
      const contexts = [hostCtx, guestCtx];
      const recvDone = (page) => page.evaluate(() => window.__epheraE2E.recvDoneCount || 0);
      const file = (name) => ({ name, mimeType: 'application/octet-stream', buffer: crypto.randomBytes(200 * 1024) });
      try {
        await host.evaluate(() => document.getElementById('ready-discard').click());
        // With one device the list only names it, and nothing else changes.
        await host.waitForFunction(() => document.querySelectorAll('#device-list .device').length === 1
          && !document.getElementById('add-device').hidden
          && !document.body.classList.contains('multi-device'), null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): a second device with the invite ---`);
        await addSeat(host, 3);
        const secondCtx = await newContext();
        contexts.push(secondCtx);
        const second = await secondCtx.newPage();
        await second.goto(`${appBaseUrl}/index.html?e2e=1&role=join&roomId=${encodeURIComponent(roomId)}&autoReady=1#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=e2e-passphrase`, { waitUntil: 'domcontentloaded' });
        await waitLinkVerified(second);
        await waitDevices(host, 2, 'Two devices');
        if (!(await host.evaluate(() => document.getElementById('invite-card').hidden))) throw new Error('The invite is still shown with no seat left');

        console.log(`--- E2E (${label}): a third with a code; a wrong code from a fourth leaves the others alone ---`);
        const code = await addSeat(host, 4);
        const { guest: third, guestCtx: thirdCtx } = await openCodeGuest('&autoReady=1');
        contexts.push(thirdCtx);
        await typeJoinCode(third, code);
        await waitLinkVerified(third);
        await waitDevices(host, 3, 'Three devices');

        const next = await addSeat(host, 5);
        const { guest: wrong, guestCtx: wrongCtx } = await openCodeGuest();
        contexts.push(wrongCtx);
        const wrongCode = await wrong.evaluate(async (right) => {
          const { makeJoinCode } = await import(new URL('join-code.js', location.href).href);
          let other = right;
          while (other === right) other = makeJoinCode(right.slice(0, 3));
          return other;
        }, next);
        await typeJoinCode(wrong, wrongCode);
        await waitNotice(wrong, 'The join code did not match');
        await host.waitForFunction(() => / typed a different join code$/.test(window.__epheraE2E.notice || '')
          && window.__epheraE2E.roomSeats === 4, null, { timeout: 15_000 });
        await waitDevices(host, 3, 'Three devices after a wrong code');
        const names = await host.evaluate(() => Array.from(document.querySelectorAll('#device-list .device-name')).map((n) => n.textContent));
        if (new Set(names).size !== 3) throw new Error(`Devices are not told apart: ${JSON.stringify(names)}`);
        // Each line shows its own security code, and the passphrase card shows none of them.
        const codes = await host.evaluate(() => ({
          rows: Array.from(document.querySelectorAll('#device-list .device-code')).map((c) => (c.hidden ? '' : c.lastChild.textContent)),
          own: window.__epheraE2E.devices.map((d) => d.securityCode),
          single: !document.getElementById('security-code').hidden,
        }));
        if (codes.single || codes.rows.some((c) => !c) || codes.rows.join() !== codes.own.join()) throw new Error(`Security codes: ${JSON.stringify(codes)}`);

        console.log(`--- E2E (${label}): to every device; the first declines ---`);
        await host.setInputFiles('#file-input', [file('to-all.bin')]);
        await host.waitForFunction(() => !document.getElementById('send-file').disabled
          && document.getElementById('send-file').textContent === 'Send 1 file to 3 devices', null, { timeout: 10_000 });
        await host.evaluate(() => document.getElementById('send-file').click());
        await waitOfferRows(first, 'in', (rows) => rows.length === 1, 'The first device was not asked');
        await clickOfferAction(first, 0, 'Decline');
        await host.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 2, null, { timeout: 20_000 });
        await waitOfferRows(host, 'out', (rows) => rows.some((r) => r.status === 'Declined'), 'No declined row on the host');
        const labelled = await host.evaluate(() => Array.from(document.querySelectorAll('#transfers .transfer-out .transfer-device'))
          .filter((el) => getComputedStyle(el).display !== 'none').map((el) => el.textContent));
        if (new Set(labelled).size !== 3) throw new Error(`Rows do not name their device: ${JSON.stringify(labelled)}`);
        if (await recvDone(first) !== 0 || await recvDone(second) !== 1 || await recvDone(third) !== 1) throw new Error('A batch reached the wrong devices');

        console.log(`--- E2E (${label}): only to the ticked devices ---`);
        await host.click('#device-list .device:nth-child(1) input');
        await selectAndSend(host, [file('to-two.bin')]);
        await host.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 4, null, { timeout: 20_000 });
        if ((await offerCounts(first)).received !== 1 || await recvDone(second) !== 2 || await recvDone(third) !== 2) throw new Error('An unticked device was sent to');
        const NOTE = 'To the ticked devices';
        await host.fill('#message-input', NOTE);
        await host.waitForFunction(() => !document.getElementById('send-message').disabled, null, { timeout: 10_000 });
        await host.click('#send-message');
        for (const g of [second, third]) {
          await g.waitForFunction((t) => (window.__epheraE2E.receivedMessages || []).includes(t), NOTE, { timeout: 15_000 });
        }
        await host.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 6, null, { timeout: 15_000 });
        if ((await first.evaluate(() => window.__epheraE2E.receivedMessages || [])).length) throw new Error('A message reached an unticked device');

        console.log(`--- E2E (${label}): a guest sends back ---`);
        await selectAndSend(second, [file('back.bin')]);
        await second.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 1, null, { timeout: 20_000 });
        if (await recvDone(host) !== 1) throw new Error('The host did not get the file sent back');

        console.log(`--- E2E (${label}): the host's link to the server drops; it keeps its room ---`);
        const hostPeer = await host.evaluate(() => window.__epheraE2E.peerId);
        await host.evaluate(() => window.__epheraE2E.closeSignaling());
        await host.waitForFunction((old) => {
          const s = window.__epheraE2E;
          return s.signalingConnected === true && s.peerId && s.peerId !== old && s.localRole === 'owner' && s.roomSeats === 4;
        }, hostPeer, { timeout: 20_000 });
        await waitDevices(host, 3, 'Three devices after the host came back');
        for (const g of [first, second, third]) {
          if ((await g.evaluate(() => window.__epheraE2E.localRole)) === 'owner') throw new Error('A guest took the room over');
        }

        console.log(`--- E2E (${label}): one leaves, one is removed ---`);
        await first.click('#disconnect');
        await host.waitForFunction(() => / left$/.test(window.__epheraE2E.notice || '') && window.__epheraE2E.roomSeats === 3, null, { timeout: 15_000 });
        await waitDevices(host, 2, 'Two devices after one left');
        await host.click('#device-list .device:nth-child(2) .device-remove');
        await waitNotice(third, 'The host removed this device');
        if (await third.evaluate(() => window.__epheraE2E.signalingConnected || !document.getElementById('disconnect').disabled)) throw new Error('The removed device stayed in its session');
        await host.waitForFunction(() => window.__epheraE2E.roomSeats === 2 && !document.body.classList.contains('multi-device'), null, { timeout: 10_000 });
        await waitDevices(host, 1, 'One device after a removal');
        await selectAndSend(host, [file('last.bin')]);
        await host.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 7, null, { timeout: 20_000 });
        if (await recvDone(second) !== 3) throw new Error('The device left in the room did not get the last file');
        console.log(`--- E2E (${label}) PASS: four devices, a wrong code, choosing devices, a decline, a message, a reply, the host back as owner, a leave and a removal ---`);
      } finally {
        for (const ctx of contexts) {
          try { await ctx.close(); } catch {}
        }
      }
    }

    async function runOfferReconnectScenario() {
      const label = 'offer-reconnect';
      // Stage 33: an offer outlives a dropped connection. Answered while the connection is
      // down, the answer goes once it is back; one the sender withdrew meanwhile is marked
      // withdrawn when it is not offered again.
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, guestExtra: '&askEachBatch=1' });
      try {
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): accepted while the connection is down ---`);
        await selectAndSend(sender, [{ name: 'later.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(64 * 1024) }]);
        await waitOfferRows(receiver, 'in', (r) => r.length === 1 && r[0].actions.join() === 'Accept,Decline', 'Offer of later.bin');
        await waitOfferRows(sender, 'out', (r) => r.length === 1, 'Waiting row for later.bin');
        await sender.evaluate(() => window.__epheraE2E.dropLink());
        await waitOfferRows(receiver, 'in', (r) => r[0].status === 'Waiting for your answer · connection lost', 'Offer while the connection is down');
        await waitOfferRows(sender, 'out', (r) => r[0].status === 'Paused · connection lost', 'Waiting row while the connection is down');
        await clickOfferAction(receiver, 0, 'Accept');
        await waitOfferRows(receiver, 'in', (r) => r[0].status === 'Accepted · waiting for the connection', 'Accepted while down');
        await sender.waitForFunction(() => (window.__epheraE2E.deliveredDownloadCount || 0) === 1, null, { timeout: 40_000 });
        if ((await offerRows(receiver, 'in')).length !== 0) throw new Error('The accepted offer kept its row');

        console.log(`--- E2E (${label}): withdrawn while the connection is down ---`);
        await selectAndSend(sender, [{ name: 'gone.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(1000) }]);
        await waitOfferRows(receiver, 'in', (r) => r.length === 1 && r[0].actions.length === 2, 'Offer of gone.bin');
        await waitOfferRows(sender, 'out', (r) => r.length === 1 && r[0].cancel, 'Waiting row for gone.bin');
        await sender.evaluate(() => window.__epheraE2E.dropLink());
        await waitOfferRows(sender, 'out', (r) => r[0].status === 'Paused · connection lost', 'gone.bin paused');
        await sender.evaluate(() => document.querySelector('#transfers .transfer-out .offer').parentElement.querySelector('.transfer-cancel').click());
        await waitOfferRows(sender, 'out', (r) => r[0].status === 'Cancelled', 'gone.bin cancelled');
        await receiver.waitForFunction(() => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true, null, { timeout: 40_000 });
        const rows = await waitOfferRows(receiver, 'in', (r) => r[0].status === 'Withdrawn', 'gone.bin withdrawn after the connection came back', 30_000);
        if (rows[0].outcome !== 'The other device did not offer these again after the connection came back.') throw new Error(`Withdrawn: ${JSON.stringify(rows[0])}`);
        const counts = [await offerCounts(sender), await offerCounts(receiver)];
        if (counts[0].delivered !== 1 || counts[1].error || counts[0].error) throw new Error(`At the end: ${JSON.stringify(counts)}`);
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: an offer outlives a dropped connection ---`);
    }

    async function runForgedMessageScenario() {
      const label = 'forged-message';
      // Stage 32: a message is held in memory until it is shown, so the receiver refuses
      // one that says it is over 64 KB before taking any of it in, and stops one that says
      // it is short but keeps coming. Without a passphrase the metadata can be read, so
      // the sending page rewrites a file's into a message's. Only with a device from before
      // Stage 37: between two current ones it is encrypted all the same.
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const secretHash = `#roomJoinKey=${encodeURIComponent(generateRoomJoinKey(label))}`;
      const senderCtx = await newContext();
      const receiverCtx = await newContext({ acceptDownloads: true });
      await senderCtx.addInitScript(CHANNEL_TAP_SCRIPT);
      const sender = await senderCtx.newPage();
      const receiver = await receiverCtx.newPage();
      let downloads = 0;
      receiver.on('download', () => { downloads += 1; });

      try {
        await sender.goto(`${appBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}&protoFeatures=${BEFORE_STAGE_37}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await sender.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('clear-passphrase').click());
        await receiver.goto(`${appBaseUrl}/index.html?e2e=1&role=join&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await Promise.all([
          sender.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
          receiver.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 }),
        ]);
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await sender.evaluate(() => {
          window.__e2eTamper = (frame) => {
            if (frame[0] !== 0x05 || (frame[1] & 0x80) !== 0 || frame[9] !== 0) return frame;
            const meta = JSON.parse(new TextDecoder().decode(frame.subarray(12)));
            if (!String(meta.name).startsWith('forged')) return frame;
            meta.kind = 'text';
            if (window.__e2eStatedSize) meta.size = window.__e2eStatedSize;
            delete meta.fid; delete meta.off; delete meta.total;
            const body = new TextEncoder().encode(JSON.stringify(meta));
            const out = new Uint8Array(12 + body.length);
            out.set(frame.subarray(0, 10));
            out[10] = body.length >> 8;
            out[11] = body.length & 0xff;
            out.set(body, 12);
            return out;
          };
        });
        const refused = async (name, statedSize) => {
          const before = await receiver.evaluate(() => window.__epheraE2E.recvAbortCount || 0);
          await sender.evaluate((size) => { window.__e2eStatedSize = size; }, statedSize);
          await sendOneFile(sender, name, crypto.randomBytes(100 * 1024));
          await receiver.waitForFunction((n) => (window.__epheraE2E.recvAbortCount || 0) > n, before, { timeout: 20_000 });
          return receiver.evaluate(() => ({ error: window.__epheraE2E.error, taken: window.__epheraE2E.recvBytes || 0 }));
        };

        console.log(`--- E2E (${label}): a message that says it is 100 KB is refused before any of it is taken in ---`);
        const long = await refused('forged-long', 0);
        if (long.error !== 'Message too long' || long.taken !== 0) throw new Error(`Long message: ${JSON.stringify(long)}`);
        await sender.waitForFunction(() => document.getElementById('transfers').textContent.includes('Stopped by the other device'), null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): a message that says it is 1 KB but keeps coming is stopped ---`);
        const endless = await refused('forged-short', 1024);
        if (endless.error !== 'Message too long') throw new Error(`Endless message: ${JSON.stringify(endless)}`);

        const shown = await receiver.evaluate(() => (window.__epheraE2E.receivedMessages || []).length);
        if (shown !== 0 || downloads !== 0) throw new Error(`A forged message got through (shown=${shown}, downloads=${downloads})`);
        if (!(await receiver.evaluate(() => window.__epheraE2E.transportOpen))) throw new Error('The refusals tore the connection down');

        console.log(`--- E2E (${label}): in a room, what only a connection without the server carries is ignored ---`);
        // Stage 36: an app frame (META, reserved domain, flag 0x08) stands in for the server's
        // messages only between two devices connected without it. Here it would undo the
        // capabilities the server carried.
        await sender.evaluate(() => {
          const body = new TextEncoder().encode(JSON.stringify({ type: 'capabilities', payload: null }));
          const frame = new Uint8Array(12 + body.length);
          frame[0] = 0x05;
          crypto.getRandomValues(frame.subarray(1, 9));
          frame[1] |= 0x80;
          frame[9] = 0x08;
          frame[10] = body.length >> 8;
          frame[11] = body.length & 0xff;
          frame.set(body, 12);
          window.__e2eRawSend(frame);
        });
        await receiver.waitForTimeout(1000);
        const afterApp = await receiver.evaluate(() => ({ compatible: window.__epheraE2E.capabilitiesCompatible, open: window.__epheraE2E.transportOpen }));
        if (afterApp.compatible !== true || afterApp.open !== true) throw new Error(`An app frame was taken in a room: ${JSON.stringify(afterApp)}`);
      } finally {
        try { await senderCtx.close(); } catch {}
        try { await receiverCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: a forged message over 64 KB is refused, and a room ignores app frames ---`);
    }

    async function runNearbyScenario() {
      const label = 'nearby';
      // Stage 32: two devices on one network see each other on the first screen. One asks,
      // the other declines or accepts; accepted, they are connected with nothing typed or
      // scanned, and both screens show the same security code. Hidden, a device is not seen.
      const ctxA = await newContext({});
      const ctxB = await newContext({});
      const a = await ctxA.newPage();
      const b = await ctxB.newPage();
      const state = (page) => page.evaluate(() => window.__epheraE2E.nearby || null);
      const sees = (page, name) => page.waitForFunction(
        (n) => { const s = window.__epheraE2E.nearby; return !!s && s.on && (n === null ? s.peers.length === 0 : s.peers.includes(n)); },
        name,
        { timeout: 15_000 },
      );
      const asked = (page) => page.waitForFunction(() => {
        const s = window.__epheraE2E.nearby;
        return !!s && s.asked !== '' && !document.getElementById('nearby-request').hidden;
      }, null, { timeout: 10_000 });
      try {
        for (const page of [a, b]) {
          await page.goto(`${appBaseUrl}/index.html?e2e=1&dashboard=1`, { waitUntil: 'domcontentloaded' });
          await page.waitForFunction(() => { const s = window.__epheraE2E.nearby; return !!s && s.on && s.self !== ''; }, null, { timeout: 15_000 });
        }
        const nameA = (await state(a)).self;
        const nameB = (await state(b)).self;
        await sees(a, nameB);
        await sees(b, nameA);

        console.log(`--- E2E (${label}): hidden, a device is not seen ---`);
        await b.uncheck('#nearby-visible');
        await sees(a, null);
        await b.check('#nearby-visible');
        // A new visit to the network: a new name.
        await b.waitForFunction(() => { const s = window.__epheraE2E.nearby; return !!s && s.on && s.self !== ''; }, null, { timeout: 15_000 });
        const nameB2 = (await state(b)).self;
        await sees(a, nameB2);

        console.log(`--- E2E (${label}): asked, the other says no ---`);
        // Stage 50: its page is further down, and a button there says who is asking, and goes up.
        await b.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
        await a.click('#nearby-list button[data-id]');
        await asked(b);
        await b.waitForSelector('#way-there[data-up]', { state: 'visible', timeout: 5_000 });
        if ((await b.textContent('#way-there')) !== 'A device wants to connect') throw new Error(`The button reads: ${await b.textContent('#way-there')}`);
        await b.click('#way-there');
        await b.waitForSelector('#way-there', { state: 'hidden', timeout: 5_000 });
        const request = await b.textContent('#nearby-request-text');
        if (!request.startsWith(`${nameA} (`)) throw new Error(`Request reads: ${request}`);
        await b.click('#nearby-decline');
        await a.waitForFunction((n) => window.__epheraE2E.nearby.note === `${n} said no.`, nameB2, { timeout: 10_000 });

        console.log(`--- E2E (${label}): asked again, the other says yes, and they are connected ---`);
        await a.click('#nearby-list button[data-id]');
        await asked(b);
        await b.click('#nearby-accept');
        for (const page of [a, b]) {
          await page.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 });
        }
        const codes = [];
        for (const page of [a, b]) {
          const handle = await page.waitForFunction(() => window.__epheraE2E.securityCode || false, null, { timeout: 10_000 });
          codes.push(await handle.jsonValue());
        }
        const passphrases = await Promise.all([a, b].map((page) => page.inputValue('#passphrase')));
        if (codes[0] !== codes[1] || passphrases.join('') !== '') {
          throw new Error(`Connected nearby: ${JSON.stringify({ codes, passphrases })}`);
        }
        // Out of sight while in a room.
        const during = await state(b);
        if (during.on) throw new Error('Still visible nearby while in a room');

        await a.fill('#message-input', 'Hello, nearby');
        await a.waitForFunction(() => !document.getElementById('send-message').disabled, null, { timeout: 10_000 });
        await a.click('#send-message');
        await b.waitForFunction(() => (window.__epheraE2E.receivedMessages || []).includes('Hello, nearby'), null, { timeout: 15_000 });
      } finally {
        try { await ctxA.close(); } catch {}
        try { await ctxB.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: nearby devices find each other and connect when one accepts ---`);
    }

    // Stage 38: an invite link's own secret, the security codes compared by camera, photos and
    // messages to see once, a page that clears itself, and files that are not what their
    // names say.
    const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

    // The first bytes of a Windows program: "MZ", and the PE header it points to.
    function windowsProgram(size = 4096) {
      const bytes = crypto.randomBytes(size);
      bytes.fill(0, 0, 0x84);
      bytes.write('MZ', 0, 'latin1');
      bytes.writeUInt32LE(0x80, 0x3c);
      bytes.write('PE\0\0', 0x80, 'latin1');
      return bytes;
    }

    function linkSecret() {
      return crypto.randomBytes(16).toString('base64url');
    }

    async function closePair(pair) {
      try { await pair.hostCtx.close(); } catch {}
      try { await pair.guestCtx.close(); } catch {}
    }

    async function runInviteLinkCheckScenario() {
      const label = 'invite-link';
      // The secret rides after the #, which no browser sends a server. Both devices prove
      // they hold it with CPace, bound to the connection, before anything else.
      const key = linkSecret();
      const pair = await connectPair({ label, guestExtra: '&autoReady=1', hostHash: `&linkKey=${key}`, guestHash: `&linkKey=${key}`, initScript: recordSocketSends });
      try {
        for (const [name, page] of [['host', pair.host], ['guest', pair.guest]]) {
          await page.waitForFunction(() => window.__epheraE2E.linkKeyMatched === 1, null, { timeout: 20_000 });
          const s = await page.evaluate(() => ({
            url: location.href.includes('linkKey'),
            checked: document.getElementById('security-checked').hidden ? '' : document.getElementById('security-checked').textContent,
          }));
          if (s.url || s.checked !== 'Nobody is in between: checked with the invite link.') throw new Error(`The ${name} after the link check: ${JSON.stringify(s)}`);
          const leaked = await page.evaluate((k) => window.__wsSent.filter((m) => m.includes(k)), key);
          if (leaked.length > 0) throw new Error(`The ${name} sent the link's secret to the server: ${leaked[0]}`);
        }
        const invite = new URL(await pair.host.inputValue('#join-link'));
        if (new URLSearchParams(invite.hash.slice(1)).get('linkKey') !== key || invite.search.includes('linkKey')) {
          throw new Error(`The host's invite does not carry its secret after the #: ${invite.href}`);
        }
        await pair.host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await selectAndSend(pair.host, [{ name: 'by-link.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(200 * 1024) }]);
        await pair.host.waitForFunction(() => (window.__epheraE2E.deliveredCount || 0) === 1, null, { timeout: 20_000 });
      } finally {
        await closePair(pair);
      }

      console.log(`--- E2E (${label}): a link whose secret was changed on the way ---`);
      const bad = await connectPair({ label: `${label}-changed`, hostHash: `&linkKey=${key}`, guestHash: `&linkKey=${linkSecret()}`, verify: false });
      try {
        await Promise.all([bad.host, bad.guest].map((p) => waitNotice(p, 'The invite link did not match', 25_000)));
        for (const page of [bad.host, bad.guest]) {
          const s = await page.evaluate(() => ({
            failed: window.__epheraE2E.linkKeyFailed || 0,
            matched: window.__epheraE2E.linkKeyMatched || 0,
            verified: window.__epheraE2E.passphraseVerified === true,
            delivered: window.__epheraE2E.deliveredCount || 0,
          }));
          if (s.failed !== 1 || s.matched !== 0 || s.verified || s.delivered !== 0) throw new Error(`After a changed link: ${JSON.stringify(s)}`);
        }
      } finally {
        await closePair(bad);
      }

      console.log(`--- E2E (${label}): a device that cannot check the link is refused ---`);
      const OLD = 'capabilities-v1,ready-v1,meaning-v1,receipt-v1,receipt-v2,secure-passphrase-v1,flow-v1,link-binding-v1,resume-v1,text-v1,offer-v1,alive-v1,code-v1,pq-v1,fingerprint-v1';
      const old = await connectPair({ label: `${label}-old`, hostExtra: `&protoFeatures=${OLD}`, guestHash: `&linkKey=${key}`, verify: false });
      try {
        await old.guest.waitForFunction(() => window.__epheraE2E.transportOpen === true, null, { timeout: 20_000 });
        await old.guest.fill('#message-input', 'Only after the link is checked');
        // The passphrase is checked on its own, and once confirmed it does not stand in for the link.
        await old.guest.waitForFunction(() => window.__epheraE2E.passphraseVerified === true, null, { timeout: 20_000 });
        await old.guest.waitForFunction(
          () => document.getElementById('message-hint').textContent === 'The other device cannot check this invite link: make a new invite there and open it again',
          null,
          { timeout: 10_000 }
        );
        if (!(await old.guest.isDisabled('#send-message'))) throw new Error('A device that cannot check the link was sent to');
      } finally {
        await closePair(old);
      }
      console.log(`--- E2E (${label}) PASS: checked by the link's own secret, which never reached the server; a changed link and an old device refused ---`);
    }

    async function runScanCheckScenario() {
      const label = 'scan-check';
      // One device shows its codes as a QR code, the other's camera reads it. The QR code
      // carries the whole 256-bit digest, not just the eight characters on screen.
      const pair = await connectPair({ label });
      const state = (page) => page.evaluate(() => ({
        text: window.__epheraE2E.checkState || '',
        by: window.__epheraE2E.checkedBy || [],
        mismatches: window.__epheraE2E.checkMismatches || 0,
        notice: window.__epheraE2E.notice || '',
        checked: document.getElementById('security-checked').hidden ? '' : document.getElementById('security-checked').textContent,
      }));
      const showOn = async (page) => {
        await page.evaluate(() => document.getElementById('check-show').click());
        const handle = await page.waitForFunction(() => window.__epheraE2E.checkQrPayload || false, null, { timeout: 10_000 });
        return handle.jsonValue();
      };
      try {
        for (const page of [pair.host, pair.guest]) {
          await page.waitForFunction(() => !!window.__epheraE2E.securityCode && !document.getElementById('security-scan').hidden, null, { timeout: 10_000 });
        }
        const fromHost = await showOn(pair.host);
        if (!/^ephera-check:[A-Za-z0-9_-]{43}$/.test(fromHost) || await pair.host.evaluate(() => document.getElementById('check-qr').hidden)) {
          throw new Error(`The check QR code: ${fromHost}`);
        }

        console.log(`--- E2E (${label}): a QR code that is not a check code, then a code that differs ---`);
        if (await pair.guest.evaluate(() => window.__epheraE2E.applyCheckRaw('https://example.com/'))) throw new Error('A web address was taken for a check code');
        let s = await state(pair.guest);
        if (!s.text.startsWith('That is not an Ephera security code') || s.mismatches !== 0) throw new Error(`Not a check code: ${JSON.stringify(s)}`);
        const differs = `${fromHost.slice(0, -1)}${fromHost.endsWith('A') ? 'B' : 'A'}`;
        await pair.guest.evaluate((raw) => window.__epheraE2E.applyCheckRaw(raw), differs);
        s = await state(pair.guest);
        if (s.mismatches !== 1 || s.notice !== 'The security codes are different' || s.by[0] !== '' || s.checked) throw new Error(`A different code: ${JSON.stringify(s)}`);

        console.log(`--- E2E (${label}): the same code, scanned each way ---`);
        await pair.guest.evaluate((raw) => window.__epheraE2E.applyCheckRaw(raw), fromHost);
        s = await state(pair.guest);
        if (s.text !== 'Same code on both devices: nobody is in between.' || s.by[0] !== 'scan' || s.checked !== 'Nobody is in between: the codes matched when scanned.') {
          throw new Error(`The same code: ${JSON.stringify(s)}`);
        }
        const fromGuest = await showOn(pair.guest);
        if (fromGuest !== fromHost) throw new Error(`The two devices show different digests: ${fromHost} and ${fromGuest}`);
        await pair.host.evaluate((raw) => window.__epheraE2E.applyCheckRaw(raw), fromGuest);
        s = await state(pair.host);
        if (s.by[0] !== 'scan' || s.checked !== 'Nobody is in between: the codes matched when scanned.') throw new Error(`The host after scanning: ${JSON.stringify(s)}`);
      } finally {
        await closePair(pair);
      }
      console.log(`--- E2E (${label}) PASS: a different code is caught, the same one is confirmed both ways ---`);
    }

    async function runSeenOnceScenario() {
      const label = 'seen-once';
      // A photo or a message to see once arrives whatever the other device chose for files,
      // is shown only when asked, once, and nothing of it stays: no download, no name, no text.
      const pair = await connectPair({ label, guestCtxOptions: { acceptDownloads: true } });
      const { host, guest } = pair;
      const NOTE = 'Burn after reading: 4417 0012 3456 7890';
      const once = (page) => page.evaluate(() => ({
        waiting: window.__epheraE2E.seenOnceWaiting || 0,
        opened: window.__epheraE2E.seenOnceOpened || 0,
        closed: window.__epheraE2E.seenOnceClosed || 0,
        downloads: (window.__epheraE2E.downloadsOffered || 0) + (window.__epheraE2E.downloadsHeld || 0),
        messages: window.__epheraE2E.receivedMessages || [],
        open: !document.getElementById('seen-once-view').hidden,
        rows: Array.from(document.querySelectorAll('#transfers .transfer-in')).filter((r) => !r.hidden).map((r) => ({
          title: r.querySelector('.transfer-title').textContent,
          outcome: r.querySelector('.transfer-outcome').textContent,
          actions: Array.from(r.querySelectorAll('.transfer-action')).map((b) => b.textContent),
        })),
        text: document.body.innerText,
      }));
      const press = (page, labelText) => page.evaluate((l) => {
        const button = Array.from(document.querySelectorAll('#transfers .transfer-action')).find((b) => b.textContent === l);
        button.click();
      }, labelText);
      try {
        console.log(`--- E2E (${label}): offered only for photos ---`);
        await host.setInputFiles('#file-input', [{ name: 'notes.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(2000) }]);
        await host.waitForFunction(() => document.getElementById('send-selection-summary').textContent.includes('notes.bin'), null, { timeout: 10_000 });
        if (!(await host.evaluate(() => document.getElementById('seen-once-row').hidden))) throw new Error('Show only was offered for a file that is not a photo');

        console.log(`--- E2E (${label}): a photo, before the other device has chosen anything ---`);
        await host.setInputFiles('#file-input', [{ name: 'beach.png', mimeType: 'image/png', buffer: PNG_1PX }]);
        await host.waitForFunction(() => !document.getElementById('seen-once-row').hidden, null, { timeout: 10_000 });
        await host.check('#seen-once');
        await host.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await host.click('#send-file');
        await guest.waitForFunction(() => window.__epheraE2E.seenOnceWaiting === 1, null, { timeout: 15_000 });
        await waitRowText(host, 'out', 'The other device has it to see once.', 15_000);
        let s = await once(guest);
        const row = s.rows.find((r) => r.title === 'A photo to see once');
        if (!row || row.actions.join() !== 'See' || s.downloads !== 0 || s.text.includes('beach')) throw new Error(`The photo waiting: ${JSON.stringify({ ...s, text: undefined })}`);

        await press(guest, 'See');
        await guest.waitForFunction(() => {
          const img = document.getElementById('seen-once-photo');
          return !document.getElementById('seen-once-view').hidden && img.complete && img.naturalWidth === 1;
        }, null, { timeout: 10_000 });
        // Drawn, and the bytes behind it already let go.
        const stillThere = await guest.evaluate(async () => {
          try {
            await fetch(document.getElementById('seen-once-photo').src);
            return true;
          } catch {
            return false;
          }
        });
        if (stillThere) throw new Error('The photo could still be fetched while shown');
        await guest.keyboard.press('Escape');
        await guest.waitForFunction(() => document.getElementById('seen-once-view').hidden, null, { timeout: 5_000 });
        s = await once(guest);
        const seen = s.rows.find((r) => r.title === 'A photo, seen once');
        if (!seen || seen.outcome !== 'Seen once. Nothing of it was kept.' || seen.actions.length !== 0 || s.opened !== 1 || s.closed !== 1 || s.downloads !== 0
          || await guest.evaluate(() => document.getElementById('seen-once-photo').hasAttribute('src'))) {
          throw new Error(`After seeing it: ${JSON.stringify({ ...s, text: undefined })}`);
        }

        console.log(`--- E2E (${label}): a message to read once ---`);
        await host.fill('#message-input', NOTE);
        await host.check('#message-once');
        await host.waitForFunction(() => !document.getElementById('send-message').disabled, null, { timeout: 10_000 });
        await host.click('#send-message');
        await guest.waitForFunction(() => window.__epheraE2E.seenOnceWaiting === 1, null, { timeout: 15_000 });
        await waitRowText(host, 'out', 'The other device has it to read once.', 15_000);
        s = await once(guest);
        if (s.text.includes(NOTE) || s.messages.includes(NOTE) || !s.rows.some((r) => r.title === 'A message to read once' && r.actions.join() === 'Read')) {
          throw new Error(`The message waiting: ${JSON.stringify({ ...s, text: s.text.includes(NOTE) })}`);
        }
        if ((await host.evaluate(() => document.body.innerText)).includes(NOTE)) throw new Error('The sender still shows the message sent to be read once');
        await press(guest, 'Read');
        await guest.waitForFunction((t) => !document.getElementById('seen-once-view').hidden && document.getElementById('seen-once-text').textContent === t, NOTE, { timeout: 5_000 });
        await guest.click('#seen-once-close');
        await guest.waitForFunction(() => document.getElementById('seen-once-view').hidden, null, { timeout: 5_000 });
        s = await once(guest);
        if (s.text.includes(NOTE) || s.closed !== 2 || !s.rows.some((r) => r.title === 'A message, read once')) throw new Error(`After reading it: ${JSON.stringify({ ...s, text: s.text.includes(NOTE) })}`);

        console.log(`--- E2E (${label}): something named a photo that is not one ---`);
        await host.setInputFiles('#file-input', [{ name: 'fake.png', mimeType: 'image/png', buffer: crypto.randomBytes(3000) }]);
        await host.waitForFunction(() => !document.getElementById('seen-once-row').hidden, null, { timeout: 10_000 });
        await host.check('#seen-once');
        await host.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await host.click('#send-file');
        await host.waitForFunction(() => document.getElementById('status').textContent.startsWith('fake.png cannot be shown once as it is'), null, { timeout: 5_000 });
        await guest.waitForTimeout(500);
        if ((await once(guest)).waiting !== 0) throw new Error('Something that is not a photo went to be seen once');
      } finally {
        await closePair(pair);
      }
      console.log(`--- E2E (${label}) PASS: a photo and a message seen once, nothing of either kept ---`);
    }

    // Stage 45: the features a device advertised before this stage.
    const BEFORE_STAGE_45 = `${BEFORE_STAGE_37},pq-v1,fingerprint-v1,link-key-v1,view-once-v1`;

    // A short WebM made in the page, as a phone's recording would be: a second of colour.
    async function makeWebm(page) {
      const bytes = await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 90;
        const ctx = canvas.getContext('2d');
        const recorder = new MediaRecorder(canvas.captureStream(15), { mimeType: 'video/webm' });
        const parts = [];
        recorder.ondataavailable = (event) => parts.push(event.data);
        let n = 0;
        const timer = setInterval(() => {
          ctx.fillStyle = `hsl(${(n += 24) % 360} 80% 50%)`;
          ctx.fillRect(0, 0, 160, 90);
        }, 50);
        recorder.start();
        await new Promise((resolve) => setTimeout(resolve, 1200));
        await new Promise((resolve) => { recorder.onstop = resolve; recorder.stop(); });
        clearInterval(timer);
        return Array.from(new Uint8Array(await new Blob(parts).arrayBuffer()));
      });
      return Buffer.from(bytes);
    }

    // Half a second of a tone, as 16-bit PCM in a WAV file.
    function makeWav() {
      const rate = 8000;
      const samples = rate / 2;
      const out = Buffer.alloc(44 + samples * 2);
      out.write('RIFF', 0);
      out.writeUInt32LE(36 + samples * 2, 4);
      out.write('WAVEfmt ', 8);
      out.writeUInt32LE(16, 16);
      out.writeUInt16LE(1, 20);
      out.writeUInt16LE(1, 22);
      out.writeUInt32LE(rate, 24);
      out.writeUInt32LE(rate * 2, 28);
      out.writeUInt16LE(2, 32);
      out.writeUInt16LE(16, 34);
      out.write('data', 36);
      out.writeUInt32LE(samples * 2, 40);
      for (let i = 0; i < samples; i++) out.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
      return out;
    }

    async function runSeenOnceMediaScenario() {
      const label = 'seen-once-media';
      // Stage 45: a video, a recording and a text file to see once. Each plays or shows from
      // the page's memory when asked, once, with nothing to download, and nothing stays.
      const pair = await connectPair({ label, guestCtxOptions: { acceptDownloads: true } });
      const { host, guest } = pair;
      const TEXT = 'Room 12. The code is 4417.\nनमस्ते, and nothing else.';
      const once = (page) => page.evaluate(() => ({
        waiting: window.__epheraE2E.seenOnceWaiting || 0,
        closed: window.__epheraE2E.seenOnceClosed || 0,
        downloads: (window.__epheraE2E.downloadsOffered || 0) + (window.__epheraE2E.downloadsHeld || 0),
        open: !document.getElementById('seen-once-view').hidden,
        media: window.__epheraE2E.seenOnceMedia || null,
        rows: Array.from(document.querySelectorAll('#transfers .transfer-in')).filter((r) => !r.hidden).map((r) => ({
          title: r.querySelector('.transfer-title').textContent,
          outcome: r.querySelector('.transfer-outcome').textContent,
          actions: Array.from(r.querySelectorAll('.transfer-action')).map((b) => b.textContent),
        })),
        text: document.body.innerText,
      }));
      const press = (page, labelText) => page.evaluate((l) => {
        Array.from(document.querySelectorAll('#transfers .transfer-action')).find((b) => b.textContent === l).click();
      }, labelText);
      const sendShown = async (files) => {
        await host.setInputFiles('#file-input', files);
        await host.waitForFunction(() => !document.getElementById('seen-once-row').hidden, null, { timeout: 10_000 });
        await host.check('#seen-once');
        await host.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await host.click('#send-file');
      };
      try {
        const webm = await makeWebm(host);
        if (webm.length < 500 || webm.readUInt32BE(0) !== 0x1a45dfa3) throw new Error(`The test video was not made: ${webm.length} bytes`);

        console.log(`--- E2E (${label}): a video, played once ---`);
        await sendShown([{ name: 'clip.webm', mimeType: 'video/webm', buffer: webm }]);
        await guest.waitForFunction(() => window.__epheraE2E.seenOnceWaiting === 1, null, { timeout: 15_000 });
        await waitRowText(host, 'out', 'The other device has it to see once. It keeps no copy, and the video is gone once seen.', 15_000);
        let s = await once(guest);
        if (!s.rows.some((r) => r.title === 'A video to see once' && r.actions.join() === 'Play') || s.downloads !== 0 || s.text.includes('clip')) {
          throw new Error(`The video waiting: ${JSON.stringify({ ...s, text: undefined })}`);
        }
        await press(guest, 'Play');
        await guest.waitForFunction(() => {
          const m = window.__epheraE2E.seenOnceMedia;
          return !document.getElementById('seen-once-view').hidden && !document.getElementById('seen-once-media').hidden && m && m.width === 160;
        }, null, { timeout: 10_000 });
        const url = await guest.evaluate(() => document.getElementById('seen-once-media').src);
        if (!url.startsWith('blob:')) throw new Error(`The video plays from ${url}`);
        await guest.keyboard.press('Escape');
        await guest.waitForFunction(() => document.getElementById('seen-once-view').hidden, null, { timeout: 5_000 });
        const gone = await guest.evaluate(async (u) => {
          try {
            await fetch(u);
            return false;
          } catch {
            return !document.getElementById('seen-once-media').hasAttribute('src');
          }
        }, url);
        s = await once(guest);
        if (!gone || !s.rows.some((r) => r.title === 'A video, seen once' && r.outcome === 'Watched once. Nothing of it was kept.' && r.actions.length === 0) || s.downloads !== 0) {
          throw new Error(`After the video: ${JSON.stringify({ gone, ...s, text: undefined })}`);
        }

        console.log(`--- E2E (${label}): a recording, heard once ---`);
        await sendShown([{ name: 'voice.wav', mimeType: 'audio/wav', buffer: makeWav() }]);
        await guest.waitForFunction(() => window.__epheraE2E.seenOnceWaiting === 1, null, { timeout: 15_000 });
        await waitRowText(host, 'out', 'The other device has it to hear once.', 15_000);
        s = await once(guest);
        if (!s.rows.some((r) => r.title === 'A recording to hear once' && r.actions.join() === 'Play')) throw new Error(`The recording waiting: ${JSON.stringify(s.rows)}`);
        await guest.evaluate(() => { window.__epheraE2E.seenOnceMedia = null; });
        await press(guest, 'Play');
        await guest.waitForFunction(() => {
          const m = window.__epheraE2E.seenOnceMedia;
          return m && m.width === 0 && m.duration > 0.4 && document.getElementById('seen-once-media').classList.contains('is-sound');
        }, null, { timeout: 10_000 });
        await guest.click('#seen-once-close');
        await guest.waitForFunction(() => document.getElementById('seen-once-view').hidden, null, { timeout: 5_000 });
        s = await once(guest);
        if (!s.rows.some((r) => r.title === 'A recording, heard once' && r.outcome === 'Heard once. Nothing of it was kept.')) throw new Error(`After the recording: ${JSON.stringify(s.rows)}`);

        console.log(`--- E2E (${label}): a text file, read once, and a photo with it ---`);
        await sendShown([
          { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from(TEXT) },
          { name: 'beach.png', mimeType: 'image/png', buffer: PNG_1PX },
        ]);
        await guest.waitForFunction(() => window.__epheraE2E.seenOnceWaiting === 2, null, { timeout: 15_000 });
        s = await once(guest);
        if (s.text.includes('4417') || !s.rows.some((r) => r.title === 'A text to read once' && r.actions.join() === 'Read')
          || !s.rows.some((r) => r.title === 'A photo to see once' && r.actions.join() === 'See')) {
          throw new Error(`The text and photo waiting: ${JSON.stringify({ ...s, text: s.text.includes('4417') })}`);
        }
        await press(guest, 'Read');
        await guest.waitForFunction((t) => !document.getElementById('seen-once-view').hidden && document.getElementById('seen-once-text').textContent === t, TEXT, { timeout: 5_000 });
        // With less motion asked for, it goes at once, with no dissolve.
        await guest.emulateMedia({ reducedMotion: 'reduce' });
        await guest.click('#seen-once-close');
        if (!(await guest.evaluate(() => document.getElementById('seen-once-view').hidden))) throw new Error('A text read once stayed on screen after Close, with less motion asked for');
        s = await once(guest);
        if (s.text.includes('4417') || !s.rows.some((r) => r.title === 'A text, read once' && r.outcome === 'Read once. Nothing of it was kept.') || s.waiting !== 1) {
          throw new Error(`After the text: ${JSON.stringify({ ...s, text: s.text.includes('4417') })}`);
        }

        console.log(`--- E2E (${label}): something named a video that is not one ---`);
        await sendShown([{ name: 'fake.mp4', mimeType: 'video/mp4', buffer: crypto.randomBytes(4000) }]);
        await host.waitForFunction(() => document.getElementById('status').textContent.startsWith('fake.mp4 cannot be shown once as it is'), null, { timeout: 5_000 });
        await guest.waitForTimeout(500);
        if ((await once(guest)).waiting !== 1) throw new Error('Something that is not a video went to be seen once');
      } finally {
        await closePair(pair);
      }

      console.log(`--- E2E (${label}): an older Ephera is sent photos to see once, nothing else ---`);
      const old = await connectPair({ label: `${label}-old`, guestExtra: `&protoFeatures=${BEFORE_STAGE_45}` });
      try {
        await old.host.setInputFiles('#file-input', [{ name: 'voice.wav', mimeType: 'audio/wav', buffer: makeWav() }]);
        await old.host.waitForFunction(() => !document.getElementById('seen-once-row').hidden, null, { timeout: 10_000 });
        await old.host.check('#seen-once');
        await old.host.waitForFunction(() => document.getElementById('send-gate-reason').textContent
          === 'The other device runs an older Ephera: reload it there to show videos, recordings or texts once', null, { timeout: 10_000 });
        if (!(await old.host.evaluate(() => document.getElementById('send-file').disabled))) throw new Error('Send was open for a recording to an older Ephera');
        await old.host.setInputFiles('#file-input', [{ name: 'beach.png', mimeType: 'image/png', buffer: PNG_1PX }]);
        await old.host.check('#seen-once');
        await old.host.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
      } finally {
        await closePair(old);
      }
      console.log(`--- E2E (${label}) PASS: a video, a recording and a text seen once, nothing of them kept ---`);
    }

    // Stage 48: a browser that cannot show its screen live, as a phone's cannot. Before any
    // device the Live card waits, greyed out, with what this browser will offer; once one is
    // connected it sends a recording of the screen to be seen once, and what is chosen under
    // Send stays chosen.
    const NO_SCREEN_SHARE = () => { delete MediaDevices.prototype.getDisplayMedia; };
    const RECORDING_HOW = 'This browser cannot show its screen live: record it with the device’s own screen recorder, then send the recording. They see it once and get no copy.';
    async function runScreenRecordingScenario() {
      const label = 'screen-recording';
      const ctx = await newContext({});
      await ctx.addInitScript(NO_SCREEN_SHARE);
      const lone = await ctx.newPage();
      try {
        await lone.goto(`${appBaseUrl}/index.html?e2e=1&dashboard=1`, { waitUntil: 'domcontentloaded' });
        await lone.waitForFunction(() => document.getElementById('live-soon-screen').hidden, null, { timeout: 15_000 });
        const soon = await lone.evaluate(() => {
          const card = document.getElementById('live-soon');
          return {
            shown: card.checkVisibility(),
            buttons: Array.from(card.querySelectorAll('button')).filter((b) => !b.hidden).map((b) => `${b.textContent}${b.disabled ? ' (off)' : ''}`),
            line: card.querySelector('.hint').textContent,
          };
        });
        const want = { shown: true, buttons: ['Send a message (off)', 'Talk live (off)', 'Send a screen recording (off)'], line: 'Opens once a device is connected.' };
        if (JSON.stringify(soon) !== JSON.stringify(want)) throw new Error(`${label}: before a room: ${JSON.stringify(soon)}`);
      } finally {
        await ctx.close();
      }

      const pair = await connectPair({ label, hostInit: NO_SCREEN_SHARE });
      const { host, guest } = pair;
      try {
        console.log(`--- E2E (${label}): the Live card, open ---`);
        await host.waitForFunction(() => {
          const b = document.getElementById('send-recording');
          return !b.hidden && !b.disabled;
        }, null, { timeout: 15_000 });
        const card = (page) => page.evaluate(() => ({
          soon: document.getElementById('live-soon').checkVisibility(),
          talk: !document.getElementById('talk-live').hidden,
          screen: !document.getElementById('show-screen').hidden,
          recording: !document.getElementById('send-recording').hidden,
          why: document.getElementById('live-why').hidden ? '' : document.getElementById('live-why').textContent,
          messages: !!document.getElementById('message-input').closest('#live-card'),
        }));
        let c = await card(host);
        if (c.soon || !c.talk || c.screen || !c.recording || c.why !== RECORDING_HOW || !c.messages) throw new Error(`${label}: this side's card: ${JSON.stringify(c)}`);
        c = await card(guest);
        if (c.soon || !c.screen || c.recording || c.why) throw new Error(`${label}: the other side's card: ${JSON.stringify(c)}`);

        console.log(`--- E2E (${label}): a recording of the screen, to see once ---`);
        await host.setInputFiles('#file-input', [{ name: 'chosen.txt', mimeType: 'text/plain', buffer: Buffer.from('still chosen') }]);
        await host.setInputFiles('#recording-input', [{ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a video') }]);
        await host.waitForFunction(() => document.getElementById('status').textContent === 'Choose a video: the recording of your screen', null, { timeout: 5_000 });
        const webm = await makeWebm(host);
        await host.setInputFiles('#recording-input', [{ name: 'screen.webm', mimeType: 'video/webm', buffer: webm }]);
        await guest.waitForFunction(() => window.__epheraE2E.seenOnceWaiting === 1, null, { timeout: 15_000 });
        await waitRowText(host, 'out', 'The other device has it to see once. It keeps no copy, and the video is gone once seen.', 15_000);
        const after = await host.evaluate(() => ({
          chosen: document.getElementById('send-selection-summary').textContent,
          box: document.getElementById('recording-input').value,
          button: document.getElementById('send-recording').disabled,
        }));
        const waiting = await guest.evaluate(() => ({
          rows: Array.from(document.querySelectorAll('#transfers .transfer-in')).filter((r) => !r.hidden).map((r) => ({
            title: r.querySelector('.transfer-title').textContent,
            actions: Array.from(r.querySelectorAll('.transfer-action')).map((b) => b.textContent),
          })),
          downloads: (window.__epheraE2E.downloadsOffered || 0) + (window.__epheraE2E.downloadsHeld || 0),
        }));
        if (!after.chosen.includes('chosen.txt') || after.box || after.button
          || !waiting.rows.some((r) => r.title === 'A video to see once' && r.actions.join() === 'Play') || waiting.downloads) {
          throw new Error(`${label}: after the recording: ${JSON.stringify({ after, waiting })}`);
        }

        // Stage 48's motion: the cards of a screen rise in one after another, the dot rings once
        // a device is connected, and what arrived has a tick; a device set to less motion gets
        // none of it.
        console.log(`--- E2E (${label}): the motion, and none of it when less is asked for ---`);
        const motion = (page) => page.evaluate(() => {
          const style = (el, pseudo) => (el ? getComputedStyle(el, pseudo) : null);
          const done = document.querySelector('#transfers .transfer[data-done] .transfer-status');
          return {
            cards: ['receive-card', 'send-card', 'live-card', 'transfers-card'].map((id) => {
              const s = style(document.getElementById(id));
              return `${s.animationName} ${s.animationDelay}`;
            }),
            dot: style(document.querySelector('.conn-dot')).animationName,
            tick: done ? style(done, '::before').animationName : 'no tick',
          };
        });
        let m = await motion(host);
        const moving = { cards: ['rise-in 0s', 'rise-in 0.045s', 'rise-in 0.09s', 'rise-in 0.135s'], dot: 'ring-out', tick: 'tick-draw' };
        if (JSON.stringify(m) !== JSON.stringify(moving)) throw new Error(`${label}: the motion: ${JSON.stringify(m)}`);
        await host.emulateMedia({ reducedMotion: 'reduce' });
        m = await motion(host);
        // Less motion turns every animation off, and its delay with it.
        const still = { cards: ['none 0s', 'none 0s', 'none 0s', 'none 0s'], dot: 'none', tick: 'none' };
        if (JSON.stringify(m) !== JSON.stringify(still)) throw new Error(`${label}: with less motion: ${JSON.stringify(m)}`);

        // Closed with its button, the recording dissolves first, then is gone as before.
        console.log(`--- E2E (${label}): a recording seen once dissolves as it is closed ---`);
        await guest.locator('#transfers .transfer-action', { hasText: /^Play$/ }).click();
        await guest.waitForFunction(() => !document.getElementById('seen-once-view').hidden, null, { timeout: 10_000 });
        await guest.click('#seen-once-close');
        const going = await guest.evaluate(() => {
          const view = document.getElementById('seen-once-view');
          return { shown: !view.hidden, dissolving: view.getAnimations().length > 0, closed: window.__epheraE2E.seenOnceClosed || 0 };
        });
        if (!going.shown || !going.dissolving || going.closed) throw new Error(`${label}: closing: ${JSON.stringify(going)}`);
        await guest.waitForFunction(() => document.getElementById('seen-once-view').hidden, null, { timeout: 5_000 });
        const gone = await guest.evaluate(() => ({
          src: document.getElementById('seen-once-media').getAttribute('src'),
          closed: window.__epheraE2E.seenOnceClosed || 0,
          left: document.getElementById('seen-once-view').getAnimations().length,
          button: document.getElementById('seen-once-close').disabled,
        }));
        if (gone.src || gone.closed !== 1 || gone.left || gone.button) throw new Error(`${label}: once closed: ${JSON.stringify(gone)}`);
      } finally {
        await closePair(pair);
      }
      console.log(`--- E2E (${label}) PASS: greyed out before a device, a screen recording seen once after, and the motion, none when less is asked ---`);
    }

    // A moving picture to show in place of a screen: the browser's own picker cannot be
    // answered in a test.
    const FAKE_SCREEN = () => {
      window.__e2eScreen = async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const ctx = canvas.getContext('2d');
        let n = 0;
        const draw = () => {
          ctx.fillStyle = `hsl(${(n += 9) % 360} 70% 45%)`;
          ctx.fillRect(0, 0, 640, 360);
          ctx.fillStyle = '#fff';
          ctx.font = '48px sans-serif';
          ctx.fillText(String(n), 40, 80);
        };
        draw();
        const stream = canvas.captureStream(15);
        const timer = setInterval(draw, 66);
        stream.getVideoTracks()[0].addEventListener('ended', () => clearInterval(timer));
        window.__e2eScreenTrack = stream.getVideoTracks()[0];
        // Stage 49: its sound, another tone in each ear.
        if (window.__e2eScreenSound) {
          const audio = new AudioContext();
          const both = audio.createChannelMerger(2);
          for (const [ear, hz] of [440, 880].entries()) {
            const tone = audio.createOscillator();
            tone.frequency.value = hz;
            tone.connect(audio.createGain()).connect(both, 0, ear);
            tone.start();
          }
          const out = audio.createMediaStreamDestination();
          both.connect(out);
          [window.__e2eScreenSoundTrack] = out.stream.getAudioTracks();
          stream.addTrack(window.__e2eScreenSoundTrack);
        }
        return stream;
      };
    };

    // Stage 46: a device slow to take in a request for a new description of its connection
    // (a Watch, or a call answered), so that the other can stop or hang up at that very moment.
    // `__e2eSlowing` counts the requests held up.
    const SLOW_REMOTE = () => {
      const proto = window.RTCPeerConnection && window.RTCPeerConnection.prototype;
      if (!proto) return;
      const original = proto.setRemoteDescription;
      proto.setRemoteDescription = async function slowed(...args) {
        window.__e2ePc = this;
        const ms = window.__e2eSlowRemoteMs || 0;
        if (ms && args[0] && args[0].type === 'offer') {
          window.__e2eSlowing = (window.__e2eSlowing || 0) + 1;
          await new Promise((resolve) => setTimeout(resolve, ms));
        }
        return original.apply(this, args);
      };
    };

    async function runScreenScenario() {
      const label = 'screen';
      // Stage 45: one device shows its screen; the other is asked first, and the picture
      // comes only once it presses Watch, over the connection the two already have. Stopping
      // on either side ends it on both, and nothing of it stays.
      const pair = await connectPair({ label, initScript: FAKE_SCREEN, hostInit: SLOW_REMOTE });
      const { host, guest } = pair;
      const rows = (page, d) => page.evaluate((dir) => Array.from(document.querySelectorAll(`#transfers .transfer-${dir}`)).filter((r) => !r.hidden).map((r) => ({
        title: r.querySelector('.transfer-title').textContent,
        status: r.querySelector('.transfer-status') ? r.querySelector('.transfer-status').textContent : '',
        outcome: r.querySelector('.transfer-outcome').textContent,
        actions: Array.from(r.querySelectorAll('.transfer-action')).map((b) => b.textContent),
      })), d);
      const lastRow = async (page, d) => (await rows(page, d)).filter((r) => /screen/i.test(r.title)).pop();
      const press = (page, text) => page.evaluate((t) => {
        Array.from(document.querySelectorAll('#transfers .transfer-action')).filter((b) => b.textContent === t).pop().click();
      }, text);
      const waitLast = async (page, d, check, what) => {
        const started = Date.now();
        for (;;) {
          const row = await lastRow(page, d);
          if (row && check(row)) return row;
          if (Date.now() - started > 15_000) throw new Error(`${what}: ${JSON.stringify(row)}`);
          await page.waitForTimeout(100);
        }
      };
      // The picture arrives, and keeps moving.
      const watchPicture = async (viewer) => {
        await viewer.waitForFunction(() => {
          const p = window.__epheraE2E.screenPicture;
          return p && p.width === 640 && p.height === 360 && !document.getElementById('screen-view').hidden;
        }, null, { timeout: 20_000 });
        const frames = () => viewer.evaluate(() => document.getElementById('screen-video').getVideoPlaybackQuality().totalVideoFrames);
        const first = await frames();
        await viewer.waitForTimeout(1200);
        const later = await frames();
        if (later - first < 5) throw new Error(`The picture does not move: ${first} then ${later} frames`);
      };
      const showing = (page) => page.evaluate(() => ({
        on: window.__epheraE2E.screenShowing === true,
        button: document.getElementById('show-screen').textContent,
        ended: !window.__e2eScreenTrack || window.__e2eScreenTrack.readyState === 'ended',
      }));
      const startShowing = async (sharer) => {
        await sharer.waitForFunction(() => {
          const b = document.getElementById('show-screen');
          return !b.hidden && !b.disabled && b.textContent === 'Show my screen';
        }, null, { timeout: 10_000 });
        await sharer.click('#show-screen');
      };
      try {
        console.log(`--- E2E (${label}): asked first, nothing sent before Watch ---`);
        const madeBefore = await host.evaluate(() => window.__epheraE2E.transportsMade || 0);
        await startShowing(host);
        await guest.waitForFunction(() => (window.__epheraE2E.screenInvited || 0) === 1, null, { timeout: 10_000 });
        let row = await lastRow(guest, 'in');
        if (row.title !== 'A screen to watch' || row.actions.join() !== 'Watch,No thanks' || !(await guest.evaluate(() => document.getElementById('screen-view').hidden))) {
          throw new Error(`The invitation: ${JSON.stringify(row)}`);
        }
        // Stage 50: it is further down than the page shows, and the button to it names it.
        await guest.waitForFunction(() => { const b = document.getElementById('way-there'); return !b.hidden && b.textContent === 'A screen to watch'; }, null, { timeout: 5_000 });
        // Offered one, a device does not ask the other to watch its own: a connection carries
        // one screen at a time.
        const offered = await guest.evaluate(() => ({ disabled: document.getElementById('show-screen').disabled, title: document.getElementById('show-screen').title }));
        if (!offered.disabled || offered.title !== 'The other device is showing you its screen') throw new Error(`The button of a device offered a screen: ${JSON.stringify(offered)}`);
        row = await lastRow(host, 'out');
        if (row.title !== 'Your screen' || row.outcome !== 'Nothing is sent until they press Watch.' || (await showing(host)).button !== 'Stop showing my screen') {
          throw new Error(`The asking side: ${JSON.stringify(row)}`);
        }
        await host.waitForTimeout(500);
        const sentBefore = await host.evaluate(() => window.__epheraE2E.screenBytesSent());
        if (sentBefore !== 0) throw new Error(`${sentBefore} bytes of picture went before Watch`);
        // Stage 48: what a request of its own that was taken back leaves on the showing side, a
        // line the other device knows nothing of. The picture must not go on that one.
        await host.evaluate(() => { window.__e2ePc.addTransceiver('video', { direction: 'recvonly' }); });

        console.log(`--- E2E (${label}): Watch, and the picture moves ---`);
        await press(guest, 'Watch');
        await watchPicture(guest);
        await waitLast(host, 'out', (r) => r.outcome === 'They see your screen now, live. Nothing of it is recorded.', 'The showing side while watched');
        if ((await host.evaluate(() => window.__epheraE2E.transportsMade || 0)) !== madeBefore) throw new Error('A new connection was made for the screen');
        if ((await host.evaluate(() => window.__epheraE2E.screenBytesSent())) < 1000) throw new Error('The picture did not go over the connection');

        console.log(`--- E2E (${label}): Stop watching, and the screen is no longer taken ---`);
        await guest.keyboard.press('Escape');
        await guest.waitForFunction(() => document.getElementById('screen-view').hidden && !document.getElementById('screen-video').srcObject, null, { timeout: 5_000 });
        await waitLast(guest, 'in', (r) => r.outcome === 'You stopped watching. Nothing of it was kept.' && r.actions.length === 0, 'The watching side after stopping');
        await waitLast(host, 'out', (r) => r.outcome === 'They stopped watching.', 'The showing side after they stopped');
        await host.waitForFunction(() => window.__epheraE2E.screenShowing === false, null, { timeout: 5_000 });
        let st = await showing(host);
        if (!st.ended || st.button !== 'Show my screen') throw new Error(`Still taking the screen: ${JSON.stringify(st)}`);

        console.log(`--- E2E (${label}): No thanks ---`);
        await startShowing(host);
        await guest.waitForFunction(() => (window.__epheraE2E.screenInvited || 0) === 2, null, { timeout: 10_000 });
        await press(guest, 'No thanks');
        await waitLast(host, 'out', (r) => r.outcome === 'They chose not to watch. Nothing was sent.', 'The showing side after No thanks');
        await host.waitForFunction(() => window.__epheraE2E.screenShowing === false, null, { timeout: 5_000 });

        console.log(`--- E2E (${label}): the showing side stops ---`);
        await startShowing(host);
        await guest.waitForFunction(() => (window.__epheraE2E.screenInvited || 0) === 3, null, { timeout: 10_000 });
        await guest.evaluate(() => { window.__epheraE2E.screenPicture = null; });
        await press(guest, 'Watch');
        await watchPicture(guest);
        await host.click('#show-screen');
        await guest.waitForFunction(() => document.getElementById('screen-view').hidden, null, { timeout: 5_000 });
        await waitLast(guest, 'in', (r) => r.outcome === 'The other device stopped showing its screen. Nothing of it was kept.', 'The watching side after the other stopped');
        st = await showing(host);
        if (st.on || !st.ended) throw new Error(`After stopping: ${JSON.stringify(st)}`);

        console.log(`--- E2E (${label}): the other way round, on the same connection ---`);
        await startShowing(guest);
        await host.waitForFunction(() => (window.__epheraE2E.screenInvited || 0) === 1, null, { timeout: 10_000 });
        await press(host, 'Watch');
        await watchPicture(host);
        await host.click('#screen-stop-watching');
        await host.waitForFunction(() => document.getElementById('screen-view').hidden, null, { timeout: 5_000 });
        await guest.waitForFunction(() => window.__epheraE2E.screenShowing === false, null, { timeout: 5_000 });

        // Stage 49: a screen with its sound, in both ears, which the watching side can turn off.
        console.log(`--- E2E (${label}): with its sound ---`);
        await host.evaluate(() => { window.__e2eScreenSound = true; });
        const silent = await guest.evaluate(() => window.__epheraE2E.screenInvited);
        await startShowing(host);
        await guest.waitForFunction((n) => window.__epheraE2E.screenInvited === n, silent + 1, { timeout: 10_000 });
        row = await lastRow(guest, 'in');
        if (row.outcome !== 'The other device wants to show you its screen, live, with its sound. Nothing is sent until you press Watch, and nothing of it is kept.') {
          throw new Error(`The invitation to a screen with sound: ${JSON.stringify(row)}`);
        }
        await press(guest, 'Watch');
        await watchPicture(guest);
        await waitLast(host, 'out', (r) => r.outcome === 'They see your screen now, live, and hear its sound. Nothing of it is recorded.', 'The showing side with sound');
        for (const channel of [0, 1]) await hears(`${label}: ear ${channel}`, guest, [[440, 880][channel]], { without: [[880, 440][channel]], channel });
        const soundButton = () => guest.evaluate(() => { const b = document.getElementById('screen-sound'); return b.hidden ? 'hidden' : b.textContent; });
        if (await soundButton() !== 'Sound off') throw new Error(`The button for the sound: ${await soundButton()}`);
        await guest.click('#screen-sound');
        await hears(`${label}: turned off`, guest, [], { without: [440] });
        if (await soundButton() !== 'Sound on') throw new Error(`The button once it is off: ${await soundButton()}`);
        await guest.click('#screen-sound');
        await hears(`${label}: turned on again`, guest, [440]);
        await guest.click('#screen-stop-watching');
        await host.waitForFunction(() => window.__epheraE2E.screenShowing === false && window.__e2eScreenSoundTrack.readyState === 'ended', null, { timeout: 5_000 });
        if (await guest.evaluate(() => !!document.getElementById('screen-audio').srcObject)) throw new Error('The sound of a screen is still there after it');
        await host.evaluate(() => { window.__e2eScreenSound = false; });

        // Stage 48: frames come and none is drawn, as a decoder that begins at a whole frame only
        // leaves a second picture on one connection. The watching side asks for a whole frame, and
        // again after a longer wait, the showing side's encoder starts anew each time, and once it
        // is drawn nobody asks.
        console.log(`--- E2E (${label}): a picture that comes and is not drawn is asked for whole ---`);
        const wholeFrames = () => host.evaluate(async () => {
          let n = 0;
          (await window.__e2ePc.getStats()).forEach((s) => { if (s.type === 'outbound-rtp' && s.kind === 'video') n += s.keyFramesEncoded || 0; });
          return n;
        });
        const wholeBefore = await wholeFrames();
        await host.evaluate(() => {
          const set = RTCRtpSender.prototype.setParameters;
          RTCRtpSender.prototype.setParameters = function counted(...args) {
            window.__e2eSets = (window.__e2eSets || 0) + 1;
            return set.apply(this, args);
          };
        });
        const invitedBefore = await guest.evaluate(() => {
          // The last word this side says about a screen, as it goes: flag 0x40 of a meta frame.
          const { send } = RTCDataChannel.prototype;
          RTCDataChannel.prototype.send = function kept(data) {
            const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
            if (bytes[9] === 0x40) window.__e2eLastWord = () => send.call(this, bytes.slice());
            return send.call(this, data);
          };
          window.__epheraE2E.redraws = 0;
          Object.defineProperty(document.getElementById('screen-video'), 'readyState', { configurable: true, get: () => 0 });
          return window.__epheraE2E.screenInvited;
        });
        await startShowing(host);
        await guest.waitForFunction((n) => window.__epheraE2E.screenInvited === n, invitedBefore + 1, { timeout: 10_000 });
        await press(guest, 'Watch');
        await guest.waitForFunction(() => window.__epheraE2E.redraws === 2, null, { timeout: 15_000 });
        await guest.evaluate(() => { delete document.getElementById('screen-video').readyState; });
        await watchPicture(guest);
        await guest.waitForTimeout(1300);
        const asked = await guest.evaluate(() => window.__epheraE2E.redraws);
        const whole = (await wholeFrames()) - wholeBefore;
        if (asked !== 2 || whole < 2) throw new Error(`Asked ${asked} times, and ${whole} whole frames were sent`);
        // Asked 300 times at once, by a device that means harm: the encoder starts anew a few
        // times, not 300, and the picture goes on.
        await host.evaluate(() => { window.__e2eSets = 0; });
        await guest.evaluate(() => { for (let i = 0; i < 300; i++) window.__e2eLastWord(); });
        await host.waitForFunction(() => window.__e2eSets >= 2, null, { timeout: 10_000 });
        await host.waitForTimeout(1000);
        const restarts = (await host.evaluate(() => window.__e2eSets)) / 2;
        if (restarts > 5) throw new Error(`Asked 300 times at once, the encoder started anew ${restarts} times`);
        await watchPicture(guest);
        await guest.click('#screen-stop-watching');
        await host.waitForFunction(() => window.__epheraE2E.screenShowing === false, null, { timeout: 5_000 });

        // Stage 46: stopped while the showing side was still taking in the request for the
        // picture. Both devices must still describe their connection alike, or the next
        // request would be refused: so the next screen shows, either way round.
        for (const quitter of ['watching', 'showing']) {
          console.log(`--- E2E (${label}): the ${quitter} side stops at the moment Watch is taken in, and the next one shows ---`);
          let invited = await guest.evaluate(() => window.__epheraE2E.screenInvited || 0);
          await host.evaluate(() => { window.__e2eSlowRemoteMs = 500; window.__e2eSlowing = 0; });
          await startShowing(host);
          await guest.waitForFunction((n) => (window.__epheraE2E.screenInvited || 0) === n, invited + 1, { timeout: 10_000 });
          await press(guest, 'Watch');
          await host.waitForFunction(() => window.__e2eSlowing === 1, null, { timeout: 10_000 });
          if (quitter === 'watching') await guest.click('#screen-stop-watching');
          else await host.click('#show-screen');
          await host.waitForFunction(() => window.__epheraE2E.screenShowing === false, null, { timeout: 10_000 });
          await guest.waitForFunction(() => document.getElementById('screen-view').hidden, null, { timeout: 10_000 });
          await host.evaluate(() => { window.__e2eSlowRemoteMs = 0; });
          invited = await guest.evaluate(() => window.__epheraE2E.screenInvited || 0);
          await guest.evaluate(() => { window.__epheraE2E.screenPicture = null; });
          await startShowing(host);
          await guest.waitForFunction((n) => (window.__epheraE2E.screenInvited || 0) === n, invited + 1, { timeout: 10_000 });
          await press(guest, 'Watch');
          await watchPicture(guest);
          await guest.click('#screen-stop-watching');
          await host.waitForFunction(() => window.__epheraE2E.screenShowing === false, null, { timeout: 5_000 });
          await host.evaluate(() => { window.__epheraE2E.screenPicture = null; });
          const hostInvited = await host.evaluate(() => window.__epheraE2E.screenInvited || 0);
          await startShowing(guest);
          await host.waitForFunction((n) => (window.__epheraE2E.screenInvited || 0) === n, hostInvited + 1, { timeout: 10_000 });
          await press(host, 'Watch');
          await watchPicture(host);
          await host.click('#screen-stop-watching');
          await guest.waitForFunction(() => window.__epheraE2E.screenShowing === false, null, { timeout: 5_000 });
        }

        console.log(`--- E2E (${label}): files still go, and the room still works ---`);
        await guest.evaluate(() => document.getElementById('ready-download').click());
        await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        const body = crypto.randomBytes(200_000);
        await selectAndSend(host, [{ name: 'after-screen.bin', mimeType: 'application/octet-stream', buffer: body }]);
        await expectFingerprintsMatch(label, [['host', host], ['guest', guest]], body);
      } finally {
        await closePair(pair);
      }

      console.log(`--- E2E (${label}): an older Ephera is never asked ---`);
      const old = await connectPair({ label: `${label}-old`, guestExtra: `&protoFeatures=${BEFORE_STAGE_45}`, initScript: FAKE_SCREEN });
      try {
        await old.host.waitForFunction(() => {
          const b = document.getElementById('show-screen');
          return !b.hidden && b.disabled && b.title === 'The other device runs an older Ephera: reload it there to watch a screen';
        }, null, { timeout: 10_000 });
      } finally {
        await closePair(old);
      }
      console.log(`--- E2E (${label}) PASS: asked first, watched live, stopped from either side, nothing kept ---`);
    }

    // Stage 46: the features a device advertised before this stage.
    const BEFORE_STAGE_46 = `${BEFORE_STAGE_45},view-media-v1,screen-v1`;

    // A microphone and a camera for calls, as the browser's own cannot be answered in a test:
    // a tone, and a moving picture. Every track made is kept, to see that it was stopped.
    const FAKE_CALL = () => {
      window.__e2eCallTracks = [];
      const keep = (stream) => {
        window.__e2eCallTracks.push(...stream.getTracks());
        return stream;
      };
      window.__e2eMic = async () => {
        if (window.__e2eMicDelayMs) await new Promise((resolve) => setTimeout(resolve, window.__e2eMicDelayMs));
        if (window.__e2eNoMic) throw new DOMException('Not allowed', 'NotAllowedError');
        const audio = new AudioContext();
        const tone = audio.createOscillator();
        const quieter = audio.createGain();
        const out = audio.createMediaStreamDestination();
        // A tone of this device's own, where a test tells who hears whom (Stage 49).
        tone.frequency.value = window.__e2eTone || 440;
        quieter.gain.value = 0.25;
        tone.connect(quieter).connect(out);
        tone.start();
        return keep(out.stream);
      };
      window.__e2eCamera = async (facing) => {
        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 240;
        const ctx = canvas.getContext('2d');
        let n = 0;
        // Red, green or blue (0 to 2), growing brighter, where a test tells who sees whom.
        const own = window.__e2eColour;
        const draw = () => {
          n += 13;
          ctx.fillStyle = own === undefined ? `hsl(${n % 360} 70% 50%)` : `rgb(${[0, 1, 2].map((c) => (c === own ? 120 + (n % 130) : 0)).join()})`;
          ctx.fillRect(0, 0, 320, 240);
        };
        draw();
        setInterval(draw, 50);
        window.__e2eFacing = facing;
        return keep(canvas.captureStream(20));
      };
      // A phone's two cameras, so that switching between them is offered.
      if (navigator.mediaDevices) {
        navigator.mediaDevices.enumerateDevices = async () => [
          { kind: 'audioinput', deviceId: 'mic', groupId: '', label: '' },
          { kind: 'videoinput', deviceId: 'front', groupId: '', label: '' },
          { kind: 'videoinput', deviceId: 'back', groupId: '', label: '' },
        ];
      }
    };

    // What the scenarios of a live call share: what a page shows of it, its line in the list, and
    // waiting for either.
    function callHelpers(label) {
      const state = (page) => page.evaluate(() => {
        const el = (id) => document.getElementById(id);
        const shown = (id) => !el(id).hidden;
        return {
          call: window.__epheraE2E.call || '',
          rung: window.__epheraE2E.callsRung || 0,
          open: shown('call-view'),
          ringing: el('call-view').classList.contains('is-ringing'),
          title: el('call-title').textContent,
          state: el('call-state').textContent,
          clock: shown('call-clock') ? el('call-clock').textContent : '',
          buttons: ['call-answer', 'call-decline', 'call-mute', 'call-camera', 'call-flip', 'call-end'].filter(shown).map((id) => el(id).textContent),
          talk: shown('talk-live') ? `${el('talk-live').textContent}${el('talk-live').disabled ? ' (off)' : ''}` : '',
          remote: shown('call-media') && shown('call-faces') && !!document.querySelector('.call-remote:not([hidden])'),
          self: shown('call-media') && shown('call-self'),
          mirrored: el('call-self').classList.contains('is-mirrored'),
          live: (window.__e2eCallTracks || []).filter((t) => t.readyState === 'live').map((t) => t.kind),
          playing: [...Array.from(el('call-faces').children), el('call-self')].filter((one) => one.srcObject || one.localName === 'canvas').map((one) => one.id || one.localName),
        };
      });
      const lastRow = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#transfers .transfer-out, #transfers .transfer-in'))
        .filter((r) => !r.hidden && r.querySelector('.transfer-title').textContent === 'Live call')
        .map((r) => ({
          status: r.querySelector('.transfer-status') ? r.querySelector('.transfer-status').textContent : '',
          size: r.querySelector('.transfer-bytes').textContent,
          outcome: r.querySelector('.transfer-outcome').textContent,
        })).pop() || null);
      const waitRow = async (page, check, what) => {
        const started = Date.now();
        for (;;) {
          const row = await lastRow(page);
          if (row && check(row)) return row;
          if (Date.now() - started > 15_000) throw new Error(`${label}: ${what}: ${JSON.stringify(row)}`);
          await page.waitForTimeout(100);
        }
      };
      const ready = (page) => page.waitForFunction(() => {
        const b = document.getElementById('talk-live');
        return !b.hidden && !b.disabled && b.textContent === 'Talk live';
      }, null, { timeout: 10_000 });
      const role = (page, r) => page.waitForFunction((want) => window.__epheraE2E.call === want, r, { timeout: 15_000 });
      // Over: nothing left on, nothing playing, and Talk live back.
      const over = async (pages) => {
        for (const page of pages) {
          await page.waitForFunction(() => window.__epheraE2E.call === 'ended' && document.getElementById('call-view').hidden, null, { timeout: 10_000 });
          const s = await state(page);
          if (s.live.length || s.playing.length) throw new Error(`${label}: left on after the call: ${JSON.stringify(s)}`);
        }
      };
      return { state, waitRow, ready, role, over };
    }

    // Stage 49: waits until the cameras a page shows in a call, one apart or several in one picture,
    // are those of these colours (`__e2eColour`) and no other, each moving.
    async function sees(what, page, colours) {
      const seen = await page.evaluate(async (wanted) => {
        const canvas = document.createElement('canvas');
        [canvas.width, canvas.height] = [16, 12];
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const levels = [new Set(), new Set(), new Set()];
        let now = [];
        for (let i = 0; i < 150; i++) {
          await new Promise((resolve) => { setTimeout(resolve, 100); });
          now = [];
          for (const el of document.querySelectorAll('#call-media:not([hidden]) #call-faces:not([hidden]) .call-remote:not([hidden])')) {
            if (!(el.videoWidth ?? el.width)) continue;
            ctx.drawImage(el, 0, 0, 16, 12);
            const { data } = ctx.getImageData(0, 0, 16, 12);
            for (let p = 0; p < data.length; p += 4) {
              const one = Array.from(data.subarray(p, p + 3));
              const most = Math.max(...one);
              // Black around the pictures, or an edge between two.
              if (most < 90 || one.filter((level) => level > most / 3).length > 1) continue;
              const colour = one.indexOf(most);
              levels[colour].add(most >> 3);
              if (!now.includes(colour)) now.push(colour);
            }
          }
          now.sort();
          if (now.join() === wanted.join() && wanted.every((colour) => levels[colour].size >= 3)) return null;
        }
        return `${now.join() || 'none'}, moving ${levels.map((set) => set.size).join()}`;
      }, colours);
      if (seen !== null) throw new Error(`${what}: wanted the cameras ${colours.join()}, saw ${seen}`);
    }

    async function runCallScenario() {
      const label = 'call';
      // Stage 46: a call between two connected devices. The other device is asked first, and
      // nothing is sent before it answers; then the voice goes both ways over the connection
      // the two already have. A camera is turned on, switched and off, a screen is shown
      // alongside, and the call ends from either side with the microphone and the camera let
      // go. Declined, given up, missed, refused a microphone, called by both at once, and cut
      // off with the connection, it ends cleanly too.
      const pair = await connectPair({ label, initScript: FAKE_CALL, hostInit: [FAKE_SCREEN, SLOW_REMOTE], guestInit: FAKE_SCREEN });
      const { host, guest } = pair;
      const both = [host, guest];
      const { state, waitRow, ready, role, over: overOn } = callHelpers(label);
      const over = () => overOn(both);
      const waitStats = async (page, check, what) => {
        const started = Date.now();
        for (;;) {
          const stats = await page.evaluate(() => window.__epheraE2E.callStats());
          if (check(stats)) return stats;
          if (Date.now() - started > 15_000) throw new Error(`${label}: ${what}: ${JSON.stringify(stats)}`);
          await page.waitForTimeout(200);
        }
      };
      // The voice goes both ways: each side sends some and receives some more than before.
      const talking = async (what) => {
        for (const page of both) {
          const was = await page.evaluate(() => window.__epheraE2E.callStats());
          await waitStats(page, (s) => s.audioIn > was.audioIn + 3000 && s.audioOut > was.audioOut + 3000, what);
        }
      };
      const frames = () => guest.evaluate(() => document.querySelector('.call-remote').getVideoPlaybackQuality().totalVideoFrames);
      const moving = async (what) => {
        const first = await frames();
        await guest.waitForTimeout(1200);
        const later = await frames();
        if (later - first < 5) throw new Error(`${label}: ${what} does not move: ${first} then ${later} frames`);
      };
      try {
        console.log(`--- E2E (${label}): asked first, nothing sent before Answer ---`);
        await Promise.all(both.map(ready));
        // Messages, Talk live and Show my screen sit in the Live card: at this width across the
        // page under Receive and Send, with nothing greyed out to explain.
        const card = await host.evaluate(async () => {
          // The cards rise into place as the screen opens: measured where they come to rest.
          await Promise.all(document.getAnimations().filter((a) => a.effect && a.effect.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {})));
          const box = (id) => document.getElementById(id).getBoundingClientRect();
          const receive = box('receive-card');
          const send = box('send-card');
          const live = box('live-card');
          const why = document.getElementById('live-why');
          return {
            holds: ['talk-live', 'show-screen', 'message-input'].every((id) => !!document.getElementById(id).closest('#live-card')),
            why: why.hidden ? '' : why.textContent,
            left: Math.round(live.left - receive.left),
            right: Math.round(send.right - live.right),
            gap: Math.round(live.top - Math.max(receive.bottom, send.bottom)),
          };
        });
        if (!card.holds || card.why || card.left !== 0 || card.right !== 0 || card.gap !== 20) throw new Error(`${label}: the Live card: ${JSON.stringify(card)}`);
        const madeBefore = await host.evaluate(() => window.__epheraE2E.transportsMade || 0);
        const title = await host.evaluate(() => document.getElementById('talk-live').title);
        if (title !== 'Talk with the other device, live: nothing is sent until they answer') throw new Error(`${label}: Talk live says ${title}`);
        await host.click('#talk-live');
        await role(guest, 'ringing');
        let s = await state(host);
        if (s.call !== 'calling' || !s.open || s.ringing || !/^Calling .+…$/.test(s.title) || s.state !== 'Ringing. Nothing is sent until they answer.'
          || s.buttons.join() !== 'Hang up' || s.talk !== 'Hang up' || s.live.join() !== 'audio') {
          throw new Error(`${label}: the calling side: ${JSON.stringify(s)}`);
        }
        s = await state(guest);
        if (!s.open || !s.ringing || !/ wants to talk live$/.test(s.title) || s.state !== 'Nothing is sent until you answer, and nothing of it is kept.'
          || s.buttons.join() !== 'Answer,Decline' || s.live.length !== 0) {
          throw new Error(`${label}: the called side: ${JSON.stringify(s)}`);
        }
        await waitRow(guest, (r) => r.status === 'Waiting for you', 'The called side’s row');
        await host.waitForTimeout(400);
        const before = await host.evaluate(() => window.__epheraE2E.callStats());
        if (before.audioOut || before.videoOut) throw new Error(`${label}: sent before Answer: ${JSON.stringify(before)}`);
        const slots = await Promise.all(both.map((page) => page.evaluate(() => window.__epheraE2E.transceivers())));

        console.log(`--- E2E (${label}): Answer, and the voice goes both ways ---`);
        await guest.click('#call-answer');
        await Promise.all(both.map((page) => role(page, 'live')));
        await talking('The voice both ways');
        await Promise.all(both.map((page) => speaksEvenly(`${label}: the voice`, page)));
        // A restart of the connection describes the call again.
        await host.evaluate(() => window.__epheraE2E.restartIce());
        await host.waitForFunction(() => window.__epheraE2E.restartInFlight === false, null, { timeout: 10_000 });
        await talking('The voice after a restart');
        await Promise.all(both.map((page) => speaksEvenly(`${label}: the voice after a restart`, page)));
        for (const page of both) {
          s = await state(page);
          if (!/^Talking live with .+$/.test(s.title) || s.state !== 'Live, and never recorded' || !/^\d+:\d\d$/.test(s.clock)
            || s.buttons.join() !== 'Mute,Camera on,Hang up' || s.remote || s.self) {
            throw new Error(`${label}: live: ${JSON.stringify(s)}`);
          }
          const stats = await page.evaluate(() => window.__epheraE2E.callStats());
          if (stats.videoOut) throw new Error(`${label}: a picture went with the camera off: ${JSON.stringify(stats)}`);
        }
        // A call has no size to show.
        await waitRow(host, (r) => r.status === 'Talking' && r.outcome === 'Live, and never recorded.' && r.size === '', 'The calling side’s row');
        if ((await host.evaluate(() => window.__epheraE2E.transportsMade || 0)) !== madeBefore) throw new Error(`${label}: a new connection was made for the call`);

        console.log(`--- E2E (${label}): muted, and the other side is told ---`);
        await guest.click('#call-mute');
        await host.waitForFunction(() => document.getElementById('call-state').textContent === 'Live, and never recorded · their microphone is off', null, { timeout: 5_000 });
        s = await state(guest);
        const enabled = await guest.evaluate(() => window.__e2eCallTracks.filter((t) => t.readyState === 'live').map((t) => t.enabled));
        if (s.state !== 'Live, and never recorded · your microphone is off' || s.buttons.join() !== 'Unmute,Camera on,Hang up' || enabled.join() !== 'false') {
          throw new Error(`${label}: muted: ${JSON.stringify({ s, enabled })}`);
        }
        await guest.click('#call-mute');
        await host.waitForFunction(() => document.getElementById('call-state').textContent === 'Live, and never recorded', null, { timeout: 5_000 });

        console.log(`--- E2E (${label}): a camera turned on, switched and turned off ---`);
        await host.click('#call-camera');
        await guest.waitForFunction(() => {
          const video = document.querySelector('.call-remote');
          return !document.getElementById('call-media').hidden && !video.hidden && video.videoWidth === 320;
        }, null, { timeout: 15_000 });
        await moving('The camera');
        await host.waitForFunction(() => !document.getElementById('call-flip').hidden, null, { timeout: 5_000 });
        s = await state(host);
        if (!s.self || !s.mirrored || s.remote || s.buttons.join() !== 'Mute,Camera off,Switch camera,Hang up') throw new Error(`${label}: camera on: ${JSON.stringify(s)}`);
        await host.click('#call-flip');
        await host.waitForFunction(() => window.__e2eFacing === 'environment' && !document.getElementById('call-self').classList.contains('is-mirrored'), null, { timeout: 5_000 });
        const cameras = await host.evaluate(() => window.__e2eCallTracks.filter((t) => t.kind === 'video').map((t) => t.readyState));
        if (cameras.join() !== 'ended,live') throw new Error(`${label}: one camera at a time: ${cameras.join()}`);
        await moving('The other camera');
        await host.click('#call-camera');
        await guest.waitForFunction(() => document.getElementById('call-media').hidden, null, { timeout: 5_000 });
        s = await state(host);
        if (s.self || s.live.join() !== 'audio' || s.buttons.join() !== 'Mute,Camera on,Hang up') throw new Error(`${label}: camera off: ${JSON.stringify(s)}`);

        console.log(`--- E2E (${label}): a screen shown during the call ---`);
        await host.waitForFunction(() => { const b = document.getElementById('show-screen'); return !b.hidden && !b.disabled; }, null, { timeout: 10_000 });
        await host.click('#show-screen');
        await guest.waitForFunction(() => (window.__epheraE2E.screenInvited || 0) === 1, null, { timeout: 10_000 });
        await guest.evaluate(() => Array.from(document.querySelectorAll('#transfers .transfer-action')).filter((b) => b.textContent === 'Watch').pop().click());
        await guest.waitForFunction(() => { const p = window.__epheraE2E.screenPicture; return !!p && p.width === 640 && p.height === 360; }, null, { timeout: 20_000 });
        await talking('The voice while a screen is shown');
        await guest.click('#screen-stop-watching');
        await host.waitForFunction(() => window.__epheraE2E.screenShowing === false, null, { timeout: 5_000 });
        if ((await state(guest)).call !== 'live') throw new Error(`${label}: the screen ended the call`);

        console.log(`--- E2E (${label}): hung up, and nothing is left on ---`);
        await host.click('#call-end');
        await waitRow(host, (r) => /^You ended the call after \d+:\d\d\. Nothing of it was kept\.$/.test(r.outcome), 'The side that hung up');
        await waitRow(guest, (r) => /^The other device ended the call after \d+:\d\d\. Nothing of it was kept\.$/.test(r.outcome), 'The other side');
        await over();
        const kept = await Promise.all(both.map((page) => page.evaluate(() => window.__epheraE2E.transceivers())));

        console.log(`--- E2E (${label}): called the other way and declined ---`);
        await ready(guest);
        await guest.click('#talk-live');
        await role(host, 'ringing');
        await host.click('#call-decline');
        await waitRow(host, (r) => r.outcome === 'Declined. Nothing was sent.', 'The side that declined');
        await waitRow(guest, (r) => r.outcome === 'They chose not to answer. Nothing was sent.', 'The side declined');
        await over();

        console.log(`--- E2E (${label}): given up while ringing, and missed ---`);
        await ready(guest);
        await guest.click('#talk-live');
        await role(host, 'ringing');
        await guest.click('#talk-live');
        await waitRow(guest, (r) => r.outcome === 'You ended the call. Nothing was sent.', 'The side that gave up');
        await waitRow(host, (r) => r.outcome === 'The other device stopped calling. Nothing was sent.', 'The side it rang');
        await over();
        await Promise.all(both.map((page) => page.evaluate(() => { window.__e2eRingMs = 1500; })));
        await ready(guest);
        await guest.click('#talk-live');
        await role(host, 'ringing');
        await waitRow(guest, (r) => r.outcome === 'No answer. Nothing was sent.', 'The side that rang out');
        await waitRow(host, (r) => r.outcome === 'Missed. Nothing was sent.', 'The side that missed it');
        await over();
        await Promise.all(both.map((page) => page.evaluate(() => { window.__e2eRingMs = 0; })));

        console.log(`--- E2E (${label}): no microphone, to call or to answer ---`);
        const rungBefore = (await state(host)).rung;
        await guest.evaluate(() => { window.__e2eNoMic = true; });
        await ready(guest);
        await guest.click('#talk-live');
        await guest.waitForFunction(() => document.getElementById('status').textContent === 'The microphone was not allowed, so no call was made', null, { timeout: 5_000 });
        await host.waitForTimeout(500);
        if ((await state(host)).rung !== rungBefore) throw new Error(`${label}: a call rang without a microphone`);
        await ready(host);
        await host.click('#talk-live');
        await role(guest, 'ringing');
        await guest.click('#call-answer');
        await waitRow(guest, (r) => r.outcome === 'The microphone was not allowed, so the call could not start.', 'The side with no microphone');
        await waitRow(host, (r) => r.outcome === 'The call ended. Nothing was sent.', 'The side that called it');
        await over();
        await guest.evaluate(() => { window.__e2eNoMic = false; });

        console.log(`--- E2E (${label}): called the other way and answered, on what the first call made ---`);
        await ready(guest);
        await guest.click('#talk-live');
        await role(host, 'ringing');
        await host.click('#call-answer');
        await Promise.all(both.map((page) => role(page, 'live')));
        await talking('The voice on a second call');
        const again = await Promise.all(both.map((page) => page.evaluate(() => window.__epheraE2E.transceivers())));
        if (JSON.stringify(again) !== JSON.stringify(kept) || kept[0][0] !== slots[0][0] + 3) {
          throw new Error(`${label}: transceivers before, after one call and during another: ${JSON.stringify({ slots, kept, again })}`);
        }
        await guest.click('#talk-live');
        await waitRow(guest, (r) => /^You ended the call after /.test(r.outcome), 'The second call, hung up');
        await over();

        console.log(`--- E2E (${label}): both press Talk live at once, and there is one call ---`);
        await Promise.all(both.map((page) => page.evaluate(() => { window.__e2eMicDelayMs = 400; })));
        await Promise.all(both.map(ready));
        const rung = await Promise.all(both.map((page) => page.evaluate(() => window.__epheraE2E.callsRung || 0)));
        await Promise.all(both.map((page) => page.evaluate(() => document.getElementById('talk-live').click())));
        await Promise.all(both.map((page) => role(page, 'live')));
        await talking('The voice when both called');
        const rungAfter = await Promise.all(both.map((page) => page.evaluate(() => window.__epheraE2E.callsRung || 0)));
        const mics = await Promise.all(both.map((page) => page.evaluate(() => window.__e2eCallTracks.filter((t) => t.readyState === 'live').length)));
        if (JSON.stringify(rung) !== JSON.stringify(rungAfter) || mics.join() !== '1,1') throw new Error(`${label}: both at once: ${JSON.stringify({ rung, rungAfter, mics })}`);
        await Promise.all(both.map((page) => page.evaluate(() => { window.__e2eMicDelayMs = 0; })));
        await host.click('#call-end');
        await over();

        // Ended while the device that called was still taking in the answer's request for the
        // call. Both devices must still describe their connection alike, or the next request
        // would be refused: so a call and a screen go next, with each device asking.
        for (const quitter of ['calling', 'answering']) {
          console.log(`--- E2E (${label}): the ${quitter} side hangs up at the moment Answer is taken in, and the next call and screen go ---`);
          await host.evaluate(() => { window.__e2eSlowRemoteMs = 500; window.__e2eSlowing = 0; });
          await ready(host);
          await host.click('#talk-live');
          await role(guest, 'ringing');
          await guest.click('#call-answer');
          await host.waitForFunction(() => window.__e2eSlowing === 1, null, { timeout: 10_000 });
          await (quitter === 'calling' ? host : guest).click('#call-end');
          await over();
          await host.evaluate(() => { window.__e2eSlowRemoteMs = 0; });
          await ready(guest);
          await guest.click('#talk-live');
          await role(host, 'ringing');
          await host.click('#call-answer');
          await Promise.all(both.map((page) => role(page, 'live')));
          await talking(`The voice after the ${quitter} side hung up early`);
          await host.click('#call-end');
          await over();
          const invited = await guest.evaluate(() => window.__epheraE2E.screenInvited || 0);
          await guest.evaluate(() => { window.__epheraE2E.screenPicture = null; });
          await host.waitForFunction(() => { const b = document.getElementById('show-screen'); return !b.hidden && !b.disabled; }, null, { timeout: 10_000 });
          await host.click('#show-screen');
          await guest.waitForFunction((n) => (window.__epheraE2E.screenInvited || 0) === n, invited + 1, { timeout: 10_000 });
          await guest.evaluate(() => Array.from(document.querySelectorAll('#transfers .transfer-action')).filter((b) => b.textContent === 'Watch').pop().click());
          await guest.waitForFunction(() => { const p = window.__epheraE2E.screenPicture; return !!p && p.width === 640; }, null, { timeout: 20_000 });
          await guest.click('#screen-stop-watching');
          await host.waitForFunction(() => window.__epheraE2E.screenShowing === false, null, { timeout: 5_000 });
        }

        console.log(`--- E2E (${label}): files still go, and a dropped connection ends a call ---`);
        await guest.evaluate(() => document.getElementById('ready-download').click());
        await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        const body = crypto.randomBytes(200_000);
        await selectAndSend(host, [{ name: 'after-call.bin', mimeType: 'application/octet-stream', buffer: body }]);
        await expectFingerprintsMatch(label, [['host', host], ['guest', guest]], body);
        await ready(host);
        await host.click('#talk-live');
        await role(guest, 'ringing');
        await guest.click('#call-answer');
        await Promise.all(both.map((page) => role(page, 'live')));
        await guest.evaluate(() => window.__epheraE2E.dropLink());
        for (const page of both) await waitRow(page, (r) => r.outcome === 'The connection to this device ended. Nothing of it was kept.', 'A call on a connection that dropped');
        await over();
        // On the connection that replaced it, a call goes as before.
        await Promise.all(both.map(ready));
        await host.click('#talk-live');
        await role(guest, 'ringing');
        await guest.click('#call-answer');
        await Promise.all(both.map((page) => role(page, 'live')));
        await talking('The voice on the new connection');
        await guest.click('#call-end');
        await over();
      } finally {
        await closePair(pair);
      }

      console.log(`--- E2E (${label}): an older Ephera is never called ---`);
      const old = await connectPair({ label: `${label}-old`, guestExtra: `&protoFeatures=${BEFORE_STAGE_46}`, initScript: FAKE_CALL });
      try {
        await old.host.waitForFunction(() => {
          const b = document.getElementById('talk-live');
          return !b.hidden && b.disabled && b.title === 'The other device runs an older Ephera: reload it there to talk live';
        }, null, { timeout: 10_000 });
      } finally {
        await closePair(old);
      }
      console.log(`--- E2E (${label}) PASS: asked first, live both ways, camera, screen alongside, ended from either side, nothing kept ---`);
    }

    // Stage 49: the features a device advertised before this stage.
    const BEFORE_STAGE_49 = `${BEFORE_STAGE_46},call-v1`;

    // A tone and a camera's colour of each page's own.
    async function ownMedia(pages) {
      for (const [i, page] of pages.entries()) {
        await letWorkletsRun(page);
        await page.evaluate(([tone, colour]) => {
          window.__e2eTone = tone;
          window.__e2eColour = colour;
        }, [[500, 700, 1100][i], i]);
      }
    }

    const says = (page, text) => page.waitForFunction((t) => document.getElementById('call-state').textContent === t, text, { timeout: 10_000 });

    // Stage 49: a call and a screen through Ephera's own relay, which carries sealed messages and
    // nothing else: the page packs the sound and the pictures, sends them and plays them. A person
    // sees what they see over a direct connection (runCallScenario), so this checks what is other
    // code there: that nothing goes before Answer, or while a microphone is off; the voices, the
    // camera, a screen with its sound, and a file, all at once; a connection that drops; and a
    // browser with none of the encoders.
    async function runRelayLiveScenario() {
      const label = 'relay-live';
      const noDirect = '&noDirect=1&relayFallbackMs=1500';
      const { waitRow, ready, role, over } = callHelpers(label);
      const connect = async (name, { guestInit = [], guestExtra = '' } = {}) => {
        const pair = await connectPair({
          label: name,
          hostExtra: noDirect,
          guestExtra: `${noDirect}${guestExtra}`,
          hostInit: [FAKE_CALL, FAKE_SCREEN],
          guestInit: [FAKE_CALL, FAKE_SCREEN, ...guestInit],
          verify: false,
        });
        const both = [pair.host, pair.guest];
        await waitOnEpheraRelay(both);
        await ownMedia(both);
        return { ...pair, both };
      };
      const answered = async (caller, called) => {
        await ready(caller);
        await caller.click('#talk-live');
        await role(called, 'ringing');
        await called.click('#call-answer');
        await Promise.all([caller, called].map((page) => role(page, 'live')));
      };
      const hearEachOther = async ([host, guest], what) => {
        await hears(`${label}: ${what}, the host`, host, [700], { without: [500] });
        await hears(`${label}: ${what}, the guest`, guest, [500], { without: [700] });
      };

      const pair = await connect(label);
      const { host, guest, both } = pair;
      try {
        console.log(`--- E2E (${label}): asked first, nothing sent before Answer, and the voice both ways ---`);
        await Promise.all(both.map(ready));
        if (!(await host.evaluate(() => document.getElementById('live-why').hidden))) throw new Error(`${label}: something is greyed out`);
        await host.click('#talk-live');
        await role(guest, 'ringing');
        await host.waitForTimeout(400);
        const before = await host.evaluate(() => window.__epheraE2E.callStats());
        if (before.audioOut || before.videoOut) throw new Error(`${label}: sent before Answer: ${JSON.stringify(before)}`);
        await guest.click('#call-answer');
        await Promise.all(both.map((page) => role(page, 'live')));
        await hearEachOther(both, 'the voice both ways');
        await Promise.all(both.map((page) => speaksEvenly(`${label}: the voice`, page)));

        console.log(`--- E2E (${label}): a microphone that is off sends nothing ---`);
        await guest.click('#call-mute');
        await says(host, 'Live, and never recorded · their microphone is off');
        await hears(`${label}: muted`, host, [], { without: [700] });
        const quiet = [];
        for (const wait of [500, 1500]) {
          await guest.waitForTimeout(wait);
          quiet.push((await guest.evaluate(() => window.__epheraE2E.callStats())).audioOut);
        }
        if (quiet[0] !== quiet[1]) throw new Error(`${label}: a microphone that is off sent ${quiet[1] - quiet[0]} bytes in 1.5 s`);
        await guest.click('#call-mute');
        await hearEachOther(both, 'the voice once the microphone is back on');

        console.log(`--- E2E (${label}): a camera turned on, switched and turned off ---`);
        await host.click('#call-camera');
        await sees(`${label}: the camera`, guest, [0]);
        await host.waitForFunction(() => !document.getElementById('call-flip').hidden, null, { timeout: 5_000 });
        await host.click('#call-flip');
        await host.waitForFunction(() => window.__e2eFacing === 'environment', null, { timeout: 5_000 });
        await sees(`${label}: the other camera`, guest, [0]);
        await host.click('#call-camera');
        await guest.waitForFunction(() => document.getElementById('call-media').hidden, null, { timeout: 5_000 });

        console.log(`--- E2E (${label}): a screen with its sound, a file and the voices, all at once ---`);
        await host.evaluate(() => { window.__e2eScreenSound = true; });
        await host.click('#show-screen');
        await guest.waitForFunction(() => (window.__epheraE2E.screenInvited || 0) === 1, null, { timeout: 10_000 });
        await host.waitForTimeout(400);
        const early = await host.evaluate(() => window.__epheraE2E.screenBytesSent());
        if (early) throw new Error(`${label}: ${early} bytes of the screen went before Watch`);
        await guest.evaluate(() => Array.from(document.querySelectorAll('#transfers .transfer-action')).filter((b) => b.textContent === 'Watch').pop().click());
        await guest.waitForFunction(() => { const p = window.__epheraE2E.screenPicture; return !!p && p.width === 640 && p.height === 360; }, null, { timeout: 20_000 });
        const screenMoves = async (what) => {
          const looks = await guest.evaluate(async () => {
            const canvas = document.createElement('canvas');
            [canvas.width, canvas.height] = [8, 8];
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            const colours = new Set();
            for (let i = 0; i < 100 && colours.size < 5; i++) {
              ctx.drawImage(document.querySelector('#screen-view canvas.screen-video'), 0, 0, 8, 8);
              colours.add(ctx.getImageData(5, 5, 1, 1).data.join());
              await new Promise((resolve) => { setTimeout(resolve, 100); });
            }
            return colours.size;
          });
          if (looks < 5) throw new Error(`${label}: ${what} does not move: ${looks} colours in 10 s`);
        };
        await screenMoves('the screen');
        await guest.evaluate(() => document.getElementById('ready-download').click());
        await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        const body = crypto.randomBytes(4 * MIB);
        await selectAndSend(host, [{ name: 'beside-a-call.bin', mimeType: 'application/octet-stream', buffer: body }]);
        await Promise.all([
          expectFingerprintsMatch(label, [['host', host], ['guest', guest]], body),
          hearEachOther(both, 'the voice beside a screen and a file'),
          screenMoves('the screen beside a file'),
        ]);
        for (const channel of [0, 1]) await hears(`${label}: the screen’s sound, ear ${channel}`, guest, [[440, 880][channel]], { without: [[880, 440][channel]], channel });
        await guest.click('#screen-stop-watching');
        await host.waitForFunction(() => window.__epheraE2E.screenShowing === false, null, { timeout: 5_000 });
        await hearEachOther(both, 'the voice after the screen');
        await host.click('#call-end');
        await waitRow(guest, (r) => /^The other device ended the call after \d+:\d\d\. Nothing of it was kept\.$/.test(r.outcome), 'The other side, once hung up');
        await over(both);

        console.log(`--- E2E (${label}): the connection drops during a call, and the next goes as before ---`);
        await answered(guest, host);
        await hearEachOther(both, 'the voice the other way');
        const code = await sameSecurityCode(label, both);
        await guest.evaluate(() => window.__epheraE2E.dropLink());
        for (const page of both) await waitRow(page, (r) => r.outcome === 'The connection to this device ended. Nothing of it was kept.', 'A call on a connection that dropped');
        await over(both);
        await waitOnEpheraRelay(both, code);
        await answered(host, guest);
        await hearEachOther(both, 'the voice on the new connection');
        await guest.click('#call-end');
        await over(both);
      } finally {
        await closePair(pair);
      }

      console.log(`--- E2E (${label}): with a browser that has none of the encoders, and one from before this stage ---`);
      const noEncoders = () => {
        for (const name of ['VideoEncoder', 'VideoDecoder', 'AudioEncoder', 'AudioDecoder']) delete window[name];
      };
      const plain = await connect(`${label}-plain`, { guestInit: [noEncoders] });
      try {
        await answered(plain.host, plain.guest);
        await hearEachOther(plain.both, 'the voice without encoders');
        for (const page of plain.both) await page.click('#call-camera');
        await sees(`${label}: the camera of a browser without encoders`, plain.host, [1]);
        await sees(`${label}: a camera in a browser without encoders`, plain.guest, [0]);
        await plain.host.click('#call-end');
        await over(plain.both);
      } finally {
        await closePair(plain);
      }
      const old = await connect(`${label}-old`, { guestExtra: `&protoFeatures=${BEFORE_STAGE_49}` });
      try {
        await old.host.waitForFunction(() => ['talk-live', 'show-screen'].every((id) => {
          const button = document.getElementById(id);
          return !button.hidden && button.disabled && button.title === 'Through Ephera’s relay this needs an up-to-date browser and Ephera on both devices';
        }), null, { timeout: 10_000 });
      } finally {
        await closePair(old);
      }
      console.log(`--- E2E (${label}) PASS: voices, a camera, a screen with its sound and a file, sealed through the relay ---`);
    }

    // Stage 49: a call of several devices. The one that made the room, which alone is connected to
    // all, rings those it ticked and joins them. Each is told how many others hear it: before it
    // answers, and whenever that changes. Each hears and sees all the others and never itself. One
    // leaves, is taken out or drops while the others go on; one that calls meanwhile is brought in;
    // and an older Ephera is left out. One of the devices comes through Ephera's relay.
    async function runGroupCallScenario() {
      const label = 'group-call';
      const WITH = 'With 1 more device, which will hear you too. Nothing is sent until you answer, and nothing of it is kept.';
      const ALONE = 'Nothing is sent until you answer, and nothing of it is kept.';
      const MORE = '1 more device is in this call and hears you too. Live, and never recorded';
      const LIVE = 'Live, and never recorded';
      const { state, waitRow, ready, role, over } = callHelpers(label);
      const pair = await connectPair({ label, initScript: FAKE_CALL });
      const { host, guest: first } = pair;
      const contexts = [pair.hostCtx, pair.guestCtx];
      const joining = async (seats, extra, hide) => {
        const code = await addSeat(host, seats);
        const { guest, guestCtx } = await openCodeGuest(extra, FAKE_CALL);
        contexts.push(guestCtx);
        if (hide) {
          await guest.evaluate(() => {
            const box = document.getElementById('hide-address');
            box.checked = true;
            box.dispatchEvent(new Event('change'));
          });
        }
        await typeJoinCode(guest, code);
        await waitLinkVerified(guest);
        await waitDevices(host, seats - 1, `${seats - 1} devices`);
        return guest;
      };
      const people = () => host.evaluate(() => Array.from(document.querySelectorAll('#call-people:not([hidden]) .call-person')).map((row) => {
        const button = row.querySelector('button');
        return `${row.querySelector('.call-person-state').textContent} / ${button.textContent}${button.disabled ? ' (off)' : ''}`;
      }));
      const waitPeople = async (want, what) => {
        const started = Date.now();
        for (;;) {
          const now = await people();
          if (JSON.stringify(now) === JSON.stringify(want)) return;
          if (Date.now() - started > 10_000) throw new Error(`${label}: ${what}: ${JSON.stringify(now)}`);
          await host.waitForTimeout(100);
        }
      };
      const act = (n) => host.click(`#call-people .call-person:nth-child(${n}) button`);
      try {
        const second = await joining(3, '', true);
        await joining(4, `&protoFeatures=${BEFORE_STAGE_49}`);
        const all = [host, first, second];
        await ownMedia(all);
        const OLD = 'Runs an older Ephera: reload it there to talk / Bring in (off)';
        const tones = new Map([[host, 500], [first, 700], [second, 1100]]);
        const names = new Map([[host, 'the host'], [first, 'the first'], [second, 'the second']]);
        // Each of these hears the others of them, and nobody else.
        const talking = async (pages, what, muted = null) => {
          for (const page of pages) {
            const others = pages.filter((other) => other !== page && other !== muted).map((other) => tones.get(other));
            await hears(`${label}: ${what}, ${names.get(page)}`, page, others, { without: [...tones.values()].filter((tone) => !others.includes(tone)) });
          }
        };

        console.log(`--- E2E (${label}): two are rung and told of each other; one declines, and the other is told ---`);
        await ready(host);
        const title = await host.evaluate(() => document.getElementById('talk-live').title);
        if (title !== 'Talk with all the devices you ticked, live: nothing is sent to one until it answers') throw new Error(`${label}: Talk live says ${title}`);
        await host.click('#talk-live');
        for (const page of [first, second]) {
          await role(page, 'ringing');
          await says(page, WITH);
        }
        await waitPeople(['Ringing… / Remove', 'Ringing… / Remove', OLD], 'The devices while it rings');
        if ((await state(host)).title !== 'Calling 2 devices…') throw new Error(`${label}: the host says ${(await state(host)).title}`);
        await second.click('#call-decline');
        await says(first, ALONE);
        await first.click('#call-answer');
        await Promise.all([host, first].map((page) => role(page, 'live')));
        await says(first, LIVE);
        await waitPeople(['In the call / Remove', 'Not in the call / Bring in', OLD], 'The devices once one declined');
        await talking([host, first], 'with one');

        console.log(`--- E2E (${label}): the other is brought in, and each hears the others and not itself ---`);
        await act(2);
        await role(second, 'ringing');
        await says(second, WITH);
        // Not in the call yet, it hears nobody and nobody is told of it.
        if ((await state(first)).state !== LIVE) throw new Error(`${label}: told of one that has not answered: ${(await state(first)).state}`);
        await second.click('#call-answer');
        for (const page of [first, second]) await says(page, MORE);
        await talking(all, 'three');
        if ((await state(host)).title !== 'Talking live with 2 devices') throw new Error(`${label}: the host says ${(await state(host)).title}`);
        await host.click('#call-mute');
        await talking(all, 'the one in the middle muted', host);
        await host.click('#call-mute');
        await talking(all, 'the one in the middle back');

        console.log(`--- E2E (${label}): everybody's camera ---`);
        for (const page of all) await page.click('#call-camera');
        await sees(`${label}: the host`, host, [1, 2]);
        await sees(`${label}: the first`, first, [0, 2]);
        await sees(`${label}: the second`, second, [0, 1]);
        await first.click('#call-camera');
        await sees(`${label}: the host, without the first`, host, [2]);
        await sees(`${label}: the second, without the first`, second, [0]);
        await sees(`${label}: the first, without its own`, first, [0, 2]);

        console.log(`--- E2E (${label}): one is taken out, calls, and is brought back in ---`);
        await act(1);
        await waitRow(first, (r) => /^The other device ended the call after \d+:\d\d\. Nothing of it was kept\.$/.test(r.outcome), 'The device taken out');
        const told = await host.evaluate(() => Array.from(document.querySelectorAll('#transfers .transfer-outcome')).some((el) => /^You took this device out of the call after \d+:\d\d\. Nothing of it was kept\.$/.test(el.textContent)));
        if (!told) throw new Error(`${label}: the host's list does not say that a device was taken out`);
        await over([first]);
        await says(second, LIVE);
        await talking([host, second], 'without the one taken out');
        await sees(`${label}: the second sees the host alone`, second, [0]);
        await ready(first);
        await first.click('#talk-live');
        await waitRow(first, (r) => r.outcome === 'The other device is on another call. It sees that you called, and can bring you in.', 'The device that called meanwhile');
        await waitPeople(['Wants to join / Bring in', 'In the call / Remove', OLD], 'The devices once one called');
        await act(1);
        await role(first, 'ringing');
        await says(first, WITH);
        await first.click('#call-answer');
        await says(second, MORE);
        await talking(all, 'three again');

        console.log(`--- E2E (${label}): one hangs up, one drops, and the others go on ---`);
        await first.click('#call-end');
        await over([first]);
        await says(second, LIVE);
        await talking([host, second], 'after one hung up');
        await act(1);
        await role(first, 'ringing');
        await first.click('#call-answer');
        await says(second, MORE);
        await second.evaluate(() => window.__epheraE2E.dropLink());
        await waitRow(second, (r) => r.outcome === 'The connection to this device ended. Nothing of it was kept.', 'The device that dropped');
        await says(first, LIVE);
        await talking([host, first], 'after one dropped');
        await host.click('#call-end');
        await over(all);

        // One of the devices presses Talk live at the very moment the host calls them all: the call
        // it is asked into has others in it, so it is the person who answers, and nothing goes
        // before that, though the microphone may be on already.
        console.log(`--- E2E (${label}): called while calling, and ended for everyone ---`);
        await waitDevices(host, 3, 'Three devices again');
        for (const page of all) await page.evaluate(() => { window.__e2eMicDelayMs = 400; });
        await Promise.all([ready(host), ready(first)]);
        await Promise.all([host, first].map((page) => page.evaluate(() => document.getElementById('talk-live').click())));
        await role(first, 'ringing');
        await says(first, WITH);
        const sent = () => first.evaluate(async () => (await window.__epheraE2E.callStats()).audioOut);
        const soFar = await sent();
        await first.waitForTimeout(500);
        if (await sent() !== soFar) throw new Error(`${label}: ${await sent() - soFar} bytes went before Answer`);
        for (const page of [first, second]) await page.click('#call-answer');
        for (const page of [first, second]) await says(page, MORE);
        await talking(all, 'once both had called');
        if ((await host.textContent('#call-end')) !== 'End for everyone') throw new Error(`${label}: the button that ends it says ${await host.textContent('#call-end')}`);
        await host.click('#call-end');
        await over(all);
      } finally {
        for (const ctx of contexts) await ctx.close().catch(() => {});
      }
      console.log(`--- E2E (${label}) PASS: asked first, each told of the others, heard and seen by all, in and out while the others go on ---`);
    }

    // Stage 46: Tor Browser turns WebRTC off, as a few other browsers can. Such a page has no
    // RTCPeerConnection at all.
    const NO_WEBRTC = () => {
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCSessionDescription', 'RTCIceCandidate',
        'RTCDataChannel', 'RTCRtpSender', 'RTCRtpReceiver', 'RTCRtpTransceiver', 'RTCCertificate']) {
        try { delete window[name]; } catch {}
      }
    };

    // Stage 46: a browser with WebRTC turned off connects through Ephera's relay without being
    // asked, sealed end to end like any other connection: with an ordinary browser, either way
    // round, and with one like itself. It talks live and shows its screen through it like any
    // other (Stage 49). Only connecting without internet, which needs WebRTC, is not offered to it.
    async function runNoWebRtcScenario() {
      for (const [who, hostInit, guestInit] of [['joins', null, NO_WEBRTC], ['makes', NO_WEBRTC, null], ['both', NO_WEBRTC, NO_WEBRTC]]) {
        const label = `no-webrtc-${who}`;
        const pair = await connectPair({ label, initScript: FAKE_CALL, hostInit, guestInit, verify: false });
        const { host, guest } = pair;
        try {
          await waitOnEpheraRelay([host, guest]);
          await sameSecurityCode(label, [host, guest]);
          // Files go both ways.
          await guest.evaluate(() => document.getElementById('ready-download').click());
          await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
          const there = crypto.randomBytes(300_000);
          await selectAndSend(host, [{ name: `${label}-there.bin`, mimeType: 'application/octet-stream', buffer: there }]);
          await expectFingerprintsMatch(label, [['host', host], ['guest', guest]], there);
          await host.evaluate(() => document.getElementById('ready-download').click());
          await guest.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
          const back = crypto.randomBytes(300_000);
          await selectAndSend(guest, [{ name: `${label}-back.bin`, mimeType: 'application/octet-stream', buffer: back }]);
          await expectFingerprintsMatch(`${label}-back`, [['guest', guest], ['host', host]], back);
          for (const [name, page, off] of [['host', host, !!hostInit], ['guest', guest, !!guestInit]]) {
            const ui = await page.evaluate(() => {
              const el = (id) => document.getElementById(id);
              return {
                rtc: typeof window.RTCPeerConnection,
                offline: el('offline-card') ? el('offline-card').hidden : true,
                talk: el('talk-live').hidden ? 'hidden' : `${el('talk-live').disabled ? 'off' : 'on'}: ${el('talk-live').title}`,
                screen: el('show-screen').hidden ? 'hidden' : `${el('show-screen').disabled ? 'off' : 'on'}: ${el('show-screen').title}`,
                recording: el('send-recording').hidden ? 'hidden' : el('send-recording').disabled ? 'off' : 'on',
                live: el('live-why').hidden ? '' : el('live-why').textContent,
                signal: el('product-signal-label').textContent,
              };
            });
            const want = {
              rtc: off ? 'undefined' : 'function',
              offline: off || ui.offline,
              talk: 'on: Talk with the other device, live: nothing is sent until they answer',
              screen: 'on: Show your screen live, once the other device presses Watch',
              recording: 'hidden',
              live: '',
              signal: off ? 'Connected, your address hidden' : 'Connected through a relay',
            };
            if (JSON.stringify(ui) !== JSON.stringify(want)) throw new Error(`${label}: the ${name}: ${JSON.stringify(ui)}`);
          }
          const { ready, role, over } = callHelpers(label);
          for (const [page, tone] of [[host, 500], [guest, 700]]) {
            await letWorkletsRun(page);
            await page.evaluate((hz) => { window.__e2eTone = hz; }, tone);
          }
          // What keeps the pace of live media is lost on its way to the host, once.
          let clocks = 0;
          await host.route('**/live-clock.js', (route) => {
            clocks += 1;
            return clocks === 1 ? route.abort() : route.continue();
          });
          await ready(host);
          await host.click('#talk-live');
          await role(guest, 'ringing');
          await guest.click('#call-answer');
          await hears(`${label}: the host`, host, [700], { without: [500] });
          await hears(`${label}: the guest`, guest, [500], { without: [700] });
          if (clocks !== 2) throw new Error(`${label}: the pace of live media was fetched ${clocks} times`);
          await host.click('#call-end');
          await over([host, guest]);
        } finally {
          await closePair(pair);
        }
        console.log(`--- E2E (${label}) PASS: through Ephera's relay unasked, one code, files both ways and a call ---`);
      }

      // On its own, before any room: the page says how it connects, and offers no pairing
      // without internet, which needs WebRTC.
      const ctx = await newContext({});
      await ctx.addInitScript(NO_WEBRTC);
      const page = await ctx.newPage();
      try {
        await page.goto(`${appBaseUrl}/index.html?e2e=1&dashboard=1`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.preflightSummary === 'Ready through Ephera’s relay (WebRTC is off here)', null, { timeout: 15_000 })
          .catch(async () => { throw new Error(`no-webrtc: on its own, the page says ${await page.evaluate(() => window.__epheraE2E && window.__epheraE2E.preflightSummary)}`); });
        const pre = await page.evaluate(() => ({
          offline: document.getElementById('offline-card') ? document.getElementById('offline-card').hidden : true,
          webrtc: window.__epheraE2E.preflightWebRTC,
          ready: window.__epheraE2E.preflightOverall,
        }));
        if (!pre.offline || pre.webrtc !== false || pre.ready !== true) throw new Error(`no-webrtc: on its own: ${JSON.stringify(pre)}`);
      } finally {
        try { await ctx.close(); } catch {}
      }
      console.log('--- E2E (no-webrtc) PASS: on its own, it says it connects through the relay ---');
    }

    // Stage 46: a note sealed with seven words into a link, and opened from that link on
    // another page. The note travels in the part of a link that browsers never send, so no
    // server sees it, and the page that opens it takes it out of its address at once.
    async function runSealedNoteScenario() {
      const label = 'sealed-note';
      const ctx = await newContext({});
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: appBaseUrl });
      const page = await ctx.newPage();
      const readerCtx = await newContext({});
      const reader = await readerCtx.newPage();
      const note = 'The door code is 4417#, and the spare key is under the blue pot.\nनमस्ते 👋';
      const state = (p) => p.evaluate(() => {
        const el = (id) => document.getElementById(id);
        return {
          open: el('note-view').open,
          mode: document.querySelector('input[name="note-mode"]:checked').value,
          room: el('note-room').hidden ? '' : el('note-room').textContent,
          go: el('note-go').hidden ? 'hidden' : (el('note-go').disabled ? 'off' : 'on'),
          made: !el('note-made').hidden,
          link: el('note-link').textContent,
          words: el('note-words').textContent,
          text: el('note-text').value,
          openCopy: el('note-open-copy').textContent,
          paste: !el('note-paste-box').hidden,
          openGo: el('note-open-go').disabled ? 'off' : 'on',
          shown: el('note-shown-box').hidden ? null : el('note-shown').textContent,
          says: el('note-state').textContent,
          href: location.href,
        };
      });
      try {
        await page.goto(`${appBaseUrl}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !document.getElementById('sealed-card').hidden, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): sealed into a link ---`);
        await page.click('#note-start');
        let s = await state(page);
        if (!s.open || s.mode !== 'seal' || s.go !== 'off' || s.room !== 'A link holds a short note: a paragraph or so.') throw new Error(`${label}: opened: ${JSON.stringify(s)}`);
        await page.fill('#note-text', 'x'.repeat(1001));
        s = await state(page);
        if (s.go !== 'off' || s.room !== 'Too long for a link: shorten it, or seal it as a file instead.') throw new Error(`${label}: too long: ${JSON.stringify(s)}`);
        await page.fill('#note-text', note);
        s = await state(page);
        if (s.go !== 'on' || s.room !== '9% of what a link can hold.') throw new Error(`${label}: a note typed: ${JSON.stringify(s)}`);
        await page.click('#note-go');
        await page.waitForFunction(() => !document.getElementById('note-made').hidden, null, { timeout: 15_000 });
        s = await state(page);
        const { link, words } = s;
        if (!link.startsWith(`${appBaseUrl}/#note=`) || words.split(' ').length !== 7 || s.text !== '' || s.go !== 'hidden'
          || s.says !== 'Sealed. Send the link any way you like, and the seven words another way.') {
          throw new Error(`${label}: sealed: ${JSON.stringify(s)}`);
        }
        const token = link.slice(link.indexOf('#note=') + 6);
        await page.click('#note-copy-link');
        await page.waitForFunction(() => document.getElementById('note-copy-link').textContent === 'Copied', null, { timeout: 5_000 });
        if ((await page.evaluate(() => navigator.clipboard.readText())) !== link) throw new Error(`${label}: the link was not copied`);
        await page.click('#note-copy-words');
        if ((await page.evaluate(() => navigator.clipboard.readText())) !== words) throw new Error(`${label}: the words were not copied`);

        console.log(`--- E2E (${label}): opened from the link, which leaves the address at once ---`);
        const sent = [];
        reader.on('request', (r) => sent.push(`${r.url()} ${r.postData() || ''}`));
        let sockets = 0;
        reader.on('websocket', () => { sockets += 1; });
        await reader.goto(link.replace('/#note=', '/index.html?e2e=1#note='), { waitUntil: 'domcontentloaded' });
        await reader.waitForFunction(() => document.getElementById('note-view').open, null, { timeout: 10_000 });
        s = await state(reader);
        if (s.mode !== 'open' || s.paste || s.openCopy !== 'A sealed note was sent to you. Type its seven words to read it.' || s.href.includes('note=') || s.openGo !== 'off') {
          throw new Error(`${label}: the link opened: ${JSON.stringify(s)}`);
        }
        const others = words.split(' ').map((w) => (w === 'acid' ? 'acorn' : 'acid')).join(' ');
        await reader.fill('#note-open-words', others);
        await reader.click('#note-open-go');
        await reader.waitForFunction(() => document.getElementById('note-state').textContent.startsWith('These words do not open this note.'), null, { timeout: 15_000 });
        if ((await state(reader)).shown !== null) throw new Error(`${label}: shown with the wrong words`);
        await reader.fill('#note-open-words', words.split(' ').slice(0, 6).join(' '));
        if ((await state(reader)).openGo !== 'off') throw new Error(`${label}: six words could be tried`);
        await reader.fill('#note-open-words', `${words.split(' ').slice(0, 2).join(' ')} zzzz `);
        if ((await state(reader)).says !== 'Word 3 is not one Ephera uses: check it.') throw new Error(`${label}: a word not on the list: ${JSON.stringify(await state(reader))}`);
        await reader.fill('#note-open-words', words.toUpperCase());
        await reader.press('#note-open-words', 'Enter');
        await reader.waitForFunction(() => document.getElementById('note-state').textContent === 'Opened.', null, { timeout: 15_000 });
        s = await state(reader);
        if (s.shown !== note) throw new Error(`${label}: opened as ${JSON.stringify(s.shown)}`);
        if (sockets) throw new Error(`${label}: the page with a note went online while it was open (${sockets} sockets)`);
        if (sent.some((line) => line.includes(token) || line.includes(token.slice(0, 40)) || line.includes(words.split(' ')[0] + ' '))) throw new Error(`${label}: the note or its words left the page`);
        await reader.click('#note-close');
        s = await state(reader);
        if (s.open || s.shown !== null || await reader.evaluate(() => document.getElementById('note-shown').textContent !== '')) throw new Error(`${label}: kept after closing: ${JSON.stringify(s)}`);

        console.log(`--- E2E (${label}): pasted, damaged, cut short and not a note ---`);
        await page.evaluate(() => { const r = document.querySelector('input[name="note-mode"][value="open"]'); r.checked = true; r.dispatchEvent(new Event('change')); });
        s = await state(page);
        if (!s.paste || s.says !== '' || s.openCopy !== 'Paste the link you were sent, then type its seven words.') throw new Error(`${label}: paste mode: ${JSON.stringify(s)}`);
        await page.fill('#note-paste', 'https://example.org/#nothing=here');
        if ((await state(page)).says !== 'That is not a link to a sealed note.') throw new Error(`${label}: not a link to a note`);
        const flip = token.slice(0, 60) + (token[60] === 'A' ? 'B' : 'A') + token.slice(61);
        for (const [what, pasted, says] of [
          ['damaged', `${appBaseUrl}/#note=${flip}`, 'These words do not open this note. Check them, or ask for the link again: it may have been changed on the way.'],
          ['cut short', `${appBaseUrl}/#note=${token.slice(0, 120)}`, 'This link is damaged or cut short. Ask for it again.'],
          ['as sent', link, 'Opened.'],
        ]) {
          await page.fill('#note-paste', pasted);
          await page.fill('#note-open-words', words);
          await page.click('#note-open-go');
          await page.waitForFunction((t) => document.getElementById('note-state').textContent === t, says, { timeout: 15_000 }).catch(async () => {
            throw new Error(`${label}: ${what}: ${JSON.stringify(await state(page))}`);
          });
        }
        if ((await state(page)).shown !== note) throw new Error(`${label}: the pasted link opened another note`);
      } finally {
        try { await ctx.close(); } catch {}
        try { await readerCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: sealed into a link, opened only with its words, never sent anywhere ---`);
    }

    // Stage 46: a device that comes through Tor is not shown nearby, as Tor's few exits are
    // shared with strangers far away. The rooms say so; the page says why, offers the other
    // ways in, and does not ask again.
    async function runTorNearbyScenario() {
      const label = 'tor-nearby';
      const ctx = await newContext({});
      const page = await ctx.newPage();
      let joins = 0;
      await page.routeWebSocket(/\/signal(\?|$)/, (ws) => {
        const server = ws.connectToServer();
        ws.onMessage((message) => {
          let msg = null;
          try { msg = JSON.parse(String(message)); } catch {}
          if (msg && msg.type === 'nearby-join') {
            joins += 1;
            ws.send(JSON.stringify({ type: 'nearby-off', reason: 'tor' }));
            return;
          }
          server.send(message);
        });
        server.onMessage((message) => ws.send(message));
      });
      try {
        await page.goto(`${appBaseUrl}/index.html?e2e=1&dashboard=1`, { waitUntil: 'domcontentloaded' });
        const told = 'Not shown through Tor: everyone on Tor shares a few addresses with strangers, so Ephera cannot tell which devices are near you. Use an invite link or a code instead.';
        await page.waitForFunction((t) => document.getElementById('nearby-status').textContent === t, told, { timeout: 15_000 });
        await page.uncheck('#nearby-visible');
        await page.check('#nearby-visible');
        await page.waitForTimeout(3000);
        const s = await page.evaluate(() => ({ status: document.getElementById('nearby-status').textContent, list: document.getElementById('nearby-list').children.length }));
        if (joins !== 1 || s.status !== told || s.list !== 0) throw new Error(`${label}: ${JSON.stringify({ joins, ...s })}`);
      } finally {
        try { await ctx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: not shown nearby through Tor, told why, not asked again ---`);
    }

    // Stage 46: Tor Browser gives a page a blank picture for whatever it draws. The page then
    // keeps a photo as it is rather than send a blank one: no editing and no photo from the
    // camera, each said, and the photo itself still goes byte for byte.
    const BLANK_PICTURES = () => {
      const read = CanvasRenderingContext2D.prototype.getImageData;
      CanvasRenderingContext2D.prototype.getImageData = function getImageData(...args) {
        const image = read.apply(this, args);
        image.data.fill(255);
        return image;
      };
    };

    async function runBlankPicturesScenario() {
      const label = 'blank-pictures';
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({ label, hostInit: BLANK_PICTURES, guestCtxOptions: { acceptDownloads: true } });
      const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
      try {
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await sender.setInputFiles('#file-input', [{ name: 'dot.png', mimeType: 'image/png', buffer: DOT }]);
        await sender.waitForFunction(() => !document.getElementById('edit-photos').hidden, null, { timeout: 10_000 });
        await sender.click('#edit-photos');
        await sender.waitForFunction(() => !document.getElementById('notice').hidden
          && document.getElementById('notice-title').textContent === 'Photos cannot be edited in this browser', null, { timeout: 5_000 });
        if (await sender.evaluate(() => window.__epheraE2E.editor === 'shown')) throw new Error(`${label}: the editor opened on a blank picture`);
        const download = receiver.waitForEvent('download', { timeout: 20_000 });
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
        const got = await download;
        const bytes = fs.readFileSync(await got.path());
        if (got.suggestedFilename() !== 'dot.png' || !bytes.equals(DOT)) {
          throw new Error(`${label}: the photo arrived as ${got.suggestedFilename()}, ${bytes.length} bytes`);
        }

        await installFakeMedia(sender);
        await sender.click('#open-capture');
        await sender.waitForFunction(() => window.__epheraE2E.capture === 'live', null, { timeout: 15_000 });
        await sender.click('#capture-shoot');
        const told = 'This browser gives web pages a blank picture for what they draw, so no photo can be taken here. A video or a voice note can.';
        await sender.waitForFunction((t) => document.getElementById('capture-status').textContent === t, told, { timeout: 5_000 });
        await sender.waitForTimeout(500);
        const capture = await sender.evaluate(() => window.__epheraE2E.capture);
        if (capture !== 'live') throw new Error(`${label}: the camera went on to '${capture}'`);
        await sender.keyboard.press('Escape');
        await sender.waitForFunction(() => window.__epheraE2E.capture === 'closed', null, { timeout: 10_000 });
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await guestCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: with blank pictures, as in Tor Browser, a photo goes as it is and none is made blank ---`);
    }

    async function runSealedScenario() {
      const label = 'sealed';
      // Stage 45: files sealed with seven words on one page and opened on another, with no
      // room and no server: in memory and downloaded, or written straight to a picked file.
      // Wrong words, a damaged file and one that is not sealed are each refused.
      const ctx = await newContext({ acceptDownloads: true });
      const page = await ctx.newPage();
      const state = () => page.evaluate(() => ({
        seal: window.__epheraE2E.seal || '',
        open: document.getElementById('seal-view').open,
        text: document.getElementById('seal-state').textContent,
        words: document.getElementById('seal-words').textContent,
        chosen: document.getElementById('seal-chosen').textContent,
        save: document.getElementById('seal-result').hidden ? '' : document.getElementById('seal-save').textContent,
        go: !document.getElementById('seal-go').disabled,
        openGo: !document.getElementById('seal-open-go').disabled,
      }));
      const downloaded = async (action) => {
        const [download] = await Promise.all([page.waitForEvent('download', { timeout: 15_000 }), action()]);
        return { name: download.suggestedFilename(), bytes: fs.readFileSync(await download.path()) };
      };
      const typeWords = async (words) => {
        await page.fill('#seal-open-words', '');
        await page.type('#seal-open-words', words);
      };
      const note = Buffer.from('The meeting moved to Thursday, 4 pm.\n');
      try {
        await page.goto(`${appBaseUrl}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !document.getElementById('sealed-card').hidden, null, { timeout: 10_000 });
        // In memory, as on a phone: no file picker.
        await page.evaluate(() => { window.showSaveFilePicker = undefined; });

        console.log(`--- E2E (${label}): two files sealed together, held and downloaded ---`);
        await page.click('#seal-start');
        await page.setInputFiles('#seal-input', [
          { name: 'note.txt', mimeType: 'text/plain', buffer: note },
          { name: 'beach.png', mimeType: 'image/png', buffer: PNG_1PX },
        ]);
        let s = await state();
        const first = s.words.split(' ');
        if (!s.open || first.length !== 7 || !/^2 files, .+: sealed together, as one zip\.$/.test(s.chosen) || !s.go) throw new Error(`Chosen: ${JSON.stringify(s)}`);
        await page.click('#seal-new-words');
        s = await state();
        if (s.words.split(' ').length !== 7 || s.words === first.join(' ')) throw new Error(`New words: ${s.words}`);
        const words = s.words;
        const sealed = await downloaded(() => page.click('#seal-go'));
        await page.waitForFunction(() => window.__epheraE2E.seal === 'sealed', null, { timeout: 15_000 });
        s = await state();
        if (sealed.name !== 'sealed.ephera' || sealed.bytes.subarray(0, 16).toString() !== 'EPHERA SEALED 1\n'
          || !s.text.startsWith(`Sealed: sealed.ephera, `) || s.save !== 'Save again' || s.go || s.words !== words) {
          throw new Error(`Sealed: ${JSON.stringify({ name: sealed.name, head: sealed.bytes.subarray(0, 16).toString(), ...s })}`);
        }
        if (sealed.bytes.includes(note) || sealed.bytes.includes(Buffer.from('note.txt'))) throw new Error('The sealed file shows what it holds');
        const again = await downloaded(() => page.click('#seal-save'));
        if (!again.bytes.equals(sealed.bytes)) throw new Error('Save again gave other bytes');

        console.log(`--- E2E (${label}): closing lets go of everything ---`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.getElementById('seal-view').open, null, { timeout: 5_000 });
        await page.click('#seal-start');
        s = await state();
        if (s.words || s.go || s.text || s.save || s.chosen !== 'No files chosen yet.') throw new Error(`Opened again: ${JSON.stringify(s)}`);

        console.log(`--- E2E (${label}): opened with the words, and only with them ---`);
        await page.check('input[name="seal-mode"][value="open"]');
        await page.setInputFiles('#seal-open-input', [{ name: 'sealed.ephera', mimeType: 'application/octet-stream', buffer: sealed.bytes }]);
        const wrong = words.split(' ').reverse().join(' ');
        await typeWords(wrong === words ? 'acid acorn acre acts afar aged agent' : wrong);
        await page.click('#seal-open-go');
        await page.waitForFunction(() => window.__epheraE2E.seal === 'open-failed', null, { timeout: 15_000 });
        s = await state();
        if (!s.text.startsWith('These words do not open this file.')) throw new Error(`Wrong words: ${s.text}`);
        await typeWords('acid acorn zzzz ');
        s = await state();
        if (s.text !== 'Word 3 is not one Ephera uses: check it.' || s.openGo) throw new Error(`A word not on the list: ${JSON.stringify(s)}`);
        await typeWords(words.toUpperCase().split(' ').join(', '));
        await page.click('#seal-open-go');
        await page.waitForFunction(() => window.__epheraE2E.seal === 'opened', null, { timeout: 15_000 });
        s = await state();
        if (!/^Opened: “files\.zip”, .+\.$/.test(s.text) || s.save !== 'Save') throw new Error(`Opened: ${JSON.stringify(s)}`);
        const zip = await downloaded(() => page.click('#seal-save'));
        if (zip.name !== 'files.zip' || zip.bytes.readUInt32LE(0) !== 0x04034b50 || !zip.bytes.includes(note) || !zip.bytes.includes(PNG_1PX)) {
          throw new Error(`The opened zip: ${zip.name}, ${zip.bytes.length} bytes`);
        }

        console.log(`--- E2E (${label}): a file that is not sealed, and one changed on the way ---`);
        await page.setInputFiles('#seal-open-input', [{ name: 'photo.ephera', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(5000) }]);
        // The page reads the file's first bytes before it says what the file is.
        await page.waitForFunction(() => document.getElementById('seal-state').textContent !== '', null, { timeout: 5_000 });
        s = await state();
        if (s.text !== 'This is not a sealed file from Ephera.' || s.openGo) throw new Error(`Not sealed: ${JSON.stringify(s)}`);
        // A small file is one piece, checked as soon as it is opened.
        const small = Buffer.from(sealed.bytes);
        small[small.length - 40] ^= 1;
        await page.setInputFiles('#seal-open-input', [{ name: 'sealed.ephera', mimeType: 'application/octet-stream', buffer: small }]);
        await typeWords(words);
        await page.click('#seal-open-go');
        await page.waitForFunction(() => window.__epheraE2E.seal === 'open-failed', null, { timeout: 15_000 });
        s = await state();
        if (s.text !== 'This file is damaged, or was changed on the way. Ask for it again.' || s.save) throw new Error(`A small file changed on the way: ${JSON.stringify(s)}`);
        // A larger one is checked piece by piece as it is saved, and nothing is handed over.
        await page.check('input[name="seal-mode"][value="seal"]');
        await page.setInputFiles('#seal-input', [{ name: 'big.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(2_500_000) }]);
        const bigWords = (await state()).words;
        const big = await downloaded(() => page.click('#seal-go'));
        const changed = Buffer.from(big.bytes);
        changed[changed.length - 40] ^= 1;
        await page.check('input[name="seal-mode"][value="open"]');
        await page.setInputFiles('#seal-open-input', [{ name: 'sealed.ephera', mimeType: 'application/octet-stream', buffer: changed }]);
        await typeWords(bigWords);
        await page.click('#seal-open-go');
        await page.waitForFunction(() => window.__epheraE2E.seal === 'opened', null, { timeout: 15_000 });
        let refusedDownload = false;
        page.once('download', () => { refusedDownload = true; });
        await page.click('#seal-save');
        await page.waitForFunction(() => window.__epheraE2E.seal === 'open-failed', null, { timeout: 15_000 });
        await page.waitForTimeout(300);
        s = await state();
        if (refusedDownload || s.text !== 'This file is damaged, or was changed on the way. Ask for it again.') throw new Error(`Changed on the way: ${JSON.stringify({ refusedDownload, ...s })}`);
        await page.keyboard.press('Escape');

        console.log(`--- E2E (${label}): straight to a picked file, and a program in disguise ---`);
        await page.evaluate(() => {
          window.__picked = [];
          window.showSaveFilePicker = async (options) => {
            const file = { name: options.suggestedName, types: options.types || null, parts: [], closed: false, aborted: false };
            window.__picked.push(file);
            return {
              createWritable: async () => ({
                write: async (bytes) => { file.parts.push(Array.from(new Uint8Array(bytes))); },
                close: async () => { file.closed = true; },
                abort: async () => { file.aborted = true; },
              }),
            };
          };
        });
        const program = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(3000)]);
        program.writeUInt32LE(64, 60);
        program.write('PE\0\0', 64, 'latin1');
        await page.click('#seal-start');
        await page.setInputFiles('#seal-input', [{ name: 'invoice.pdf.exe', mimeType: 'application/octet-stream', buffer: program }]);
        const programWords = (await state()).words;
        await page.click('#seal-go');
        await page.waitForFunction(() => window.__epheraE2E.seal === 'sealed', null, { timeout: 15_000 });
        const picked = await page.evaluate(() => window.__picked.map((f) => ({ ...f, bytes: f.parts.flat(), parts: f.parts.length })));
        s = await state();
        if (picked.length !== 1 || picked[0].name !== 'sealed.ephera' || !picked[0].closed || !picked[0].types || s.save !== '') {
          throw new Error(`Picked: ${JSON.stringify({ ...picked[0], bytes: picked[0] && picked[0].bytes.length, ...s })}`);
        }
        const pickedSealed = Buffer.from(picked[0].bytes);
        await page.check('input[name="seal-mode"][value="open"]');
        await page.setInputFiles('#seal-open-input', [{ name: 'sealed.ephera', mimeType: 'application/octet-stream', buffer: pickedSealed }]);
        await typeWords(programWords);
        await page.click('#seal-open-go');
        await page.waitForFunction(() => window.__epheraE2E.seal === 'opened', null, { timeout: 15_000 });
        s = await state();
        if (!s.text.includes('Careful: It looks like a PDF but is a Windows program.') || s.save !== 'Save anyway') throw new Error(`The disguised file: ${JSON.stringify(s)}`);
        await page.click('#seal-save');
        await page.waitForFunction(() => window.__epheraE2E.seal === 'saved', null, { timeout: 15_000 });
        const out = await page.evaluate(() => { const f = window.__picked[1]; return { name: f.name, closed: f.closed, bytes: f.parts.flat() }; });
        if (out.name !== 'invoice.pdf.exe' || !out.closed || !Buffer.from(out.bytes).equals(program)) throw new Error(`Opened to a picked file: ${out.name}, ${out.bytes.length} bytes`);
        await page.keyboard.press('Escape');
      } finally {
        await ctx.close();
      }

      console.log(`--- E2E (${label}): more than this browser can hold, said before anything starts ---`);
      const small = await newContext({ acceptDownloads: true });
      try {
        const p = await small.newPage();
        await p.goto(`${appBaseUrl}/index.html?e2e=1&downloadLimitMb=1`, { waitUntil: 'domcontentloaded' });
        await p.evaluate(() => { window.showSaveFilePicker = undefined; });
        await p.click('#seal-start');
        await p.setInputFiles('#seal-input', [{ name: 'big.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(2 * 1024 * 1024) }]);
        await p.click('#seal-go');
        await p.waitForFunction(() => window.__epheraE2E.seal === 'seal-failed', null, { timeout: 15_000 });
        const text = await p.textContent('#seal-state');
        if (!/^Too large for this browser to hold: at most .+ at once\. Chrome or Edge on a computer can save any size\.$/.test(text)) throw new Error(`Too large: ${text}`);
      } finally {
        await small.close();
      }
      console.log(`--- E2E (${label}) PASS: sealed and opened, in memory and to a file, every refusal said ---`);
    }

    async function runWayThereScenario() {
      const label = 'way-there';
      // Stage 50: what arrives out of sight is named by a button at the foot of the screen, which
      // goes to it: first what needs an answer. It accepts nothing by itself, and is gone once
      // the offer is answered, or the message has been in view.
      const pair = await connectPair({ label, guestCtxOptions: { viewport: { width: 390, height: 640 }, reducedMotion: 'reduce' } });
      const { host, guest } = pair;
      const button = guest.locator('#way-there');
      const toTop = () => guest.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      const names = async (text) => {
        await guest.waitForFunction((t) => {
          const el = document.getElementById('way-there');
          return t ? !el.hidden && el.textContent === t : el.hidden;
        }, text, { timeout: 10_000 }).catch(async () => {
          throw new Error(`Expected the button to say "${text}": ${await button.evaluate((el) => `${el.hidden ? 'hidden' : 'shown'}, "${el.textContent}"`)}`);
        });
      };
      const inView = (text) => guest.evaluate((t) => {
        const row = Array.from(document.querySelectorAll('#transfers .transfer-in')).find((r) => r.textContent.includes(t));
        const { top, bottom } = row.querySelector('.transfer-head').getBoundingClientRect();
        return { seen: top >= 0 && bottom <= window.innerHeight, focused: document.activeElement === row };
      }, text);
      const write = async (text, once = false) => {
        await host.setChecked('#message-once', once);
        await host.fill('#message-input', text);
        await host.click('#send-message');
      };
      try {
        await names('');
        await write('Shall we meet at six?');
        await names('A message arrived');

        console.log(`--- E2E (${label}): an offer comes first, and a key held down accepts nothing ---`);
        await host.setInputFiles('#file-input', [{ name: 'map-of-the-way.png', mimeType: 'image/png', buffer: crypto.randomBytes(40_000) }]);
        await host.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await host.click('#send-file');
        await names('Files to accept or decline');
        await button.focus();
        for (let i = 0; i < 5; i += 1) await guest.keyboard.down('Enter');
        await guest.keyboard.up('Enter');
        // The offer is reached. The message is above it, and has not been in view yet.
        await guest.waitForSelector('#way-there[data-up]', { state: 'visible', timeout: 5_000 });
        await names('A message arrived');
        const at = await inView('map-of-the-way.png');
        const answered = await guest.evaluate(() => (window.__epheraE2E.offersAccepted || 0) + (window.__epheraE2E.offersDeclined || 0));
        if (!at.seen || !at.focused || answered !== 0) throw new Error(`After the button: ${JSON.stringify({ at, answered })}`);
        await button.click();
        await names('');
        if (!(await inView('Shall we meet at six?')).seen) throw new Error('The button does not reach the message');

        console.log(`--- E2E (${label}): back while the offer waits, and gone with its answer ---`);
        await toTop();
        await names('Files to accept or decline');
        await guest.evaluate(() => {
          Array.from(document.querySelectorAll('#transfers .transfer-action')).find((b) => b.textContent === 'Decline').click();
        });
        await host.waitForFunction(() => (window.__epheraE2E.offersDeclinedByPeer || 0) > 0 || /declined/i.test(document.getElementById('transfers').textContent), null, { timeout: 10_000 });
        await names('');

        console.log(`--- E2E (${label}): something to see once, and nothing left behind in the next room ---`);
        await write('The door code is 4071', true);
        await names('A message to read once');
        await guest.click('#disconnect');
        await names('');
        console.log(`--- E2E (${label}) PASS: what arrives out of sight is named, gone to and answered there ---`);
      } finally {
        await pair.hostCtx.close();
        await pair.guestCtx.close();
      }
    }

    async function runForgetScenario() {
      const label = 'forget';
      // A page nobody uses warns, then leaves the session and clears all it showed. Never
      // while a file is on its way.
      const pair = await connectPair({ label, guestExtra: '&autoReady=1&recvDelayMs=60' });
      const { host, guest } = pair;
      const idleState = (page) => page.evaluate(() => ({
        warning: window.__epheraE2E.idleWarning === true,
        shown: !document.getElementById('idle-warning').hidden,
        forgotten: window.__epheraE2E.forgotten || 0,
      }));
      try {
        await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await host.fill('#message-input', 'Before the page is left alone');
        await host.click('#send-message');
        await host.waitForFunction(() => (window.__epheraE2E.deliveredTextCount || 0) === 1, null, { timeout: 15_000 });

        console.log(`--- E2E (${label}): not while a file is on its way ---`);
        // One second unused warns and four clear: the file takes longer than that.
        await host.evaluate(() => { window.__e2eIdle = { idleMs: 1000, warnMs: 3000 }; });
        await host.setInputFiles('#file-input', [{ name: 'forget-me.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(6 * 1024 * 1024) }]);
        await host.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        const deliveredBefore = await host.evaluate(() => window.__epheraE2E.deliveredCount || 0);
        await host.click('#send-file');
        const started = Date.now();
        while ((await host.evaluate(() => window.__epheraE2E.deliveredCount || 0)) <= deliveredBefore) {
          const s = await idleState(host);
          if (s.warning || s.forgotten) throw new Error(`Warned or cleared while sending: ${JSON.stringify(s)}`);
          if (Date.now() - started > 60_000) throw new Error('The file did not arrive');
          await host.waitForTimeout(150);
        }
        if (Date.now() - started < 4_500) throw new Error(`The transfer took ${Date.now() - started} ms: too short to show anything`);
        const before = await host.evaluate(() => document.querySelectorAll('#transfers > *').length);
        if (before < 2 || (await readTransferLedgerSnapshot(host)).count < 1) throw new Error('Nothing on the page to clear');

        console.log(`--- E2E (${label}): the warning, and Keep it open ---`);
        await host.waitForFunction(() => window.__epheraE2E.idleWarning === true && !document.getElementById('idle-warning').hidden, null, { timeout: 5_000 });
        const warning = await host.textContent('#idle-warning-text');
        if (!/^Nobody has used this page for a while\. To leave nothing behind, Ephera clears it in \d+ seconds?\.$/.test(warning)) throw new Error(`Warning: ${warning}`);
        await host.click('#idle-keep');
        let s = await idleState(host);
        if (s.warning || s.shown || s.forgotten) throw new Error(`After Keep it open: ${JSON.stringify(s)}`);

        console.log(`--- E2E (${label}): left alone, it clears ---`);
        await host.waitForFunction(() => (window.__epheraE2E.forgotten || 0) === 1, null, { timeout: 10_000 });
        const after = await host.evaluate(() => ({
          rows: document.querySelectorAll('#transfers > *').length,
          notice: window.__epheraE2E.notice,
          signaling: window.__epheraE2E.signalingConnected,
          activity: document.getElementById('activity-timeline').textContent,
        }));
        const ledger = await readTransferLedgerSnapshot(host);
        if (after.rows !== 0 || after.notice !== 'Cleared because nobody was using it' || after.signaling !== false
          || after.activity.includes('forget-me') || ledger.count !== 0) {
          throw new Error(`After clearing: ${JSON.stringify({ ...after, ledger })}`);
        }
        await guest.waitForFunction(() => window.__epheraE2E.transportOpen === false, null, { timeout: 15_000 });
        // With nothing left, there is nothing to warn about.
        await host.evaluate(() => { window.__e2eIdle = { idleMs: 200, warnMs: 200 }; });
        await host.waitForTimeout(2_500);
        s = await idleState(host);
        if (s.forgotten !== 1 || s.warning) throw new Error(`A cleared page was warned or cleared again: ${JSON.stringify(s)}`);
      } finally {
        await closePair(pair);
      }
      console.log(`--- E2E (${label}) PASS: warned, kept on request, then cleared; never during a transfer ---`);
    }

    async function runDisguisedFilesScenario() {
      const label = 'disguised';
      // A program dressed as a document, a photo or anything else is called what it is
      // before the batch is accepted, and in download mode it waits for Save anyway.
      const pair = await connectPair({ label, guestExtra: '&askEachBatch=1', guestCtxOptions: { acceptDownloads: true } });
      const { host, guest } = pair;
      const TURNED = 'holiday\u202Egnp.exe';
      try {
        await guest.evaluate(() => document.getElementById('ready-download').click());
        await host.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });
        await selectAndSend(host, [
          { name: 'invoice.pdf.exe', mimeType: 'application/octet-stream', buffer: windowsProgram() },
          { name: 'report.pdf', mimeType: 'application/pdf', buffer: windowsProgram(6000) },
          { name: TURNED, mimeType: 'application/octet-stream', buffer: windowsProgram(5000) },
          { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Nothing to see here.\n') },
        ]);
        // Names are all an offer has: the PDF that is a program shows itself by its first bytes.
        const rows = await waitOfferRows(guest, 'in', (r) => r.length === 1, 'The offer', 15_000);
        if (!rows[0].outcome.includes('Careful: 2 of these files are not what their names say.')) throw new Error(`The offer: ${JSON.stringify(rows)}`);
        await clickOfferAction(guest, 0, 'Accept');
        await guest.waitForFunction(() => (window.__epheraE2E.disguised || []).length === 3 && (window.__epheraE2E.downloadsOffered || 0) === 1, null, { timeout: 20_000 });
        const s = await guest.evaluate(() => ({
          held: window.__epheraE2E.downloadsHeld || 0,
          offered: window.__epheraE2E.downloadsOffered || 0,
          disguised: window.__epheraE2E.disguised,
          rows: Array.from(document.querySelectorAll('#transfers .transfer-in')).filter((r) => !r.hidden && !r.querySelector('.offer')).map((r) => ({
            title: r.querySelector('.transfer-title').textContent,
            outcome: r.querySelector('.transfer-outcome').textContent,
            actions: Array.from(r.querySelectorAll('.transfer-action')).map((b) => b.textContent),
          })),
        }));
        const rowOf = (title) => s.rows.find((r) => r.title === title) || {};
        const HELD = ' It has not been downloaded: press Save anyway to keep it, only if you trust the person who sent it.';
        const want = [
          ['invoice.pdf.exe', `Careful: It looks like a PDF but is a Windows program.${HELD}`],
          ['report.pdf', `Careful: It looks like a PDF but is a Windows program.${HELD}`],
          ['holidaygnp.exe', `Careful: Its name was made to read differently: it is really “holidaygnp.exe”, a Windows program.${HELD}`],
        ];
        for (const [title, outcome] of want) {
          const row = rowOf(title);
          if (row.outcome !== outcome || !(row.actions || []).includes('Save anyway')) throw new Error(`${title}: ${JSON.stringify(row)}`);
        }
        if (s.held !== 3 || s.offered !== 1 || (rowOf('notes.txt').outcome || '').startsWith('Careful')) throw new Error(`Downloads: ${JSON.stringify(s)}`);
        // Stage 50: they are further down than the page shows, and the button to them says so.
        await guest.waitForFunction(() => { const b = document.getElementById('way-there'); return !b.hidden && b.textContent === 'A file to check'; }, null, { timeout: 5_000 });
        const [download] = await Promise.all([
          guest.waitForEvent('download', { timeout: 10_000 }),
          guest.evaluate(() => {
            const row = Array.from(document.querySelectorAll('#transfers .transfer-in')).find((r) => r.querySelector('.transfer-title').textContent === 'report.pdf');
            Array.from(row.querySelectorAll('.transfer-action')).find((b) => b.textContent === 'Save anyway').click();
          }),
        ]);
        if (download.suggestedFilename() !== 'report.pdf') throw new Error(`Saved anyway as ${download.suggestedFilename()}`);
      } finally {
        await closePair(pair);
      }
      console.log(`--- E2E (${label}) PASS: disguised names told before accepting, all three disguised files held until Save anyway ---`);
    }

    // Stage 40: the code as four words, camera and voice, black out and crop, plain names,
    // a file's fingerprint checked on its own, and the quick exit.
    async function installFakeMedia(page) {
      await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 480;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        setInterval(() => {
          ctx.fillStyle = `hsl(${(frame += 7) % 360} 70% 50%)`;
          ctx.fillRect(0, 0, 640, 480);
        }, 40);
        window.__fakeTracks = [];
        navigator.mediaDevices.getUserMedia = async (want) => {
          const tracks = [];
          if (want.video) tracks.push(...canvas.captureStream(25).getVideoTracks());
          if (want.audio) {
            const audio = new AudioContext();
            const tone = audio.createOscillator();
            const out = audio.createMediaStreamDestination();
            tone.connect(out);
            tone.start();
            tracks.push(...out.stream.getAudioTracks());
          }
          window.__fakeTracks.push(...tracks);
          return new MediaStream(tracks);
        };
      });
    }

    // A PNG drawn in the page: white, with a blue square at (300, 200) to (380, 280) when asked.
    async function makePng(page, width, height, square) {
      const b64 = await page.evaluate(async ([w, h, sq]) => {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, w, h);
        if (sq) {
          ctx.fillStyle = '#00f';
          ctx.fillRect(300, 200, 80, 80);
        }
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let text = '';
        for (const byte of bytes) text += String.fromCharCode(byte);
        return btoa(text);
      }, [width, height, square]);
      return Buffer.from(b64, 'base64');
    }

    // A picture's size and its colours at the points asked, as the receiving page sees them.
    function readPixels(page, buffer, points) {
      return page.evaluate(async ([b64, pts]) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes]));
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        return {
          width: bitmap.width,
          height: bitmap.height,
          colours: pts.map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3))),
        };
      }, [buffer.toString('base64'), points]);
    }

    async function dragOn(page, selector, from, to) {
      const box = await page.locator(selector).boundingBox();
      const at = ([fx, fy]) => [box.x + fx * box.width, box.y + fy * box.height];
      const [x0, y0] = at(from);
      const [x1, y1] = at(to);
      await page.mouse.move(x0, y0);
      await page.mouse.down();
      await page.mouse.move(x1, y1, { steps: 6 });
      await page.mouse.up();
    }

    async function runCaptureAndPrivacyToolsScenario() {
      const label = 'capture-and-tools';
      const pair = await connectPair({ label, guestCtxOptions: { acceptDownloads: true } });
      const { host: sender, guest: receiver } = pair;
      const downloads = [];
      receiver.on('download', (download) => downloads.push(download));
      const received = async (n) => {
        const deadline = Date.now() + 30_000;
        while (downloads.length < n) {
          if (Date.now() > deadline) throw new Error(`${downloads.length} of ${n} files arrived`);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const got = downloads.splice(0, n);
        return Promise.all(got.map(async (d) => ({ name: d.suggestedFilename(), bytes: fs.readFileSync(await d.path()) })));
      };
      const sendNow = async () => {
        await sender.waitForFunction(() => !document.getElementById('send-file').disabled, null, { timeout: 10_000 });
        await sender.evaluate(() => document.getElementById('send-file').click());
      };
      const capture = (state) => sender.waitForFunction((s) => window.__epheraE2E.capture === s, state, { timeout: 15_000 });
      try {
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): the security code reads as the same four words on both devices ---`);
        const words = [];
        for (const page of [sender, receiver]) {
          const handle = await page.waitForFunction(() => window.__epheraE2E.securityWords || false, null, { timeout: 10_000 });
          const shown = await page.evaluate(() => !document.getElementById('security-words').hidden && document.getElementById('security-words-value').textContent);
          words.push([await handle.jsonValue(), shown]);
        }
        if (words[0][0] !== words[1][0] || words[0][0] !== words[0][1] || !/^[a-z]{3,5}( [a-z]{3,5}){3}$/.test(words[0][0])) {
          throw new Error(`Words: ${JSON.stringify(words)}`);
        }

        console.log(`--- E2E (${label}): a photo and a voice note made in the page, sent with nothing else in them ---`);
        await installFakeMedia(sender);
        await sender.click('#open-capture');
        await capture('live');
        await sender.click('#capture-shoot');
        await capture('review');
        await sender.click('#capture-use');
        await capture('used');
        await sender.click('#capture-view .segmented label:nth-child(3)');
        await capture('live');
        await sender.click('#capture-shoot');
        await capture('recording');
        await sender.waitForTimeout(1500);
        await sender.click('#capture-shoot');
        await capture('review');
        await sender.click('#capture-use');
        await capture('used');
        // An Esc that closes the camera is not half of a quick exit.
        await sender.keyboard.press('Escape');
        await sender.keyboard.press('Escape');
        await capture('closed');
        await sender.waitForTimeout(300);
        const afterClose = await sender.evaluate(() => ({
          url: location.href,
          live: window.__fakeTracks.filter((t) => t.readyState === 'live').length,
          summary: document.getElementById('send-selection-summary').textContent,
        }));
        if (!afterClose.url.startsWith('http') || afterClose.live !== 0 || !afterClose.summary.startsWith('2 files ready to send')) {
          throw new Error(`After the camera: ${JSON.stringify(afterClose)}`);
        }
        await sendNow();
        const [photo, voice] = (await received(2)).sort((x, y) => x.name.localeCompare(y.name));
        const jpeg = photo.bytes;
        if (photo.name !== 'photo-1.jpg' || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg.includes(Buffer.from('Exif'))) {
          throw new Error(`The photo: ${photo.name}, ${jpeg.length} bytes`);
        }
        const head = voice.bytes.subarray(0, 12);
        const recording = head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) || head.includes(Buffer.from('ftyp')) || head.subarray(0, 4).toString('latin1') === 'OggS';
        if (!/^voice-1\.(webm|m4a|ogg)$/.test(voice.name) || !recording || voice.bytes.length < 500) {
          throw new Error(`The voice note: ${voice.name}, ${voice.bytes.length} bytes`);
        }

        console.log(`--- E2E (${label}): blacked out and cropped on the sending device, and a smaller copy ---`);
        const chart = await makePng(sender, 400, 300, true);
        const wide = await makePng(sender, 3000, 2000, false);
        await sender.setInputFiles('#file-input', [
          { name: 'chart.png', mimeType: 'image/png', buffer: chart },
          { name: 'wide.png', mimeType: 'image/png', buffer: wide },
        ]);
        await sender.waitForFunction(() => !document.getElementById('edit-photos').hidden, null, { timeout: 10_000 });
        await sender.click('#edit-photos');
        await sender.waitForFunction(() => window.__epheraE2E.editor === 'shown', null, { timeout: 10_000 });
        await dragOn(sender, '#editor-canvas', [0.1, 0.1], [0.5, 0.5]);
        await sender.waitForFunction(() => window.__epheraE2E.editorDrawn === 1, null, { timeout: 5_000 });
        await sender.click('#editor-view .segmented label:nth-child(2)');
        await dragOn(sender, '#editor-canvas', [0.05, 0.05], [0.95, 0.95]);
        await sender.waitForFunction(() => window.__epheraE2E.editorDrawn === 2, null, { timeout: 5_000 });
        await sender.click('#editor-next');
        await sender.waitForFunction(() => window.__epheraE2E.editor === 'shown', null, { timeout: 10_000 });
        await sender.check('#editor-smaller');
        await sender.click('#editor-done');
        await sender.waitForFunction(() => window.__epheraE2E.editor === 'closed', null, { timeout: 20_000 });
        await sendNow();
        const edited = (await received(2)).sort((x, y) => x.name.localeCompare(y.name));
        // Cropped to (20, 15)-(380, 285): the box (40, 30)-(200, 150) sits at (20, 15)-(180, 135).
        const one = await readPixels(receiver, edited[0].bytes, [[100, 75], [330, 240], [250, 40]]);
        const two = await readPixels(receiver, edited[1].bytes, [[1000, 600]]);
        const near = (n, want) => Math.abs(n - want) <= 3;
        const is = (c, rgb) => c.every((v, i) => Math.abs(v - rgb[i]) <= 8);
        if (edited[0].name !== 'chart.png' || !near(one.width, 360) || !near(one.height, 270)
          || !is(one.colours[0], [0, 0, 0]) || !is(one.colours[1], [0, 0, 255]) || !is(one.colours[2], [255, 255, 255])) {
          throw new Error(`The edited photo: ${edited[0].name} ${JSON.stringify(one)}`);
        }
        if (edited[1].name !== 'wide.png' || two.width !== 2048 || two.height !== 1365 || !is(two.colours[0], [255, 255, 255])) {
          throw new Error(`The smaller photo: ${edited[1].name} ${JSON.stringify(two)}`);
        }

        console.log(`--- E2E (${label}): plain names hide what files are called ---`);
        await sender.check('#plain-names');
        await sender.setInputFiles('#file-input', [
          { name: 'Letter to Sam.txt', mimeType: 'text/plain', buffer: Buffer.from('Dear Sam\n') },
          { name: 'holiday.png', mimeType: 'image/png', buffer: PNG_1PX },
        ]);
        await sendNow();
        const plain = (await received(2)).map((f) => f.name).sort();
        if (plain.join() !== 'file-1.txt,photo-1.png') throw new Error(`Plain names: ${plain}`);
        await sender.uncheck('#plain-names');

        console.log(`--- E2E (${label}): a file's fingerprint, checked with no transfer ---`);
        const loose = crypto.randomBytes(200_000);
        const hex = crypto.createHash('sha256').update(loose).digest('hex');
        await receiver.setInputFiles('#fingerprint-file', { name: 'from-a-usb-stick.bin', mimeType: 'application/octet-stream', buffer: loose });
        await receiver.waitForFunction((h) => window.__epheraE2E.checkedFingerprint === h, hex, { timeout: 15_000 });
        await receiver.click('#advanced-panel > summary');
        await receiver.click('#fingerprint-panel > summary');
        const changed = `${hex.slice(0, 63)}${hex.endsWith('0') ? '1' : '0'}`;
        const verdicts = [];
        for (const typed of [hex.slice(0, 16).toUpperCase().match(/.{4}/g).join(' '), hex, changed, 'not a fingerprint']) {
          await receiver.fill('#fingerprint-compare', typed);
          verdicts.push(await receiver.evaluate(() => window.__epheraE2E.fingerprintVerdict));
        }
        if (verdicts.join() !== 'ok,ok,warn,invalid') throw new Error(`Fingerprint verdicts: ${verdicts}`);

        console.log(`--- E2E (${label}): Esc once does nothing, Esc twice leaves at once ---`);
        await receiver.locator('body').click({ position: { x: 5, y: 5 } });
        const before = await receiver.evaluate(() => history.length);
        await receiver.keyboard.press('Escape');
        await receiver.waitForTimeout(900);
        await receiver.keyboard.press('Escape');
        await receiver.waitForTimeout(300);
        if (receiver.url() === 'about:blank') throw new Error('Two Esc presses far apart left the page');
        await receiver.keyboard.press('Escape');
        await receiver.keyboard.press('Escape');
        await receiver.waitForURL('about:blank', { timeout: 10_000 });
        const after = await receiver.evaluate(() => history.length);
        if (after !== before) throw new Error(`History: ${before} entries before, ${after} after`);
        await sender.waitForFunction(() => document.getElementById('activity-panel').textContent.includes('The other device left the room'), null, { timeout: 10_000 });
      } finally {
        await closePair(pair);
      }
      console.log(`--- E2E (${label}) PASS: four words alike, photo and voice made in the page, blacked out and cropped, plain names, fingerprint checked, quick exit ---`);
    }

    async function runAdvancedPanelScenario() {
      const label = 'advanced-panel';
      // Stage 42: every control under "Advanced settings and diagnostics", used as a person
      // would, and each readout held against what the connection really is. What is copied is
      // read back from the clipboard, and what is saved from the download.
      const pair = await connectPair({
        label,
        hostCtxOptions: { permissions: ['clipboard-read', 'clipboard-write'], acceptDownloads: true },
        guestCtxOptions: { acceptDownloads: true },
      });
      const { host, guest, roomId, roomJoinKey } = pair;
      const contexts = [];
      const read = (page, id) => page.evaluate((i) => document.getElementById(i).textContent, id);
      const copied = (page) => page.evaluate(() => navigator.clipboard.readText());
      const exactly = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
      const openPanel = (page) => page.evaluate(() => {
        for (const d of document.querySelectorAll('#advanced-panel, #advanced-panel details')) d.open = true;
      });
      const waitText = async (page, id, re, timeout = 10_000) => {
        try {
          await page.waitForFunction(
            ({ i, source, flags }) => new RegExp(source, flags).test(document.getElementById(i).textContent),
            { i: id, source: re.source, flags: re.flags },
            { timeout },
          );
        } catch {
          throw new Error(`#${id} never read ${re}: ${JSON.stringify(await read(page, id))}`);
        }
      };
      // Connection details, a line for each device.
      const waitLines = async (page, id, re, count) => {
        try {
          await page.waitForFunction(({ i, source, n }) => {
            const all = Array.from(document.querySelectorAll(`#${i} .device-line`), (l) => l.textContent);
            return all.length === n && all.every((l) => new RegExp(source).test(l));
          }, { i: id, source: re.source, n: count }, { timeout: 15_000 });
        } catch {
          const all = await page.evaluate((i) => Array.from(document.querySelectorAll(`#${i} .device-line`), (l) => l.textContent), id);
          throw new Error(`#${id} never had ${count} lines like ${re}: ${JSON.stringify(all)}`);
        }
      };
      const statistics = async (page, devices) => {
        await page.waitForFunction((n) => {
          try { return JSON.parse(document.getElementById('diagnostics').textContent).devices.length === n; } catch { return false; }
        }, devices, { timeout: 10_000 });
        return JSON.parse(await read(page, 'diagnostics'));
      };
      const setIce = async (json) => {
        await host.fill('#ice-servers-json', json);
        await host.dispatchEvent('#ice-servers-json', 'change');
      };
      const joinLinkParts = () => host.evaluate(() => {
        const url = new URL(document.getElementById('join-link').value);
        return { query: url.search, hash: Object.fromEntries(new URLSearchParams(url.hash.slice(1))) };
      });
      const activity = () => host.evaluate(() => ({
        count: document.getElementById('activity-count').textContent,
        rows: Array.from(document.querySelectorAll('#activity-timeline .activity-item'),
          (r) => [r.querySelector('.activity-kind').textContent, r.querySelector('.activity-msg').textContent]),
      }));
      const saved = async (button) => {
        const download = host.waitForEvent('download', { timeout: 10_000 });
        await host.click(button);
        const file = await download;
        return { name: file.suggestedFilename(), text: fs.readFileSync(await file.path(), 'utf8') };
      };
      const lineCount = (n, what) => (n === 1 ? `1 activity line${what}` : `${n} activity lines${what}`);
      const peerLine = /Peer ready · protocol: v\d+, compatible · route: (?:direct|relay)$/;
      const cryptoLine = /Passphrase on both devices · quantum-safe keys \(ML-KEM-768 with X25519\) · verified on both devices$/;
      try {
        console.log(`--- E2E (${label}): connection details for one device ---`);
        await openPanel(host);
        await guest.evaluate(() => document.getElementById('ready-download').click());
        await waitText(host, 'state-signaling', /^signaling: connected$/);
        await waitText(host, 'state-p2p', /^p2p: connected$/);
        await waitText(host, 'state-ready', /^peer: ready$/);
        await waitText(host, 'state-crypto', /^crypto: passphrase \+ quantum-safe, verified$/);
        await waitText(host, 'state-owner', /^role: owner$/);
        await waitText(guest, 'state-owner', /^role: peer$/);
        await waitText(guest, 'state-ready', /^peer: not ready$/);
        await waitLines(host, 'peer-state', new RegExp(`^${peerLine.source}`), 1);
        await waitLines(host, 'crypto-state', new RegExp(`^${cryptoLine.source}`), 1);
        await waitLines(guest, 'peer-state', /^Peer not ready · protocol: v\d+, compatible · route: (?:direct|relay)$/, 1);
        const authority = await Promise.all([host, guest].map((page) => read(page, 'room-authority')));
        const owner = /^role: owner · room owner: (\S+) · this device: (\S+)$/.exec(authority[0]);
        const other = /^role: peer · room owner: (\S+) · this device: (\S+)$/.exec(authority[1]);
        if (!owner || !other || owner[1] !== owner[2] || other[1] !== owner[1] || other[2] === owner[1]) {
          throw new Error(`Room owner lines: ${JSON.stringify(authority)}`);
        }

        console.log(`--- E2E (${label}): live statistics, copied as shown, and gone when switched off ---`);
        await host.check('#enable-diagnostics');
        const stats = await statistics(host, 1);
        const [one] = stats.devices;
        const here = stats.page;
        if (stats.v !== 2 || here.signaling !== 'connected' || here.cryptoMode !== 'passphrase' || here.withoutInternet !== false
          || here.transfersPaused !== false || here.addressHidden !== false || here.iceRelayOnly !== false
          || one.device !== 1 || !one.transportOpen || !one.peerReady || one.security !== 'verified' || !one.quantumSafe
          || !one.passphraseVerified || one.peerCryptoMode !== 'passphrase' || !one.capabilitiesCompatible
          || one.peerProtocolVersion !== here.protocolVersion || !/^(?:direct|relay)$/.test(one.route)
          || !one.channel || one.channel.readyState !== 'open' || !one.pc || one.pc.connectionState !== 'connected') {
          throw new Error(`Statistics for one device: ${JSON.stringify(stats)}`);
        }
        const raw = await read(host, 'diagnostics');
        if (/"(?:address|relatedAddress|ip|port|url|urls|username|credential)"|\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(raw)) {
          throw new Error(`The statistics show an address: ${raw}`);
        }
        await host.click('#copy-diagnostics');
        await waitText(host, 'status', /^Diagnostics copied$/);
        const pasted = JSON.parse(await copied(host));
        if (pasted.v !== 2 || pasted.devices.length !== 1 || pasted.devices[0].security !== 'verified') {
          throw new Error(`Copied statistics: ${JSON.stringify(pasted)}`);
        }
        await host.uncheck('#enable-diagnostics');
        await host.waitForTimeout(1_500);
        const off = await host.evaluate(() => [document.getElementById('diagnostics').textContent, document.getElementById('copy-diagnostics').disabled]);
        if (off[0] !== '' || off[1] !== true) throw new Error(`Statistics switched off: ${JSON.stringify(off)}`);

        console.log(`--- E2E (${label}): a file sent at priority 7 arrives whole ---`);
        await host.fill('#send-weight', '7');
        await waitText(host, 'send-weight-value', /^7$/);
        const body = crypto.randomBytes(256 * 1024);
        const arrived = guest.waitForEvent('download', { timeout: 30_000 });
        await selectAndSend(host, [{ name: 'priority.bin', mimeType: 'application/octet-stream', buffer: body }]);
        const file = await arrived;
        if (!fs.readFileSync(await file.path()).equals(body)) throw new Error('The file sent at priority 7 did not arrive whole');
        const weight = await host.evaluate(() => window.__epheraE2E.lastSendWeight);
        if (weight !== 7) throw new Error(`Sent at priority ${weight}, not 7`);

        console.log(`--- E2E (${label}): the activity list searched, filtered, copied, saved and cleared ---`);
        await host.fill('#activity-search', 'route:');
        let shown = await activity();
        let counted = /^Showing (\d+)\/(\d+)$/.exec(shown.count);
        if (!counted || Number(counted[1]) !== 1 || shown.rows.length !== 1 || !/^Route: (?:direct|through a relay)$/.test(shown.rows[0][1])
          || !(Number(counted[2]) > 5)) {
          throw new Error(`Activity searched for the route: ${JSON.stringify(shown)}`);
        }
        await host.click('#copy-activity');
        await waitText(host, 'status', /^Copied 1 activity line$/);
        const copiedLine = await copied(host);
        if (!/^\[[^\]]+\] \[conn\] Route: (?:direct|through a relay)$/.test(copiedLine)) throw new Error(`Copied activity: ${JSON.stringify(copiedLine)}`);
        await host.fill('#activity-search', '');
        await host.click('#activity-kinds-none');
        shown = await activity();
        if (shown.rows.length || !/^Showing 0\/\d+$/.test(shown.count)) throw new Error(`Activity with no kind: ${JSON.stringify(shown)}`);
        await host.click('#copy-activity');
        await waitText(host, 'status', /^No visible activity to copy$/);
        await host.check('#activity-kind-conn');
        shown = await activity();
        if (!shown.rows.length || shown.rows.some(([kind]) => kind !== 'conn')) throw new Error(`Connection activity only: ${JSON.stringify(shown)}`);
        const text = await saved('#download-activity-txt');
        const textLines = text.text.trimEnd().split('\n');
        if (!/^ephera-activity-\d{8}-\d{6}\.txt$/.test(text.name) || textLines.some((l) => !/^\[[^\]]+\] \[conn\] \S/.test(l))) {
          throw new Error(`Saved as text: ${JSON.stringify(text)}`);
        }
        await waitText(host, 'status', exactly(`Downloaded ${lineCount(textLines.length, ' as TXT')}`));
        await host.click('#activity-kinds-all');
        await host.uncheck('#activity-kind-status');
        const json = await saved('#download-activity-json');
        const exported = JSON.parse(json.text);
        const kinds = exported.filters.kinds;
        if (!/^ephera-activity-\d{8}-\d{6}\.json$/.test(json.name) || exported.visibleCount !== exported.entries.length || exported.visibleCount < 2
          || kinds.status !== false || !kinds.conn || !kinds.transfer || exported.entries.some((e) => e.kind === 'status' || !e.message)) {
          throw new Error(`Saved as JSON: ${json.text}`);
        }
        await waitText(host, 'status', exactly(`Downloaded ${lineCount(exported.visibleCount, ' as JSON')}`));
        await host.click('#activity-kinds-all');
        await host.click('#clear-activity');
        shown = await activity();
        if (!shown.rows.length || shown.rows[0][1] !== 'Activity timeline cleared' || shown.rows.some(([, msg]) => msg.startsWith('Route:'))) {
          throw new Error(`Activity after Clear: ${JSON.stringify(shown)}`);
        }

        console.log(`--- E2E (${label}): network settings, and what the line under them says ---`);
        // Without a TURN server, the line names what is left when there is no direct route:
        // Ephera's relay where the server runs one (Stage 43), and otherwise nothing.
        const epheraRelay = await host.evaluate(async () => (await (await fetch('/runtime-config', { cache: 'no-store' })).json()).relay === true);
        const noTurn = epheraRelay ? 'Ephera’s relay when there is no direct route' : 'STUN only, no TURN relay';
        const iceBefore = await read(host, 'ice-state');
        if (!new RegExp(`^ICE servers: \\d+ · (?:server default|built-in default) · (?:TURN relay available|${noTurn})$`).test(iceBefore)) {
          throw new Error(`Network line: ${iceBefore}`);
        }
        await setIce('[{"urls":"stun:stun.example.test:3478"}]');
        await waitText(host, 'ice-state', exactly(`ICE servers: 1 · custom · ${noTurn}`));
        await host.check('#include-ice-link');
        let parts = await joinLinkParts();
        if (!String(parts.hash.iceServers).includes('stun:stun.example.test:3478') || /ice/i.test(parts.query)) {
          throw new Error(`Invite link with the network setup: ${JSON.stringify(parts)}`);
        }
        await host.check('#ice-relay-only');
        await waitText(host, 'ice-state', exactly(epheraRelay ? 'No TURN server: connections go through Ephera’s relay' : 'Relay-only policy requires a configured TURN server'));
        await waitText(host, 'status', /^ICE policy updated \(reconnect to apply\)$/);
        if ((await joinLinkParts()).hash.icePolicy !== 'relay') throw new Error('The invite link does not ask for the relay only');
        await setIce('[{"urls":"turn:turn.example.test:3478","username":"u","credential":"p"}]');
        await waitText(host, 'ice-state', /^ICE servers: 1 · custom · TURN relay available · relay only$/);
        await setIce('[{');
        await waitText(host, 'ice-state', /^Invalid ICE servers JSON$/);
        await host.uncheck('#ice-relay-only');
        await host.uncheck('#include-ice-link');
        await setIce('');
        await waitText(host, 'ice-state', exactly(iceBefore));
        parts = await joinLinkParts();
        if (parts.hash.iceServers || parts.hash.icePolicy) throw new Error(`The network setup stayed in the invite link: ${JSON.stringify(parts)}`);
        await waitText(host, 'state-p2p', /^p2p: connected$/);

        console.log(`--- E2E (${label}): room controls on a fresh page, which then joins as a second device ---`);
        await addSeat(host, 3);
        await host.click('#copy-invite-package');
        await waitText(host, 'status', /^Invite copied$/);
        const invite = await copied(host);
        if (!invite.includes(`Room ID: ${roomId}\n`) || !invite.includes(`Room Auth Key: ${roomJoinKey}\n`) || !invite.includes('Passphrase: e2e-passphrase')) {
          throw new Error(`Invite text: ${invite}`);
        }
        const thirdCtx = await newContext();
        contexts.push(thirdCtx);
        const third = await thirdCtx.newPage();
        await third.goto(`${appBaseUrl}/index.html?e2e=1`, { waitUntil: 'domcontentloaded' });
        await openPanel(third);
        await waitText(third, 'peer-state', /^Not connected$/);
        await waitText(third, 'crypto-state', /^No passphrase on this device$/);
        await third.click('#generate-room-id');
        await third.click('#generate-room-join-key');
        const made = await third.evaluate(() => ({
          id: document.getElementById('room-id').value,
          key: document.getElementById('room-join-key').value,
          link: document.getElementById('join-link').value,
        }));
        const madeLink = made.link ? new URL(made.link) : null;
        if (!/^[0-9a-f]{4}(?:-[0-9a-f]{4}){7}$/.test(made.id) || !/^[0-9a-f]{48}$/.test(made.key) || !madeLink
          || madeLink.searchParams.get('roomId') !== made.id || new URLSearchParams(madeLink.hash.slice(1)).get('roomJoinKey') !== made.key) {
          throw new Error(`Generated room values: ${JSON.stringify(made)}`);
        }
        await third.fill('#room-id', '');
        await third.fill('#room-join-key', '');
        await third.click('#launchpad-join');
        await waitText(third, 'status', /^Enter the room ID first$/);
        await third.fill('#room-id', made.id);
        await third.click('#launchpad-join');
        await waitText(third, 'status', /^Enter the join key first$/);
        await third.fill('#invite-package-input', invite);
        await third.click('#apply-invite-package');
        await waitText(third, 'status', /^Invite read$/);
        await waitText(third, 'invite-package-state', /^Invite read\.$/);
        const filled = await third.evaluate(() => ['room-id', 'room-join-key', 'passphrase'].map((i) => document.getElementById(i).value));
        if (filled.join() !== [roomId, roomJoinKey, 'e2e-passphrase'].join()) throw new Error(`Filled from the invite: ${JSON.stringify(filled)}`);
        await third.click('#launchpad-join');
        await waitLinkVerified(third);
        await waitDevices(host, 2, 'Two devices');
        await waitText(host, 'state-p2p', /^p2p: 2 of 2 connected$/);
        await waitText(host, 'state-ready', /^peer: 1 of 2 ready$/);
        await third.evaluate(() => document.getElementById('ready-download').click());
        await waitText(host, 'state-ready', /^peer: 2 of 2 ready$/);
        await waitText(host, 'state-crypto', /^crypto: passphrase \+ quantum-safe, verified$/);
        await waitLines(host, 'peer-state', new RegExp(`^[^:]+: ${peerLine.source}`), 2);
        await waitLines(host, 'crypto-state', new RegExp(`^[^:]+: ${cryptoLine.source}`), 2);
        const named = await host.evaluate(() => ['peer-state', 'crypto-state'].map((i) => Array.from(
          document.querySelectorAll(`#${i} .device-line > span[translate="no"]`), (s) => s.textContent)));
        if (named[0].length !== 2 || new Set(named[0]).size !== 2 || named[0].join() !== named[1].join()) {
          throw new Error(`Devices named in Connection details: ${JSON.stringify(named)}`);
        }
        await host.check('#enable-diagnostics');
        const both = await statistics(host, 2);
        if (both.devices.map((d) => d.device).join() !== '1,2'
          || both.devices.some((d) => d.security !== 'verified' || !d.transportOpen || !d.peerReady || !d.quantumSafe)) {
          throw new Error(`Statistics for two devices: ${JSON.stringify(both)}`);
        }
        await host.uncheck('#enable-diagnostics');
        await third.evaluate(() => document.getElementById('disconnect').click());
        await waitText(third, 'peer-state', /^Not connected$/);
        await waitText(third, 'crypto-state', /^No passphrase on this device$/);
        await waitDevices(host, 1, 'One device again');
        await waitText(host, 'state-p2p', /^p2p: connected$/);
        await waitLines(host, 'peer-state', new RegExp(`^${peerLine.source}`), 1);

        console.log(`--- E2E (${label}): a file's fingerprint, copied whole, and the browser check ---`);
        const sample = Buffer.from('Ephera fingerprint sample\n');
        await host.setInputFiles('#fingerprint-file', { name: 'sample.txt', mimeType: 'text/plain', buffer: sample });
        await host.waitForFunction(() => !document.getElementById('fingerprint-copy').hidden, null, { timeout: 10_000 });
        await host.click('#fingerprint-copy');
        await waitText(host, 'fingerprint-copy', /^Copied$/);
        const fingerprint = await copied(host);
        if (fingerprint !== crypto.createHash('sha256').update(sample).digest('hex')) throw new Error(`Copied fingerprint: ${fingerprint}`);
        await waitText(host, 'fingerprint-copy', /^Copy$/, 5_000);
        const check = await host.evaluate(() => {
          const yes = (v) => (v ? 'Yes' : 'No');
          return {
            shown: ['secure', 'folder', 'webrtc', 'clipboard'].map((k) => document.getElementById(`preflight-${k}-state`).textContent),
            real: [
              yes(window.isSecureContext),
              yes(window.isSecureContext && typeof window.showDirectoryPicker === 'function'),
              yes(typeof RTCPeerConnection === 'function'),
              yes(!!(navigator.clipboard && typeof navigator.clipboard.writeText === 'function')),
            ],
            summary: document.getElementById('preflight-summary').textContent,
          };
        });
        const summary = check.real[1] === 'No' ? 'Ready (files arrive as downloads)'
          : (check.real[3] === 'No' ? 'Core ok (clipboard limited)' : 'All core capabilities available');
        if (check.shown.join() !== check.real.join() || check.summary !== summary) throw new Error(`Browser check: ${JSON.stringify(check)}`);

        console.log(`--- E2E (${label}): the readouts in Hindi, and back ---`);
        const readouts = ['state-signaling', 'state-p2p', 'state-ready', 'state-crypto', 'state-owner', 'peer-state', 'crypto-state',
          'ice-state', 'room-authority', 'activity-count', 'preflight-summary', 'preflight-secure-state'];
        const textsOf = (page) => page.evaluate((ids) => ids.map((i) => {
          const el = document.getElementById(i).cloneNode(true);
          for (const kept of el.querySelectorAll('[translate="no"]')) kept.remove();
          return el.textContent;
        }), readouts);
        const english = await textsOf(host);
        await host.click('#language-switch');
        await host.waitForFunction(() => document.documentElement.lang === 'hi' && !document.documentElement.classList.contains('translating'), null, { timeout: 10_000 });
        const hindi = await textsOf(host);
        const left = hindi.map((t, i) => [readouts[i], t, t.split(owner[1]).join('').replace(/\b(?:crypto|p2p|ICE|TURN|STUN|ML-KEM-768|X25519|Ephera|v\d+)\b/g, '')])
          .filter(([, t, rest]) => !/[\u0900-\u097F]/.test(t) || /[A-Za-z]{2,}/.test(rest));
        if (left.length) throw new Error(`Readouts left in English: ${JSON.stringify(left)}`);
        await host.click('#language-switch');
        await host.waitForFunction(() => document.documentElement.lang === 'en' && !document.documentElement.classList.contains('translating'), null, { timeout: 10_000 });
        const back = await textsOf(host);
        const changed = readouts.filter((id, i) => id !== 'activity-count' && back[i] !== english[i]);
        if (changed.length) throw new Error(`Not the same in English again: ${JSON.stringify(changed.map((id) => [id, english[readouts.indexOf(id)], back[readouts.indexOf(id)]]))}`);
      } finally {
        await closePair(pair);
        for (const ctx of contexts) {
          try { await ctx.close(); } catch {}
        }
      }
      console.log(`--- E2E (${label}) PASS: readouts true for one device and for two, statistics, priority, activity, network, room controls, fingerprint, browser check, Hindi ---`);
    }

    async function runHindiScenario() {
      const label = 'hindi';
      // Stage 42: the page in Hindi. The sender asks for it in the address; the receiver's
      // browser is set to Hindi and gets it by itself. What people named and typed is never
      // translated: a file called "Send" and a message "Send" arrive as they were. Changing
      // the language in the middle of a session leaves the connection and the rows alone.
      const hi = (await import(require('url').pathToFileURL(path.join(__dirname, '..', 'client', 'lang', 'hi.js')).href)).default;
      const { host: sender, guest: receiver, hostCtx, guestCtx } = await connectPair({
        label,
        hostExtra: '&lang=hi',
        guestExtra: '&askEachBatch=1',
        guestCtxOptions: { locale: 'hi-IN', acceptDownloads: true },
      });
      const errors = [];
      for (const [who, page] of [['sender', sender], ['receiver', receiver]]) {
        page.on('pageerror', (err) => errors.push(`${who}: ${err.message}`));
        page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`${who}: ${msg.text()}`); });
      }
      // Visible lines of plain English, and hints in the fields, outside what people named or
      // typed.
      const englishLeft = (page) => page.evaluate(() => {
        const app = document.querySelector('main.app');
        const texts = [...app.querySelectorAll('[placeholder]')].filter((el) => el.checkVisibility()).map((el) => el.placeholder);
        const walker = document.createTreeWalker(app, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const el = node.parentElement;
          if (!el.closest('[translate="no"], script, style, textarea') && el.checkVisibility()) texts.push(node.data.trim());
        }
        return texts.filter((text) => /\b(?:the|to|and|of|is|are|your|this|with|from|for)\b/.test(text) && !/[\u0900-\u097F]/.test(text));
      });
      const pageState = (page) => page.evaluate(() => ({
        lang: document.documentElement.lang,
        translating: document.documentElement.classList.contains('translating'),
        switchTo: document.getElementById('language-switch').textContent,
        send: document.getElementById('send-message').textContent,
      }));
      const sendText = async (page, text) => {
        await page.fill('#message-input', text);
        await page.waitForFunction(() => !document.getElementById('send-message').disabled, null, { timeout: 10_000 });
        await page.click('#send-message');
      };
      const received = (page, text) => page.waitForFunction(
        (t) => (window.__epheraE2E.receivedMessages || []).includes(t),
        text,
        { timeout: 15_000 },
      );
      try {
        console.log(`--- E2E (${label}): both pages are in Hindi, one by its address and one by its browser ---`);
        for (const page of [sender, receiver]) {
          await page.waitForFunction(() => !document.documentElement.classList.contains('translating'), null, { timeout: 10_000 });
          const state = await pageState(page);
          if (state.lang !== 'hi' || state.switchTo !== 'English' || state.send !== hi['Send message']) {
            throw new Error(`Not in Hindi: ${JSON.stringify(state)}`);
          }
          const left = await englishLeft(page);
          if (left.length) throw new Error(`English left on the page: ${JSON.stringify(left)}`);
        }

        console.log(`--- E2E (${label}): a file and a message called "Send" arrive as they were ---`);
        await selectAndSend(sender, [{ name: 'Send', mimeType: 'application/octet-stream', buffer: Buffer.from('Send\n') }]);
        let rows = await waitOfferRows(receiver, 'in', (r) => r.length === 1 && r[0].actions.length === 3, 'Offer in Hindi');
        const wanted = [hi['Save to a folder'], hi.Download, hi.Decline];
        if (rows[0].names.join() !== 'Send' || rows[0].title !== 'Send' || rows[0].actions.join() !== wanted.join()) {
          throw new Error(`Offer in Hindi: ${JSON.stringify(rows[0])}`);
        }
        const download = receiver.waitForEvent('download', { timeout: 20_000 });
        await clickOfferAction(receiver, 0, hi.Download);
        const file = await download;
        if (file.suggestedFilename() !== 'Send' || fs.readFileSync(await file.path(), 'utf8') !== 'Send\n') {
          throw new Error(`Downloaded ${file.suggestedFilename()} is not the file that was sent`);
        }
        await sendText(sender, 'Send');
        await received(receiver, 'Send');
        const shown = await receiver.evaluate(() => Array.from(document.querySelectorAll('#transfers .transfer-message')).map((m) => m.textContent));
        if (!shown.includes('Send')) throw new Error(`Message shown as ${JSON.stringify(shown)}`);

        console.log(`--- E2E (${label}): English and back again, and the connection is still there ---`);
        await sender.click('#language-switch');
        await sender.waitForFunction(() => document.documentElement.lang === 'en', null, { timeout: 5_000 });
        let state = await pageState(sender);
        if (state.switchTo !== 'हिन्दी' || state.send !== 'Send message') throw new Error(`Not back in English: ${JSON.stringify(state)}`);
        const names = await sender.evaluate(() => Array.from(document.querySelectorAll('#transfers .transfer-title')).map((t) => t.textContent));
        if (!names.includes('Send')) throw new Error(`Row titles after switching: ${JSON.stringify(names)}`);
        await sendText(sender, 'Sent in English');
        await received(receiver, 'Sent in English');
        await sender.click('#language-switch');
        await sender.waitForFunction(() => document.documentElement.lang === 'hi', null, { timeout: 5_000 });
        state = await pageState(sender);
        if (state.switchTo !== 'English' || state.send !== hi['Send message']) throw new Error(`Not in Hindi again: ${JSON.stringify(state)}`);
        const left = await englishLeft(sender);
        if (left.length) throw new Error(`English left after switching back: ${JSON.stringify(left)}`);
        await sendText(receiver, 'नमस्ते');
        await received(sender, 'नमस्ते');

        if (errors.length) throw new Error(`Errors on the page: ${JSON.stringify(errors)}`);
        console.log(`--- E2E (${label}) PASS: Hindi throughout, names and messages kept, switching keeps the session ---`);
      } finally {
        await hostCtx.close();
        await guestCtx.close();
      }
    }

    async function runPauseSpeedZipScenario() {
      const label = 'pause-speed-zip';
      const pair = await connectPair({ label, guestCtxOptions: { acceptDownloads: true } });
      const { host: sender, guest: receiver } = pair;
      const downloads = [];
      receiver.on('download', (download) => downloads.push(download));
      const received = async (n) => {
        const deadline = Date.now() + 60_000;
        while (downloads.length < n) {
          if (Date.now() > deadline) throw new Error(`${downloads.length} of ${n} downloads arrived`);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const got = downloads.splice(0, n);
        return Promise.all(got.map(async (d) => ({ name: d.suggestedFilename(), bytes: fs.readFileSync(await d.path()) })));
      };
      const lineLabel = (page, side) => page.evaluate((s) => document.getElementById(`overall-${s}-label`).textContent, side);
      const takenIn = () => receiver.evaluate(() => window.__epheraE2E.recvTotalBytes || 0);
      // Nothing comes in for a while: what was on its way when the pause began has landed.
      const standsStill = async (why) => {
        await receiver.waitForTimeout(800);
        const before = await takenIn();
        await receiver.waitForTimeout(1500);
        const after = await takenIn();
        if (after !== before) throw new Error(`${why}: ${after - before} bytes came in while paused`);
      };
      const sameBytes = (got, sent, why) => {
        if (!got.bytes.equals(sent)) throw new Error(`${why}: ${got.name} is not the file that was sent`);
      };
      try {
        await receiver.evaluate(() => document.getElementById('ready-download').click());
        await sender.waitForFunction(() => window.__epheraE2E.peerReady === true, null, { timeout: 10_000 });

        console.log(`--- E2E (${label}): a speed limit on the receiving device holds the sender to it ---`);
        await receiver.selectOption('#speed-limit', '524288');
        await receiver.waitForFunction(() => window.__epheraE2E.speedLimit === 524288, null, { timeout: 5_000 });
        const limitedIn = crypto.randomBytes(2 * 1024 * 1024);
        const inStarted = Date.now();
        await selectAndSend(sender, [{ name: 'limited-in.bin', mimeType: 'application/octet-stream', buffer: limitedIn }]);
        const [limitedGot] = await received(1);
        sameBytes(limitedGot, limitedIn, 'Under the receiving limit');
        // Two megabytes at half a megabyte a second, the first piece free.
        const inTook = Date.now() - inStarted;
        if (inTook < 3800) throw new Error(`2 MiB under a 512 KiB/s receiving limit took ${inTook} ms`);
        await receiver.selectOption('#speed-limit', '0');
        await receiver.waitForFunction(() => window.__epheraE2E.speedLimit === 0, null, { timeout: 5_000 });

        console.log(`--- E2E (${label}): a speed limit, and a pause on the sending device that holds everything ---`);
        await sender.selectOption('#speed-limit', '524288');
        await sender.waitForFunction(() => window.__epheraE2E.speedLimit === 524288, null, { timeout: 5_000 });
        const big = crypto.randomBytes(3 * 1024 * 1024);
        const started = Date.now();
        await selectAndSend(sender, [{ name: 'big.bin', mimeType: 'application/octet-stream', buffer: big }]);
        await receiver.waitForFunction(() => (window.__epheraE2E.recvTotalBytes || 0) > 300_000, null, { timeout: 15_000 });
        await sender.waitForSelector('#pause-transfers:not([hidden])', { timeout: 5_000 });
        const pausedAt = Date.now();
        await sender.click('#pause-transfers');
        await sender.waitForFunction(() => window.__epheraE2E.transfersPaused === true && document.getElementById('pause-transfers').textContent === 'Continue', null, { timeout: 5_000 });
        await receiver.waitForFunction(() => /^Paused by .+/.test(document.getElementById('overall-in-label').textContent), null, { timeout: 5_000 });
        if (await lineLabel(sender, 'out') !== 'Paused') throw new Error(`Sender's line: ${await lineLabel(sender, 'out')}`);
        await standsStill('Paused by the sender');
        const rowSays = await receiver.evaluate(() => Array.from(document.querySelectorAll('.transfer-in .transfer-status')).map((st) => st.textContent).find((t) => t.startsWith('Paused')) || '');
        if (!/^Paused by .+ · \d+%$/.test(rowSays)) throw new Error(`Receiver's row: ${rowSays}`);
        const continuedAt = Date.now();
        await sender.click('#pause-transfers');
        await sender.waitForFunction(() => window.__epheraE2E.transfersPaused === false, null, { timeout: 5_000 });
        const [first] = await received(1);
        sameBytes(first, big, 'After a pause');
        // Three megabytes at half a megabyte a second, the pause left out.
        const moving = (Date.now() - started) - (continuedAt - pausedAt);
        if (moving < 4800) throw new Error(`3 MiB at 512 KiB/s took ${moving} ms of moving time`);

        console.log(`--- E2E (${label}): a pause on the receiving device holds the sender too ---`);
        const second = crypto.randomBytes(2 * 1024 * 1024);
        await selectAndSend(sender, [{ name: 'second.bin', mimeType: 'application/octet-stream', buffer: second }]);
        const startIn = await takenIn();
        await receiver.waitForFunction((n) => (window.__epheraE2E.recvTotalBytes || 0) > n + 200_000, startIn, { timeout: 15_000 });
        await receiver.waitForSelector('#pause-transfers:not([hidden])', { timeout: 5_000 });
        await receiver.click('#pause-transfers');
        await sender.waitForFunction(() => /^Paused by .+/.test(document.getElementById('overall-out-label').textContent), null, { timeout: 5_000 });
        await standsStill('Paused by the receiver');
        const senderRow = await sender.evaluate(() => Array.from(document.querySelectorAll('.transfer-out .transfer-status')).map((s) => s.textContent).find((t) => t.startsWith('Paused')) || '');
        if (!/^Paused by .+ · \d+%$/.test(senderRow)) throw new Error(`Sender's row: ${senderRow}`);
        await receiver.click('#pause-transfers');
        const [secondGot] = await received(1);
        sameBytes(secondGot, second, 'After the receiver paused');

        console.log(`--- E2E (${label}): a long pause near the end of a file costs it no receipt ---`);
        await sender.selectOption('#speed-limit', '0');
        // The receipt is waited for 1.5 s here, not two minutes; the pause lasts longer.
        await sender.evaluate(() => { window.__e2eReceiptTimeoutMs = 1500; });
        await receiver.selectOption('#speed-limit', '524288');
        const small = crypto.randomBytes(1024 * 1024);
        const deliveredBefore = await sender.evaluate(() => window.__epheraE2E.deliveredCount || 0);
        const smallFrom = await takenIn();
        await selectAndSend(sender, [{ name: 'small.bin', mimeType: 'application/octet-stream', buffer: small }]);
        await receiver.waitForFunction((n) => (window.__epheraE2E.recvTotalBytes || 0) > n + 100_000, smallFrom, { timeout: 15_000 });
        await receiver.click('#pause-transfers');
        // All of it has left the sender, which now only waits for the receipt.
        await sender.waitForFunction(() => document.getElementById('activity-timeline').textContent.includes('Outbound sent: small.bin'), null, { timeout: 10_000 });
        await receiver.waitForTimeout(3500);
        await receiver.selectOption('#speed-limit', '0');
        await receiver.click('#pause-transfers');
        const [smallGot] = await received(1);
        sameBytes(smallGot, small, 'After a long pause near the end');
        await sender.waitForFunction((n) => (window.__epheraE2E.deliveredCount || 0) > n, deliveredBefore, { timeout: 10_000 });
        if (await sender.evaluate(() => document.getElementById('transfers').textContent.includes('did not confirm'))) {
          throw new Error('A receipt held back by a pause ran out of time');
        }
        await sender.evaluate(() => { delete window.__e2eReceiptTimeoutMs; });

        console.log(`--- E2E (${label}): a batch downloads as one zip ---`);
        await receiver.waitForSelector('#zip-batches-row:not([hidden])', { timeout: 5_000 });
        await receiver.check('#zip-batches');
        const files = [
          { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Packed for the trip\n') },
          { name: 'data.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(300_000) },
          { name: 'pic.png', mimeType: 'image/png', buffer: PNG_1PX },
        ];
        await selectAndSend(sender, files);
        const [zip] = await received(1);
        if (zip.name !== 'files.zip') throw new Error(`The zip is called ${zip.name}`);
        await receiver.waitForTimeout(1000);
        if (downloads.length !== 0) throw new Error(`${downloads.length} more downloads came with the zip`);
        const { crc32 } = await import(require('url').pathToFileURL(path.join(__dirname, '..', 'client', 'zip.js')).href);
        const view = new DataView(zip.bytes.buffer, zip.bytes.byteOffset, zip.bytes.byteLength);
        const end = zip.bytes.length - 22;
        if (view.getUint32(end, true) !== 0x06054b50 || view.getUint16(end + 10, true) !== files.length) throw new Error('The zip does not end with a record of three files');
        let at = view.getUint32(end + 16, true);
        const inside = new Map();
        for (let i = 0; i < files.length; i++) {
          const nameLength = view.getUint16(at + 28, true);
          const size = view.getUint32(at + 20, true);
          const local = view.getUint32(at + 42, true);
          const name = zip.bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8');
          const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
          const data = Buffer.from(zip.bytes.subarray(start, start + size));
          if (crc32(data) !== view.getUint32(at + 16, true)) throw new Error(`${name} does not match its CRC in the zip`);
          inside.set(name, data);
          at += 46 + nameLength;
        }
        for (const f of files) {
          if (!inside.has(f.name) || !inside.get(f.name).equals(f.buffer)) throw new Error(`${f.name} is missing from the zip or not the same`);
        }
        const zipped = await receiver.evaluate(() => ({
          last: window.__epheraE2E.lastZip,
          rows: Array.from(document.querySelectorAll('.transfer-in .transfer-outcome')).filter((o) => o.textContent === 'Saved in files.zip.').length,
        }));
        if (!zipped.last || zipped.last.files !== 3 || zipped.rows !== 3) throw new Error(`Zip state: ${JSON.stringify(zipped)}`);
      } finally {
        await closePair(pair);
      }
      console.log(`--- E2E (${label}) PASS: speed limit kept on either side, paused from either side with nothing moving and nothing lost, no receipt lost to a pause, a batch as one zip ---`);
    }

    async function runConnectDeadlineScenario() {
      const label = 'connect-deadline';
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const secretHash = `#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=e2e-passphrase`;
      const hostCtx = await newContext();
      const joinerCtx = await newContext();
      // This device takes the offer and never answers it.
      await joinerCtx.addInitScript(() => {
        RTCPeerConnection.prototype.createAnswer = () => new Promise(() => {});
      });
      const host = await hostCtx.newPage();
      const joiner = await joinerCtx.newPage();

      try {
        console.log(`--- E2E (${label}): an offer that is never answered ends at a deadline ---`);
        await host.goto(`${appBaseUrl}/index.html?e2e=1&role=create&connectDeadlineMs=4000&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });
        await host.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
        await joiner.goto(`${appBaseUrl}/index.html?e2e=1&role=join&connectDeadlineMs=4000&roomId=${encodeURIComponent(roomId)}${secretHash}`, { waitUntil: 'domcontentloaded' });

        const noticeSays = (text) => {
          const notice = document.getElementById('notice');
          return !notice.hidden && document.getElementById('notice-title').textContent.includes(text);
        };
        await Promise.all([
          host.waitForFunction(noticeSays, 'Could not connect to the other device', { timeout: 15_000 }),
          joiner.waitForFunction(noticeSays, 'Could not connect to the other device', { timeout: 15_000 }),
        ]);

        // The host keeps its room and its invite; the device that joined is back at the start.
        const hostState = await host.evaluate(() => ({
          signalingConnected: window.__epheraE2E.signalingConnected,
          link: document.getElementById('join-link').value || '',
        }));
        if (!hostState.signalingConnected || !hostState.link.includes(encodeURIComponent(roomId))) {
          throw new Error(`The host lost its room at the deadline: ${JSON.stringify(hostState)}`);
        }
        await joiner.waitForFunction(() => window.__epheraE2E.signalingConnected === false && !document.getElementById('join-room').disabled, null, { timeout: 5_000 });
      } finally {
        try { await hostCtx.close(); } catch {}
        try { await joinerCtx.close(); } catch {}
      }
      console.log(`--- E2E (${label}) PASS: both devices were told, and the host kept its room ---`);
    }

    async function runReconnectRefusedThenRecoversScenario() {
      const label = 'reconnect-refused';
      // A server that allows two room operations per minute for an address, then asks
      // for a pause. The host's reconnect runs straight into that.
      const port = await getFreePort();
      const strict = await startAppServer(port, {
        MAX_ROOM_OPS_PER_IP_PER_WINDOW: '2',
        ROOM_OPS_WINDOW_MS: '60000',
        ROOM_OPS_COOLDOWN_MS: '2500',
      });
      const strictBaseUrl = `http://127.0.0.1:${port}`;
      const roomId = `e2e-${Date.now()}-${Math.random().toString(16).slice(2)}-${label}`;
      const roomJoinKey = generateRoomJoinKey(label);
      const hostCtx = await newContext();
      const host = await hostCtx.newPage();

      try {
        console.log(`--- E2E (${label}): the server refuses the reconnect and asks for a pause ---`);
        await host.goto(`${strictBaseUrl}/index.html?e2e=1&role=create&roomId=${encodeURIComponent(roomId)}#roomJoinKey=${encodeURIComponent(roomJoinKey)}&passphrase=e2e-passphrase`, { waitUntil: 'domcontentloaded' });
        await host.waitForFunction(() => window.__epheraE2E && window.__epheraE2E.signaling === 'room-created', null, { timeout: 10_000 });
        await host.evaluate(() => window.__epheraE2E.closeSignaling());

        // Join is refused (the room went with the socket), re-creating it is the third
        // operation and is rate limited. That refusal used to leave the attempt open
        // for good; now it ends, waits out the pause and tries again.
        await host.waitForFunction(() => window.__epheraE2E.signalingConnected === true && window.__epheraE2E.signalingReconnects >= 1, null, { timeout: 20_000 });
        const refused = await host.evaluate(() => Array.from(document.querySelectorAll('#activity-timeline .activity-item'))
          .some((row) => row.textContent.includes('Signaling reconnect refused: Too many room operations')));
        if (!refused) throw new Error('The reconnect was never refused, so this run did not exercise the case');
        const link = await host.evaluate(() => document.getElementById('join-link').value || '');
        if (!link.includes(encodeURIComponent(roomId))) throw new Error('The invite did not survive the refused reconnect');
      } finally {
        try { await hostCtx.close(); } catch {}
        try { strict.proc.kill('SIGINT'); } catch {}
        await Promise.race([strict.exited, sleep(3000)]);
      }
      console.log(`--- E2E (${label}) PASS: a refused reconnect ended, waited and recovered ---`);
    }

    if (REMOTE_MODE && FAST) {
      console.log('--- E2E MODE: FAST REMOTE (deployed subset) ---');
      await runScenario({
        label: 'remote-fast-core',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        expectReceipt: true,
      });
      await runScenario({
        label: 'remote-fast-plain',
        passphrase: null,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        expectReceipt: true,
      });
      await runScenario({
        label: 'remote-fast-drop-send-bay',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        files: [filePathB],
        selectionMode: 'drop',
        expectReceipt: true,
      });
      await runFolderInputFallbackScenario();
      await runInvitePackageApplyScenario();
      await runInviteQrPairingScenario({
        label: 'remote-fast-invite-qr-pairing-jsqr',
        receiverExtraQuery: 'qrScanMode=jsqr',
        expectedEngine: 'jsqr',
      });
      await runInvitePackageInvalidScenario();
      await runAdvancedPanelScenario();
      await runRelayFallbackScenario();
      await runNoWebRtcScenario();
      await runSealedNoteScenario();
      await runCallScenario();
      await runRelayLiveScenario();
      await runGroupCallScenario();
      await runHindiScenario();
      return;
    }

    if (FAST) {
      console.log('--- E2E MODE: FAST (smoke subset) ---');
      await runScenario({
        label: 'fast-same-origin',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        expectReceipt: true,
      });
      await runScenario({
        label: 'fast-plain',
        passphrase: null,
        expectReceipt: true,
      });
      await runScenario({
        label: 'fast-app-server',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        expectReceipt: true,
      });
      await runScenario({
        label: 'fast-drop-send-bay',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        files: [filePathB],
        selectionMode: 'drop',
        expectReceipt: true,
      });
      await runFolderInputFallbackScenario();
      await runInvitePackageApplyScenario();
      await runInviteQrPairingScenario({
        label: 'fast-invite-qr-pairing-jsqr',
        receiverExtraQuery: 'qrScanMode=jsqr',
        expectedEngine: 'jsqr',
      });
      await runInviteQrCameraDeniedScenario({
        receiverExtraQuery: 'qrScanMode=jsqr',
      });
      await runQrOnDemandScenario();
      await runInvitePackageInvalidScenario();
      await runFailedJoinRecoversScenario();
      await runHostKeepsRoomAfterEarlyLeaveScenario();
      await runDownloadModeScenario();
      await runSlowReceiverFlowControlScenario();
      await runHostilePeerScenario();
      await runPlainDownloadKeepsNameScenario();
      await runDoubleJoinScenario();
      await runReceiveFolderNamesScenario();
      await runConnectDeadlineScenario();
      await runReconnectRefusedThenRecoversScenario();
      await runResumeAfterDropScenario();
      await runResumeAfterNetworkLossScenario();
      await runResumeManyFilesScenario();
      await runResumeSlowReceiverScenario();
      await runResumeDownloadModeScenario();
      await runResumeRefusedScenario();
      await runResumeImposterScenario();
      await runResumeOtherDeviceScenario();
      await runWakeLockScenario();
      await runOverallProgressScenario();
      await runTextMessageScenario();
      await runForgedMessageScenario();
      await runOfferScenario();
      await runForgedOfferScenario();
      await runOfferReconnectScenario();
      await runVanishedPeerScenario();
      await runRefusedDescriptionScenario();
      await runJoinCodeScenario();
      await runJoinCodeMismatchScenario();
      await runSeveralDevicesScenario();
      await runPreviewScenario();
      await runNearbyScenario();
      await runTorNearbyScenario();
      await runLocationScenario();
      await runQuantumSafeScenario();
      await runCleanEveryFileScenario();
      await runHideAddressWithoutRelayScenario();
      await runRelayFallbackScenario();
      await runHideAddressOnEpheraRelayScenario();
      await runNoWebRtcScenario();
      await runAlertsScenario();
      await runInviteLinkCheckScenario();
      await runScanCheckScenario();
      await runSeenOnceScenario();
      await runSeenOnceMediaScenario();
      await runScreenScenario();
      await runScreenRecordingScenario();
      await runSealedScenario();
      await runSealedNoteScenario();
      await runCallScenario();
      await runRelayLiveScenario();
      await runGroupCallScenario();
      await runWayThereScenario();
      await runForgetScenario();
      await runDisguisedFilesScenario();
      await runCaptureAndPrivacyToolsScenario();
      await runBlankPicturesScenario();
      await runPauseSpeedZipScenario();
      await runAdvancedPanelScenario();
      await runHindiScenario();
      return;
    }

    if (REMOTE_MODE) {
      console.log('--- E2E MODE: REMOTE FULL (deployed-compatible subset) ---');
      await runScenario({
        label: 'remote-core',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        expectReceipt: true,
      });
      await runScenario({
        label: 'remote-passphrase-mismatch',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        mismatchPassphrase: true,
        expectSendDisabled: true,
      });
      await runScenario({
        label: 'remote-protocol-mismatch',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        expectSendDisabled: true,
        expectDisabledReason: 'run different versions of ephera',
        skipPeerReadyWait: true,
        senderExtraQuery: 'protoVersion=3&protoMin=3',
        receiverExtraQuery: 'protoVersion=1&protoMin=1',
      });
      await runScenario({
        label: 'remote-plain',
        passphrase: null,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        expectReceipt: true,
      });
      await runScenario({
        label: 'remote-multi-plain',
        passphrase: null,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        files: [filePathA, filePathB],
        expectReceipt: true,
      });
      await runScenario({
        label: 'remote-drop-send-bay',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        files: [filePathB],
        selectionMode: 'drop',
        expectReceipt: true,
      });
      await runFolderInputFallbackScenario();
      await runScenario({
        label: 'remote-passphrase',
        passphrase: 'e2e-passphrase',
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        expectReceipt: true,
      });
      await runScenario({
        label: 'remote-peer-left',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        closeReceiverSignaling: true,
        expectReceipt: true,
      });
      console.log('--- E2E (signaling-restart): SKIP (remote mode requires local signaling process) ---');
      console.log('--- E2E (signaling-crash): SKIP (remote mode requires local signaling process) ---');
      console.log('--- E2E (secure-app-server): SKIP (remote mode already targets deployed HTTPS runtime) ---');
      console.log('--- E2E (relay-runtime-config): SKIP (relay runtime validation is local-only) ---');

      const gcFiles = [];
      for (let i = 0; i < 16; i++) {
        gcFiles.push({
          name: `gc-${i}.bin`,
          mimeType: 'application/octet-stream',
          buffer: Buffer.alloc(64 * 1024, i & 0xff),
        });
      }

      await runJoinLinkAutojoinScenario();
      await runInvitePackageApplyScenario();
      await runInviteQrPairingScenario();
      await runInviteQrPairingScenario({
        label: 'remote-invite-qr-pairing-jsqr',
        receiverExtraQuery: 'qrScanMode=jsqr',
        expectedEngine: 'jsqr',
      });
      await runInviteQrCameraScanScenario({
        receiverExtraQuery: 'qrScanMode=jsqr',
        expectedEngine: 'jsqr',
      });
      await runInviteQrCameraDeniedScenario({
        receiverExtraQuery: 'qrScanMode=jsqr',
      });
      await runInviteQrInvalidImageScenario({
        receiverExtraQuery: 'qrScanMode=jsqr',
      });
      await runInvitePackageInvalidScenario();
      await runOwnerAuthorityScenario();
      await runOwnerDisconnectTransferScenario();
      await runFolderSavePolyfillScenario();
      await runFolderSendPolyfillScenario();
      await runLedgerClearActiveScenario();
      await runLedgerOverflowRetentionScenario();

      await runScenario({
        label: 'remote-gc-sessions',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        files: gcFiles,
        checkGc: true,
      });

      await runSenderCloseMidTransferScenario();
      await runReceiverCancelMidTransferScenario();
      await runConnectDisconnectCyclesScenario({ cycles: 5 });
      // Stages 32 to 34: they need nothing of the server but its address.
      await runResumeAfterDropScenario();
      await runOverallProgressScenario();
      await runTextMessageScenario();
      await runForgedMessageScenario();
      await runOfferScenario();
      await runForgedOfferScenario();
      await runOfferReconnectScenario();
      await runVanishedPeerScenario();
      await runRefusedDescriptionScenario();
      await runJoinCodeScenario();
      await runJoinCodeMismatchScenario();
      await runSeveralDevicesScenario();
      await runPreviewScenario();
      await runNearbyScenario();
      await runTorNearbyScenario();
      await runLocationScenario();
      await runQuantumSafeScenario();
      await runCleanEveryFileScenario();
      await runAlertsScenario();
      await runInviteLinkCheckScenario();
      await runScanCheckScenario();
      await runSeenOnceScenario();
      await runSeenOnceMediaScenario();
      await runScreenScenario();
      await runScreenRecordingScenario();
      await runSealedScenario();
      await runSealedNoteScenario();
      await runCallScenario();
      await runRelayLiveScenario();
      await runGroupCallScenario();
      await runWayThereScenario();
      await runForgetScenario();
      await runDisguisedFilesScenario();
      await runCaptureAndPrivacyToolsScenario();
      await runBlankPicturesScenario();
      await runPauseSpeedZipScenario();
      await runAdvancedPanelScenario();
      await runHindiScenario();
      await runRelayFallbackScenario();
      await runHideAddressOnEpheraRelayScenario();
      await runNoWebRtcScenario();

      if (PERF) {
        await runScenario({
          label: 'remote-perf-100mb',
          passphrase: null,
          expectAutoPassphrase: true,
          sameOrigin: true,
          baseUrlOverride: appBaseUrl,
          files: [filePathPerfLarge],
          recvDelayMs: 0,
          transferTimeoutMs: 180_000,
          expectReceipt: true,
          perf: {
            enabled: true,
            pollMs: 100,
            maxBufferedAmountBytes: 8 * 1024 * 1024,
            maxHeapGrowthBytes: 64 * 1024 * 1024,
            postGcHeapSlackBytes: 16 * 1024 * 1024,
          },
        });
      }

      if (SOAK) {
        const idleFile = {
          name: 'idle.bin',
          mimeType: 'application/octet-stream',
          buffer: Buffer.alloc(10 * 1024 * 1024, 0x11),
        };

        await runScenario({
          label: `remote-idle-${SOAK_IDLE_MS}ms`,
          passphrase: null,
          expectAutoPassphrase: true,
          sameOrigin: true,
          baseUrlOverride: appBaseUrl,
          files: [idleFile],
          idleMsBeforeSend: SOAK_IDLE_MS,
          transferTimeoutMs: 180_000,
          expectReceipt: true,
        });

        await runConnectDisconnectCyclesScenario({ cycles: SOAK_CYCLES });
      }

      return;
    }

    await runScenario({ label: 'same-origin', passphrase: null, expectAutoPassphrase: true, sameOrigin: true, expectReceipt: true });
    await runScenario({ label: 'default-secure', passphrase: null, expectAutoPassphrase: true, expectReceipt: true });
    await runScenario({ label: 'passphrase-mismatch', passphrase: null, expectAutoPassphrase: true, mismatchPassphrase: true, expectSendDisabled: true });
    await runScenario({
      label: 'protocol-mismatch',
      passphrase: null,
      expectAutoPassphrase: true,
      expectSendDisabled: true,
      expectDisabledReason: 'run different versions of ephera',
      skipPeerReadyWait: true,
      senderExtraQuery: 'protoVersion=3&protoMin=3',
      receiverExtraQuery: 'protoVersion=1&protoMin=1',
    });
    await runScenario({ label: 'plain', passphrase: null, expectReceipt: true, expectSecurity: 'sealed' });
    await runScenario({
      label: 'multi-plain',
      passphrase: null,
      files: [filePathA, filePathB],
      expectReceipt: true,
    });
    await runScenario({
      label: 'drop-send-bay',
      passphrase: null,
      expectAutoPassphrase: true,
      sameOrigin: true,
      files: [filePathB],
      selectionMode: 'drop',
      dropAnywhere: true,
      expectReceipt: true,
    });
    await runFolderInputFallbackScenario();
    await runScenario({ label: 'passphrase', passphrase: 'e2e-passphrase', expectReceipt: true });
    await runScenario({
      label: 'peer-left',
      passphrase: null,
      expectAutoPassphrase: true,
      closeReceiverSignaling: true,
      expectReceipt: true,
    });
    await runScenario({
      label: 'signaling-restart',
      passphrase: null,
      expectAutoPassphrase: true,
      restartSignaling: true,
      expectReceipt: true,
    });
    await runScenario({
      label: 'signaling-crash',
      passphrase: null,
      expectAutoPassphrase: true,
      files: [filePathCrash],
      killSignaling: true,
      expectReceipt: true,
    });

    // Validate "npm start" deployment path (server/serve.js): same-origin static + WS + CSP headers.
    await runScenario({
      label: 'app-server',
      passphrase: null,
      expectAutoPassphrase: true,
      sameOrigin: true,
      baseUrlOverride: appBaseUrl,
      expectReceipt: true,
    });

    // Validate secure HTTPS+WSS runtime path (dev-secure.js) with self-signed cert.
    await runScenario({
      label: 'secure-app-server',
      passphrase: null,
      expectAutoPassphrase: true,
      sameOrigin: true,
      baseUrlOverride: secureBaseUrl,
      expectReceipt: true,
      contextOptions: { ignoreHTTPSErrors: true },
    });

    let relayScenarioRan = false;
    if (RELAY_RUNTIME) {
      await runScenario({
        label: 'relay-runtime-config',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: relayAppBaseUrl,
        expectReceipt: true,
        transferTimeoutMs: 120_000,
        expectRelayPolicy: true,
      });
      await runHideAddressScenario();
      relayScenarioRan = true;
    } else {
      console.log('--- E2E (relay-runtime-config): SKIP (run `npm run e2e:relay` or `npm run e2e:relay:required`) ---');
    }

    if (RELAY_REQUIRED && !relayScenarioRan) {
      throw new Error('Relay runtime scenario is required but did not execute.');
    }

    // Automated leak gate: force GC and assert TransferSession objects are collectible.
    // This catches obvious reference leaks without requiring a manual heap snapshot.
    const gcFiles = [];
    for (let i = 0; i < 16; i++) {
      gcFiles.push({
        name: `gc-${i}.bin`,
        mimeType: 'application/octet-stream',
        buffer: Buffer.alloc(64 * 1024, i & 0xff),
      });
    }

    await runJoinLinkAutojoinScenario();
    await runInvitePackageApplyScenario();
    await runInviteQrPairingScenario();
    await runInviteQrPairingScenario({
      label: 'invite-qr-pairing-jsqr',
      receiverExtraQuery: 'qrScanMode=jsqr',
      expectedEngine: 'jsqr',
    });
    await runInviteQrCameraScanScenario({
      receiverExtraQuery: 'qrScanMode=jsqr',
      expectedEngine: 'jsqr',
    });
    await runInviteQrCameraDeniedScenario({
      receiverExtraQuery: 'qrScanMode=jsqr',
    });
    await runInviteQrInvalidImageScenario({
      receiverExtraQuery: 'qrScanMode=jsqr',
    });
    await runQrOnDemandScenario();
	    await runInvitePackageInvalidScenario();
	    await runOwnerAuthorityScenario();
	    await runOwnerDisconnectTransferScenario();
	    await runFolderSavePolyfillScenario();
	    await runFolderSendPolyfillScenario();
    await runLedgerClearActiveScenario();
    await runLedgerOverflowRetentionScenario();
    await runFailedJoinRecoversScenario();
    await runHostKeepsRoomAfterEarlyLeaveScenario();
    await runDownloadModeScenario();
    await runSlowReceiverFlowControlScenario();
    await runWaitingHostSurvivesSignalingRestartScenario();
    await runHostilePeerScenario();
    await runPlainDownloadKeepsNameScenario();
    await runDoubleJoinScenario();
    await runReceiveFolderNamesScenario();
    await runConnectDeadlineScenario();
    await runReconnectRefusedThenRecoversScenario();
    await runResumeAfterDropScenario();
    await runResumeAfterNetworkLossScenario();
    await runResumeManyFilesScenario();
    await runResumeSlowReceiverScenario();
    await runResumeDownloadModeScenario();
    await runResumeRefusedScenario();
    await runResumeImposterScenario();
    await runResumeOtherDeviceScenario();
    await runWakeLockScenario();
    await runOverallProgressScenario();
    await runTextMessageScenario();
    await runForgedMessageScenario();
    await runOfferScenario();
    await runForgedOfferScenario();
    await runOfferReconnectScenario();
    await runVanishedPeerScenario();
    await runRefusedDescriptionScenario();
    await runJoinCodeScenario();
    await runJoinCodeMismatchScenario();
    await runSeveralDevicesScenario();
    await runPreviewScenario();
    await runNearbyScenario();
    await runTorNearbyScenario();
    await runLocationScenario();
    await runQuantumSafeScenario();
    await runCleanEveryFileScenario();
    await runHideAddressWithoutRelayScenario();
    await runRelayFallbackScenario();
    await runHideAddressOnEpheraRelayScenario();
    await runNoWebRtcScenario();
    await runRelayLimitScenario();
    await runAlertsScenario();
    await runInviteLinkCheckScenario();
    await runScanCheckScenario();
    await runSeenOnceScenario();
    await runSeenOnceMediaScenario();
    await runScreenScenario();
    await runScreenRecordingScenario();
    await runSealedScenario();
    await runSealedNoteScenario();
    await runCallScenario();
    await runRelayLiveScenario();
    await runGroupCallScenario();
    await runWayThereScenario();
    await runForgetScenario();
    await runDisguisedFilesScenario();
    await runCaptureAndPrivacyToolsScenario();
    await runBlankPicturesScenario();
    await runPauseSpeedZipScenario();
    await runAdvancedPanelScenario();
    await runHindiScenario();

    await runScenario({
      label: 'gc-sessions',
      passphrase: null,
      expectAutoPassphrase: true,
      sameOrigin: true,
      baseUrlOverride: appBaseUrl,
      files: gcFiles,
      checkGc: true,
    });

    // Failure gate: sender tab close mid-transfer should abort receiver deterministically.
    await runSenderCloseMidTransferScenario();

    // Failure gate: receiver cancel should abort sender deterministically (peer ABORT propagation).
    await runReceiverCancelMidTransferScenario();

    // Stability gate: repeated connect/disconnect cycles without reload.
    await runConnectDisconnectCyclesScenario({ cycles: 5 });

    if (PERF) {
      // Perf hardening gate (automated approximation of manual checklist):
      // - large file (100MB) transfer
      // - slow consumer simulation on receiver (small delay, should not accumulate unbounded memory)
      // - bounded sender bufferedAmount (backpressure)
      await runScenario({
        label: 'perf-100mb',
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        files: [filePathPerfLarge],
        recvDelayMs: 0,
        transferTimeoutMs: 180_000,
        expectReceipt: true,
        perf: {
          enabled: true,
          pollMs: 100,
          // Transport high watermark is 4MB; allow some slack.
          maxBufferedAmountBytes: 8 * 1024 * 1024,
          // Heap growth should not scale with file size; allow generous headroom for Chromium variance.
          maxHeapGrowthBytes: 64 * 1024 * 1024,
          // After forced GC post-transfer, heap should return close to baseline.
          postGcHeapSlackBytes: 16 * 1024 * 1024,
        },
      });
    }

    if (SOAK) {
      // Soak / long-session approximations (optional, slower).
      // - Longer idle with established P2P
      // - More connect/disconnect cycles
      const idleFile = {
        name: 'idle.bin',
        mimeType: 'application/octet-stream',
        buffer: Buffer.alloc(10 * 1024 * 1024, 0x11), // 10MB
      };

      await runScenario({
        label: `idle-${SOAK_IDLE_MS}ms`,
        passphrase: null,
        expectAutoPassphrase: true,
        sameOrigin: true,
        baseUrlOverride: appBaseUrl,
        files: [idleFile],
        idleMsBeforeSend: SOAK_IDLE_MS,
        transferTimeoutMs: 180_000,
        expectReceipt: true,
      });

      await runConnectDisconnectCyclesScenario({ cycles: SOAK_CYCLES });
    }
  } finally {
    writeTextProbe();
    try { await browser.close(); } catch {}

    try { if (sameOriginSignaling) await sameOriginSignaling.close(); } catch {}
    try { if (staticServer) staticServer.server.close(); } catch {}
    try { if (signaling) signaling.proc.kill('SIGINT'); } catch {}
    try { if (appServer) appServer.proc.kill('SIGINT'); } catch {}
    try { if (relayAppServer) relayAppServer.proc.kill('SIGINT'); } catch {}
    try { if (hideAppServer) hideAppServer.proc.kill('SIGINT'); } catch {}
    try { if (secureServer) secureServer.proc.kill('SIGINT'); } catch {}

    // Best-effort temp cleanup
    try { fs.unlinkSync(filePathSingle); } catch {}
	    try { fs.unlinkSync(filePathA); } catch {}
	    try { fs.unlinkSync(filePathB); } catch {}
	    try { fs.unlinkSync(filePathCrash); } catch {}
	    try { fs.unlinkSync(filePathPerfLarge); } catch {}
	    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
	  }
	}

run().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  if (lastWaitFailure.pages) {
    console.error(`--- E2E: the last wait that timed out (${lastWaitFailure.at}): ${lastWaitFailure.error} ---`);
    for (const page of lastWaitFailure.pages) console.error(`--- E2E: page state: ${JSON.stringify(page)} ---`);
  }
  process.exit(1);
});
