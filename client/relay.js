// Stage 43: Ephera's own relay, for two devices that cannot reach each other directly, or
// for a device that hides its address and has no relay (a TURN server) of its own.
//
// The rooms give each device a ticket for one relay session (server/relay-desk.js), and the
// relay joins the two sockets that show them (server/relay.js; the RelayPipe object on
// Cloudflare). Everything the devices say to each other through it is sealed here first:
// the relay sees how much passes and when, never what.
//
// Once the relay says both are there, the device that asked for it ('a') offers a
// quantum-safe key exchange (client/pq-link.js) and commits to a random value, the other
// ('b') answers, and 'a' reveals the value. Each direction then has its own AES-GCM key,
// and a record that was changed, dropped, repeated or reordered ends the connection.
//
// What each device sent in the exchange stands in for the certificate of a direct
// connection: the security code and the join-code check (app.js) are worked out from both.
// A relay in the middle has to give each device parts of its own, so the codes differ, and
// the commitment keeps it from choosing its parts until they agree: the code on either side
// takes in a value from an honest device that the relay learns only after it has chosen.
//
// RelayChannel has what EpheraTransport uses of an RTCDataChannel. Each frame is sealed and
// sent at once, on its own: gathering frames would save messages, but only with timers, and
// a browser holds back the timers of a page in the background.

import { makePqOffer, answerPqOffer, finishPqOffer, PQ_OFFER_BYTES, PQ_ANSWER_BYTES } from './pq-link.js';

// The relay's own rules (server/relay-desk.js; client/test/relay.test.js keeps them equal).
export const RELAY_MAX_MESSAGE_BYTES = 128 << 10;
export const RELAY_READY = '{"type":"ready"}';
export const RELAY_CLOSE_LIMIT = 4002;
const SESSION_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

// A quiet link is asked for a word after this long without one, and given up three times
// as long without (transport.js). A ping and its answer are two messages of the relay's daily
// allowance, so an idle link spends two every ten seconds, not one every beat.
const PING_AFTER_MS = 10_000;
export const RELAY_QUIET_MS = 3 * PING_AFTER_MS;

// How often the socket's buffer is looked at while it is fuller than the low mark: a
// WebSocket says nothing when it drains.
const DRAIN_POLL_MS = 25;

// The exchange, in this order: HELLO (a), REPLY (b), REVEAL (a).
const HELLO = 1;
const REPLY = 2;
const REVEAL = 3;
const REVEAL_BYTES = 32;
const HELLO_BYTES = 1 + PQ_OFFER_BYTES + REVEAL_BYTES;
const REPLY_BYTES = 1 + PQ_ANSWER_BYTES;

// What a sealed record holds, by its first byte: a frame, a ping and its answer, or sound and
// pictures of a call or a screen (Stage 49, client/live-relay.js), which only a device that
// says it takes them is sent.
const FRAME = 0;
const PING = 1;
const PONG = 2;
const LIVE = 3;
const TAG_BYTES = 16;
const MAX_FRAME_BYTES = RELAY_MAX_MESSAGE_BYTES - TAG_BYTES - 1;
// While something live goes through, files keep no more than this waiting ahead of it.
const LIVE_LOW_BYTES = 32 << 10;

const ENC = new TextEncoder();
const LABEL = ENC.encode('ephera/relay/v1');

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

function expect(bytes, kind, length) {
  if (bytes.byteLength !== length || bytes[0] !== kind) throw new Error('Unexpected relay message');
}

// 96 bits: four zero bytes, then the record's number.
function nonce(n) {
  const iv = new Uint8Array(12);
  const view = new DataView(iv.buffer);
  view.setUint32(4, Math.floor(n / 0x100000000));
  view.setUint32(8, n >>> 0);
  return iv;
}

async function deriveKeys(secret, role) {
  try {
    const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    const key = (direction, usage) => crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: concat(LABEL, ENC.encode(direction)) },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      [usage]
    );
    const [mine, theirs] = role === 'a' ? [' a>b', ' b>a'] : [' b>a', ' a>b'];
    return { seal: await key(mine, 'encrypt'), open: await key(theirs, 'decrypt') };
  } finally {
    secret.fill(0);
  }
}

