/**
 * EPHERA — Stateless Signaling (the protocol, apart from any one kind of server)
 *
 * attachSignaling() runs the rooms on a WebSocket server it is given: Node's `ws`
 * (server/signaling.js: the app server, the dev runners, the tests) or the Cloudflare
 * Worker's (cloudflare/worker/worker.js). Both take this same file, so the rules are the same
 * wherever Ephera runs.
 *
 * ZERO-MEMORY GUARANTEES:
 * - No disk writes
 * - No persistent logs
 * - No payload inspection beyond minimal validation/caps
 * - No recovery
 * - All state lives only in RAM
 * - Process death = total amnesia
 */

const net = require('net');
const { randomBytes, timingSafeEqual } = require('crypto');
const { createRoomStore } = require('./rooms');
const { createNearby } = require('./nearby');

// A socket the server has refused or kicked gets this long to complete the closing
// handshake (so the client can read the close code) before the connection is dropped.
const CLOSE_GRACE_MS = 1000;
// Above this many sockets waiting out the grace period, further ones are dropped at once.
const MAX_CLOSING_SOCKETS = 256;
const IP_RATE_SWEEP_INTERVAL_MS = 30 * 1000;
const MAX_TRUSTED_PROXY_HOPS = 8;

const DEFAULT_MAX_PEERS_PER_ROOM = 2;
// Stage 34: the most devices a room holds once its owner adds seats: the owner and eight.
const DEFAULT_MAX_SEATS_PER_ROOM = 9;
const DEFAULT_MAX_PAYLOAD_BYTES = 256 * 1024; // signaling-only; must still allow SDP + ICE
const DEFAULT_PING_INTERVAL_MS = 30 * 1000;
const DEFAULT_MAX_CONNECTIONS = 2048;
const DEFAULT_MAX_ROOMS = 4096;
const DEFAULT_MAX_MESSAGES_PER_WINDOW = 240;
const DEFAULT_MESSAGE_RATE_WINDOW_MS = 10 * 1000;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 64;
const DEFAULT_MAX_MESSAGES_PER_IP_PER_WINDOW = 1200;
const DEFAULT_MAX_ROOM_OPS_PER_IP_PER_WINDOW = 120;
const DEFAULT_ROOM_OPS_WINDOW_MS = 60 * 1000;
const DEFAULT_ROOM_OPS_COOLDOWN_MS = 30 * 1000;
// Every room asks for a join code once (Stage 33), so this matches the room budget.
const DEFAULT_MAX_OWNER_OPS_PER_IP_PER_WINDOW = 120;
const DEFAULT_OWNER_OPS_WINDOW_MS = 60 * 1000;
const DEFAULT_OWNER_OPS_COOLDOWN_MS = 30 * 1000;
const DEFAULT_JOIN_DENY_DELAY_MS = 120;
const DEFAULT_JOIN_KEY_BYTES = 24;
const DEFAULT_PEER_ID_BYTES = 12;
// Room numbers for join codes are few, so trying one costs as much as this many other room
// operations: at the default budget an address can try twelve a minute.
const JOIN_CODE_COST = 10;

function parseAllowedOrigins(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  if (raw === '*') return { any: true, set: null };

  const set = new Set();
  for (const part of raw.split(',')) {
    const s = part.trim();
    if (s) set.add(s);
  }
  if (set.size === 0) return null;
  return { any: false, set };
}

function sanitizeRoomId(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;

  // Avoid path/space weirdness; keep ids URL-safe and compact.
  // Allows: letters, digits, underscore, hyphen. Must start with alnum.
  if (s.length > 96) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(s)) return null;
  return s;
}

function sanitizeRoomJoinKey(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  if (s.length < 16 || s.length > 128) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  return s;
}

// The room number at the start of a join code (Stage 33).
function sanitizeNameplate(value) {
  return typeof value === 'string' && /^[0-9]{3,8}$/.test(value) ? value : null;
}

// A page's marker for its session (Stage 34): passed on to the room's owner, so a device
// that comes back is known as the one that left. It is no secret and proves nothing.
function sanitizeSessionMarker(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value) ? value : null;
}

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function generateRoomJoinKey() {
  // 24 random bytes -> 32 base64url chars.
  return randomBytes(DEFAULT_JOIN_KEY_BYTES).toString('base64url');
}

function generatePeerId() {
  // 12 random bytes -> 16 base64url chars.
  return randomBytes(DEFAULT_PEER_ID_BYTES).toString('base64url');
}

function byteLengthUtf8(value) {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (Buffer.isBuffer(value)) return value.length;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  return 0;
}

function safeSend(socket, obj) {
  if (!socket || socket.readyState !== 1) return;
  try {
    socket.send(JSON.stringify(obj));
  } catch {
    // intentionally silent
  }
}

function parsePositiveInt(value, fallback, min = 1) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string' && !value.trim()) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.floor(n));
}

function parseBooleanFlag(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return fallback;
  const s = value.trim().toLowerCase();
  if (!s) return fallback;
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return fallback;
}

function normalizeIp(value) {
  if (typeof value !== 'string') return '';
  let ip = value.trim();
  if (!ip) return '';
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  return ip;
}

/**
 * TRUST_PROXY is the number of reverse proxies in front of this server that are trusted to
 * report the address they received the request from. 0 (the default) trusts none.
 * `1`, `true`, `yes` and `on` all mean one proxy.
 */
function parseTrustedProxyHops(value, fallback = 0) {
  const clamp = (n) => Math.max(0, Math.min(MAX_TRUSTED_PROXY_HOPS, Math.floor(n)));
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return Number.isFinite(value) ? clamp(value) : fallback;
  if (typeof value !== 'string') return fallback;
  const s = value.trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'true' || s === 'yes' || s === 'on') return 1;
  if (s === 'false' || s === 'no' || s === 'off') return 0;
  if (/^\d{1,3}$/.test(s)) return clamp(Number(s));
  return fallback;
}

