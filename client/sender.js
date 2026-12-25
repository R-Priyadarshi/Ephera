/**
 * EPHERA — Sender Stream Adapter (Canonical)
 *
 * ZERO-MEMORY GUARANTEES:
 * - Streaming only
 * - No accumulation
 * - No persistence
 * - Single-path deterministic teardown
 *
 * PROTOCOL:
 * - START message → CHUNK messages → END message
 * - ABORT message on any failure
 * - Each message tagged with transferId
 * - Chunks indexed for ordering verification
 *
 * FLOW CONTROL (Stage 22, optional, negotiated by the app layer):
 * - WebRTC gives the receiver no way to pause the sender, so without help a
 *   receiver that is slower than the sender overflows its bounded queue and
 *   has to abort.
 * - With a flow window, the sender keeps at most `flowWindowChunks` chunks
 *   unacknowledged. The receiver acknowledges chunks as it finishes consuming
 *   them (MSG_ACK), which opens the window again.
 * - The window is O(1) state: two counters, no buffering.
 *
 * PAUSE AND SPEED LIMIT (Stage 41, local only):
 * - A paused sender holds its next CHUNK at the same gate as the flow window. Nothing is
 *   buffered and nothing times out: the receiver simply waits for the next frame.
 * - A pace (client/pace.js) spaces CHUNK frames out to a chosen rate, and may keep them small.
 */

import {
  sanitizePassphrase,
  deriveAesGcmKey,
  encryptChunk,
  encryptMeta,
  GCM_TAG_BYTES,
  MAX_CHUNK_INDEX,
} from './crypto.js';

// Protocol message types
const MSG_START = 0x01;
const MSG_CHUNK = 0x02;
const MSG_END = 0x03;
const MSG_ABORT = 0x04;
const MSG_META = 0x05;
const MSG_ACK = 0x06;

// Largest flow window the sender will honour. The receiver bounds its queue at
// 4 MiB, so a window of full-size frames must stay comfortably below that.
const MAX_FLOW_WINDOW_CHUNKS = 56;

// META flags
const META_FLAG_ENCRYPTED = 0x01;

// Keep protocol frames bounded (transport must not split frames).
// We cap CHUNK payload so each encoded frame stays ~64KB.
const MAX_FRAME_BYTES = 64 * 1024;
const CHUNK_HEADER_BYTES = 13;
const MAX_CHUNK_PAYLOAD_BYTES = MAX_FRAME_BYTES - CHUNK_HEADER_BYTES;

// META frame: [type(1)] [transferId(8)] [flags(1)] [metaLen(2)] [metaPayload(metaLen)]
const META_HEADER_BYTES = 12;
const MAX_META_PLAINTEXT_BYTES = 2048;

const _enc = new TextEncoder();

function createTransferTerminationError(reason) {
  const err = new Error(
    typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : 'Transfer cancelled'
  );
  err.name = 'AbortError';
  err.code = 'EPHERA_TRANSFER_CANCELLED';
  return err;
}

// Generate unique transfer ID (8 bytes)
function generateTransferId() {
  const id = new Uint8Array(8);
  crypto.getRandomValues(id);
  // Reserve transferIds with the high bit set for non-transfer control domains
  // (e.g., encrypted handshake META frames). This guarantees disjoint ID spaces.
  id[0] &= 0x7f;
  return id;
}

// Encode START message: [type(1)] [transferId(8)]
function encodeStart(transferId) {
  const msg = new Uint8Array(9);
  msg[0] = MSG_START;
  msg.set(transferId, 1);
  return msg;
}

// Encode CHUNK message: [type(1)] [transferId(8)] [chunkIndex(4)] [payload]
function encodeChunk(transferId, chunkIndex, payload) {
  const msg = new Uint8Array(13 + payload.byteLength);
  msg[0] = MSG_CHUNK;
  msg.set(transferId, 1);
  msg[9] = (chunkIndex >>> 24) & 0xff;
  msg[10] = (chunkIndex >>> 16) & 0xff;
  msg[11] = (chunkIndex >>> 8) & 0xff;
  msg[12] = chunkIndex & 0xff;
  msg.set(payload, 13);
  return msg;
}

