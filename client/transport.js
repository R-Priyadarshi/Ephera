/**
 * EPHERA — WebRTC Transport Core (Canonical)
 *
 * ZERO-MEMORY GUARANTEES:
 * - Frame streaming only (no full buffers)
 * - No persistence
 * - No logs / metrics
 * - Deterministic teardown
 * - Safe under concurrent senders
 */

import { RelayChannel, RELAY_QUIET_MS } from './relay.js';

// Pause sending when buffer exceeds this threshold
const BUFFER_HIGH_WATERMARK = 4 * 1024 * 1024;
// Stage 49: through the relay, files share one queue with a call or a screen, and leave it room.
const LIVE_HIGH_WATERMARK = 128 * 1024;

// Resume sending when buffer drops below this threshold
const BUFFER_LOW_THRESHOLD = 2 * 1024 * 1024;

// Stage 33: a device that vanishes without closing anything (lid shut, network gone) is
// noticed after LIVENESS_QUIET_MS without a byte from it, not after the 10 to 30 seconds
// the browser takes. A beat goes out every LIVENESS_BEAT_MS and the other device's
// connection answers each one at once, so a link that works is never that quiet. Bytes
// count, not frames: a 64 KB frame on a slow link arrives over seconds.
const LIVENESS_BEAT_MS = 1000;
const LIVENESS_QUIET_MS = 3000;

// Stage 36: how long a description for a QR code may wait for this device's addresses.
const GATHER_WAIT_MS = 5000;

// How long to wait before each new try at a description the browser refused (_startOver).
const START_OVER_WAITS_MS = [250, 1000];

/**
 * Whether the other device is still there, from the bytes received over each candidate
 * pair. More on any pair since the last sample, and it is. A pair the browser drops takes
 * its count with it, which is why pairs are compared one by one and never summed.
 */
class LinkLiveness {
  constructor(now, quietMs = LIVENESS_QUIET_MS) {
    this._pairs = new Map();
    this._heardAt = now;
    this._quietMs = quietMs;
  }

  // `pairs`: candidate pair id → bytes received. False once nothing new has come for the
  // quiet time.
  sample(pairs, now) {
    for (const [id, bytes] of pairs) {
      if (bytes > (this._pairs.get(id) || 0)) {
        this._heardAt = now;
        break;
      }
    }
    this._pairs = pairs;
    return now - this._heardAt < this._quietMs;
  }
}

function receivedBytesByPair(report) {
  const pairs = new Map();
  report.forEach((s) => {
    if (s.type === 'candidate-pair' && Number.isFinite(s.bytesReceived)) pairs.set(s.id, s.bytesReceived);
  });
  return pairs;
}

const DEFAULT_ICE_SERVERS = Object.freeze([
  Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),
]);

// The two certificates in a connection description, as `sha-256 AB:CD:…`.
function readCertificateFingerprint(description) {
  const sdp = description && typeof description.sdp === 'string' ? description.sdp : '';
  const match = sdp.match(/^a=fingerprint:(\S+) ([0-9A-Fa-f:]+)\s*$/m);
  return match ? `${match[1].toLowerCase()} ${match[2].toUpperCase()}` : '';
}

