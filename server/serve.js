/**
 * EPHERA — App Server (Static Client + Same-Origin Signaling)
 *
 * Purpose:
 * - Serve the browser client (static files)
 * - Provide a same-origin WebSocket signaling endpoint (stateless, RAM-only)
 *
 * ZERO-MEMORY GUARANTEES:
 * - No request logging
 * - No payload logging
 * - No persistence
 *
 * TLS:
 * - If TLS_KEY_PATH and TLS_CERT_PATH are set, serves HTTPS + WSS.
 * - Otherwise serves HTTP + WS (recommended behind a TLS-terminating reverse proxy).
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const net = require('net');
const { createSignalingServer } = require('./signaling');
const { serveStatic } = require('./static');
const { createRuntimeConfig, relayEnabled } = require('./runtime-config');
const { SECURITY_HEADERS, STRICT_TRANSPORT_SECURITY } = require('./security-headers');

const ROOT = path.join(__dirname, '..');
const CLIENT_DIR = path.join(ROOT, 'client');

const PORT = (() => {
  const raw = Number(process.env.PORT || process.env.CLIENT_PORT || 3000);
  return Number.isFinite(raw) ? raw : 3000;
})();

const HOST = (typeof process.env.HOST === 'string' && process.env.HOST.trim())
  ? process.env.HOST.trim()
  : '0.0.0.0';

const TLS_KEY_PATH = (typeof process.env.TLS_KEY_PATH === 'string' && process.env.TLS_KEY_PATH.trim())
  ? process.env.TLS_KEY_PATH.trim()
  : '';

const TLS_CERT_PATH = (typeof process.env.TLS_CERT_PATH === 'string' && process.env.TLS_CERT_PATH.trim())
  ? process.env.TLS_CERT_PATH.trim()
  : '';

const ENFORCE_SAME_ORIGIN_RAW = (typeof process.env.ENFORCE_SAME_ORIGIN === 'string' && process.env.ENFORCE_SAME_ORIGIN.trim())
  ? process.env.ENFORCE_SAME_ORIGIN.trim()
  : '';

const SHUTDOWN_GRACE_MS_RAW = (typeof process.env.SHUTDOWN_GRACE_MS === 'string' && process.env.SHUTDOWN_GRACE_MS.trim())
  ? process.env.SHUTDOWN_GRACE_MS.trim()
  : '';

function parseBooleanFlagOrExit(value, fallback) {
  if (!value) return fallback;
  const s = String(value).trim().toLowerCase();
  if (!s) return fallback;
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  process.exit(1);
}

function parseShutdownGraceMsOrExit(value, fallback = 3000) {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) process.exit(1);
  const ms = Math.floor(n);
  if (ms < 0 || ms > 600000) process.exit(1);
  return ms;
}

function writeJson(res, statusCode, obj) {
  setSecurityHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  try {
    res.end(JSON.stringify(obj));
  } catch {
    res.end('{}');
  }
}

/**
 * Whether to tell the browser to keep using HTTPS for this host.
 *
 * Only when the request arrived over HTTPS (directly, or through a proxy that says so),
 * and never for localhost or a bare address: a browser applies the rule to every port
 * of a host, so it would break whatever else runs there over plain HTTP.
 */
function wantsStrictTransport(req) {
  if (!req || !req.headers) return false;
  const forwarded = typeof req.headers['x-forwarded-proto'] === 'string'
    ? req.headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase()
    : '';
  const secure = !!(req.socket && req.socket.encrypted) || forwarded === 'https';
  if (!secure) return false;

  const host = requestHost(req);
  if (!host || host === 'localhost' || host.endsWith('.localhost') || net.isIP(host)) return false;
  return true;
}

// The host name a request was sent to, without its port.
function requestHost(req) {
  return String(req.headers.host || '').trim().toLowerCase()
    .replace(/:\d+$/, '')
    .replace(/^\[|\]$/g, '');
}

// Stage 35: Ephera runs on Cloudflare now (cloudflare/), where it never sleeps. A visitor to
// an old address is sent on, path and query kept; the health checks still answer here.
const MOVED = new Map([['ephera.onrender.com', 'https://ephera.pages.dev']]);

function setSecurityHeaders(res) {
  // No request logging; no identifying headers.
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  if (wantsStrictTransport(res.req)) res.setHeader('Strict-Transport-Security', STRICT_TRANSPORT_SECURITY);
  if (stopping) res.setHeader('Connection', 'close');
}

function loadTlsOrExit() {
  if (!TLS_KEY_PATH && !TLS_CERT_PATH) return null;
  if (!TLS_KEY_PATH || !TLS_CERT_PATH) process.exit(1);

  if (!fs.existsSync(TLS_KEY_PATH)) process.exit(1);
  if (!fs.existsSync(TLS_CERT_PATH)) process.exit(1);

  return {
    key: fs.readFileSync(TLS_KEY_PATH),
    cert: fs.readFileSync(TLS_CERT_PATH),
  };
}