// Encode END message: [type(1)] [transferId(8)] [totalChunks(4)]
function encodeEnd(transferId, totalChunks) {
  const msg = new Uint8Array(13);
  msg[0] = MSG_END;
  msg.set(transferId, 1);
  msg[9] = (totalChunks >>> 24) & 0xff;
  msg[10] = (totalChunks >>> 16) & 0xff;
  msg[11] = (totalChunks >>> 8) & 0xff;
  msg[12] = totalChunks & 0xff;
  return msg;
}

// Encode ABORT message: [type(1)] [transferId(8)]
function encodeAbort(transferId) {
  const msg = new Uint8Array(9);
  msg[0] = MSG_ABORT;
  msg.set(transferId, 1);
  return msg;
}

function sanitizeMeta(value) {
  if (!value || typeof value !== 'object') return null;

  const out = { v: 1 };

  if (typeof value.name === 'string') {
    const n = value.name.trim();
    if (n) out.name = n.slice(0, 256);
  }

  if (typeof value.type === 'string') {
    const t = value.type.trim();
    if (t) out.type = t.slice(0, 128);
  }

  if (Number.isFinite(value.size) && value.size >= 0) {
    out.size = Math.floor(value.size);
  }

  if (typeof value.path === 'string') {
    const p = value.path.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/');
    if (p && p !== '.' && p !== '..') out.path = p.slice(0, 768);
  }

  // Stage 26: which file this is, and where a resumed transfer starts (client/resume.js).
  if (typeof value.fid === 'string' && /^[0-9a-f]{32}$/.test(value.fid)) out.fid = value.fid;
  if (Number.isSafeInteger(value.off) && value.off >= 0 && Number.isSafeInteger(value.total) && value.total >= 0) {
    out.off = value.off;
    out.total = value.total;
  }

  // Which run of files this one belongs to and how large that run is, so the receiver can
  // show how far the whole batch has got (client/tally.js). All three or none.
  if (typeof value.run === 'string' && /^[0-9a-f]{32}$/.test(value.run)
    && Number.isSafeInteger(value.runFiles) && value.runFiles >= 1
    && Number.isSafeInteger(value.runBytes) && value.runBytes >= 0) {
    out.run = value.run;
    out.runFiles = value.runFiles;
    out.runBytes = value.runBytes;
  }

  // Stage 32: a text to show, not a file to save. Stage 33: an offer of a batch of files,
  // to be accepted or declined (client/offer.js). Stage 38: a photo to see once, and a text
  // to read once; neither is kept on the other device.
  if (value.kind === 'text' || value.kind === 'offer' || value.kind === 'view') out.kind = value.kind;
  if (value.kind === 'text' && value.once === true) out.once = true;
  // Stage 45: what a thing to see once is, so that its row can say so while it arrives. The
  // receiving device still goes by the bytes.
  if (value.kind === 'view' && ['photo', 'video', 'recording', 'text'].includes(value.show)) out.show = value.show;
  // Stage 33: the accepted offer a file is sent under, or the offer itself.
  if (typeof value.offer === 'string' && /^[0-9a-f]{32}$/.test(value.offer)) out.offer = value.offer;

  if (!out.name && !out.type && !Number.isFinite(out.size) && !out.path) return null;
  return out;
}

function encodeMeta(transferId, flags, metaPayload) {
  const payload = metaPayload instanceof Uint8Array ? metaPayload : new Uint8Array(metaPayload);
  const len = payload.byteLength;

  if (len > 0xffff) throw new Error('META payload too large');
  if (META_HEADER_BYTES + len > MAX_FRAME_BYTES) throw new Error('META frame too large');

  const msg = new Uint8Array(META_HEADER_BYTES + len);
  msg[0] = MSG_META;
  msg.set(transferId, 1);
  msg[9] = flags & 0xff;
  msg[10] = (len >>> 8) & 0xff;
  msg[11] = len & 0xff;
  msg.set(payload, 12);
  return msg;
}

