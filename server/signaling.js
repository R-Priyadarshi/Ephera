/**
 * EPHERA — Signaling on Node's `ws` (the app server, the dev runners and the tests)
 *
 * The rooms and their rules live in signaling-core.js, which the Cloudflare Worker runs
 * too (cloudflare/worker/worker.js). This file only opens the WebSocket server they run on.
 *
 * This module is testable and does not attach process signal handlers.
 * The CLI entrypoint lives in server/index.js.
 */

const { WebSocketServer } = require('ws');
const core = require('./signaling-core');

function createSignalingServer(options = {}) {
  const rawPort = Number(options.port ?? process.env.PORT ?? 8080);
  const port = Number.isFinite(rawPort) ? rawPort : 8080;
  const httpServer = options.server || null;
  const host = (typeof options.host === 'string' && options.host.trim())
    ? options.host.trim()
    : null;

  const wss = new WebSocketServer({
    ...(httpServer ? { server: httpServer } : { port, ...(host ? { host } : {}) }),
    maxPayload: core.maxPayloadBytesFor(options),
    perMessageDeflate: false,
  });

  const ready = httpServer
    ? Promise.resolve()
    : new Promise((resolve, reject) => {
      wss.once('listening', resolve);
      wss.once('error', reject);
    });

  const { rooms, close } = core.attachSignaling(wss, options);

  return {
    wss,
    rooms,
    ready,
    close,
    get port() {
      try {
        const addr = wss.address();
        if (addr && typeof addr === 'object' && Number.isFinite(addr.port)) return addr.port;
      } catch {}

      if (httpServer && typeof httpServer.address === 'function') {
        try {
          const addr = httpServer.address();
          if (addr && typeof addr === 'object' && Number.isFinite(addr.port)) return addr.port;
        } catch {}
      }

      return port;
    },
  };
}

module.exports = {
  ...core,
  createSignalingServer,
};