function forwardedForChain(headers) {
  if (!headers || typeof headers !== 'object') return [];
  const raw = headers['x-forwarded-for'];
  const text = Array.isArray(raw)
    ? raw.filter((item) => typeof item === 'string').join(',')
    : (typeof raw === 'string' ? raw : '');
  if (!text) return [];
  return text.split(',').map((part) => part.trim()).filter(Boolean);
}

// Proxies write addresses as "1.2.3.4", "1.2.3.4:5678", "2001:db8::1" or "[2001:db8::1]:5678".
function stripForwardedPort(entry) {
  const s = String(entry || '').trim();
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(s);
  if (bracketed) return bracketed[1];
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(s)) return s.slice(0, s.lastIndexOf(':'));
  return s;
}

// One customer network normally holds a whole IPv6 /64, so a limit keyed on the full
// address is evaded by picking another address in the same network.
function ipv6Prefix64(ip) {
  let text = ip;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map((n) => Number(n));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const gap = text.indexOf('::');
  const left = (gap >= 0 ? text.slice(0, gap) : text).split(':').filter(Boolean);
  const right = gap >= 0 ? text.slice(gap + 2).split(':').filter(Boolean) : [];
  const zeros = new Array(Math.max(0, 8 - left.length - right.length)).fill('0');
  const hextets = [...left, ...zeros, ...right];
  return `${hextets.slice(0, 4).map((h) => parseInt(h, 16).toString(16)).join(':')}::/64`;
}

/**
 * The key per-address limits are counted under: a validated IPv4 address, or the /64 of an
 * IPv6 address. Returns '' for anything that is not an IP address.
 */
function rateLimitKeyForAddress(value) {
  const ip = normalizeIp(value);
  const family = net.isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) return '';

  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped && net.isIPv4(mapped[1])) return mapped[1];
  return ipv6Prefix64(ip.toLowerCase());
}

/**
 * The address per-IP limits apply to.
 *
 * Without trusted proxies it is the address of the connecting socket. With N trusted
 * proxies it is the Nth entry from the right of `X-Forwarded-For`: each proxy appends the
 * address it received the request from, so entries further left were written by something
 * that is not trusted (ultimately the client) and are ignored.
 */