class EpheraSender {
  constructor(transport, weightOrOptions = 1, maybeOptions = null) {
    this.transport = transport;

    let weight = 1;
    let passphrase = null;
    let kdfIterations = null;
    let meta = null;
    let flowWindowChunks = 0;
    let deriveKey = null;
    let paused = false;
    let pace = null;

    if (weightOrOptions && typeof weightOrOptions === 'object') {
      weight = weightOrOptions.weight;
      passphrase = weightOrOptions.passphrase ?? null;
      kdfIterations = weightOrOptions.kdfIterations ?? null;
      meta = weightOrOptions.meta ?? null;
      flowWindowChunks = weightOrOptions.flowWindowChunks ?? 0;
      deriveKey = weightOrOptions.deriveKey ?? null;
      paused = weightOrOptions.paused === true;
      pace = weightOrOptions.pace ?? null;
    } else {
      weight = weightOrOptions;
      if (maybeOptions && typeof maybeOptions === 'object') {
        passphrase = maybeOptions.passphrase ?? null;
        kdfIterations = maybeOptions.kdfIterations ?? null;
        meta = maybeOptions.meta ?? null;
        flowWindowChunks = maybeOptions.flowWindowChunks ?? 0;
        deriveKey = maybeOptions.deriveKey ?? null;
      }
    }

    // Stage 25: the caller can supply the key for this transfer (it knows the
    // connection the transfer belongs to). With it, `passphrase` is not used.
    // async (transferId: Uint8Array) => CryptoKey
    this._deriveKey = typeof deriveKey === 'function' ? deriveKey : null;

    this.weight = Number.isFinite(weight) ? Math.max(1, Math.floor(weight)) : 1;

    // Stage 22: receiver-driven flow window (0 = disabled; peer did not negotiate it).
    this._flowWindow = Number.isFinite(flowWindowChunks) && flowWindowChunks >= 1
      ? Math.min(MAX_FLOW_WINDOW_CHUNKS, Math.floor(flowWindowChunks))
      : 0;
    this._ackedChunks = 0;
    // The pull() parked at the gate (flow window or pause), if any.
    this._gateWaiter = null;

    // Stage 41: held by the person, and the speed limit shared by every transfer.
    this._paused = paused;
    this._pace = pace && typeof pace.delay === 'function' ? pace : null;

    // Stage 26: plaintext bytes the receiver has confirmed storing, from its ACKs. Kept
    // after the sender is destroyed: it is where a resumed transfer starts. Only the
    // sizes of chunks still waiting for an ACK are held (at most one flow window).
    this._unackedChunkBytes = [];
    this.ackedBytes = 0;
    // Stage 28: after a transfer that went out completely, the sizes of the chunks the
    // receiver had not acknowledged yet, and how many it had. A caller that keeps
    // counting ACKs until the receipt arrives takes them from here. Numbers only.
    this.ackTail = null;
    // Set when the transport closed under this transfer (not a cancel or a refusal).
    this.linkLost = false;

    // Stage 6: optional app-layer encryption (passphrase-derived)
    this.passphrase = sanitizePassphrase(passphrase);
    this.kdfIterations = Number.isFinite(kdfIterations) ? Math.max(10_000, Math.floor(kdfIterations)) : null;
    this._aesKey = null;

    // Optional metadata (e.g. filename, mime, size). Serialized once; sent after START.
    this._metaObj = sanitizeMeta(meta);
    this._metaPlain = null;

    this.stream = null;
    this._inputReader = null;
    this.transferId = null;
    this.chunkIndex = 0;

    // Track if transfer completed normally (END sent)
    this.completed = false;

    this.active = false;
    this.destroyed = false;
    this.cancelReason = '';
    this._suppressAbort = false;

    this._handleClose = this._handleClose.bind(this);
    this._handleError = this._handleError.bind(this);
  }

