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
const crypto = require('crypto');

const net = require('net');
const { createSignalingServer } = require('./signaling');
const { serveStatic } = require('./static');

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

const ICE_SERVERS_JSON = (typeof process.env.ICE_SERVERS_JSON === 'string' && process.env.ICE_SERVERS_JSON.trim())
  ? process.env.ICE_SERVERS_JSON.trim()
  : '';

const ICE_TRANSPORT_POLICY = (typeof process.env.ICE_TRANSPORT_POLICY === 'string' && process.env.ICE_TRANSPORT_POLICY.trim())
  ? process.env.ICE_TRANSPORT_POLICY.trim()
  : '';

const TURN_URLS_JSON = (typeof process.env.TURN_URLS_JSON === 'string' && process.env.TURN_URLS_JSON.trim())
  ? process.env.TURN_URLS_JSON.trim()
  : '';

const TURN_AUTH_SECRET = (typeof process.env.TURN_AUTH_SECRET === 'string' && process.env.TURN_AUTH_SECRET.trim())
  ? process.env.TURN_AUTH_SECRET.trim()
  : '';

const TURN_TTL_SECONDS_RAW = (typeof process.env.TURN_TTL_SECONDS === 'string' && process.env.TURN_TTL_SECONDS.trim())
  ? process.env.TURN_TTL_SECONDS.trim()
  : '';

const ENFORCE_SAME_ORIGIN_RAW = (typeof process.env.ENFORCE_SAME_ORIGIN === 'string' && process.env.ENFORCE_SAME_ORIGIN.trim())
  ? process.env.ENFORCE_SAME_ORIGIN.trim()
  : '';

const SHUTDOWN_GRACE_MS_RAW = (typeof process.env.SHUTDOWN_GRACE_MS === 'string' && process.env.SHUTDOWN_GRACE_MS.trim())
  ? process.env.SHUTDOWN_GRACE_MS.trim()
  : '';

function sanitizeIceUrl(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  if (s.length > 512) return null;
  if (!/^(stun|stuns|turn|turns):/i.test(s)) return null;
  return s;
}

function sanitizeIceServers(value) {
  if (!Array.isArray(value)) return null;

  const out = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;

    let urls = item.urls;
    if (typeof urls === 'string') {
      const u = sanitizeIceUrl(urls);
      if (!u) continue;
      urls = u;
    } else if (Array.isArray(urls)) {
      const list = [];
      for (const rawUrl of urls) {
        const u = sanitizeIceUrl(rawUrl);
        if (!u) continue;
        list.push(u);
        if (list.length >= 8) break;
      }
      if (list.length === 0) continue;
      urls = list.length === 1 ? list[0] : list;
    } else {
      continue;
    }

    const server = { urls };
    if (typeof item.username === 'string' && item.username) {
      server.username = item.username.slice(0, 256);
    }
    if (typeof item.credential === 'string' && item.credential) {
      server.credential = item.credential.slice(0, 256);
    }
    if (typeof item.credentialType === 'string' && item.credentialType) {
      server.credentialType = item.credentialType.slice(0, 32);
    }

    out.push(server);
    if (out.length >= 8) break;
  }

  return out.length ? out : null;
}

function sanitizeTurnUrls(value) {
  if (!Array.isArray(value)) return null;

  const out = [];
  for (const rawUrl of value) {
    const u = sanitizeIceUrl(rawUrl);
    if (!u) continue;
    if (!/^turns?:/i.test(u)) continue;
    out.push(u);
    if (out.length >= 8) break;
  }

  return out.length ? out : null;
}

function cloneIceServer(server) {
  const out = {
    urls: Array.isArray(server.urls) ? server.urls.slice() : server.urls,
  };

  if (typeof server.username === 'string') out.username = server.username;
  if (typeof server.credential === 'string') out.credential = server.credential;
  if (typeof server.credentialType === 'string') out.credentialType = server.credentialType;
  return out;
}