const runtimeConfigFactory = (() => {
  try {
    return createRuntimeConfig(process.env);
  } catch {
    process.exit(1);
  }
})();
const enforceSameOrigin = parseBooleanFlagOrExit(ENFORCE_SAME_ORIGIN_RAW, true);
const SHUTDOWN_GRACE_MS = parseShutdownGraceMsOrExit(SHUTDOWN_GRACE_MS_RAW, 3000);

const tls = loadTlsOrExit();
const server = tls
  ? https.createServer(tls, onRequest)
  : http.createServer(onRequest);

let signalingReady = false;

function routePath(req) {
  const raw = req && typeof req.url === 'string' && req.url ? req.url : '/';
  const cut = raw.search(/[?#]/);
  return cut >= 0 ? raw.slice(0, cut) : raw;
}

function onRequest(req, res) {
  // A request must never be able to take the process down: every room on this
  // server lives in RAM, so one uncaught exception would end every session.
  try {
    const pathname = routePath(req);

    if (pathname === '/healthz') {
      writeJson(res, 200, {
        ok: true,
        service: 'ephera-app',
        signalingReady: !!signalingReady,
        stopping: !!stopping,
      });
      return;
    }

    if (pathname === '/readyz') {
      const ready = signalingReady && !stopping;
      writeJson(res, ready ? 200 : 503, {
        ok: ready,
        signalingReady: !!signalingReady,
        stopping: !!stopping,
      });
      return;
    }

    const movedTo = MOVED.get(requestHost(req));
    if (movedTo) {
      setSecurityHeaders(res);
      res.statusCode = 308;
      // Only a path is kept: a request naming a whole address must not choose where it goes.
      res.setHeader('Location', `${movedTo}${req.url.startsWith('/') ? req.url : '/'}`);
      res.end();
      return;
    }

    if (pathname === '/runtime-config') {
      writeJson(res, 200, runtimeConfigFactory());
      return;
    }

    serveStatic(CLIENT_DIR, req, res, { setHeaders: setSecurityHeaders });
  } catch {
    try {
      if (!res.headersSent) {
        setSecurityHeaders(res);
        res.statusCode = 500;
      }
      res.end();
    } catch {}
  }
}

let stopping = false;
let signaling = null;
const activeSockets = new Set();

function trackSocket(socket) {
  if (!socket) return;
  activeSockets.add(socket);
  socket.once('close', () => {
    activeSockets.delete(socket);
  });
}

// Same-origin signaling is the default deployment target. Ephera's relay (Stage 43) runs at
// /relay unless RELAY=off; createRuntimeConfig above has already refused any other value.
signaling = createSignalingServer({
  server,
  enforceSameOrigin,
  relay: relayEnabled(process.env),
});

signaling.ready
  .then(() => {
    signalingReady = true;
  })
  .catch(() => shutdown(1));
// Failing to start is fatal. An error after that is not: a listening server reports
// transient trouble this way (for example running out of file descriptors while accepting),
// and stopping would end every room for something that passes on its own.
let listening = false;
const onServerError = () => {
  if (!listening) shutdown(1);
};
signaling.wss.on('error', onServerError);

server.on('error', onServerError);
server.on('connection', trackSocket);

server.listen(PORT, HOST, () => {
  listening = true;
  // Intentionally silent by default.
  // Set VERBOSE=1 if you want local startup output.
  if (process.env.VERBOSE === '1') {
    const scheme = tls ? 'https' : 'http';
    const wsScheme = tls ? 'wss' : 'ws';
    // Avoid printing HOST when it's 0.0.0.0; keep it copy-paste friendly.
    const host = HOST === '0.0.0.0' ? 'localhost' : HOST;
    // eslint-disable-next-line no-console
    console.log(`Client:    ${scheme}://${host}:${PORT}`);
    // eslint-disable-next-line no-console
    console.log(`Signaling: ${wsScheme}://${host}:${PORT}`);
  }
});

async function shutdown(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  signalingReady = false;

  try { if (signaling) await signaling.close(); } catch {}
  signaling = null;

  try {
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  } catch {}

  await new Promise((resolve) => {
    let finished = false;
    let forceTimer = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (forceTimer) clearTimeout(forceTimer);
      resolve();
    };

    try {
      server.close(() => finish());
    } catch {
      finish();
      return;
    }

    forceTimer = setTimeout(() => {
      for (const socket of activeSockets) {
        try { socket.destroy(); } catch {}
      }
      finish();
    }, SHUTDOWN_GRACE_MS);
    try { forceTimer.unref(); } catch {}
  });

  if (exitCode) process.exit(exitCode);
}

process.on('SIGINT', () => { shutdown(0).catch(() => process.exit(1)); });
process.on('SIGTERM', () => { shutdown(0).catch(() => process.exit(1)); });