// Cloudflare's published addresses (cloudflare.com/ips, 2026-12-16). Render puts Cloudflare in
// front of every service, so the address its proxy reports is a Cloudflare edge that many
// visitors share; Cloudflare names the visitor in CF-Connecting-IP, a header it sets itself.
const CLOUDFLARE = new net.BlockList();
for (const range of [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32',
]) {
  const [address, bits] = range.split('/');
  CLOUDFLARE.addSubnet(address, Number(bits), net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

function isCloudflareAddress(value) {
  const ip = normalizeIp(value);
  const family = net.isIP(ip);
  return family !== 0 && CLOUDFLARE.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

// The address the outermost trusted proxy saw the request come from: '' when none is trusted.
function trustedEntry(req, trustedProxyHops) {
  const hops = parseTrustedProxyHops(trustedProxyHops, 0);
  if (hops <= 0) return '';
  const chain = forwardedForChain(req && req.headers ? req.headers : null);
  return chain.length === 0 ? '' : stripForwardedPort(chain[Math.max(0, chain.length - hops)]);
}

function getClientIp(req, trustedProxyHops = 0) {
  const remote = rateLimitKeyForAddress(req && req.socket && typeof req.socket.remoteAddress === 'string'
    ? req.socket.remoteAddress
    : '') || 'unknown';

  const entry = trustedEntry(req, trustedProxyHops);
  if (!entry) return remote;
  // Only a request that a trusted proxy saw arrive from Cloudflare carries Cloudflare's word:
  // from anywhere else the header is whatever the sender wrote.
  if (isCloudflareAddress(entry)) {
    const visitor = rateLimitKeyForAddress(req.headers['cf-connecting-ip']);
    if (visitor) return visitor;
  }
  return rateLimitKeyForAddress(entry) || remote;
}

// Stage 46: whether the visitor came through Tor, whose exits many strangers share. Cloudflare
// marks such a visitor with the country code T1, believed on the same terms as its address;
// the Cloudflare copy of the rooms is told in req.tor.
function cameThroughTor(req, trustedProxyHops = 0) {
  if (req && req.tor === true) return true;
  const entry = trustedEntry(req, trustedProxyHops);
  return !!entry && isCloudflareAddress(entry) && req.headers['cf-ipcountry'] === 'T1';
}

function effectiveRequestProtocol(req) {
  if (req && req.headers) {
    const forwardedRaw = req.headers['x-forwarded-proto'];
    if (typeof forwardedRaw === 'string' && forwardedRaw.trim()) {
      const first = forwardedRaw.split(',')[0].trim().toLowerCase();
      if (first === 'http' || first === 'https') return `${first}:`;
    }
  }
  return (req && req.socket && req.socket.encrypted) ? 'https:' : 'http:';
}

function defaultPortForProtocol(protocol) {
  return protocol === 'https:' ? '443' : '80';
}

function isSameOriginRequest(req) {
  const headers = req && req.headers ? req.headers : null;
  const originRaw = headers && typeof headers.origin === 'string' ? headers.origin : '';
  const hostRaw = headers && typeof headers.host === 'string' ? headers.host : '';
  if (!originRaw || !hostRaw) return false;

  let origin;
  let expected;
  try {
    origin = new URL(originRaw);
    expected = new URL(`${effectiveRequestProtocol(req)}//${hostRaw}`);
  } catch {
    return false;
  }

  const originPort = origin.port || defaultPortForProtocol(origin.protocol);
  const expectedPort = expected.port || defaultPortForProtocol(expected.protocol);

  return (
    origin.protocol === expected.protocol &&
    origin.hostname.toLowerCase() === expected.hostname.toLowerCase() &&
    originPort === expectedPort
  );
}

// The largest message a client may send. The WebSocket server is told it too, so that a
// larger one is refused before it is read in full.
function maxPayloadBytesFor(options = {}) {
  return Number.isFinite(options.maxPayloadBytes)
    ? Math.max(1024, Math.floor(options.maxPayloadBytes))
    : DEFAULT_MAX_PAYLOAD_BYTES;
}

/**
 * Run the rooms on `wss`, which behaves like a `ws` WebSocketServer: it emits
 * 'connection' (socket, request) and keeps its open sockets in `clients`. Each socket
 * emits 'message', 'close', 'error' and 'pong', and has send(), close(code), terminate(),
 * ping() and readyState (1 open, 3 closed).
 */
function attachSignaling(wss, options = {}) {
  const maxPeersPerRoom = Number.isFinite(options.maxPeersPerRoom)
    ? Math.max(1, Math.floor(options.maxPeersPerRoom))
    : DEFAULT_MAX_PEERS_PER_ROOM;
  const maxSeatsPerRoom = Number.isFinite(options.maxSeatsPerRoom)
    ? Math.max(maxPeersPerRoom, Math.floor(options.maxSeatsPerRoom))
    : Math.max(maxPeersPerRoom, DEFAULT_MAX_SEATS_PER_ROOM);

  const maxPayloadBytes = maxPayloadBytesFor(options);

  const waitingTtlMs = Number.isFinite(options.waitingTtlMs)
    ? Math.max(0, Math.floor(options.waitingTtlMs))
    : undefined;

  const pingIntervalMs = Number.isFinite(options.pingIntervalMs)
    ? Math.max(0, Math.floor(options.pingIntervalMs))
    : DEFAULT_PING_INTERVAL_MS;

  // Stage 32: devices on the same network address see each other (server/nearby.js).
  const nearby = createNearby({
    send: safeSend,
    sanitizeRoomId,
    sanitizeRoomJoinKey,
    requestTtlMs: parsePositiveInt(options.nearbyRequestTtlMs ?? process.env.NEARBY_REQUEST_TTL_MS, 30 * 1000, 1),
  });

  const maxConnections = parsePositiveInt(
    options.maxConnections ?? process.env.MAX_CONNECTIONS,
    DEFAULT_MAX_CONNECTIONS,
    1
  );

  const maxRooms = parsePositiveInt(
    options.maxRooms ?? process.env.MAX_ROOMS,
    DEFAULT_MAX_ROOMS,
    1
  );

  const maxMessagesPerWindow = parsePositiveInt(
    options.maxMessagesPerWindow ?? process.env.MAX_MESSAGES_PER_WINDOW,
    DEFAULT_MAX_MESSAGES_PER_WINDOW,
    1
  );

  const maxConnectionsPerIp = parsePositiveInt(
    options.maxConnectionsPerIp ?? process.env.MAX_CONNECTIONS_PER_IP,
    DEFAULT_MAX_CONNECTIONS_PER_IP,
    1
  );

  const maxMessagesPerIpPerWindow = parsePositiveInt(
    options.maxMessagesPerIpPerWindow ?? process.env.MAX_MESSAGES_PER_IP_PER_WINDOW,
    DEFAULT_MAX_MESSAGES_PER_IP_PER_WINDOW,
    1
  );

  const maxRoomOpsPerIpPerWindow = parsePositiveInt(
    options.maxRoomOpsPerIpPerWindow ?? process.env.MAX_ROOM_OPS_PER_IP_PER_WINDOW,
    DEFAULT_MAX_ROOM_OPS_PER_IP_PER_WINDOW,
    1
  );

  const maxOwnerOpsPerIpPerWindow = parsePositiveInt(
    options.maxOwnerOpsPerIpPerWindow ?? process.env.MAX_OWNER_OPS_PER_IP_PER_WINDOW,
    DEFAULT_MAX_OWNER_OPS_PER_IP_PER_WINDOW,
    1
  );

  const messageRateWindowMs = parsePositiveInt(
    options.messageRateWindowMs ?? process.env.MESSAGE_RATE_WINDOW_MS,
    DEFAULT_MESSAGE_RATE_WINDOW_MS,
    100
  );

  const roomOpsWindowMs = parsePositiveInt(
    options.roomOpsWindowMs ?? process.env.ROOM_OPS_WINDOW_MS,
    DEFAULT_ROOM_OPS_WINDOW_MS,
    100
  );

  const roomOpsCooldownMs = parsePositiveInt(
    options.roomOpsCooldownMs ?? process.env.ROOM_OPS_COOLDOWN_MS,
    DEFAULT_ROOM_OPS_COOLDOWN_MS,
    100
  );

  const ownerOpsWindowMs = parsePositiveInt(
    options.ownerOpsWindowMs ?? process.env.OWNER_OPS_WINDOW_MS,
    DEFAULT_OWNER_OPS_WINDOW_MS,
    100
  );

  const ownerOpsCooldownMs = parsePositiveInt(
    options.ownerOpsCooldownMs ?? process.env.OWNER_OPS_COOLDOWN_MS,
    DEFAULT_OWNER_OPS_COOLDOWN_MS,
    100
  );

  const joinDenyDelayMs = parsePositiveInt(
    options.joinDenyDelayMs ?? process.env.JOIN_DENY_DELAY_MS,
    DEFAULT_JOIN_DENY_DELAY_MS,
    0
  );

  const enforceSameOrigin = parseBooleanFlag(
    options.enforceSameOrigin ?? process.env.ENFORCE_SAME_ORIGIN,
    false
  );

  const trustedProxyHops = parseTrustedProxyHops(
    options.trustProxy ?? process.env.TRUST_PROXY,
    0
  );

  const allowedOrigins = parseAllowedOrigins(
    options.allowedOrigins ?? process.env.ALLOWED_ORIGINS ?? ''
  );

  const rooms = createRoomStore({ waitingTtlMs });
  // Stage 43: tickets for Ephera's relay (relay-desk.js), when this server has one.
  const relayDesk = options.relayDesk || null;
  const ipConnectionCounts = new Map();
  const ipMessageRates = new Map();
  const ipRoomOps = new Map();
  const ipOwnerOps = new Map();
  const socketStates = new Map();

  let pingTimer = null;
  if (pingIntervalMs > 0) {
    pingTimer = setInterval(() => {
      for (const ws of wss.clients) {
        if (ws.isAlive === false) {
          try { ws.terminate(); } catch {}
          continue;
        }
        ws.isAlive = false;
        try { ws.ping(); } catch {}
      }
    }, pingIntervalMs);
    try { pingTimer.unref(); } catch {}
  }

  function detachFromRoom(socket, state) {
    const roomId = state.currentRoomId;
    if (!roomId) return;

    const room = rooms.getRoom(roomId);
    if (!room) {
      state.currentRoomId = null;
      return;
    }

    const leavingPeerId = room.peerIds.get(socket) || null;
    if (relayDesk) relayDesk.forgetPeer(leavingPeerId);
    for (const peer of roomAudience(room, socket)) {
      safeSend(peer, { type: 'peer-left', roomId, peerId: leavingPeerId });
    }

    const left = rooms.leaveRoom(roomId, socket);
    state.currentRoomId = null;

    if (left && left.ownerChanged && left.roomOwnerPeerId) {
      const updatedPeers = rooms.getPeers(roomId, null);
      for (const peer of updatedPeers) {
        safeSend(peer, {
          type: 'room-owner-changed',
          roomId,
          roomOwnerPeerId: left.roomOwnerPeerId,
        });
      }
    }
  }

  function incrementIpConnections(ip) {
    const next = (ipConnectionCounts.get(ip) || 0) + 1;
    ipConnectionCounts.set(ip, next);
    return next;
  }

  function decrementIpConnections(ip) {
    const next = (ipConnectionCounts.get(ip) || 0) - 1;
    if (next > 0) {
      ipConnectionCounts.set(ip, next);
      return;
    }
    // Only the connection count goes. The rate windows and cooldowns outlive the sockets
    // (see sweepIpRateState), otherwise reconnecting would hand out a fresh budget.
    ipConnectionCounts.delete(ip);
  }

  function sweepIpRateState() {
    const now = Date.now();
    for (const [ip, state] of ipMessageRates) {
      if ((now - state.windowStartedAt) >= messageRateWindowMs) ipMessageRates.delete(ip);
    }
    for (const [ip, state] of ipRoomOps) {
      if (state.cooldownUntil <= now && (now - state.windowStartedAt) >= roomOpsWindowMs) ipRoomOps.delete(ip);
    }
    for (const [ip, state] of ipOwnerOps) {
      if (state.cooldownUntil <= now && (now - state.windowStartedAt) >= ownerOpsWindowMs) ipOwnerOps.delete(ip);
    }
  }

  let ipRateSweepTimer = setInterval(sweepIpRateState, IP_RATE_SWEEP_INTERVAL_MS);
  try { ipRateSweepTimer.unref(); } catch {}

  // An address over its message budget is not punished as a whole: only sockets that have
  // sent more than an equal share of the budget are closed. Many clients can share one
  // address (a reverse proxy, a carrier NAT), and one of them flooding must not get the
  // others disconnected.
  function fairMessageShare(ip) {
    const sockets = Math.max(1, ipConnectionCounts.get(ip) || 1);
    return Math.max(1, Math.floor(maxMessagesPerIpPerWindow / sockets));
  }

  function exceededIpMessageRate(ip) {
    const now = Date.now();
    let state = ipMessageRates.get(ip);
    if (!state || ((now - state.windowStartedAt) >= messageRateWindowMs)) {
      state = {
        windowStartedAt: now,
        count: 0,
      };
    }

    state.count += 1;
    ipMessageRates.set(ip, state);
    return state.count > maxMessagesPerIpPerWindow;
  }

  function consumeRoomOpBudget(ip, cost = 1) {
    const now = Date.now();
    let state = ipRoomOps.get(ip);
    if (!state) {
      state = {
        windowStartedAt: now,
        count: 0,
        cooldownUntil: 0,
      };
    }

    if (state.cooldownUntil > now) {
      ipRoomOps.set(ip, state);
      return {
        ok: false,
        retryAfterMs: Math.max(1, state.cooldownUntil - now),
      };
    }

    if ((now - state.windowStartedAt) >= roomOpsWindowMs) {
      state.windowStartedAt = now;
      state.count = 0;
      state.cooldownUntil = 0;
    }

    state.count += cost;
    if (state.count > maxRoomOpsPerIpPerWindow) {
      state.count = 0;
      state.windowStartedAt = now;
      state.cooldownUntil = now + roomOpsCooldownMs;
      ipRoomOps.set(ip, state);
      return {
        ok: false,
        retryAfterMs: roomOpsCooldownMs,
      };
    }

    ipRoomOps.set(ip, state);
    return {
      ok: true,
      retryAfterMs: 0,
    };
  }

  function consumeOwnerOpBudget(ip) {
    const now = Date.now();
    let state = ipOwnerOps.get(ip);
    if (!state) {
      state = {
        windowStartedAt: now,
        count: 0,
        cooldownUntil: 0,
      };
    }

    if (state.cooldownUntil > now) {
      ipOwnerOps.set(ip, state);
      return {
        ok: false,
        retryAfterMs: Math.max(1, state.cooldownUntil - now),
      };
    }

    if ((now - state.windowStartedAt) >= ownerOpsWindowMs) {
      state.windowStartedAt = now;
      state.count = 0;
      state.cooldownUntil = 0;
    }

    state.count += 1;
    if (state.count > maxOwnerOpsPerIpPerWindow) {
      state.count = 0;
      state.windowStartedAt = now;
      state.cooldownUntil = now + ownerOpsCooldownMs;
      ipOwnerOps.set(ip, state);
      return {
        ok: false,
        retryAfterMs: ownerOpsCooldownMs,
      };
    }

    ipOwnerOps.set(ip, state);
    return {
      ok: true,
      retryAfterMs: 0,
    };
  }

  function sendJoinUnavailable(socket) {
    const payload = { type: 'error', message: 'Join unavailable' };
    if (joinDenyDelayMs <= 0) {
      safeSend(socket, payload);
      return;
    }

    const t = setTimeout(() => {
      safeSend(socket, payload);
    }, joinDenyDelayMs);
    try { t.unref(); } catch {}
  }

  // The room this socket owns, once the owner-operation budget is charged. Otherwise the
  // socket is told why, and the answer is null.
  function ownedRoom(socket, state, ip) {
    const budget = consumeOwnerOpBudget(ip);
    if (!budget.ok) {
      safeSend(socket, { type: 'error', message: 'Too many owner operations; retry later', retryAfterMs: budget.retryAfterMs });
      return null;
    }

    if (!state.currentRoomId) {
      safeSend(socket, { type: 'error', message: 'Not in a room' });
      return null;
    }

    const room = rooms.getRoom(state.currentRoomId);
    if (!room) {
      state.currentRoomId = null;
      safeSend(socket, { type: 'error', message: 'Room not found' });
      return null;
    }

    if (!room.ownerPeerId || room.ownerPeerId !== state.peerId) {
      safeSend(socket, { type: 'error', message: 'Owner privileges required' });
      return null;
    }
    return room;
  }

  function ownerSocket(room) {
    if (!room.ownerPeerId) return null;
    for (const [peer, peerId] of room.peerIds) {
      if (peerId === room.ownerPeerId) return peer;
    }
    return null;
  }

  // Who hears about a device arriving or leaving (Stage 34): about the owner, everyone; about
  // a guest, only the owner. Guests never deal with each other.
  function roomAudience(room, socket) {
    const peers = rooms.getPeers(room.id, socket);
    if (room.ownerPeerId && room.peerIds.get(socket) === room.ownerPeerId) return peers;
    const owner = ownerSocket(room);
    return owner && owner !== socket && peers.includes(owner) ? [owner] : [];
  }

  function roomCapacity(room) {
    return room.seats || maxPeersPerRoom;
  }

  // Whether one more guest fits. A room with a host key keeps a seat for its host while it
  // is away, so a guest cannot take the room over by joining while the host reconnects.
  function guestSeatFree(room, socket) {
    if (room.peers.has(socket)) return true;
    const reserved = room.hostKey && !ownerSocket(room) ? 1 : 0;
    return room.peers.size + reserved < roomCapacity(room);
  }

  // Seats a socket in a room it may enter, and tells the device already there. viaCode
  // says it came with a join code, which that device then has to check. asHost: the device
  // that made the room, back with its host key.
  function admitToRoom(socket, state, room, viaCode, { sid = null, asHost = false } = {}) {
    rooms.joinRoom(room.id, socket, state.peerId);
    state.currentRoomId = room.id;
    state.sid = sid;
    if (asHost) room.ownerPeerId = state.peerId;
    // Whoever enters uses up a seat; a room with none left has no use for its number. A
    // number used for entry was released when it was claimed.
    if (!guestSeatFree(room, null)) rooms.releaseRoomNameplate(room.id);

    safeSend(socket, {
      type: 'room-joined',
      roomId: room.id,
      peerCount: room.peers.size,
      roomJoinKey: room.joinKey,
      peerId: state.peerId,
      roomOwnerPeerId: room.ownerPeerId || null,
      role: (room.ownerPeerId && room.ownerPeerId === state.peerId) ? 'owner' : 'peer',
    });

    const notice = {
      type: 'peer-joined',
      roomId: room.id,
      peerId: state.peerId,
      roomOwnerPeerId: room.ownerPeerId || null,
    };
    if (viaCode) notice.code = true;
    if (sid) notice.sid = sid;
    for (const peer of roomAudience(room, socket)) safeSend(peer, notice);
    if (asHost) {
      for (const peer of rooms.getPeers(room.id, socket)) {
        safeSend(peer, { type: 'room-owner-changed', roomId: room.id, roomOwnerPeerId: room.ownerPeerId });
        // Guests that came back while the host was away are new to it.
        const peerState = socketStates.get(peer);
        safeSend(socket, {
          type: 'peer-joined',
          roomId: room.id,
          peerId: room.peerIds.get(peer) || null,
          roomOwnerPeerId: room.ownerPeerId,
          ...(peerState && peerState.sid ? { sid: peerState.sid } : null),
        });
      }
    }
  }

  // Sockets that passed the admission checks below and have not closed yet. Refused and
  // kicked sockets are not in this count, so they cannot use up the capacity.
  let admittedConnections = 0;

  const droppedSockets = new WeakSet();
  let closingSocketCount = 0;

  /**
   * Close a socket the server does not want (refused at connect, or kicked for abuse) and
   * make sure the connection really goes away. A client that never answers the close frame
   * would otherwise keep the socket open for the WebSocket library's 30 s close timeout.
   */
  function dropSocket(socket, code) {
    if (droppedSockets.has(socket)) return;
    droppedSockets.add(socket);

    if (socket.readyState === 3) return;
    if (closingSocketCount >= MAX_CLOSING_SOCKETS) {
      try { socket.terminate(); } catch {}
      return;
    }

    closingSocketCount += 1;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closingSocketCount = Math.max(0, closingSocketCount - 1);
    };
    const timer = setTimeout(() => {
      try { socket.terminate(); } catch {}
      settle();
    }, CLOSE_GRACE_MS);
    try { timer.unref(); } catch {}

    socket.once('close', settle);
    try { socket.close(code); } catch {}
  }

  // The listening server can report errors long after start-up (for example when the
  // process runs out of file descriptors). Without a listener that would be fatal.
  wss.on('error', () => {});

  wss.on('connection', (socket, req) => {
    // First, before anything below can return: a WebSocket without an 'error' listener
    // turns one malformed frame into an uncaught exception that stops the whole process.
    socket.on('error', () => {});

    socket.isAlive = true;
    socket.on('pong', () => { socket.isAlive = true; });

    // Backstop against socket-flood pressure.
    if (admittedConnections >= maxConnections) {
      dropSocket(socket, 1013);
      return;
    }

    const clientIp = getClientIp(req, trustedProxyHops);
    const viaTor = cameThroughTor(req, trustedProxyHops);
    if ((ipConnectionCounts.get(clientIp) || 0) >= maxConnectionsPerIp) {
      dropSocket(socket, 1013);
      return;
    }

    if (allowedOrigins && !allowedOrigins.any) {
      const origin = (req && req.headers && typeof req.headers.origin === 'string') ? req.headers.origin : '';
      if (!origin || !allowedOrigins.set.has(origin)) {
        dropSocket(socket, 1008);
        return;
      }
    } else if (enforceSameOrigin && !isSameOriginRequest(req)) {
      dropSocket(socket, 1008);
      return;
    }

    admittedConnections += 1;
    incrementIpConnections(clientIp);

    const state = {
      peerId: generatePeerId(),
      currentRoomId: null,
      // The session marker a page entered its room with (Stage 34).
      sid: null,
      rateWindowStartedAt: Date.now(),
      rateCount: 0,
      kicked: false,
    };
    socketStates.set(socket, state);

    let cleanedUp = false;
    const cleanupSocket = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      detachFromRoom(socket, state);
      nearby.leave(socket);
      decrementIpConnections(clientIp);
      admittedConnections = Math.max(0, admittedConnections - 1);
      socketStates.delete(socket);
    };

    socket.on('close', cleanupSocket);
    socket.on('error', cleanupSocket);

    // Abuse: free the room seat and the connection slot now, ignore anything else the
    // socket sends, and drop the connection.
    function kick(code) {
      if (state.kicked) return;
      state.kicked = true;
      cleanupSocket();
      dropSocket(socket, code);
    }

    function exceededMessageRate() {
      const now = Date.now();
      if ((now - state.rateWindowStartedAt) >= messageRateWindowMs) {
        state.rateWindowStartedAt = now;
        state.rateCount = 0;
      }

      state.rateCount += 1;
      return state.rateCount > maxMessagesPerWindow;
    }

    socket.on('message', (data) => {
      if (state.kicked) return;

      const socketOverBudget = exceededMessageRate();
      const addressOverBudget = exceededIpMessageRate(clientIp);
      if (socketOverBudget || (addressOverBudget && state.rateCount > fairMessageShare(clientIp))) {
        kick(1008);
        return;
      }

      // Extra belt-and-suspenders cap (ws maxPayload also applies).
      if (byteLengthUtf8(data) > maxPayloadBytes) {
        kick(1009);
        return;
      }

      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        safeSend(socket, { type: 'error', message: 'Invalid JSON' });
        return;
      }

      if (!message || typeof message !== 'object') {
        safeSend(socket, { type: 'error', message: 'Invalid message' });
        return;
      }

      const type = message.type;
      if (typeof type !== 'string') {
        safeSend(socket, { type: 'error', message: 'Invalid message type' });
        return;
      }

      switch (type) {
        case 'create-room': {
          const budget = consumeRoomOpBudget(clientIp);
          if (!budget.ok) {
            safeSend(socket, { type: 'error', message: 'Too many room operations; retry later', retryAfterMs: budget.retryAfterMs });
            return;
          }

          if (typeof message.roomId !== 'string') {
            safeSend(socket, { type: 'error', message: 'roomId required' });
            return;
          }
          const roomId = sanitizeRoomId(message.roomId);
          if (!roomId) {
            safeSend(socket, { type: 'error', message: 'Invalid roomId' });
            return;
          }

          if (state.currentRoomId) {
            safeSend(socket, { type: 'error', message: 'Already in a room' });
            return;
          }

          const existing = rooms.getRoom(roomId);
          if (existing) {
            safeSend(socket, { type: 'error', message: 'Room already exists' });
            return;
          }

          if (rooms.countRooms() >= maxRooms) {
            safeSend(socket, { type: 'error', message: 'Server busy' });
            return;
          }

          let roomJoinKey = null;
          if (message.roomJoinKey !== undefined) {
            roomJoinKey = sanitizeRoomJoinKey(message.roomJoinKey);
            if (!roomJoinKey) {
              safeSend(socket, { type: 'error', message: 'Invalid roomJoinKey' });
              return;
            }
          } else {
            roomJoinKey = generateRoomJoinKey();
          }

          let hostKey = null;
          if (message.hostKey !== undefined) {
            hostKey = sanitizeRoomJoinKey(message.hostKey);
            if (!hostKey) {
              safeSend(socket, { type: 'error', message: 'Invalid hostKey' });
              return;
            }
          }

          const room = rooms.createRoom(roomId, {
            joinKey: roomJoinKey,
            ownerPeerId: state.peerId,
            hostKey,
          });
          rooms.joinRoom(roomId, socket, state.peerId);
          state.currentRoomId = roomId;

          safeSend(socket, {
            type: 'room-created',
            roomId: room.id,
            peerCount: room.peers.size,
            roomJoinKey: room.joinKey,
            peerId: state.peerId,
            roomOwnerPeerId: room.ownerPeerId,
            role: 'owner',
          });
          break;
        }

        case 'join-room': {
          const budget = consumeRoomOpBudget(clientIp);
          if (!budget.ok) {
            safeSend(socket, { type: 'error', message: 'Too many room operations; retry later', retryAfterMs: budget.retryAfterMs });
            return;
          }

          if (typeof message.roomId !== 'string') {
            safeSend(socket, { type: 'error', message: 'roomId required' });
            return;
          }
          const roomId = sanitizeRoomId(message.roomId);
          if (!roomId) {
            safeSend(socket, { type: 'error', message: 'Invalid roomId' });
            return;
          }

          if (state.currentRoomId) {
            safeSend(socket, { type: 'error', message: 'Already in a room' });
            return;
          }

          const room = rooms.getRoom(roomId);
          if (!room) {
            sendJoinUnavailable(socket);
            return;
          }

          const roomJoinKey = sanitizeRoomJoinKey(message.roomJoinKey);
          if (!roomJoinKey || room.joinKey !== roomJoinKey) {
            sendJoinUnavailable(socket);
            return;
          }

          // The device that made the room, back after a drop, is its owner again.
          const asHost = !!(room.hostKey && !ownerSocket(room) && sameSecret(message.hostKey, room.hostKey));
          if (!asHost && !guestSeatFree(room, socket)) {
            sendJoinUnavailable(socket);
            return;
          }

          admitToRoom(socket, state, room, false, { sid: sanitizeSessionMarker(message.sid), asHost });
          break;
        }

        // Stage 33: the owner of a waiting room asks for a room number to begin a join
        // code with. A new one replaces the old, which stops working.
        case 'room-code': {
          const room = ownedRoom(socket, state, clientIp);
          if (!room) return;

          if (!guestSeatFree(room, null)) {
            safeSend(socket, { type: 'error', message: 'Room not waiting' });
            return;
          }

          const nameplate = rooms.assignNameplate(room.id);
          if (!nameplate) {
            safeSend(socket, { type: 'error', message: 'Server busy' });
            return;
          }
          safeSend(socket, { type: 'room-code', roomId: room.id, nameplate });
          break;
        }

        // A device enters a room by its number. The rest of the code is checked by the
        // two devices between them; the server never sees it.
        case 'join-code': {
          const budget = consumeRoomOpBudget(clientIp, JOIN_CODE_COST);
          if (!budget.ok) {
            safeSend(socket, { type: 'error', message: 'Too many room operations; retry later', retryAfterMs: budget.retryAfterMs });
            return;
          }

          if (state.currentRoomId) {
            safeSend(socket, { type: 'error', message: 'Already in a room' });
            return;
          }

          const nameplate = sanitizeNameplate(message.nameplate);
          if (!nameplate) {
            safeSend(socket, { type: 'error', message: 'Invalid code' });
            return;
          }

          const room = rooms.claimNameplate(nameplate);
          if (!room || !guestSeatFree(room, socket)) {
            sendJoinUnavailable(socket);
            return;
          }

          admitToRoom(socket, state, room, true, { sid: sanitizeSessionMarker(message.sid) });
          break;
        }

        // Stage 34: the owner says how many devices the room holds, itself included: one
        // more to add a device, one less to take that back. Never fewer than are in it or
        // than a room holds anyway. A seat a device dropped out of stays its seat, so a
        // leaked invite gets in no more than it would have before.
        case 'room-seats': {
          const room = ownedRoom(socket, state, clientIp);
          if (!room) return;

          const seats = message.seats;
          if (!Number.isInteger(seats)) {
            safeSend(socket, { type: 'error', message: 'Invalid seats' });
            return;
          }
          room.seats = Math.min(maxSeatsPerRoom, Math.max(maxPeersPerRoom, room.peers.size, seats));
          if (!guestSeatFree(room, null)) rooms.releaseRoomNameplate(room.id);
          safeSend(socket, { type: 'room-seats', roomId: room.id, seats: room.seats });
          break;
        }

        // Stage 34: a guest's seat goes, and the guest with it if it is still in the room: the
        // owner sent it out, or it is gone for good. Done here in one step, so a device on its
        // way out cannot keep its seat for somebody else.
        case 'remove-peer': {
          const room = ownedRoom(socket, state, clientIp);
          if (!room) return;

          if (typeof message.peerId !== 'string' || message.peerId === state.peerId) {
            safeSend(socket, { type: 'error', message: 'Invalid peer' });
            return;
          }
          for (const [peer, peerId] of room.peerIds) {
            if (peerId !== message.peerId) continue;
            detachFromRoom(peer, socketStates.get(peer));
            safeSend(peer, { type: 'room-removed', roomId: room.id });
          }
          room.seats = Math.max(maxPeersPerRoom, room.peers.size, roomCapacity(room) - 1);
          if (!guestSeatFree(room, null)) rooms.releaseRoomNameplate(room.id);
          safeSend(socket, { type: 'room-seats', roomId: room.id, seats: room.seats });
          break;
        }

        case 'rotate-room-join-key': {
          const room = ownedRoom(socket, state, clientIp);
          if (!room) return;

          let nextJoinKey = null;
          if (message.roomJoinKey !== undefined) {
            nextJoinKey = sanitizeRoomJoinKey(message.roomJoinKey);
            if (!nextJoinKey) {
              safeSend(socket, { type: 'error', message: 'Invalid roomJoinKey' });
              return;
            }
          } else {
            nextJoinKey = generateRoomJoinKey();
          }

          room.joinKey = nextJoinKey;

          const peers = rooms.getPeers(room.id, null);
          for (const peer of peers) {
            safeSend(peer, {
              type: 'room-key-rotated',
              roomId: room.id,
              roomJoinKey: room.joinKey,
              roomOwnerPeerId: room.ownerPeerId,
              rotatedByPeerId: state.peerId,
            });
          }
          break;
        }

        case 'close-room': {
          const room = ownedRoom(socket, state, clientIp);
          if (!room) return;

          const roomId = room.id;
          const peers = Array.from(room.peers);
          for (const peer of peers) {
            const peerState = socketStates.get(peer);
            if (peerState) peerState.currentRoomId = null;
            safeSend(peer, {
              type: 'room-closed',
              roomId,
              closedByPeerId: state.peerId,
            });
          }

          for (const peer of peers) {
            rooms.leaveRoom(roomId, peer);
          }
          break;
        }

        case 'signal': {
          if (!state.currentRoomId) {
            safeSend(socket, { type: 'error', message: 'Not in a room' });
            return;
          }

          const room = rooms.getRoom(state.currentRoomId);
          if (!room) {
            // Room expired or was destroyed. Client must re-create/join.
            state.currentRoomId = null;
            safeSend(socket, { type: 'error', message: 'Room not found' });
            return;
          }

          const payload = message.payload;
          if (payload === undefined) {
            safeSend(socket, { type: 'error', message: 'payload required' });
            return;
          }

          // Stage 34: a signal goes between the owner and one guest, never between guests. The
          // owner names the guest; a guest's goes to the owner. Without a name, as from an
          // older page, the owner's goes to everyone.
          const fromOwner = !!(room.ownerPeerId && room.ownerPeerId === state.peerId);
          let targets = [];
          if (message.to !== undefined) {
            if (typeof message.to !== 'string') {
              safeSend(socket, { type: 'error', message: 'Invalid signal target' });
              return;
            }
            for (const [peer, peerId] of room.peerIds) {
              if (peerId === message.to && peer !== socket && (fromOwner || peerId === room.ownerPeerId)) targets.push(peer);
            }
          } else if (fromOwner) {
            targets = rooms.getPeers(state.currentRoomId, socket);
          } else {
            const owner = ownerSocket(room);
            if (owner && owner !== socket) targets = [owner];
          }
          for (const peer of targets) {
            if (peer.readyState !== 1) continue;
            safeSend(peer, {
              type: 'signal',
              roomId: state.currentRoomId,
              from: state.peerId,
              payload, // opaque relay only
            });
          }
          break;
        }

        // Stage 43: the device that offers a connection asks for Ephera's relay when the two
        // cannot reach each other directly, or when an address is to stay hidden. Between the
        // same two devices a signal may pass between: the owner and one guest. Each gets a
        // ticket for the same session; the relay joins the two sockets that show them.
        case 'relay': {
          const room = state.currentRoomId ? rooms.getRoom(state.currentRoomId) : null;
          if (!room) {
            safeSend(socket, { type: 'error', message: 'Not in a room' });
            return;
          }
          const to = typeof message.to === 'string' ? message.to : '';
          const fromOwner = !!(room.ownerPeerId && room.ownerPeerId === state.peerId);
          let target = null;
          for (const [peer, peerId] of room.peerIds) {
            if (to && peerId === to && peer !== socket && (fromOwner || peerId === room.ownerPeerId)) target = peer;
          }
          if (!target || target.readyState !== 1) {
            safeSend(socket, { type: 'relay-unavailable', roomId: room.id, peer: to, reason: 'gone' });
            return;
          }
          // Both devices hear why there is no relay, so that neither waits for one.
          const unavailable = (reason) => {
            safeSend(socket, { type: 'relay-unavailable', roomId: room.id, peer: to, reason });
            safeSend(target, { type: 'relay-unavailable', roomId: room.id, peer: state.peerId, reason });
          };
          if (!relayDesk) {
            unavailable('off');
            return;
          }
          if (!consumeRoomOpBudget(clientIp).ok) {
            unavailable('busy');
            return;
          }
          const issued = relayDesk.issue(state.peerId, to);
          if (!issued) {
            unavailable(relayDesk.open() ? 'busy' : 'limit');
            return;
          }
          const ticket = { type: 'relay', roomId: room.id, session: issued.session };
          safeSend(socket, { ...ticket, peer: to, role: 'a', token: issued.a });
          safeSend(target, { ...ticket, peer: state.peerId, role: 'b', token: issued.b });
          break;
        }

        case 'leave-room': {
          if (!state.currentRoomId) return;

          detachFromRoom(socket, state);
          safeSend(socket, { type: 'room-left', roomId: null });
          break;
        }

        case 'nearby-join':
          // Devices are seen nearby by their address. Through Tor that is a stranger's too, far
          // away: such a device is not grouped with anyone, and is told so.
          if (viaTor) safeSend(socket, { type: 'nearby-off', reason: 'tor' });
          else nearby.join(socket, clientIp, message.device);
          break;

        case 'nearby-leave':
          nearby.leave(socket);
          break;

        case 'nearby-request':
          nearby.request(socket, message.to);
          break;

        case 'nearby-answer':
          nearby.answer(socket, message.to, message.accept === true);
          break;

        case 'nearby-room':
          nearby.room(socket, message.to, message.roomId, message.roomJoinKey);
          break;

        case 'nearby-cancel':
          nearby.cancel(socket, message.to);
          break;

        // The answer to a ping sent as a message, where the server cannot send a WebSocket
        // ping of its own (cloudflare/worker/worker.js). It counts like any other message.
        case 'pong':
          socket.isAlive = true;
          break;

        default:
          safeSend(socket, { type: 'error', message: 'Unknown message type' });
      }
    });
  });

  async function close() {
    try { if (pingTimer) clearInterval(pingTimer); } catch {}
    pingTimer = null;
    try { if (ipRateSweepTimer) clearInterval(ipRateSweepTimer); } catch {}
    ipRateSweepTimer = null;

    try { rooms.destroyAll(); } catch {}
    try { ipConnectionCounts.clear(); } catch {}
    try { ipMessageRates.clear(); } catch {}
    try { ipRoomOps.clear(); } catch {}
    try { ipOwnerOps.clear(); } catch {}
    try { socketStates.clear(); } catch {}

    // Deterministic shutdown: ensure the WebSocket server closes even if a client
    // never responds to a graceful close handshake.
    try {
      for (const ws of wss.clients) {
        try {
          if (typeof ws.terminate === 'function') ws.terminate();
          else ws.close();
        } catch {
          // intentionally silent
        }
      }
    } catch {}

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };

      const t = setTimeout(finish, 1000);
      try { t.unref(); } catch {}

      try {
        wss.close(() => finish());
      } catch {
        finish();
      }
    });
  }

  return { rooms, close };
}

