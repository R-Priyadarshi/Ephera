/**
 * EPHERA — In-Memory Download Sink (Stage 23)
 *
 * WHY THIS EXISTS:
 * Streaming a received file straight to disk needs the File System Access API,
 * which only some browsers ship. Everywhere else the only way to hand a file to
 * the person is a browser download of a Blob, and a Blob has to be complete
 * before it can be downloaded.
 *
 * WHAT IT IS (AND IS NOT):
 * - An explicit, opt-in receive mode chosen by the receiving person.
 * - RAM only: nothing is written to disk, a database or browser storage by
 *   Ephera. The bytes live in a Blob the browser manages for this tab.
 * - Bounded: one hard byte budget shared by every held file. Exceeding it
 *   fails closed before or during the transfer; it never grows unbounded.
 * - Session scoped: every held file is released on removal, on disconnect and
 *   on page unload.
 *
 * The transfer engine itself is untouched: sessions stay O(1). Accumulation
 * happens only here, in the sink the receiver asked for.
 */

const MIB = 1024 * 1024;

// Chunks are folded into a Blob part every FLUSH_BYTES so the JS heap only ever
// holds a small tail; the browser owns (and may page) the rest.
const DEFAULT_FLUSH_BYTES = 8 * MIB;

const MIN_BUDGET_BYTES = 256 * MIB;
const DEFAULT_BUDGET_BYTES = 1024 * MIB;
const MAX_BUDGET_BYTES = 2048 * MIB;

/**
 * Pick the total number of bytes download mode may hold in memory.
 * `navigator.deviceMemory` (GiB, Chromium only) scales it; without that hint a
 * conservative default is used.
 */
function pickDownloadBudgetBytes(nav) {
  const hinted = nav && Number.isFinite(nav.deviceMemory) ? Number(nav.deviceMemory) : 0;
  if (hinted <= 0) return DEFAULT_BUDGET_BYTES;
  // A quarter of reported device memory, clamped.
  const quarter = Math.floor(hinted * 1024 * MIB / 4);
  return Math.max(MIN_BUDGET_BYTES, Math.min(MAX_BUDGET_BYTES, quarter));
}

/**
 * Shared byte budget for everything download mode currently holds
 * (files still arriving plus finished files not yet removed).
 */
class DownloadBudget {
  constructor(limitBytes) {
    this.limitBytes = Number.isFinite(limitBytes) && limitBytes > 0 ? Math.floor(limitBytes) : DEFAULT_BUDGET_BYTES;
    this.heldBytes = 0;
  }

  get freeBytes() {
    return Math.max(0, this.limitBytes - this.heldBytes);
  }

  canHold(bytes) {
    const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    return n <= this.freeBytes;
  }

  take(bytes) {
    const n = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
    if (n > this.freeBytes) return false;
    this.heldBytes += n;
    return true;
  }

  release(bytes) {
    const n = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
    this.heldBytes = Math.max(0, this.heldBytes - n);
  }

  reset() {
    this.heldBytes = 0;
  }
}

class DownloadBudgetExceededError extends Error {
  constructor(limitBytes) {
    super('Download mode memory limit reached');
    this.name = 'DownloadBudgetExceededError';
    this.code = 'EPHERA_DOWNLOAD_LIMIT';
    this.limitBytes = limitBytes;
  }
}

/**
 * Collects one incoming file. Bytes are accounted against the shared budget
 * as they arrive, so a sender that lies about (or omits) the size still
 * cannot push the tab past the limit.
 */
class MemoryDownloadSink {
  constructor(budget, { flushBytes = DEFAULT_FLUSH_BYTES } = {}) {
    if (!(budget instanceof DownloadBudget)) throw new Error('DownloadBudget required');
    this.budget = budget;
    this.flushBytes = Number.isFinite(flushBytes) && flushBytes > 0 ? Math.floor(flushBytes) : DEFAULT_FLUSH_BYTES;

    this.parts = [];
    this.pending = [];
    this.pendingBytes = 0;
    this.bytes = 0;
    this.closed = false;
  }

  write(chunk) {
    if (this.closed) throw new Error('Download sink is closed');
    const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (u8.byteLength === 0) return;

    if (!this.budget.take(u8.byteLength)) {
      throw new DownloadBudgetExceededError(this.budget.limitBytes);
    }

    this.bytes += u8.byteLength;
    this.pending.push(u8);
    this.pendingBytes += u8.byteLength;
    if (this.pendingBytes >= this.flushBytes) this._flush();
  }

  _flush() {
    if (this.pending.length === 0) return;
    this.parts.push(new Blob(this.pending));
    this.pending = [];
    this.pendingBytes = 0;
  }

  /**
   * Seal the file. The returned handle keeps its bytes reserved in the budget
   * until `release()` is called.
   */
  finish(type = '') {
    if (this.closed) throw new Error('Download sink is closed');
    this._flush();
    this.closed = true;

    const blob = new Blob(this.parts, { type: typeof type === 'string' ? type.slice(0, 128) : '' });
    const bytes = this.bytes;
    const budget = this.budget;
    this.parts = [];
    this.bytes = 0;

    let released = false;
    return {
      blob,
      bytes,
      get released() {
        return released;
      },
      release() {
        if (released) return;
        released = true;
        budget.release(bytes);
      },
    };
  }

  /**
   * Keep only the first `length` bytes. A transfer resumed after a dropped connection
   * re-sends everything after the last point the sender knows was stored, which can be
   * a little before what arrived here.
   */
  truncate(length) {
    if (this.closed) throw new Error('Download sink is closed');
    if (!Number.isSafeInteger(length) || length < 0 || length > this.bytes) {
      throw new Error('Cannot keep more than was received');
    }
    if (length === this.bytes) return;
    this._flush();
    const whole = new Blob(this.parts);
    this.parts = length > 0 ? [whole.slice(0, length)] : [];
    this.budget.release(this.bytes - length);
    this.bytes = length;
  }

  /** Drop everything collected so far and give the bytes back to the budget. */
  abort() {
    if (this.closed) return;
    this.closed = true;
    this.budget.release(this.bytes);
    this.parts = [];
    this.pending = [];
    this.pendingBytes = 0;
    this.bytes = 0;
  }
}

export {
  DEFAULT_BUDGET_BYTES,
  MIN_BUDGET_BYTES,
  MAX_BUDGET_BYTES,
  DownloadBudget,
  DownloadBudgetExceededError,
  MemoryDownloadSink,
  pickDownloadBudgetBytes,
};
