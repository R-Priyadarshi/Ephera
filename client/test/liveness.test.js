/**
 * EPHERA — Liveness (Stage 33)
 *
 * A device that vanishes without closing anything is noticed after LIVENESS_QUIET_MS
 * without a byte from it. What counts as hearing from it, what does not, and what the
 * transport does when the link has gone quiet.
 */

import { EpheraTransport, LinkLiveness, LIVENESS_QUIET_MS } from '../transport.js';
import { EpheraReceiver, MSG_ALIVE, encodeAliveFrame } from '../receiver.js';

function eq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`FAIL: ${message} (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`);
  }
}

const pairs = (entries) => new Map(Object.entries(entries));

function testQuiet() {
  const live = new LinkLiveness(0);
  eq(live.sample(pairs({ a: 100 }), 1000), true, 'bytes at the start');
  eq(live.sample(pairs({ a: 100 }), 1000 + LIVENESS_QUIET_MS - 1), true, 'quiet, not yet for long');
  eq(live.sample(pairs({ a: 100 }), 1000 + LIVENESS_QUIET_MS), false, 'quiet for long enough');

  const back = new LinkLiveness(0);
  back.sample(pairs({ a: 100 }), 0);
  eq(back.sample(pairs({ a: 101 }), 2500), true, 'one more byte is a sign of life');
  eq(back.sample(pairs({ a: 101 }), 2500 + LIVENESS_QUIET_MS - 1), true, 'and quiet is counted from it');

  // When the browser drops a pair after a change of network, the total falls. That is
  // not silence: the new pair is heard.
  const moved = new LinkLiveness(0);
  moved.sample(pairs({ old: 5_000_000, next: 0 }), 0);
  eq(moved.sample(pairs({ next: 10 }), LIVENESS_QUIET_MS), true, 'bytes on a new pair count');
  eq(moved.sample(pairs({ next: 10, late: 0 }), LIVENESS_QUIET_MS * 2 - 1), true, 'a pair with nothing on it is no sign');
  eq(moved.sample(pairs({ next: 10, late: 0 }), LIVENESS_QUIET_MS * 2), false, 'nor does it hold off the end');

  const none = new LinkLiveness(0);
  eq(none.sample(new Map(), LIVENESS_QUIET_MS), false, 'no pairs at all is silence');
}

function fakeChannel(sent) {
  return {
    readyState: 'open',
    bufferedAmount: 0,
    send: (frame) => sent.push(frame),
    close() {
      this.readyState = 'closed';
    },
  };
}

function fakePc(report) {
  return {
    getStats: async () => report.value,
    close() {},
  };
}

const stats = (bytes) => [{ id: 'p', type: 'candidate-pair', bytesReceived: bytes }, { id: 't', type: 'transport', bytesReceived: 1e9 }];

async function testTransport() {
  // Heard from: the link stays, and a beat went out.
  {
    const sent = [];
    const report = { value: stats(10) };
    const t = new EpheraTransport(null, []);
    t.channel = fakeChannel(sent);
    t.pc = fakePc(report);
    let closed = 0;
    t.addEventListener('close', () => { closed += 1; });
    t.startLiveness(encodeAliveFrame());
    t._liveness = new LinkLiveness(performance.now() - LIVENESS_QUIET_MS * 2);
    t._liveness.sample(pairs({ p: 5 }), performance.now() - LIVENESS_QUIET_MS * 2);
    await t._beat(encodeAliveFrame());
    eq(sent.length, 1, 'a beat goes out');
    eq(sent[0][0], MSG_ALIVE, 'and it is a beat');
    eq(closed, 0, 'a link that was heard from stays');
    eq(t.destroyed, false, 'and is not torn down');
    t.destroy();
    eq(t._beatTimer, null, 'ending the link stops the beat');
  }

  // Not heard from for long enough: the link ends, and says why.
  {
    const sent = [];
    const report = { value: stats(10) };
    const t = new EpheraTransport(null, []);
    t.channel = fakeChannel(sent);
    t.pc = fakePc(report);
    let closed = 0;
    t.addEventListener('close', () => { closed += 1; });
    t.startLiveness(encodeAliveFrame());
    const then = performance.now() - LIVENESS_QUIET_MS - 1;
    t._liveness = new LinkLiveness(then);
    t._liveness.sample(pairs({ p: 10 }), then);
    await t._beat(encodeAliveFrame());
    eq(closed, 1, 'a quiet link ends');
    eq(t.wentSilent, true, 'because it went quiet');
    eq(t.destroyed, true, 'and is torn down');
    eq(t._beatTimer, null, 'with its beat');
  }

  // A browser that does not count bytes per pair gets no watch.
  {
    const report = { value: [{ id: 't', type: 'transport', bytesReceived: 1 }] };
    const t = new EpheraTransport(null, []);
    t.channel = fakeChannel([]);
    t.pc = fakePc(report);
    t.startLiveness(encodeAliveFrame());
    t._liveness = new LinkLiveness(performance.now() - LIVENESS_QUIET_MS * 10);
    await t._beat(encodeAliveFrame());
    eq(t.destroyed, false, 'no counts, no verdict');
    t.destroy();
  }
}

function testFrame() {
  const transport = new EpheraTransport(null, []);
  const receiver = new EpheraReceiver(transport);
  const reasons = [];
  let events = 0;
  receiver.onProtocolError = (reason) => reasons.push(reason);
  receiver.onSessionEvent = () => { events += 1; };
  receiver._handleFrame(encodeAliveFrame());
  eq(reasons.length, 0, 'a beat is taken');
  eq(events, 0, 'and is nothing to a transfer');
  const long = new Uint8Array(10);
  long[0] = MSG_ALIVE;
  receiver._handleFrame(long);
  eq(reasons.join(), 'alive frame has the wrong length', 'a beat of another length is refused');
  transport.destroy();
}

export async function runLivenessTest() {
  testQuiet();
  await testTransport();
  testFrame();
  console.log('PASS: liveness (a quiet link ends, a working one never does)');
}
