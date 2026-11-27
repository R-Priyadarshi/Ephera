/**
 * EPHERA — Keep the screen on while a transfer runs (Stage 26)
 *
 * A phone that locks its screen mid-transfer suspends the page, and the transfer
 * stops. While at least one transfer is running (or waiting to resume), this asks the
 * browser to keep the screen on, and lets go as soon as none is.
 *
 * It holds nothing but the browser's wake-lock handle. The browser drops the lock
 * when the page is hidden; it is asked for again when the page is visible again.
 * Browsers without the Screen Wake Lock API, or that refuse it, simply run without.
 */

class TransferWakeLock {
  constructor({ nav = globalThis.navigator, doc = globalThis.document, onChange = null } = {}) {
    this._nav = nav || null;
    this._doc = doc || null;
    this._onChange = typeof onChange === 'function' ? onChange : null;
    this._wanted = false;
    this._sentinel = null;
    this._pending = false;
    this.requests = 0;
    this.failures = 0;
  }

  get supported() {
    const wl = this._nav && this._nav.wakeLock;
    return !!(wl && typeof wl.request === 'function');
  }

  get held() {
    return !!this._sentinel;
  }

  get wanted() {
    return this._wanted;
  }

  /** Call whenever the number of running transfers changes. Cheap when nothing changes. */
  setActive(active) {
    const next = !!active;
    if (next === this._wanted && (next ? (this._sentinel || this._pending) : !this._sentinel)) return;
    this._wanted = next;
    this._sync();
  }

  /** Call on `visibilitychange`: a lock released while hidden is asked for again. */
  handleVisibilityChange() {
    this._sync();
  }

  dispose() {
    this._wanted = false;
    this._sync();
  }

  _visible() {
    return !this._doc || this._doc.visibilityState === undefined || this._doc.visibilityState === 'visible';
  }

  _emit() {
    if (!this._onChange) return;
    try { this._onChange(this); } catch {}
  }

  async _sync() {
    if (!this._wanted) {
      const sentinel = this._sentinel;
      this._sentinel = null;
      if (sentinel) {
        try { await sentinel.release(); } catch {}
        this._emit();
      }
      return;
    }

    if (this._sentinel || this._pending || !this.supported || !this._visible()) return;

    this._pending = true;
    this.requests += 1;
    let sentinel = null;
    try {
      sentinel = await this._nav.wakeLock.request('screen');
    } catch {
      this.failures += 1;
    }
    this._pending = false;

    if (!sentinel) {
      this._emit();
      return;
    }
    if (!this._wanted) {
      // Transfers ended while the request was in flight.
      try { await sentinel.release(); } catch {}
      this._emit();
      return;
    }

    this._sentinel = sentinel;
    try {
      sentinel.addEventListener('release', () => {
        if (this._sentinel === sentinel) this._sentinel = null;
        this._emit();
      });
    } catch {}
    this._emit();
  }
}

export { TransferWakeLock };
