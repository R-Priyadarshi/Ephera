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
 *
 * Stage 43: /relay, Ephera's own relay, is one more object per relay session (RelayPipe),
 * made where the first of its two devices reaches Cloudflare. It joins the two sockets whose
 * tickets the rooms handed out (server/relay-desk.js) and passes each sealed message on as
 * it is, like server/relay.js on the app server. It too keeps nothing.
 */

import { DurableObject } from 'cloudflare:workers';
import { EventEmitter } from 'node:events';
import { attachSignaling } from '../../server/signaling-core.js';
import { createRuntimeConfig, relayEnabled } from '../../server/runtime-config.js';
import {
  createRelayDesk,
  isRelaySession,
  RELAY_CLOSE_LIMIT,
  RELAY_CLOSE_PEER_GONE,
  RELAY_CLOSE_REFUSED,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_READY,
  RELAY_REPORT_EVERY,
} from '../../server/relay-desk.js';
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

// What the relay may pass in a UTC day. Cloudflare's free plan allows 100,000 Durable Object
// requests a day, rooms and relay together, past which connecting fails until 00:00 UTC.
// Cloudflare bills 20 incoming WebSocket messages as one request but does not say that the
// free plan counts them so; this allowance leaves the rooms half of the day's requests even
// if every message counts as one. A transfer takes about 18 messages a megabyte (64 KB frames
// and an acknowledgement every eight), so this is about 2.7 GB a day.
const RELAY_MESSAGES_PER_DAY = 50_000;

// RELAY=off turns the relay off; a value that cannot be read leaves it off (and /readyz
// fails, through createRuntimeConfig).
function relayOn(env) {
  try {
    return relayEnabled(env);
  } catch {
    return false;
  }
}

function rooms(env) {
  return env.SIGNALING.getByName('ephera');
}

export class Signaling extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Stands in for the `ws` WebSocketServer the core runs on elsewhere.
    this.server = new EventEmitter();
    this.server.clients = new Set();
    this.relayDesk = relayOn(env)
      // RELAY_MESSAGES_PER_DAY in the environment is for the tests only (cloudflare/test).
      ? createRelayDesk({ messagesPerDay: positiveNumber(env.RELAY_MESSAGES_PER_DAY) || RELAY_MESSAGES_PER_DAY })
      : null;
    attachSignaling(this.server, {
      enforceSameOrigin: true,
      // Cloudflare names the visitor in CF-Connecting-IP; no proxy header is read.
      trustProxy: 0,
      // For the tests only (cloudflare/test): production uses the core's defaults.
      pingIntervalMs: positiveNumber(env.PING_INTERVAL_MS),
      relayDesk: this.relayDesk,
    });
  }

  // Asked by a RelayPipe (below), never from outside: which side a relay ticket is for, once.
  admitRelay(session, token) {
    return this.relayDesk ? this.relayDesk.admit(session, token) : null;
  }

  // Told by a RelayPipe how many messages it has passed. False once today's are spent.
  countRelay(n) {
    return this.relayDesk ? this.relayDesk.count(n) : false;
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
      // Stage 46: Cloudflare marks a visitor through Tor (below, and the site's _worker.js).
      tor: request.headers.get(TOR_HEADER) === '1',
    });
    return new Response(null, { status: 101, webSocket: page });
  }
}

/**
 * One relay session (Stage 43): the two devices' sockets, by the side of their tickets, 'a'
 * and 'b'. The sockets use Cloudflare's hibernation, so the object is billed only while it
 * passes a message on, and between messages it may be dropped from memory. What it needs
 * stays with the sockets, in memory, for as long as they are open: the side of each is its
 * tag, and how many messages it has sent since the last report is its attachment, so a pipe
 * that goes quiet loses none of its count.
 */