async function certificate(sent) {
  return `ephera-relay ${Array.from(await sha256(sent), (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** A ticket from a 'relay' message of the rooms, or null if the message is not one. */
export function readRelayTicket(msg) {
  if (!msg || (msg.role !== 'a' && msg.role !== 'b')) return null;
  if (typeof msg.session !== 'string' || !SESSION_PATTERN.test(msg.session)) return null;
  if (typeof msg.token !== 'string' || !TOKEN_PATTERN.test(msg.token)) return null;
  return { session: msg.session, token: msg.token, role: msg.role };
}

export class RelayChannel {
  /** `url`: the relay (…/relay); `ticket`: from readRelayTicket. */
  constructor(url, ticket) {
    this.readyState = 'connecting';
    this.binaryType = 'arraybuffer';
    this.bufferedAmountLowThreshold = 0;
    this.onopen = null;
    this.onclose = null;
    this.onerror = null;
    this.onmessage = null;
    this.onbufferedamountlow = null;
    // Stage 49: whether a call or a screen goes through (client/live-relay.js), what takes its
    // records, and the most one of them holds.
    this.live = false;
    this.onlive = null;
    this.maxLiveBytes = MAX_FRAME_BYTES;
    // Both sides' parts of the exchange, once open: { local, remote }.
    this.certificates = null;
    // Everything heard from the other device, for the watch on the link (transport.js).
    this.bytesReceived = 0;
    // Why the relay closed the socket (RELAY_CLOSE_LIMIT: today's allowance is spent).
    this.closeCode = 0;

    this._role = ticket.role;
    this._nonces = { low: LABEL, high: ENC.encode(ticket.session) };
    this._step = 'wait';
    this._exchange = null;
    this._keys = null;
    this._sent = 0;
    this._received = 0;
    this._sealing = 0;
    this._sendTail = Promise.resolve();
    this._inbox = Promise.resolve();
    this._heardAt = performance.now();
    this._pingedAt = -Infinity;
    this._overLow = false;
    this._drainTimer = null;

    const target = new URL(url);
    target.searchParams.set('s', ticket.session);
    target.searchParams.set('t', ticket.token);
    this._ws = new WebSocket(target.href);
    this._ws.binaryType = 'arraybuffer';
    this._ws.onmessage = (e) => this._message(e.data);
    // After what came before it, as a data channel does.
    this._ws.onclose = (e) => this._run(() => this._ended(e.code));
  }

  get bufferedAmount() {
    return this._sealing + this._ws.bufferedAmount;
  }

  send(frame) {
    this._seal(FRAME, frame);
  }

  sendLive(bytes) {
    this._seal(LIVE, bytes);
  }

  // Asks the other device for a word when nothing has come from it for PING_AFTER_MS. Its
  // answer comes from the socket, not a timer, so a page in the background gives it too.
  ping() {
    const now = performance.now();
    if (this.readyState !== 'open' || now - this._heardAt < PING_AFTER_MS || now - this._pingedAt < PING_AFTER_MS) return;
    this._pingedAt = now;
    this._seal(PING);
  }

  // What was handed over still goes, as on a data channel.
  close() {
    if (this.readyState === 'closing' || this.readyState === 'closed') return;
    const opened = this.readyState === 'open';
    this.readyState = 'closing';
    clearTimeout(this._drainTimer);
    if (!opened) {
      this._ws.close();
      return;
    }
    this._sendTail.then(() => this._ws.close(1000));
  }

  _seal(kind, frame = null) {
    if (this.readyState !== 'open') throw new Error('Relay channel not open');
    if (frame && frame.byteLength > MAX_FRAME_BYTES) throw new Error('Frame too large for the relay');
    const plain = new Uint8Array(1 + (frame ? frame.byteLength : 0));
    plain[0] = kind;
    if (frame) plain.set(frame, 1);
    const sealed = crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce(this._sent++) }, this._keys.seal, plain);
    this._sealing += plain.byteLength;
    // Sealed side by side, sent in order.
    this._sendTail = this._sendTail.then(() => sealed).then((record) => {
      this._sealing -= plain.byteLength;
      if (this.readyState !== 'closed') this._ws.send(record);
      this._checkDrain();
    }).catch(() => this._fail());
  }

  _checkDrain() {
    if (this.readyState !== 'open') return;
    if (this.bufferedAmount > (this.live ? Math.min(LIVE_LOW_BYTES, this.bufferedAmountLowThreshold) : this.bufferedAmountLowThreshold)) {
      this._overLow = true;
      if (!this._drainTimer) {
        this._drainTimer = setTimeout(() => {
          this._drainTimer = null;
          this._checkDrain();
        }, DRAIN_POLL_MS);
      }
    } else if (this._overLow) {
      this._overLow = false;
      if (this.onbufferedamountlow) this.onbufferedamountlow();
    }
  }

  _message(data) {
    if (this.readyState === 'closing' || this.readyState === 'closed') return;
    if (typeof data === 'string') {
      // The relay says one thing, once: that both devices are there.
      if (data !== RELAY_READY || this._step !== 'wait') {
        this._fail();
        return;
      }
      if (this._role === 'b') {
        this._step = 'hello';
      } else {
        this._step = 'reply';
        this._run(() => this._hello());
      }
      return;
    }
    this.bytesReceived += data.byteLength;
    this._heardAt = performance.now();
    const bytes = new Uint8Array(data);
    this._run(() => this._receive(bytes));
    this._checkDrain();
  }

  // One step at a time, in the order the messages came.
  _run(step) {
    this._inbox = this._inbox.then(() => (this.readyState === 'closed' ? null : step())).catch(() => this._fail());
  }

  _receive(bytes) {
    switch (this._step) {
      case 'records': return this._open(bytes);
      case 'hello': return this._answer(bytes);
      case 'reply': return this._finish(bytes);
      case 'reveal': return this._confirm(bytes);
      default: throw new Error('Unexpected relay message');
    }
  }

  async _hello() {
    const { offer, state } = await makePqOffer();
    const reveal = crypto.getRandomValues(new Uint8Array(REVEAL_BYTES));
    const hello = concat([HELLO], offer, await sha256(reveal));
    this._exchange = { state, reveal, hello };
    this._ws.send(hello);
  }

  async _answer(hello) {
    expect(hello, HELLO, HELLO_BYTES);
    const { answer, secret } = await answerPqOffer(hello.subarray(1, 1 + PQ_OFFER_BYTES), this._nonces);
    this._keys = await deriveKeys(secret, 'b');
    const reply = concat([REPLY], answer);
    this._exchange = { hello, reply, commitment: hello.subarray(1 + PQ_OFFER_BYTES) };
    this._step = 'reveal';
    this._ws.send(reply);
  }

  async _finish(reply) {
    expect(reply, REPLY, REPLY_BYTES);
    const { state, reveal, hello } = this._exchange;
    this._keys = await deriveKeys(await finishPqOffer(state, reply.subarray(1), this._nonces), 'a');
    const revealed = concat([REVEAL], reveal);
    this._ws.send(revealed);
    await this._opened(concat(hello, revealed), reply);
  }

  async _confirm(revealed) {
    expect(revealed, REVEAL, 1 + REVEAL_BYTES);
    const { hello, reply, commitment } = this._exchange;
    const check = await sha256(revealed.subarray(1));
    if (check.some((b, i) => b !== commitment[i])) throw new Error('Relay commitment not kept');
    await this._opened(reply, concat(hello, revealed));
  }

  async _opened(local, remote) {
    const certificates = { local: await certificate(local), remote: await certificate(remote) };
    if (this.readyState !== 'connecting') return;
    this.certificates = certificates;
    this._exchange = null;
    this._step = 'records';
    this.readyState = 'open';
    if (this.onopen) this.onopen();
  }

  async _open(record) {
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(this._received++) }, this._keys.open, record));
    if (this.readyState !== 'open') return;
    if (plain[0] === FRAME) {
      if (this.onmessage) this.onmessage({ data: plain.subarray(1) });
    } else if (plain[0] === LIVE) {
      if (this.onlive) this.onlive(plain.subarray(1));
    } else if (plain[0] === PING && plain.byteLength === 1) {
      this._seal(PONG);
    } else if (plain[0] !== PONG || plain.byteLength !== 1) {
      throw new Error('Unexpected relay record');
    }
  }

  _fail() {
    if (this.readyState === 'closed') return;
    try { this._ws.close(); } catch {}
    this._ended(0);
  }

  _ended(code) {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.closeCode = code;
    this._keys = null;
    this._exchange = null;
    clearTimeout(this._drainTimer);
    this._drainTimer = null;
    if (this.onclose) this.onclose();
  }
}
