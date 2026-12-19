/**
 * EPHERA — Signaling on Node's `ws` (the app server, the dev runners and the tests)
 *
 * The rooms and their rules live in signaling-core.js, which the Cloudflare Worker runs
 * too (cloudflare/worker/worker.js). This file only opens the WebSocket server they run on.
 *
 * This module is testable and does not attach process signal handlers.
 * The CLI entrypoint lives in server/index.js.
 */

const http = require('http');
const { WebSocketServer } = require('ws');
const core = require('./signaling-core');
const { createRelayDesk } = require('./relay-desk');
const { createRelayServer, refuse } = require('./relay');

function upgradeUrl(req) {
  try {
    return new URL(req.url || '/', 'http://localhost');
  } catch {
    return null;
  }
}

/**
 * `relay`: whether Ephera's relay runs at /relay (Stage 43; on unless false).
 * `relayMessagesPerDay`: what it may pass in a UTC day (relay-desk.js); 0, the default, for
 * no limit.
 */
function createSignalingServer(options = {}) {
  const rawPort = Number(options.port ?? process.env.PORT ?? 8080);
  const port = Number.isFinite(rawPort) ? rawPort : 8080;
  const host = (typeof options.host === 'string' && options.host.trim())
    ? options.host.trim()
    : null;
  // Without a server to share, one of its own that only takes WebSocket upgrades.
  const ownServer = options.server ? null : http.createServer((req, res) => {
    res.statusCode = 426;
    res.end();
  });
  const httpServer = options.server || ownServer;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: core.maxPayloadBytesFor(options),
    perMessageDeflate: false,
  });

  const relayDesk = options.relay === false
    ? null
    : createRelayDesk({ messagesPerDay: Number(options.relayMessagesPerDay ?? process.env.RELAY_MESSAGES_PER_DAY) || 0 });
  const relay = relayDesk ? createRelayServer(relayDesk) : null;

  // /relay goes to the relay; every other path, as before, to the rooms.
  function onUpgrade(req, socket, head) {
    const url = upgradeUrl(req);
    if (url && url.pathname === '/relay') {
      if (relay) relay.handleUpgrade(req, socket, head, url);
      else refuse(socket, 404, 'Not Found');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  }
  httpServer.on('upgrade', onUpgrade);

  const ready = ownServer
    ? new Promise((resolve, reject) => {
      ownServer.once('listening', resolve);
      ownServer.once('error', reject);
      ownServer.listen(port, ...(host ? [host] : []));
    })
    : Promise.resolve();

  const signaling = core.attachSignaling(wss, { ...options, relayDesk });

  async function close() {
    httpServer.off('upgrade', onUpgrade);
    if (relay) relay.close();
    await signaling.close();
    if (ownServer) await new Promise((resolve) => ownServer.close(() => resolve()));
  }

  return {
    wss,
    rooms: signaling.rooms,
    relayDesk,
    ready,
    close,
    get port() {
      try {
        const addr = httpServer.address();
        if (addr && typeof addr === 'object' && Number.isFinite(addr.port)) return addr.port;
      } catch {}
      return port;
    },
  };
}

module.exports = {
  ...core,
  createSignalingServer,
};