  async start(readableStream) {
    if (this.active || this.destroyed) {
      throw new Error('Sender already started or destroyed');
    }

    if (!readableStream || typeof readableStream.getReader !== 'function') {
      throw new Error('Valid ReadableStream required');
    }

    this.active = true;
    this.stream = readableStream;
    this.transferId = generateTransferId();
    this.chunkIndex = 0;
    this._ackedChunks = 0;
    this._unackedChunkBytes = [];
    this.ackedBytes = 0;
    this.ackTail = null;
    this.completed = false;

    // Serialize metadata once per transfer (small, bounded).
    if (this._metaObj) {
      const m = this._metaObj;
      const core = {
        v: 1,
        ...(m.name ? { name: m.name } : null),
        ...(m.type ? { type: m.type } : null),
        ...(Number.isFinite(m.size) ? { size: m.size } : null),
        ...(m.path ? { path: m.path } : null),
        ...(m.fid ? { fid: m.fid } : null),
        ...(Number.isSafeInteger(m.off) ? { off: m.off, total: m.total } : null),
        ...(m.kind ? { kind: m.kind } : null),
        ...(m.once ? { once: true } : null),
        ...(m.offer ? { offer: m.offer } : null),
      };
      // The run totals are the first thing to go when the metadata would not fit: the
      // receiver can do without them, not without the name and the size.
      const candidates = m.run
        ? [{ ...core, run: m.run, runFiles: m.runFiles, runBytes: m.runBytes }, core]
        : [core];

      for (const candidate of candidates) {
        let json = null;
        try {
          json = JSON.stringify(candidate);
        } catch {}
        if (!json) continue;

        const bytes = _enc.encode(json);
        if (bytes.byteLength > 0 && bytes.byteLength <= MAX_META_PLAINTEXT_BYTES) {
          this._metaPlain = bytes;
          break;
        }
      }
    }

    this._attachTransport();

    try {
      if (this._deriveKey) {
        const key = await this._deriveKey(this.transferId);
        // No key is a failure, never a reason to send in the clear.
        if (!key) throw new Error('Transfer key unavailable');
        if (this.destroyed) throw createTransferTerminationError(this.cancelReason);
        this._aesKey = key;
      } else if (this.passphrase) {
        // Derive once per transfer (salt = transferId)
        this._aesKey = await deriveAesGcmKey(this.passphrase, this.transferId, {
          ...(this.kdfIterations ? { iterations: this.kdfIterations } : null),
        });
      }
      const protocolStream = this._wrapWithProtocol(this.stream);
      await this.transport.sendStream(protocolStream, { weight: this.weight });
      // Mark as completed only if sendStream finishes without error
      this.completed = true;
    } finally {
      this.destroy();
    }
  }

  cancel(reason = 'Transfer cancelled', { notifyPeer = true } = {}) {
    if (this.completed || this.destroyed) return;
    this.cancelReason = typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : 'Transfer cancelled';
    this._suppressAbort = notifyPeer === false;
    this.destroy();
  }

  /**
   * Stage 22: the receiver has finished consuming chunks [0, ackedChunks).
   * Peer input is never trusted beyond what was actually sent, and an ACK can
   * only move the window forward.
   */
  handleAck(ackedChunks) {
    if (this.destroyed || !this.active) return;
    if (!Number.isInteger(ackedChunks) || ackedChunks < 0) return;

    const next = Math.min(ackedChunks, this.chunkIndex);
    if (next <= this._ackedChunks) return;

    for (let i = this._ackedChunks; i < next; i++) {
      this.ackedBytes += this._unackedChunkBytes.shift() || 0;
    }
    this._ackedChunks = next;
    this._openGate();
  }

  /** Stage 41: hold the next chunk, or let it go. */
  setPaused(paused) {
    if (this.destroyed) return;
    this._paused = paused === true;
    if (!this._paused) this._openGate();
  }

  get paused() {
    return this._paused;
  }

  _mustWait() {
    return this._paused || (this._flowWindow > 0 && (this.chunkIndex - this._ackedChunks) >= this._flowWindow);
  }

  _waitAtGate() {
    return new Promise((resolve) => {
      this._gateWaiter = resolve;
    });
  }

  _openGate() {
    if (!this._gateWaiter) return;
    const resume = this._gateWaiter;
    this._gateWaiter = null;
    try { resume(); } catch {}
  }

  // Resolves when `bytes` more may go under the speed limit; null when they may go now.
  // How many bytes the next CHUNK may hold.
  _piece(most) {
    return Math.max(1, Math.min(most, Math.floor(this._pace?.piece ?? Infinity)));
  }

