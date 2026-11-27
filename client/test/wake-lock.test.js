/**
 * EPHERA — Screen wake lock during transfers (Stage 26)
 *
 * The lock is asked for only while something is transferring, released when nothing
 * is, asked for again when the page becomes visible, and never breaks a browser that
 * lacks the API or refuses it.
 */

import { TransferWakeLock } from '../wake-lock.js';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function tick() {
  return new Promise((r) => setTimeout(r, 0));
}

function makeFakeNavigator({ fail = false, delayMs = 0 } = {}) {
  const state = { requests: 0, releases: 0, live: [] };
  const nav = {
    wakeLock: {
      async request(type) {
        state.requests += 1;
        state.lastType = type;
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        if (fail) throw new Error('NotAllowedError');
        const listeners = [];
        const sentinel = {
          released: false,
          addEventListener(name, fn) {
            if (name === 'release') listeners.push(fn);
          },
          async release() {
            if (sentinel.released) return;
            sentinel.released = true;
            state.releases += 1;
            for (const fn of listeners) fn();
          },
        };
        state.live.push(sentinel);
        return sentinel;
      },
    },
  };
  return { nav, state };
}

export async function runWakeLockTest() {
  console.log('--- STARTING WAKE LOCK TEST ---');

  {
    const { nav, state } = makeFakeNavigator();
    const doc = { visibilityState: 'visible' };
    const lock = new TransferWakeLock({ nav, doc });
    assert(lock.supported === true, 'FAIL: fake navigator should be supported');
    assert(state.requests === 0 && !lock.held, 'FAIL: nothing is requested while idle');

    lock.setActive(true);
    await tick();
    assert(state.requests === 1 && state.lastType === 'screen', 'FAIL: a transfer should request a screen lock');
    assert(lock.held, 'FAIL: lock should be held during a transfer');

    // More transfers starting changes nothing.
    lock.setActive(true);
    lock.setActive(true);
    await tick();
    assert(state.requests === 1, 'FAIL: the lock must not be requested twice');

    lock.setActive(false);
    await tick();
    assert(state.releases === 1 && !lock.held, 'FAIL: the lock must be released when transfers end');

    lock.setActive(false);
    await tick();
    assert(state.releases === 1, 'FAIL: releasing twice must be harmless');
  }

  {
    // The browser drops the lock when the page is hidden; it is asked for again when
    // the page is visible, but only if a transfer is still running.
    const { nav, state } = makeFakeNavigator();
    const doc = { visibilityState: 'visible' };
    const lock = new TransferWakeLock({ nav, doc });
    lock.setActive(true);
    await tick();

    doc.visibilityState = 'hidden';
    await state.live[0].release();
    assert(!lock.held, 'FAIL: a lock released by the browser must be noticed');
    lock.handleVisibilityChange();
    await tick();
    assert(state.requests === 1, 'FAIL: no request while the page is hidden');

    doc.visibilityState = 'visible';
    lock.handleVisibilityChange();
    await tick();
    assert(state.requests === 2 && lock.held, 'FAIL: the lock should be asked for again when visible');

    lock.setActive(false);
    await tick();
    doc.visibilityState = 'hidden';
    lock.handleVisibilityChange();
    doc.visibilityState = 'visible';
    lock.handleVisibilityChange();
    await tick();
    assert(state.requests === 2 && !lock.held, 'FAIL: no lock when nothing is transferring');
  }

  {
    // A transfer that ends while the request is still in flight must not leave a lock.
    const { nav, state } = makeFakeNavigator({ delayMs: 20 });
    const lock = new TransferWakeLock({ nav, doc: { visibilityState: 'visible' } });
    lock.setActive(true);
    lock.setActive(false);
    await new Promise((r) => setTimeout(r, 60));
    assert(!lock.held, 'FAIL: no lock may be left behind by a late grant');
    assert(state.releases === state.live.length, 'FAIL: every granted lock must have been released');
  }

  {
    // Refused by the browser (battery saver, permissions policy): carry on without.
    const { nav, state } = makeFakeNavigator({ fail: true });
    const lock = new TransferWakeLock({ nav, doc: { visibilityState: 'visible' } });
    lock.setActive(true);
    await tick();
    assert(state.requests === 1 && !lock.held && lock.failures === 1, 'FAIL: a refusal must be survived');
    lock.setActive(false);
    await tick();
  }

  {
    // No API at all (older Safari, Firefox before 126, Node).
    const lock = new TransferWakeLock({ nav: {}, doc: { visibilityState: 'visible' } });
    assert(lock.supported === false, 'FAIL: missing API should be reported');
    lock.setActive(true);
    await tick();
    assert(!lock.held && lock.requests === 0, 'FAIL: nothing happens without the API');
    lock.setActive(false);
    lock.dispose();

    const none = new TransferWakeLock({ nav: null, doc: null });
    none.setActive(true);
    none.handleVisibilityChange();
    await tick();
    assert(!none.held, 'FAIL: no navigator at all must be survived');
  }

  console.log('--- WAKE LOCK TEST PASSED ---');
}