function cloneIceServers(servers) {
  if (!Array.isArray(servers)) return null;
  return servers.map(cloneIceServer);
}

function parseTurnTtlSecondsOrExit(value, fallback = 600) {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) process.exit(1);
  const ttl = Math.floor(n);
  if (ttl < 30 || ttl > 86400) process.exit(1);
  return ttl;
}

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

function parseTurnAuthSecretOrExit(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) process.exit(1);
  // Fail-fast on placeholder/demo secrets to avoid accidental weak production config.
  if (s === 'change-me-secret') process.exit(1);
  if (s.length < 16) process.exit(1);
  return s;
}

function buildDynamicTurnServer(turnConfig) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiresAt = nowSeconds + turnConfig.ttlSeconds;
  const nonce = crypto.randomBytes(8).toString('hex');
  const username = `${expiresAt}:${nonce}`;
  const credential = crypto.createHmac('sha1', turnConfig.secret).update(username).digest('base64');

  return {
    urls: turnConfig.urls.length === 1 ? turnConfig.urls[0] : turnConfig.urls.slice(),
    username,
    credential,
  };
}

function loadRuntimeConfigFactoryOrExit() {
  const configBase = { v: 1 };
  let staticIceServers = null;
  let dynamicTurn = null;
  let icePolicy = null;

  if (ICE_SERVERS_JSON) {
    let parsed = null;
    try {
      parsed = JSON.parse(ICE_SERVERS_JSON);
    } catch {
      process.exit(1);
    }

    const sanitized = sanitizeIceServers(parsed);
    if (!sanitized) process.exit(1);
    staticIceServers = sanitized;
  }

  if ((TURN_URLS_JSON && !TURN_AUTH_SECRET) || (!TURN_URLS_JSON && TURN_AUTH_SECRET)) {
    process.exit(1);
  }

  if (TURN_URLS_JSON && TURN_AUTH_SECRET) {
    let parsedTurnUrls = null;
    try {
      parsedTurnUrls = JSON.parse(TURN_URLS_JSON);
    } catch {
      process.exit(1);
    }

    const sanitizedTurnUrls = sanitizeTurnUrls(parsedTurnUrls);
    if (!sanitizedTurnUrls) process.exit(1);

    dynamicTurn = {
      urls: sanitizedTurnUrls,
      secret: parseTurnAuthSecretOrExit(TURN_AUTH_SECRET),
      ttlSeconds: parseTurnTtlSecondsOrExit(TURN_TTL_SECONDS_RAW, 600),
    };
  }

  if (ICE_TRANSPORT_POLICY) {
    const policy = ICE_TRANSPORT_POLICY.toLowerCase();
    if (policy === 'relay') {
      icePolicy = 'relay';
    } else if (policy !== 'all') {
      process.exit(1);
    }
  }

  return () => {
    const config = { ...configBase };

    if (staticIceServers) {
      config.iceServers = cloneIceServers(staticIceServers);
    }

    if (dynamicTurn) {
      if (!config.iceServers) config.iceServers = [];
      config.iceServers.push(buildDynamicTurnServer(dynamicTurn));
    }

    if (icePolicy) {
      config.icePolicy = icePolicy;
    }

    return config;
  };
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

  const host = String(req.headers.host || '').trim().toLowerCase()
    .replace(/:\d+$/, '')
    .replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || net.isIP(host)) return false;
  return true;
}

function setSecurityHeaders(res) {
  // Keep these headers conservative to avoid breaking WebRTC.
  // No request logging; no identifying headers.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (wantsStrictTransport(res.req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  if (stopping) res.setHeader('Connection', 'close');

  // Narrow CSP that still allows ws/wss signaling and module scripts.
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "connect-src 'self' ws: wss:",
  ].join('; '));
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

const runtimeConfigFactory = loadRuntimeConfigFactoryOrExit();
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

// Same-origin signaling is the default deployment target.
signaling = createSignalingServer({
  server,
  enforceSameOrigin,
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