export class RelayPipe extends DurableObject {
  socketFor(role) {
    return this.ctx.getWebSockets(role).find((ws) => ws.readyState === OPEN) || null;
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response(null, { status: 426 });
    const url = new URL(request.url);
    const role = await rooms(this.env).admitRelay(url.searchParams.get('s'), url.searchParams.get('t'));
    if (role !== 'a' && role !== 'b') return new Response(null, { status: 403 });
    const [page, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment(0);
    const a = this.socketFor('a');
    const b = this.socketFor('b');
    if (a && b) {
      a.send(RELAY_READY);
      b.send(RELAY_READY);
    }
    return new Response(null, { status: 101, webSocket: page });
  }

  async webSocketMessage(ws, message) {
    // Only sealed binary messages are carried, and only between two devices that are both
    // here.
    const [role] = this.ctx.getTags(ws);
    const peer = this.socketFor(role === 'a' ? 'b' : 'a');
    if (typeof message === 'string' || message.byteLength > RELAY_MAX_MESSAGE_BYTES || !peer) {
      this.closeAll(peer ? RELAY_CLOSE_REFUSED : RELAY_CLOSE_PEER_GONE);
      return;
    }
    peer.send(message);
    const sent = (ws.deserializeAttachment() || 0) + 1;
    ws.serializeAttachment(sent);
    if (sent + (peer.deserializeAttachment() || 0) >= RELAY_REPORT_EVERY && !(await this.report())) {
      this.closeAll(RELAY_CLOSE_LIMIT);
    }
  }

  async webSocketClose(ws) {
    await this.ended(ws);
  }

  async webSocketError(ws) {
    await this.ended(ws);
  }

  // One socket closed: the other device is told it has gone.
  async ended(ws) {
    try { ws.close(); } catch {}
    this.closeAll(RELAY_CLOSE_PEER_GONE);
    await this.report(new Set([ws, ...this.ctx.getWebSockets()]));
  }

  // Tells the rooms how many messages have passed since the last report, and starts the
  // count again. False once today's allowance is spent.
  async report(sockets = this.ctx.getWebSockets()) {
    let n = 0;
    for (const ws of sockets) {
      try {
        n += ws.deserializeAttachment() || 0;
        ws.serializeAttachment(0);
      } catch {}
    }
    return n > 0 ? rooms(this.env).countRelay(n) : true;
  }

  closeAll(code) {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== OPEN) continue;
      try { ws.close(code); } catch {}
    }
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

// Stage 46: a visitor through Tor, which Cloudflare marks with the country code T1. The site's
// _worker.js (scripts/build-cloudflare.cjs) says so in this header, which it takes from no
// visitor; here Cloudflare's own mark is read as well, where it reaches the Worker. The rooms
// do not show such a visitor to others as nearby, as its address is shared with strangers.
const TOR_HEADER = 'Ephera-Tor';

function markTor(request) {
  const tor = (request.cf && request.cf.country === 'T1') || request.headers.get(TOR_HEADER) === '1';
  const headers = new Headers(request.headers);
  if (tor) headers.set(TOR_HEADER, '1');
  else headers.delete(TOR_HEADER);
  return new Request(request, { headers });
}

export default {
  async fetch(request, env) {
    const { hostname, pathname, search } = new URL(request.url);
    if (hostname.endsWith('.workers.dev')) return respond(308, null, { Location: SITE + pathname + search });

    if (pathname === '/signal') {
      if (request.headers.get('Upgrade') !== 'websocket') return respond(404, 'Not Found');
      // Nearby devices and the limits per visitor go by the address Cloudflare names each
      // visitor with. A socket without one cannot be told apart from strangers: refused.
      if (!request.headers.get('CF-Connecting-IP')) return respond(403, 'Forbidden');
      return rooms(env).fetch(markTor(request));
    }

    // Stage 43: one relay session's socket goes to that session's own object. The ticket is
    // checked there, by the rooms that handed it out.
    if (pathname === '/relay') {
      const session = new URL(request.url).searchParams.get('s');
      if (request.headers.get('Upgrade') !== 'websocket' || !relayOn(env) || !isRelaySession(session)) {
        return respond(404, 'Not Found');
      }
      return env.RELAY_PIPE.getByName(session).fetch(request);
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