module.exports = {
  DEFAULT_MAX_PEERS_PER_ROOM,
  DEFAULT_MAX_SEATS_PER_ROOM,
  DEFAULT_MAX_PAYLOAD_BYTES,
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_MAX_ROOMS,
  DEFAULT_MAX_MESSAGES_PER_WINDOW,
  DEFAULT_MESSAGE_RATE_WINDOW_MS,
  DEFAULT_MAX_CONNECTIONS_PER_IP,
  DEFAULT_MAX_MESSAGES_PER_IP_PER_WINDOW,
  DEFAULT_MAX_ROOM_OPS_PER_IP_PER_WINDOW,
  DEFAULT_ROOM_OPS_WINDOW_MS,
  DEFAULT_ROOM_OPS_COOLDOWN_MS,
  DEFAULT_MAX_OWNER_OPS_PER_IP_PER_WINDOW,
  DEFAULT_OWNER_OPS_WINDOW_MS,
  DEFAULT_OWNER_OPS_COOLDOWN_MS,
  DEFAULT_JOIN_DENY_DELAY_MS,
  DEFAULT_JOIN_KEY_BYTES,
  DEFAULT_PEER_ID_BYTES,
  attachSignaling,
  maxPayloadBytesFor,
  getClientIp,
  parseTrustedProxyHops,
};
