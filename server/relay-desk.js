/**
 * EPHERA — Who may use Ephera's relay, and how much of it is left today (Stage 43)
 *
 * When two devices cannot reach each other directly, or one of them hides its address, the
 * device that offers the connection asks the rooms for a relay session (signaling-core.js,
 * 'relay'). Each of the two gets a ticket, and the relay (server/relay.js here, the RelayPipe
 * object on Cloudflare) joins the two sockets that show the tickets of one session and passes
 * their messages between them. The devices seal everything before it leaves (client/relay.js),
 * so the relay only ever sees how much passes, and when.
 *
 * The desk lives with the rooms, in memory only. A session is known until both of its
 * tickets have been shown, or for TICKET_TTL_MS. It also counts the messages relayed today,
 * so that on a free plan the relay stops long before the rooms would.
 */

'use strict';

const { randomBytes, timingSafeEqual } = require('crypto');

const SESSION_BYTES = 16;
const TOKEN_BYTES = 24;
const SESSION_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

// A ticket is good for this long after it is handed out.
const TICKET_TTL_MS = 60 * 1000;

// Sessions whose tickets are still to be shown, across every room.
const MAX_WAITING_SESSIONS = 1024;

// The relay's own rules, the same on the app server (relay.js), on Cloudflare (worker.js) and
// in the browser (client/relay.js). A device seals each frame on its own, and frames are at
// most 64 KB (client/sender.js).
const RELAY_MAX_MESSAGE_BYTES = 128 << 10;
// The relay tells the desk how many messages it has passed after every this many, and as a
// session ends.
const RELAY_REPORT_EVERY = 1000;
// Said to both devices once both are there; nothing else the relay says is text.
const RELAY_READY = '{"type":"ready"}';
// Why the relay closed a socket: the other device went, today's allowance is spent, or
// something came that the relay does not carry.
const RELAY_CLOSE_PEER_GONE = 4001;
const RELAY_CLOSE_LIMIT = 4002;
const RELAY_CLOSE_REFUSED = 4003;

function isRelaySession(value) {
  return typeof value === 'string' && SESSION_PATTERN.test(value);
}

function isRelayToken(value) {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

function sameToken(a, b) {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// The day the allowance is counted in. Cloudflare's free limits start again at 00:00 UTC.
function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * `messagesPerDay`: how many messages the relay may pass in a UTC day; 0 for no limit.
 */
function createRelayDesk({ messagesPerDay = 0, now = Date.now } = {}) {
  const limit = Number.isFinite(messagesPerDay) && messagesPerDay > 0 ? Math.floor(messagesPerDay) : 0;
  // session → { tokens: { a, b }, shown: { a, b }, peers: [a, b], expiresAt }
  const waiting = new Map();
  let day = utcDay(now());
  let used = 0;

  function today() {
    const at = now();
    const d = utcDay(at);
    if (d !== day) {
      day = d;
      used = 0;
    }
    return at;
  }

  function sweep(at) {
    for (const [session, entry] of waiting) {
      if (entry.expiresAt <= at) waiting.delete(session);
    }
  }

  // Whether the relay has anything left today.
  function open() {
    today();
    return !limit || used < limit;
  }

  /**
   * A session between `from`, who asked and becomes 'a', and `to`, who becomes 'b'. A pair
   * asking again replaces its session that was not taken up. Null when nothing is left today
   * or too many sessions are waiting.
   */
  function issue(from, to) {
    const at = today();
    if (limit && used >= limit) return null;
    for (const [session, entry] of waiting) {
      if (entry.peers[0] === from && entry.peers[1] === to) waiting.delete(session);
    }
    if (waiting.size >= MAX_WAITING_SESSIONS) sweep(at);
    if (waiting.size >= MAX_WAITING_SESSIONS) return null;
    const session = randomBytes(SESSION_BYTES).toString('base64url');
    const tokens = {
      a: randomBytes(TOKEN_BYTES).toString('base64url'),
      b: randomBytes(TOKEN_BYTES).toString('base64url'),
    };
    waiting.set(session, { tokens, shown: { a: false, b: false }, peers: [from, to], expiresAt: at + TICKET_TTL_MS });
    return { session, a: tokens.a, b: tokens.b };
  }

  /** The side a ticket is for, 'a' or 'b', once only; null for anything else. */
  function admit(session, token) {
    if (!isRelaySession(session) || !isRelayToken(token)) return null;
    const entry = waiting.get(session);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      waiting.delete(session);
      return null;
    }
    for (const role of ['a', 'b']) {
      if (entry.shown[role] || !sameToken(entry.tokens[role], token)) continue;
      entry.shown[role] = true;
      if (entry.shown.a && entry.shown.b) waiting.delete(session);
      return role;
    }
    return null;
  }

  /** Adds `n` relayed messages to today's count. False once today's allowance is spent. */
  function count(n) {
    today();
    if (Number.isFinite(n) && n > 0) used += Math.floor(n);
    return !limit || used <= limit;
  }

  // A device that left its room takes the sessions waiting for it along.
  function forgetPeer(peerId) {
    if (!peerId) return;
    for (const [session, entry] of waiting) {
      if (entry.peers.includes(peerId)) waiting.delete(session);
    }
  }

  function usage() {
    today();
    return { day, used, limit, waiting: waiting.size };
  }

  return { open, issue, admit, count, forgetPeer, usage };
}

module.exports = {
  MAX_WAITING_SESSIONS,
  RELAY_CLOSE_LIMIT,
  RELAY_CLOSE_PEER_GONE,
  RELAY_CLOSE_REFUSED,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_READY,
  RELAY_REPORT_EVERY,
  TICKET_TTL_MS,
  createRelayDesk,
  isRelaySession,
  isRelayToken,
};