  _paced(bytes) {
    const wait = this._pace ? this._pace.delay(bytes) : 0;
    return wait > 0 ? new Promise((resolve) => setTimeout(resolve, wait)) : null;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.active = false;

    // Release a pull() that is parked at the gate so it can observe the
    // termination instead of waiting for an ACK or a resume that will never matter.
    this._openGate();

    // Send ABORT if transfer started but did not complete normally
    if (this.transferId && !this.completed && !this._suppressAbort) {
      this._sendAbort();
    }

    this._detachTransport();

    // Cancel the input stream only on abnormal termination.
    // On clean completion, the protocol wrapper releases the reader lock.
    if (!this.completed) {
      if (this._inputReader) {
        try {
          const p = this._inputReader.cancel();
          if (p && typeof p.catch === 'function') p.catch(() => { });
        } catch {}
        try { this._inputReader.releaseLock(); } catch {}
        this._inputReader = null;
      } else if (this.stream) {
        try {
          const p = this.stream.cancel();
          if (p && typeof p.catch === 'function') p.catch(() => { });
        } catch {}
      }
    }

    this.stream = null;
    this._inputReader = null;

    // Everything went out: keep what was still unacknowledged (see the constructor).
    this.ackTail = this.completed
      ? { ackedChunks: this._ackedChunks, sizes: this._unackedChunkBytes }
      : null;

    // Clear protocol state (ackedBytes, ackTail and linkLost stay readable: see the
    // constructor)
    this.transferId = null;
    this.chunkIndex = 0;
    this._ackedChunks = 0;
    this._unackedChunkBytes = [];
    this.completed = false;

    // Clear crypto state
    this._aesKey = null;
    this._deriveKey = null;
    this._pace = null;
    this.passphrase = null;
    this.kdfIterations = null;

    // Clear meta state
    this._metaObj = null;
    this._metaPlain = null;
  }

  /* ---------- Abort Handling ---------- */

  _sendAbort() {
    // Best-effort abort — fire and forget, never throws
    if (!this.transport) return;
    try {
      const frame = encodeAbort(this.transferId);

      // Prefer transport.send (respects backpressure) if available.
      if (typeof this.transport.send === 'function') {
        // Do not await during teardown.
        this.transport.send(frame).catch(() => { });
        return;
      }

      if (!this.transport.channel) return;
      if (this.transport.channel.readyState !== 'open') return;
      this.transport.channel.send(frame);
    } catch {}
  }

  /* ---------- Protocol Encoding ---------- */