// Sets a word in what a description says of Opus, in each of its parts that `which` fits.
function tellOpus(sdp, which, word, value) {
  return sdp.split(/(?=^m=)/m).map((part) => {
    const opus = which.test(part) && part.match(/^a=rtpmap:(\d+) opus\//mi);
    return opus ? part.replace(new RegExp(`^(a=fmtp:${opus[1]} )(.*)`, 'm'), (line, head, said) => {
      const others = said.split(';').filter((one) => !one.trim().startsWith(`${word}=`));
      return `${head}${[...others, `${word}=${value}`].join(';')}`;
    }) : part;
  }).join('');
}

/**
 * Stage 49: a description of the connection, as it goes to the other device and as it is taken
 * from it, so that nobody on the way can tell what is said in a call. Browsers write the loudness
 * of every packet of sound beside it, outside its seal, and make a packet larger or smaller with
 * the words in it. Here the loudness stays out, and every packet is of one size (from Firefox by
 * even-sound.js).
 */
function evenSound(sdp) {
  return tellOpus(sdp.replace(/^a=extmap:.*audio-level.*\r?\n/gm, ''), /^m=audio /, 'cbr', 1);
}

// Stage 49: Chrome and Safari take sound in one channel unless their description asks for two. A
// screen's sound may be music: the parts that only receive sound are those.
function inStereo(sdp) {
  return tellOpus(sdp, /^m=audio [\s\S]*^a=recvonly/m, 'stereo', 1);
}

class EpheraTransport {
  constructor(signaling, iceServers = DEFAULT_ICE_SERVERS, rtcConfig = null) {
    this.signaling = signaling;
    this.iceServers = iceServers;
    this.rtcConfig = (() => {
      // Only accept a small safe subset of RTCPeerConnection config options.
      // (No persistence; no side channels; avoids passing through unknown objects.)
      if (!rtcConfig || typeof rtcConfig !== 'object') return null;
      const out = {};

      if (rtcConfig.iceTransportPolicy === 'relay') out.iceTransportPolicy = 'relay';
      if (rtcConfig.iceTransportPolicy === 'all') out.iceTransportPolicy = 'all';

      return Object.keys(out).length ? out : null;
    })();

    this.pc = null;
    this.channel = null;
    // Stage 43: true once the connection goes through Ephera's relay (openRelay).
    this.relay = false;

    this.destroyed = false;

    // Serialize channel.send calls so backpressure cannot be bypassed by concurrency.
    // This also guarantees O(1) in-flight frame per active sender (sendStream awaits send()).
    this._sendTail = Promise.resolve();

    // Backpressure resume callback (at most one due to send serialization).
    this._resumeSend = null;

    // Optional test harness hook (loopback mode)
    // eslint-disable-next-line no-unused-vars
    this.onSend = null;

    // Multi-listener event model (no component may "steal" transport callbacks)
    this._listeners = {
      open: new Set(),
      close: new Set(),
      error: new Set(),
      chunk: new Set(),
      state: new Set(),
    };

    // Backwards-compatible single callbacks (used by app.js / tests)
    this.onChunk = null;
    this.onOpen = null;
    this.onClose = null;
    this.onError = null;
    this.onState = null;
    // Stage 46: the connection has no description under way any more (app.js).
    this.onSignalingStable = null;

    // Stage 4: Fair scheduling across concurrent sendStream() calls.
    this._producers = [];
    this._totalWeight = 0;
    this._schedulerRunning = false;

    // Stage 5-ish hardening: ICE candidates can arrive before remoteDescription.
    // Queue in memory only; drained as soon as remoteDescription is set.
    this._pendingIce = [];
    // Every candidate the other device sent, for a peer connection that has to start over.
    this._remoteIce = [];
    this._descriptionRetries = 0;

    // Stage 5: transient disconnect is normal on some networks.
    // Avoid immediate teardown; allow recovery before destroy.
    this._iceBadTimer = null;

    // Stage 33: the beat and the watch for silence (startLiveness).
    this._beatTimer = null;
    this._beatBusy = false;
    this._liveness = null;
    // Set when the link ended because nothing came from the other device.
    this.wentSilent = false;
  }

  /* ---------------- Event API ---------------- */

  addEventListener(type, handler) {
    const set = this._listeners[type];
    if (!set || !handler) return;
    set.add(handler);
  }

  removeEventListener(type, handler) {
    const set = this._listeners[type];
    if (!set || !handler) return;
    set.delete(handler);
  }

  _emit(type, payload) {
    // Single callback (compat)
    try {
      switch (type) {
        case 'open':
          if (this.onOpen) this.onOpen(payload);
          break;
        case 'close':
          if (this.onClose) this.onClose(payload);
          break;
        case 'error':
          if (this.onError) this.onError(payload);
          break;
        case 'chunk':
          if (this.onChunk) this.onChunk(payload);
          break;
        case 'state':
          if (this.onState) this.onState(payload);
          break;
      }
    } catch {
      // Callbacks must never break transport
    }

    const set = this._listeners[type];
    if (!set) return;

    for (const handler of set) {
      try {
        handler(payload);
      } catch {
        // Listener failure must never break transport
      }
    }
  }

  /* ---------------- Session Lifecycle ---------------- */

  // How many refused descriptions were made again (_startOver) since this was last asked.
  takeDescriptionRetries() {
    const n = this._descriptionRetries;
    this._descriptionRetries = 0;
    return n;
  }

  async createOffer({ iceRestart = false } = {}) {
    for (let attempt = 1; ; attempt += 1) {
      const fresh = !this.pc;
      this._initPeerConnection();
      // Only the offerer creates the DataChannel. Never create multiple channels.
      if (!this.channel) this._createDataChannel();
      try {
        const offer = await this.pc.createOffer({ iceRestart: !!iceRestart });
        await this.pc.setLocalDescription(offer);
        return { type: 'offer', sdp: evenSound(offer.sdp) };
      } catch (err) {
        if (!fresh || attempt >= START_OVER_WAITS_MS.length + 1 || this.destroyed) throw err;
        await this._startOver(attempt);
        if (this.destroyed) throw err;
      }
    }
  }

  async handleOffer(offer) {
    for (let attempt = 1; ; attempt += 1) {
      const fresh = !this.pc;
      this._initPeerConnection();

      this.pc.ondatachannel = (e) => {
        this.channel = e.channel;
        this._bindChannel();
      };

      // An offer from the device that made the room wins over one of this device's own that is
      // not answered yet (Stage 46): this one is taken back first, as every browser allows.
      if (!fresh && this.pc.signalingState === 'have-local-offer') await this.pc.setLocalDescription({ type: 'rollback' });
      // An offer this browser cannot read fails here, and would again: not retried.
      await this.pc.setRemoteDescription({ type: 'offer', sdp: evenSound(offer.sdp) });
      await this._drainPendingIce();
      try {
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        return { type: 'answer', sdp: evenSound(answer.sdp) };
      } catch (err) {
        if (!fresh || attempt >= START_OVER_WAITS_MS.length + 1 || this.destroyed) throw err;
        await this._startOver(attempt);
        if (this.destroyed) throw err;
      }
    }
  }

  // Chrome on a CI runner now and then refuses a description it has just made itself
  // ("Fingerprint provided but no identity available"), for no reason a page can see, and
  // once did so again at once on a new connection. A peer connection that does that before
  // it was ever used is replaced and the step made again, after a short wait and then a
  // longer one, with every candidate the other device has sent so far. A connection in use
  // (an ICE restart) is never replaced.
  async _startOver(attempt) {
    this._descriptionRetries += 1;
    this._closePeerConnection();
    await new Promise((resolve) => setTimeout(resolve, START_OVER_WAITS_MS[attempt - 1]));
    this._pendingIce = this._remoteIce.slice();
  }

  async handleAnswer(answer) {
    if (!this.pc) return;
    await this.pc.setRemoteDescription({ type: 'answer', sdp: evenSound(answer.sdp) });
    await this._drainPendingIce();
  }

  // Stage 36, without internet: a description goes to the other device whole, in a QR
  // code, so it waits until this device has found its addresses. Without ICE servers that
  // takes a moment; past GATHER_WAIT_MS it goes with the ones it has.
  async gatheredDescription() {
    const pc = this.pc;
    if (!pc) return null;
    if (pc.iceGatheringState !== 'complete') {
      await new Promise((resolve) => {
        const timer = setTimeout(done, GATHER_WAIT_MS);
        function check() {
          if (pc.iceGatheringState === 'complete') done();
        }
        function done() {
          clearTimeout(timer);
          pc.removeEventListener('icegatheringstatechange', check);
          resolve();
        }
        pc.addEventListener('icegatheringstatechange', check);
      });
    }
    return this.destroyed || this.pc !== pc ? null : pc.localDescription;
  }

  // A last small frame, ahead of anything queued, from a page about to drop the connection
  // (Stage 36: a goodbye with no server to carry it). True once the browser has taken it.
  sendAtOnce(frame) {
    if (this.destroyed || !this.channel || this.channel.readyState !== 'open') return false;
    try {
      this.channel.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  // Resolves once everything handed to the channel has left this device, or after maxMs.
  async flushed(maxMs) {
    const until = Date.now() + maxMs;
    while (this.channel && this.channel.readyState === 'open' && this.channel.bufferedAmount > 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async addIceCandidate(candidate) {
    if (this.destroyed || this.relay) return;
    if (!candidate) return;
    if (this._remoteIce.length < 512) this._remoteIce.push(candidate);

    // Candidate can arrive before pc exists or before remoteDescription is set.
    if (!this.pc || !this.pc.remoteDescription) {
      if (this._pendingIce.length < 512) this._pendingIce.push(candidate);
      return;
    }

    try {
      await this.pc.addIceCandidate(candidate);
    } catch {
      // Some browsers throw if candidates arrive before descriptions are fully applied.
      // Queue and retry on next drain.
      if (this._pendingIce.length < 512) this._pendingIce.push(candidate);
    }
  }

  /* ---------------- Ephera's relay (Stage 43) ---------------- */

  // No longer tries to reach the other device directly: the peer connection is closed
  // without a word, and the connection waits for a relay ticket (openRelay).
  awaitRelay() {
    if (this.destroyed) return;
    this._closePeerConnection();
    this.relay = true;
  }

  // Carries the connection through Ephera's relay (client/relay.js) from here on.
  openRelay(url, ticket) {
    if (this.destroyed) return;
    this._closePeerConnection();
    this.relay = true;
    this.channel = new RelayChannel(url, ticket);
    this._bindChannel();
  }

  // What the security code and the join-code check are worked out from: the certificates
  // of a direct connection, or what each device sent to set up the relay. Null until both
  // are known.
  certificates() {
    if (this.relay) return this.channel && this.channel.readyState === 'open' ? this.channel.certificates : null;
    const local = readCertificateFingerprint(this.pc && this.pc.localDescription);
    const remote = readCertificateFingerprint(this.pc && this.pc.remoteDescription);
    return local && remote ? { local, remote } : null;
  }

  // How long the link may stay without a byte from the other device.
  get quietMs() {
    return this.relay ? RELAY_QUIET_MS : LIVENESS_QUIET_MS;
  }

  /**
   * Loopback transport open (test harness)
   *
   * This intentionally avoids WebRTC and simply marks the transport as open.
   * Tests can wire two transports together via `onSend` + `_handleIncoming`.
   */
  async open() {
    if (this.destroyed) throw new Error('Transport destroyed');
    if (this.channel && this.channel.readyState === 'open') return;

    // Minimal "channel" surface used by send()
    this.channel = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: BUFFER_LOW_THRESHOLD,
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      onbufferedamountlow: null,
      binaryType: 'arraybuffer',
      close: () => {
        if (!this.channel) return;
        this.channel.readyState = 'closed';
      },
      send: (data) => {
        if (this.onSend) {
          this.onSend(data);
        }
      },
    };

    this._emit('open');
  }

  /**
   * Send a single framed message.
   *
   * IMPORTANT:
   * - Transport does NOT split frames.
   * - Framing/chunking belongs to the protocol layer (sender.js).
   */
  async send(frame) {
    return this._enqueueSend(async () => {
      if (this.destroyed || !this.channel || this.channel.readyState !== 'open') {
        throw new Error('Channel not open');
      }

      if (!(frame instanceof Uint8Array)) {
        throw new Error('Frame must be Uint8Array');
      }

      await this._waitForBackpressure();

      if (this.destroyed || !this.channel || this.channel.readyState !== 'open') {
        throw new Error('Connection closed during send');
      }

      try {
        this.channel.send(frame);
      } catch (err) {
        this._emit('error', err);
        this.destroy();
        throw err;
      }
    });
  }

  /* ---------------- Streaming API (SAFE) ---------------- */

  async sendStream(readableStream, { weight = 1 } = {}) {
    if (this.destroyed) throw new Error('Transport destroyed');
    if (!readableStream || typeof readableStream.getReader !== 'function') {
      throw new Error('Valid ReadableStream required');
    }

    const w = Number.isFinite(weight) ? Math.max(1, Math.floor(weight)) : 1;
    const reader = readableStream.getReader();

    return new Promise((resolve, reject) => {
      const producer = {
        reader,
        weight: w,
        current: 0,
        pending: null,
        done: false,
        error: null,
        readPromise: null,
        resolve,
        reject,
      };

      this._producers.push(producer);
      this._recalcTotalWeight();
      this._ensureProducerRead(producer);
      this._startScheduler();
    });
  }

  /**
   * Starts the beat and the watch for silence (Stage 33). `beat` is a frame the other
   * device has said it takes. A browser that does not count bytes per candidate pair gets
   * no watch; the slower signs below still end a dead link there.
   */
  startLiveness(beat) {
    if (this.destroyed || this._beatTimer || !(beat instanceof Uint8Array)) return;
    this._liveness = new LinkLiveness(performance.now(), this.quietMs);
    this._beatTimer = setInterval(() => { this._beat(beat); }, LIVENESS_BEAT_MS);
  }

  async _beat(beat) {
    const channel = this.channel;
    if (this.destroyed || this._beatBusy || !channel || channel.readyState !== 'open') return;
    // Through the relay a beat a second would cost a message a second: the channel asks for
    // a word only once the other device has gone quiet (client/relay.js).
    if (this.relay) {
      channel.ping();
      this._sample(new Map([['relay', channel.bytesReceived]]));
      return;
    }
    if (!this.pc) return;
    this._beatBusy = true;
    try {
      channel.send(beat);
      const pairs = receivedBytesByPair(await this.pc.getStats());
      if (!this.destroyed && pairs.size > 0) this._sample(pairs);
    } catch {
      // A send that fails ends the channel by itself, and stats that fail prove nothing.
    } finally {
      this._beatBusy = false;
    }
  }

  _sample(pairs) {
    if (this._liveness.sample(pairs, performance.now())) return;
    this.wentSilent = true;
    this._emit('close');
    this.destroy();
  }

  /* ---------------- Cleanup ---------------- */

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this._iceBadTimer) {
      clearTimeout(this._iceBadTimer);
      this._iceBadTimer = null;
    }
    if (this._beatTimer) {
      clearInterval(this._beatTimer);
      this._beatTimer = null;
    }

    // Release pending backpressure wait.
    if (this._resumeSend) {
      const resume = this._resumeSend;
      this._resumeSend = null;
      try { resume(); } catch {}
    }

    // Abort all active producers (sendStream callers)
    if (this._producers.length > 0) {
      const producers = this._producers;
      this._producers = [];
      this._totalWeight = 0;
      for (const p of producers) {
        try { p.reader.releaseLock(); } catch {}
        try { p.reject(new Error('Transport destroyed')); } catch {}
      }
    }

    this._closePeerConnection();

    this.signaling = null;
    this.onSend = null;
    this.onChunk = null;
    this.onOpen = null;
    this.onClose = null;
    this.onError = null;
    this.onState = null;
    this.onSignalingStable = null;

    this._listeners.open.clear();
    this._listeners.close.clear();
    this._listeners.error.clear();
    this._listeners.chunk.clear();
    this._listeners.state.clear();

    this._pendingIce.length = 0;
    this._remoteIce.length = 0;
  }

  /* ---------------- Internals ---------------- */

  // Closes the channel and the peer connection without a word to anybody listening.
  _closePeerConnection() {
    if (this.channel) {
      try {
        this.channel.onopen = null;
        this.channel.onclose = null;
        this.channel.onerror = null;
        this.channel.onmessage = null;
        this.channel.onbufferedamountlow = null;
        this.channel.close();
      } catch {}
      this.channel = null;
    }

    if (this.pc) {
      try {
        this.pc.onicecandidate = null;
        this.pc.oniceconnectionstatechange = null;
        this.pc.onsignalingstatechange = null;
        this.pc.ondatachannel = null;
        this.pc.close();
      } catch {}
      this.pc = null;
    }
  }

  _initPeerConnection() {
    if (this.pc) return;

    this.pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      ...(this.rtcConfig || null),
    });

    this.pc.onicecandidate = (e) => {
      if (e.candidate && this.signaling) {
        this.signaling.sendCandidate(e.candidate);
      }
    };

    const pc = this.pc;
    pc.onsignalingstatechange = () => {
      if (this.pc === pc && pc.signalingState === 'stable' && this.onSignalingStable) this.onSignalingStable();
    };

    this.pc.oniceconnectionstatechange = () => {
      const state = this.pc.iceConnectionState;
      this._emit('state', { iceConnectionState: state });

      if (this._iceBadTimer) {
        clearTimeout(this._iceBadTimer);
        this._iceBadTimer = null;
      }

      // "disconnected" can be transient (wifi roam, brief network flap).
      // Give it time to recover before teardown.
      if (state === 'disconnected') {
        this._iceBadTimer = setTimeout(() => {
          if (this.destroyed || !this.pc) return;
          const s = this.pc.iceConnectionState;
          if (s === 'disconnected') {
            this._emit('close');
            this.destroy();
          }
        }, 10_000);
        return;
      }

      // "failed" usually requires ICE restart. If the app doesn't recover,
      // tear down deterministically after a short grace window.
      if (state === 'failed') {
        this._iceBadTimer = setTimeout(() => {
          if (this.destroyed || !this.pc) return;
          const s = this.pc.iceConnectionState;
          if (s === 'failed') {
            this._emit('close');
            this.destroy();
          }
        }, 3_000);
        return;
      }

      if (state === 'closed') {
        this._emit('close');
        this.destroy();
      }
    };
  }

  async _drainPendingIce() {
    if (this.destroyed) return;
    if (!this.pc || !this.pc.remoteDescription) return;
    if (this._pendingIce.length === 0) return;

    const pending = this._pendingIce;
    this._pendingIce = [];

    for (const c of pending) {
      try {
        await this.pc.addIceCandidate(c);
      } catch {
        // Ignore un-addable candidates; never throw in drain.
      }
    }
  }

  _createDataChannel() {
    this.channel = this.pc.createDataChannel('ephera', {
      ordered: true,
      protocol: 'binary',
    });

    this._bindChannel();
  }

  _bindChannel() {
    this.channel.binaryType = 'arraybuffer';

    // Set threshold for onbufferedamountlow event
    this.channel.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD;

    this.channel.onopen = () => {
      this._emit('open');
    };

    this.channel.onclose = () => {
      this._emit('close');
      this.destroy();
    };

    this.channel.onerror = (err) => {
      this._emit('error', err);
      this.destroy();
    };

    // Resume sending when buffer drains below threshold
    this.channel.onbufferedamountlow = () => {
      if (this._resumeSend) {
        const resume = this._resumeSend;
        this._resumeSend = null;
        resume();
      }
    };

    this.channel.onmessage = (e) => {
      // Frames are binary. Anything else is dropped: a text message handed to
      // `new Uint8Array(string)` is read as a length, so "1000000000" would
      // allocate a gigabyte.
      const raw = e.data;
      let data = null;
      if (raw instanceof Uint8Array) data = raw;
      else if (raw instanceof ArrayBuffer) data = new Uint8Array(raw);
      else if (ArrayBuffer.isView(raw)) data = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      if (!data) return;
      this._emit('chunk', data);
    };
  }

  _waitForBackpressure() {
    // Resolve immediately if buffer is safe
    if (this.destroyed || !this.channel) {
      return Promise.resolve();
    }

    if (this.channel.bufferedAmount < (this.channel.live ? LIVE_HIGH_WATERMARK : BUFFER_HIGH_WATERMARK)) {
      return Promise.resolve();
    }

    // Buffer full — wait for onbufferedamountlow event
    return new Promise((resolve) => {
      this._resumeSend = resolve;
    });
  }

  _enqueueSend(fn) {
    // Keep queue alive even if a send fails.
    const run = () => fn();
    const next = this._sendTail.then(run, run);
    this._sendTail = next.catch(() => { });
    return next;
  }

  /* ---------------- Stage 4: Scheduler ---------------- */

  _recalcTotalWeight() {
    let total = 0;
    for (const p of this._producers) total += p.weight;
    this._totalWeight = total;
  }

  _ensureProducerRead(p) {
    if (!p || p.pending || p.done || p.error || p.readPromise) return;

    p.readPromise = p.reader.read().then(({ done, value }) => {
      p.readPromise = null;
      if (done) {
        p.done = true;
        return;
      }

      p.pending = value instanceof Uint8Array ? value : new Uint8Array(value);
    }).catch((err) => {
      p.readPromise = null;
      p.error = err || new Error('Stream read failed');
    });
  }

  _startScheduler() {
    if (this._schedulerRunning) return;
    this._schedulerRunning = true;
    // A frame that cannot be sent means the channel is gone. The streams waiting on it end
    // when the transport is destroyed, once the page has decided what the loss means.
    this._runScheduler().catch(() => {}).finally(() => {
      this._schedulerRunning = false;
    });
  }

  async _runScheduler() {
    // When only one producer is momentarily sendable, a single microtask yield
    // helps other in-flight reads settle so weights can influence selection.
    // This must be bounded to avoid deadlock if a readPromise stalls.
    let yieldedForInFlight = false;

    while (!this.destroyed && this._producers.length > 0) {
      // Ensure all producers have at most one pending read.
      for (const p of this._producers) {
        this._ensureProducerRead(p);
      }

      // Finalize any producers that are done or errored.
      for (let i = this._producers.length - 1; i >= 0; i--) {
        const p = this._producers[i];

        if (p.error) {
          this._producers.splice(i, 1);
          this._recalcTotalWeight();
          try { p.reader.releaseLock(); } catch {}
          try { p.reject(p.error); } catch {}
          continue;
        }

        if (p.done && !p.pending) {
          this._producers.splice(i, 1);
          this._recalcTotalWeight();
          try { p.reader.releaseLock(); } catch {}
          try { p.resolve(); } catch {}
        }
      }

      if (this._producers.length === 0) break;

      // Find producers that have a pending frame ready to send.
      const sendable = [];
      for (const p of this._producers) {
        if (p.pending) sendable.push(p);
      }

      // If only one producer is sendable but others are in-flight, yield exactly once.
      if (sendable.length === 1 && this._producers.length > 1) {
        let hasInFlight = false;
        for (const p of this._producers) {
          if (!p.pending && p.readPromise) {
            hasInFlight = true;
            break;
          }
        }
        if (hasInFlight && !yieldedForInFlight) {
          yieldedForInFlight = true;
          await Promise.resolve();
          continue;
        }
      }

      yieldedForInFlight = false;

      if (sendable.length === 0) {
        // No frames ready: wait until any producer read completes.
        const reads = [];
        for (const p of this._producers) {
          if (p.readPromise) reads.push(p.readPromise);
        }
        if (reads.length === 0) {
          // Should not happen, but avoid tight spin.
          await new Promise((r) => setTimeout(r, 0));
        } else {
          await Promise.race(reads);
        }
        continue;
      }

      // Smooth Weighted Round Robin selection among sendable producers.
      for (const p of this._producers) {
        p.current += p.weight;
      }

      let chosen = null;
      for (const p of sendable) {
        if (!chosen || p.current > chosen.current) chosen = p;
      }

      if (!chosen) continue;
      chosen.current -= this._totalWeight;

      const frame = chosen.pending;
      chosen.pending = null;

      // Send one frame, respecting backpressure and serialization.
      await this.send(frame);
    }
  }

  /**
   * Loopback receive (test harness)
   */
  _handleIncoming(data) {
    if (this.destroyed) return;
    const frame = data instanceof Uint8Array ? data : new Uint8Array(data);
    this._emit('chunk', frame);
  }
}

export { EpheraTransport, DEFAULT_ICE_SERVERS, LinkLiveness, LIVENESS_QUIET_MS, evenSound, inStereo };
