/**
 * EPHERA — Speed limit (Stage 41)
 *
 * Keeps what one direction moves under a chosen number of bytes a second, so that a large
 * transfer leaves room for everything else on the same connection. Every transfer going
 * the same way books its chunks on one shared timeline: each chunk is given the moment the
 * previous one's share of the second has passed, and waits for it. A wait that ends late, as a
 * timer's may by a few milliseconds, or by up to a second in a tab in the background, is made
 * up: the chunks after it go at once until the timeline is reached again, so the limit holds
 * on average and is not quietly undercut.
 *
 * Nothing is buffered here and nothing is kept: one rate and one point in time.
 */

// How far behind its timeline a direction may fall and still catch up. Longer than that is
// time nobody used, and it is not saved up.
const CATCH_UP_MS = 1000;

class Pace {
  constructor(now = () => performance.now()) {
    this._now = now;
    this._bytesPerSecond = 0;
    this._next = -Infinity;
  }

  get bytesPerSecond() {
    return this._bytesPerSecond;
  }

  /** The most that goes at once, so that nothing beside it waits long: what an eighth of a second takes. */
  get piece() {
    return this._bytesPerSecond ? this._bytesPerSecond / 8 : Infinity;
  }

  /** A new limit applies from the next chunk on; 0 lifts it. */
  setLimit(bytesPerSecond) {
    const n = Number(bytesPerSecond);
    this._bytesPerSecond = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    this._next = -Infinity;
  }

  /**
   * How many milliseconds to wait before `bytes` more go, with the time they take booked.
   * A chunk that finds the line idle goes at once.
   */
  delay(bytes) {
    if (!this._bytesPerSecond) return 0;
    const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    const now = this._now();
    const at = this._next >= now - CATCH_UP_MS ? this._next : now;
    this._next = at + (n * 1000) / this._bytesPerSecond;
    return Math.max(0, at - now);
  }
}

export { Pace };
