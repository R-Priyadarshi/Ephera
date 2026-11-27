/**
 * Ephera local dev runner.
 *
 * Starts:
 * - Static client server (http://localhost:3000 by default)
 * - WebSocket signaling (same origin by default)
 *
 * Notes:
 * - No request logging. No persistence.
 * - For receive-to-folder on other devices, use `npm run dev:secure`.
 */

const http = require('http');
const path = require('path');

const { createSignalingServer } = require('./server/signaling');
const { serveStatic } = require('./server/static');

const ROOT = __dirname;
const CLIENT_DIR = path.join(ROOT, 'client');

const CLIENT_PORT = Number(process.env.CLIENT_PORT || 3000);
const SIGNALING_PORT = (() => {
  if (!Object.prototype.hasOwnProperty.call(process.env, 'SIGNALING_PORT')) return CLIENT_PORT;
  const n = Number(process.env.SIGNALING_PORT);
  return Number.isFinite(n) ? n : CLIENT_PORT;
})();

function setSecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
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

let stopping = false;
let signaling = null;

const server = http.createServer((req, res) => {
  try {
    const raw = typeof req.url === 'string' && req.url ? req.url : '/';
    const cut = raw.search(/[?#]/);
    const pathname = cut >= 0 ? raw.slice(0, cut) : raw;

    if (pathname === '/healthz') {
      writeJson(res, 200, {
        ok: true,
        service: 'ephera-dev',
        signalingReady: true,
        stopping: !!stopping,
      });
      return;
    }

    if (pathname === '/readyz') {
      writeJson(res, stopping ? 503 : 200, {
        ok: !stopping,
        signalingReady: true,
        stopping: !!stopping,
      });
      return;
    }

    if (pathname === '/runtime-config') {
      writeJson(res, 200, { v: 1 });
      return;
    }

    serveStatic(CLIENT_DIR, req, res, { setHeaders: setSecurityHeaders });
  } catch {
    try { res.statusCode = 500; res.end(); } catch {}
  }
});

server.listen(CLIENT_PORT, '0.0.0.0', () => {
  const base = `http://localhost:${CLIENT_PORT}`;
  const clientUrl = SIGNALING_PORT === CLIENT_PORT ? base : `${base}?signalPort=${SIGNALING_PORT}`;
  console.log(`Client:    ${clientUrl}`);
  console.log(`Signaling: ws://localhost:${SIGNALING_PORT}`);
});

server.on('error', (err) => {
  if (!err || typeof err.code !== 'string') {
    process.exit(1);
    return;
  }

  if (err.code === 'EADDRINUSE') {
    console.error(`Client port ${CLIENT_PORT} is already in use.`);
    console.error('Set CLIENT_PORT to a free port, or stop the process using it.');
    shutdown(1);
    return;
  }

  console.error(err);
  shutdown(1);
});

// Start signaling after the HTTP server exists.
signaling = SIGNALING_PORT === CLIENT_PORT
  ? createSignalingServer({ server })
  : createSignalingServer({ port: SIGNALING_PORT });

signaling.ready.catch(() => {
  shutdown(1);
});

signaling.wss.on('error', () => {
  shutdown(1);
});

async function shutdown(exitCode = 0) {
  if (stopping) return;
  stopping = true;

  try { if (signaling) await signaling.close(); } catch {}
  signaling = null;

  await new Promise((resolve) => {
    try { server.close(() => resolve()); } catch { resolve(); }
  });

  if (exitCode) process.exit(exitCode);
}

process.on('SIGINT', () => {
  shutdown(0).catch(() => process.exit(1));
});
process.on('SIGTERM', () => {
  shutdown(0).catch(() => process.exit(1));
});
