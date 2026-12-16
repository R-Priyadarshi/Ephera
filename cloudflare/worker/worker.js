/**
 * EPHERA — The Cloudflare copy of the app server (Stage 35)
 *
 * Cloudflare Pages serves the site at https://ephera.pages.dev: the files in dist/
 * (scripts/build-cloudflare.cjs puts them there, with the headers of
 * server/security-headers.js) and, through its ROOMS binding, this Worker for the rest, as
 * server/serve.js answers it: /signal, /healthz, /readyz, /runtime-config. The Worker's own
 * workers.dev address sends every request on to the same path of the site.
 *
 * Every page's signaling socket goes to one Durable Object, which runs the same rooms as the
 * app server (server/signaling-core.js). It keeps them in memory only and never touches the
 * storage Cloudflare gives it: when the last socket closes, Cloudflare drops the object and
 * nothing of it remains.
 */

import { DurableObject } from 'cloudflare:workers';
import { EventEmitter } from 'node:events';
import { attachSignaling } from '../../server/signaling-core.js';
import { createRuntimeConfig } from '../../server/runtime-config.js';
import { SECURITY_HEADERS, STRICT_TRANSPORT_SECURITY } from '../../server/security-headers.js';

const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

// A Worker cannot send a WebSocket ping, so the server's ping is a message, answered by
// {"type":"pong"} (client/app.js answerServerPing).
const PING = JSON.stringify({ type: 'ping' });

// Said to a socket that has stopped answering, as it is let go.
const GOING_AWAY = 1001;

const decoder = new TextDecoder();

/**
 * One page's socket, made to look like a `ws` socket for signaling-core.js. The core decides
 * everything; this only carries it out with the Workers WebSocket API.
 */
class PageSocket extends EventEmitter {
  constructor(ws, clients) {
    super();
    this.ws = ws;
    this.clients = clients;
    this.readyState = OPEN;
    // Binary messages as bytes, as `ws` gives them, rather than the standard's Blob.
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('message', (event) => {
      if (this.readyState !== OPEN) return;
      // Text as `ws` hands it to the core: a binary message is read as UTF-8.
      this.emit('message', typeof event.data === 'string' ? event.data : decoder.decode(event.data));
    });
    // The page closed, or the connection failed.
    ws.addEventListener('close', () => {
      try { ws.close(); } catch {}
      this.closed();
    });
    ws.addEventListener('error', () => this.closed());
  }

  send(text) {
    this.ws.send(text);
  }

  ping() {
    if (this.readyState === OPEN) this.send(PING);
  }

  // Ask the page to close; 'close' follows when it has (or at terminate()).
  close(code) {
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSING;
    try {
      this.ws.close(code);
    } catch {
      this.closed();
    }
  }

  // Let the socket go now. A Worker cannot cut a connection without a close frame, so a
  // page that is still there hears "going away"; the core forgets the socket at once.
  terminate() {
    if (this.readyState === CLOSED) return;
    if (this.readyState === OPEN) {
      try { this.ws.close(GOING_AWAY); } catch {}
    }
    this.closed();
  }

  closed() {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.clients.delete(this);
    this.emit('close');
  }
}

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export class Signaling extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Stands in for the `ws` WebSocketServer the core runs on elsewhere.
    this.server = new EventEmitter();
    this.server.clients = new Set();
    attachSignaling(this.server, {
      enforceSameOrigin: true,
      // Cloudflare names the visitor in CF-Connecting-IP; no proxy header is read.
      trustProxy: 0,
      // For the tests only (cloudflare/test): production uses the core's defaults.
      pingIntervalMs: positiveNumber(env.PING_INTERVAL_MS),
    });
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response(null, { status: 426 });
    const url = new URL(request.url);
    const [page, server] = Object.values(new WebSocketPair());
    server.accept();
    const socket = new PageSocket(server, this.server.clients);
    this.server.clients.add(socket);
    this.server.emit('connection', socket, {
      headers: {
        host: url.host,
        ...(request.headers.has('Origin') ? { origin: request.headers.get('Origin') } : {}),
      },
      socket: {
        remoteAddress: request.headers.get('CF-Connecting-IP') || '',
        encrypted: url.protocol === 'https:',
      },
    });
    return new Response(null, { status: 101, webSocket: page });
  }
}

// Every answer of the Worker's own carries the headers the files get from _headers. The
// copy on Cloudflare is only ever reached over HTTPS, so Strict-Transport-Security is on.
const HEADERS = Object.freeze({
  ...SECURITY_HEADERS,
  'Strict-Transport-Security': STRICT_TRANSPORT_SECURITY,
});

function respond(status, body = null, extra = {}) {
  const type = body === null ? {} : { 'Content-Type': 'text/plain; charset=utf-8' };
  return new Response(body, { status, headers: { ...HEADERS, ...type, ...extra } });
}

function respondJson(status, obj) {
  return respond(status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8' });
}

// Read once per Worker instance. A setting that cannot be read makes /readyz fail, so a
// deploy with a bad value is caught before anyone relies on it.
let runtimeConfig = null;
function runtimeConfigFor(env) {
  if (!runtimeConfig) {
    try {
      runtimeConfig = { build: createRuntimeConfig(env) };
    } catch {
      runtimeConfig = { build: null };
    }
  }
  return runtimeConfig.build;
}

// Where the Worker's own address sends its visitors. Through Pages, a request keeps the
// site's address, so only a visit to the workers.dev address itself is moved.
const SITE = 'https://ephera.pages.dev';

export default {
  async fetch(request, env) {
    const { hostname, pathname, search } = new URL(request.url);
    if (hostname.endsWith('.workers.dev')) return respond(308, null, { Location: SITE + pathname + search });

    if (pathname === '/signal') {
      if (request.headers.get('Upgrade') !== 'websocket') return respond(404, 'Not Found');
      // Nearby devices and the limits per visitor go by the address Cloudflare names each
      // visitor with. A socket without one cannot be told apart from strangers: refused.
      if (!request.headers.get('CF-Connecting-IP')) return respond(403, 'Forbidden');
      return env.SIGNALING.getByName('ephera').fetch(request);
    }

    if (pathname === '/healthz') {
      return respondJson(200, { ok: true, service: 'ephera-app', signalingReady: true, stopping: false });
    }

    if (pathname === '/readyz') {
      const ready = !!runtimeConfigFor(env);
      return respondJson(ready ? 200 : 503, { ok: ready, signalingReady: ready, stopping: false });
    }

    if (pathname === '/runtime-config') {
      const build = runtimeConfigFor(env);
      return build ? respondJson(200, build()) : respondJson(503, { ok: false });
    }

    return respond(404, 'Not Found');
  },
};