  _wrapWithProtocol(inputStream) {
    const self = this;
    const transferId = this.transferId;
    let reader = null;
    let startSent = false;
    let metaSent = false;
    let pending = null;
    let pendingOffset = 0;

    const stopIfTerminated = (controller) => {
      if (!self.destroyed) return false;
      try {
        controller.error(createTransferTerminationError(self.cancelReason));
      } catch {}
      return true;
    };

    return new ReadableStream({
      async start() {
        reader = inputStream.getReader();
        self._inputReader = reader;
      },

      async pull(controller) {
        if (stopIfTerminated(controller)) return;

        const maxPlainBytes = self._aesKey
          ? (MAX_CHUNK_PAYLOAD_BYTES - GCM_TAG_BYTES)
          : MAX_CHUNK_PAYLOAD_BYTES;

        // Send START message first
        if (!startSent) {
          controller.enqueue(encodeStart(transferId));
          startSent = true;
          return;
        }

        // Send META exactly once (optional) after START and before any CHUNK.
        if (!metaSent) {
          metaSent = true;
          if (self._metaPlain) {
            let flags = 0;
            let payload = self._metaPlain;

            if (self._aesKey) {
              flags |= META_FLAG_ENCRYPTED;
              try {
                payload = await encryptMeta(self._aesKey, transferId, flags, payload);
              } catch (err) {
                try { controller.error(err); } catch {}
                return;
              }
            }

            if (stopIfTerminated(controller)) return;

            try {
              controller.enqueue(encodeMeta(transferId, flags, payload));
            } catch (err) {
              try { controller.error(err); } catch {}
            }
            return;
          }
        }

        // Stage 22: hold the next CHUNK until the receiver has consumed
        // enough of the previous ones, and (Stage 41) while paused. START/META
        // above are never gated.
        while (self._mustWait() && !self.destroyed) {
          // eslint-disable-next-line no-await-in-loop
          await self._waitAtGate();
        }
        if (stopIfTerminated(controller)) return;

        // The chunk index is a 32-bit wire field and doubles as the AES-GCM
        // nonce counter. Fail closed long before it could wrap or collide
        // with the reserved control-frame nonces.
        if (self.chunkIndex > MAX_CHUNK_INDEX) {
          try { controller.error(new Error('Transfer exceeds the maximum chunk count')); } catch {}
          return;
        }

        // If we have pending bytes from a previously-read source chunk,
        // emit the next slice without reading more.
        if (pending) {
          const end = Math.min(
            pendingOffset + self._piece(maxPlainBytes),
            pending.byteLength
          );
          const slice = pending.subarray(pendingOffset, end);
          const paced = self._paced(slice.byteLength);
          if (paced) {
            await paced;
            if (stopIfTerminated(controller)) return;
          }
          const idx = self.chunkIndex;

          let payload = slice;
          if (self._aesKey) {
            try {
              payload = await encryptChunk(self._aesKey, transferId, idx, slice);
            } catch (err) {
              try { controller.error(err); } catch {}
              return;
            }
          }

          if (stopIfTerminated(controller)) return;

          controller.enqueue(encodeChunk(transferId, idx, payload));
          self.chunkIndex++;
          if (self._flowWindow > 0) self._unackedChunkBytes.push(slice.byteLength);

          pendingOffset = end;
          if (pendingOffset >= pending.byteLength) {
            pending = null;
            pendingOffset = 0;
          }
          return;
        }

        // Read next chunk from source
        let readResult;
        try {
          readResult = await reader.read();
        } catch (err) {
          if (stopIfTerminated(controller)) {
            try { reader.releaseLock(); } catch {}
            reader = null;
            self._inputReader = null;
            return;
          }
          // Propagate input stream error as a protocol stream error.
          try { controller.error(err); } catch {}
          try { reader.releaseLock(); } catch {}
          reader = null;
          self._inputReader = null;
          return;
        }

        if (stopIfTerminated(controller)) return;

        const { done, value } = readResult;

        if (done) {
          // Send END message — marks successful completion
          controller.enqueue(encodeEnd(transferId, self.chunkIndex));
          controller.close();
          try { reader.releaseLock(); } catch {}
          reader = null;
          self._inputReader = null;
          return;
        }

        // Normalize the source chunk, then emit its first slice.
        pending = value instanceof Uint8Array ? value : new Uint8Array(value);
        pendingOffset = 0;

        const end = Math.min(self._piece(maxPlainBytes), pending.byteLength);
        const slice = pending.subarray(0, end);
        const paced = self._paced(slice.byteLength);
        if (paced) {
          await paced;
          if (stopIfTerminated(controller)) return;
        }
        const idx = self.chunkIndex;

        let payload = slice;
        if (self._aesKey) {
          try {
            payload = await encryptChunk(self._aesKey, transferId, idx, slice);
          } catch (err) {
            try { controller.error(err); } catch {}
            try { reader.releaseLock(); } catch {}
            reader = null;
            self._inputReader = null;
            return;
          }
        }

        if (stopIfTerminated(controller)) return;

        controller.enqueue(encodeChunk(transferId, idx, payload));
        self.chunkIndex++;
        if (self._flowWindow > 0) self._unackedChunkBytes.push(slice.byteLength);

        pendingOffset = end;
        if (pendingOffset >= pending.byteLength) {
          pending = null;
          pendingOffset = 0;
        }
      },

      cancel() {
        if (reader) {
          try {
            const p = reader.cancel();
            if (p && typeof p.catch === 'function') p.catch(() => { });
            reader.releaseLock();
          } catch {}
          reader = null;
          self._inputReader = null;
        }
      },
    });
  }

  /* ---------- Internal handlers ---------- */

  // Transport close = implicit abort
  _handleClose() {
    if (!this.destroyed) this.linkLost = true;
    this.destroy();
  }

  // Transport error = implicit abort
  _handleError() {
    if (!this.destroyed) this.linkLost = true;
    this.destroy();
  }

  _attachTransport() {
    if (!this.transport) return;

    if (typeof this.transport.addEventListener === 'function') {
      this.transport.addEventListener('close', this._handleClose);
      this.transport.addEventListener('error', this._handleError);
      return;
    }

    // Fallback for MockTransport-style transports
    this.transport.onClose = this._handleClose;
    this.transport.onError = this._handleError;
  }

  _detachTransport() {
    if (!this.transport) return;

    if (typeof this.transport.removeEventListener === 'function') {
      this.transport.removeEventListener('close', this._handleClose);
      this.transport.removeEventListener('error', this._handleError);
    } else {
      this.transport.onClose = null;
      this.transport.onError = null;
    }
    this.transport = null;
  }
}

export {
  EpheraSender,
  sanitizeMeta,
  MSG_START,
  MSG_CHUNK,
  MSG_END,
  MSG_ABORT,
  MSG_META,
  MSG_ACK,
  MAX_FLOW_WINDOW_CHUNKS,
};
