/**
 * EPHERA — Run tally (overall progress of a batch)
 *
 * The counters behind the one line that says how far a whole batch of files has got:
 * what a file's metadata may say about its run, how files that finish, fail and pause
 * move the totals, and the text shown for it.
 */

import { RunTally, readRunFields, inboundRunState, describeRun, isRunId, RateMeter, describeTimeLeft } from '../tally.js';

function eq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`FAIL: ${message} (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`);
  }
}

const RUN_A = 'a'.repeat(32);
const RUN_B = 'b'.repeat(32);
const fmt = (n) => `${n}B`;
const classify = (state) => {
  if (state === 'done') return 'ok';
  if (state === 'failed') return 'failed';
  if (state === 'paused') return 'paused';
  return 'open';
};
const file = (totalBytes, state = 'queued') => ({ totalBytes, bytes: 0, state });

function testRunFields() {
  eq(isRunId(RUN_A), true, 'a 32-digit hex id is a run id');
  eq(isRunId('A'.repeat(32)), false, 'upper case is not');
  eq(isRunId('a'.repeat(31)), false, 'a short id is not');

  const ok = readRunFields({ v: 1, name: 'x', run: RUN_A, runFiles: 12, runBytes: 4096 });
  eq(JSON.stringify(ok), JSON.stringify({ id: RUN_A, files: 12, bytes: 4096 }), 'valid run fields are read');
  eq(JSON.stringify(readRunFields({ run: RUN_A, runFiles: 1, runBytes: 0 })), JSON.stringify({ id: RUN_A, files: 1, bytes: 0 }), 'one empty file is a run');

  const bad = [
    null,
    'text',
    {},
    { runFiles: 2, runBytes: 10 },
    { run: 'nope', runFiles: 2, runBytes: 10 },
    { run: RUN_A, runBytes: 10 },
    { run: RUN_A, runFiles: 0, runBytes: 10 },
    { run: RUN_A, runFiles: 2.5, runBytes: 10 },
    { run: RUN_A, runFiles: '2', runBytes: 10 },
    { run: RUN_A, runFiles: 2 },
    { run: RUN_A, runFiles: 2, runBytes: -1 },
    { run: RUN_A, runFiles: 2, runBytes: Number.MAX_SAFE_INTEGER + 2 },
    { run: RUN_A, runFiles: 1_000_001, runBytes: 10 },
  ];
  for (const value of bad) {
    eq(readRunFields(value), null, `run fields that make no sense are ignored: ${JSON.stringify(value)}`);
  }
}

function testSendingRun() {
  const tally = new RunTally({ classify });
  tally.reset(RUN_A);
  const a = file(100);
  const b = file(200);
  const c = file(700);
  eq(tally.join(a), true, 'a file joins');
  eq(tally.join(a), false, 'and joins once');
  tally.join(b);
  tally.join(c);

  let s = tally.snapshot();
  eq(s.runId, RUN_A, 'the run keeps its id');
  eq(s.files, 3, 'three files');
  eq(s.joined, 3, 'three joined');
  eq(s.grossBytes, 1000, 'gross bytes');
  eq(s.open, 3, 'all open');
  eq(s.percent, 0, 'nothing moved');

  a.bytes = 50;
  a.state = 'sending';
  eq(tally.touch(a), true, 'progress changes the totals');
  eq(tally.touch(a), false, 'the same numbers again do not');
  eq(tally.snapshot().movedBytes, 50, 'fifty bytes moved');
  eq(tally.snapshot().percent, 5, 'five percent');

  a.bytes = 5000;
  tally.touch(a);
  eq(tally.snapshot().movedBytes, 100, 'a file cannot move more than its size');

  a.state = 'done';
  tally.touch(a);
  s = tally.snapshot();
  eq(s.ok, 1, 'one delivered');
  eq(s.okBytes, 100, 'its bytes');
  eq(s.open, 2, 'two open');

  b.bytes = 150;
  b.state = 'failed';
  tally.touch(b);
  s = tally.snapshot();
  eq(s.failed, 1, 'one failed');
  eq(s.totalBytes, 800, 'a failed file leaves the sum');
  eq(s.movedBytes, 100, 'and what it had moved leaves too');
  eq(s.percent, 12, 'percent of what can still arrive');
  eq(s.grossBytes, 1000, 'gross bytes still count it');
  eq(s.files, 3, 'and so does the file count');

  let view = describeRun(s, { direction: 'out', settled: false, formatBytes: fmt });
  eq(view.visible, true, 'three files are worth a line');
  eq(view.label, 'Sending', 'label while sending');
  eq(view.text, '1 of 3 files · 12% · 100B of 800B · 1 not delivered', 'text while sending');
  eq(JSON.stringify(view.parts), JSON.stringify(['1 of 3 files', '12%', '100B of 800B', '1 not delivered']), 'its pieces');
  eq(view.tone, 'live', 'tone while sending');

  c.bytes = 350;
  c.state = 'paused';
  tally.touch(c);
  s = tally.snapshot();
  eq(s.paused, 1, 'one paused');
  eq(s.open, 1, 'a paused file is still open');
  eq(s.percent, 56, 'a paused file keeps what it moved');
  view = describeRun(s, { direction: 'out', settled: false, formatBytes: fmt });
  eq(view.label, 'Paused', 'every open file paused reads as paused');
  eq(view.tone, 'paused', 'tone while paused');

  c.bytes = 300;
  c.state = 'sending';
  tally.touch(c);
  eq(tally.snapshot().movedBytes, 400, 'a resumed file may start a little earlier');
  eq(tally.snapshot().paused, 0, 'and is no longer paused');

  c.state = 'done';
  tally.touch(c);
  s = tally.snapshot();
  eq(s.open, 0, 'nothing open');
  eq(s.percent, 100, 'everything that could arrive did');
  view = describeRun(s, { direction: 'out', settled: true, formatBytes: fmt });
  eq(view.label, 'Sent', 'label when settled');
  eq(view.text, '2 of 3 files · 800B · 1 not delivered', 'text when settled with a failure');
  eq(view.tone, 'attention', 'a missing file needs attention');
  eq(view.percent, 100, 'bar when settled');
}

function testMembership() {
  const tally = new RunTally({ classify });
  tally.reset(RUN_A);
  const a = file(100);
  const b = file(300);
  const stranger = file(999);
  tally.join(a);
  tally.join(b);

  eq(tally.touch(stranger), false, 'a file that never joined changes nothing');
  eq(tally.remove(stranger), false, 'and cannot be removed');
  eq(tally.has(a), true, 'a member is a member');
  eq(tally.has(null), false, 'nothing is not');
  eq(tally.join(null), false, 'nothing cannot join');

  b.bytes = 120;
  tally.touch(b);
  eq(tally.remove(b), true, 'a member can be removed');
  let s = tally.snapshot();
  eq(s.files, 1, 'one file left');
  eq(s.grossBytes, 100, 'its bytes left with it');
  eq(s.movedBytes, 0, 'and what it had moved');
  eq(tally.touch(b), false, 'a removed file no longer counts');

  tally.reset(RUN_B);
  s = tally.snapshot();
  eq(s.runId, RUN_B, 'a new run has its own id');
  eq(s.files, 0, 'and starts empty');
  a.bytes = 100;
  a.state = 'done';
  eq(tally.touch(a), false, 'a file of the previous run no longer counts');
  eq(tally.snapshot().ok, 0, 'so nothing is delivered in the new run');
  eq(tally.join(a), true, 'it can join the new run');
  eq(tally.snapshot().ok, 1, 'and counts there as what it is');

  tally.reset('not-an-id');
  eq(tally.runId, '', 'an id that is not one is no id');

  // A file that was cut off and sent again is one file. The second attempt replaces
  // the first, whatever became of the first.
  const keyed = new RunTally({ classify });
  keyed.reset(RUN_A);
  const first = file(500, 'failed');
  const again = file(500, 'receiving');
  const another = file(300, 'receiving');
  keyed.join(first, 'file-1');
  keyed.join(another, 'file-2');
  eq(keyed.snapshot().failed, 1, 'the first attempt failed');
  eq(keyed.join(again, 'file-1'), true, 'the second attempt joins');
  s = keyed.snapshot();
  eq(s.files, 2, 'and the run still has two files');
  eq(s.failed, 0, 'none of them failed');
  eq(s.grossBytes, 800, 'and its bytes are counted once');
  eq(keyed.has(first), false, 'the first attempt no longer counts');
  eq(keyed.join(again, 'file-1'), false, 'the same attempt joins once');
  again.bytes = 500;
  again.state = 'done';
  keyed.touch(again);
  another.bytes = 300;
  another.state = 'done';
  keyed.touch(another);
  s = keyed.snapshot();
  eq(s.ok, 2, 'both files arrived');
  eq(s.percent, 100, 'all of it');

  // Without a key every transfer is a file of its own.
  const unkeyed = new RunTally({ classify });
  unkeyed.join(file(10));
  unkeyed.join(file(10));
  eq(unkeyed.snapshot().files, 2, 'transfers without a key are counted each');

  // A new run forgets the keys of the old one.
  keyed.reset(RUN_B);
  const fresh = file(500, 'receiving');
  keyed.join(fresh, 'file-1');
  eq(keyed.snapshot().files, 1, 'a key from the previous run means nothing in the next');
}

function testReceivingRun() {
  const tally = new RunTally({ classify });
  tally.reset(RUN_A);
  eq(tally.expect({ files: 12, bytes: 1200 }), true, 'stated totals are taken');
  eq(tally.expect({ files: 3, bytes: 300 }), false, 'smaller ones are not');
  eq(tally.expect({ files: 'x', bytes: null }), false, 'nor nonsense');

  // The size of an incoming file is known once its metadata is read.
  const a = { totalBytes: 0, bytes: 0, state: 'receiving' };
  tally.join(a);
  a.totalBytes = 100;
  tally.touch(a);
  const b = file(100, 'receiving');
  tally.join(b);

  let s = tally.snapshot();
  eq(s.files, 12, 'the stated count, while fewer have arrived');
  eq(s.joined, 2, 'two arrived');
  eq(s.totalBytes, 1200, 'the stated bytes');

  a.bytes = 100;
  a.state = 'done';
  tally.touch(a);
  s = tally.snapshot();
  eq(s.percent, 8, 'one file of twelve');
  let view = describeRun(s, { direction: 'in', settled: false, formatBytes: fmt });
  eq(view.label, 'Receiving', 'label while receiving');
  eq(view.text, '1 of 12 files · 8% · 100B of 1200B', 'text while receiving');

  view = describeRun(s, { direction: 'in', settled: false, linkDown: true, formatBytes: fmt });
  eq(view.label, 'Paused', 'a connection being restored reads as paused');

  b.state = 'failed';
  tally.touch(b);
  s = tally.snapshot();
  eq(s.totalBytes, 1100, 'a file that failed here leaves the stated sum');
  view = describeRun(s, { direction: 'in', settled: true, formatBytes: fmt });
  eq(view.label, 'Received', 'label when settled');
  eq(view.text, '1 of 12 files · 100B · 11 not received', 'files that never came are named');
  eq(view.tone, 'attention', 'and need attention');
  eq(view.percent, 9, 'the bar stays where it got to');

  // More arrive than were stated: what arrived counts.
  const small = new RunTally({ classify });
  small.reset(RUN_B);
  small.expect({ files: 2, bytes: 10 });
  for (let i = 0; i < 3; i += 1) {
    const f = file(10, 'done');
    f.bytes = 10;
    small.join(f);
  }
  s = small.snapshot();
  eq(s.files, 3, 'three arrived although two were stated');
  eq(s.totalBytes, 30, 'their bytes count');
  eq(s.percent, 100, 'and all of it is here');
  view = describeRun(s, { direction: 'in', settled: true, formatBytes: fmt });
  eq(view.text, '3 of 3 files · 30B', 'text when everything arrived');
  eq(view.tone, 'done', 'tone when everything arrived');
}

function testDescribeEdges() {
  // One file has the line too: it sits at the top of the page, away from the rows.
  const tally = new RunTally({ classify });
  tally.reset(RUN_A);
  const only = file(100, 'sending');
  tally.join(only);
  only.bytes = 40;
  tally.touch(only);
  let one = describeRun(tally.snapshot(), { formatBytes: fmt });
  eq(one.visible, true, 'one file has the line');
  eq(`${one.label} ${one.text}`, 'Sending 1 file · 40% · 40B of 100B', 'one file on its way');
  one = describeRun(tally.snapshot(), { direction: 'in', linkDown: true, formatBytes: fmt });
  eq(`${one.label} ${one.text}`, 'Paused 1 file · 40% · 40B of 100B', 'one file while the link is down');
  only.state = 'done';
  tally.touch(only);
  one = describeRun(tally.snapshot(), { settled: true, formatBytes: fmt });
  eq(`${one.label} ${one.text}`, 'Sent 1 file · 100B', 'one file delivered');
  eq(one.tone, 'done', 'tone of one delivered file');
  only.state = 'failed';
  tally.touch(only);
  one = describeRun(tally.snapshot(), { settled: true, formatBytes: fmt });
  eq(`${one.label} ${one.text}`, 'Not delivered 1 file', 'one file that did not arrive is not called sent');
  eq(one.tone, 'attention', 'tone of one file that did not arrive');
  one = describeRun(tally.snapshot(), { direction: 'in', settled: true, formatBytes: fmt });
  eq(`${one.label} ${one.text}`, 'Not received 1 file', 'the same on the receiving side');
  eq(describeRun(new RunTally({ classify }).snapshot(), { formatBytes: fmt }).visible, false, 'no file, no line');
  eq(describeRun(null).visible, false, 'nor does nothing');

  // Empty files: counted by file, there are no bytes to count.
  const empty = new RunTally({ classify });
  empty.reset(RUN_A);
  const x = file(0, 'sending');
  const y = file(0, 'sending');
  empty.join(x);
  empty.join(y);
  x.state = 'done';
  empty.touch(x);
  let s = empty.snapshot();
  eq(s.percent, 50, 'one empty file of two');
  eq(describeRun(s, { settled: false, formatBytes: fmt }).text, '1 of 2 files · 50%', 'no byte figures for empty files');
  y.state = 'done';
  empty.touch(y);
  s = empty.snapshot();
  eq(s.percent, 100, 'both empty files');
  eq(describeRun(s, { settled: true, formatBytes: fmt }).text, '2 of 2 files', 'text for empty files when settled');

  // The default classifier treats everything as still going.
  const plain = new RunTally();
  const z = file(10, 'done');
  plain.join(z);
  eq(plain.snapshot().ok, 0, 'without a classifier nothing counts as delivered');

  // The sending side counts what the receiver confirmed, not what was handed over.
  const confirmed = new RunTally({ classify, bytesOf: (transfer) => transfer.confirmedBytes });
  confirmed.reset(RUN_A);
  const big = { totalBytes: 1000, bytes: 1000, confirmedBytes: 0, state: 'sending' };
  const other = { totalBytes: 1000, bytes: 0, confirmedBytes: 0, state: 'queued' };
  confirmed.join(big);
  confirmed.join(other);
  eq(confirmed.snapshot().percent, 0, 'handed over is not confirmed');
  big.confirmedBytes = 400;
  confirmed.touch(big);
  eq(confirmed.snapshot().movedBytes, 400, 'confirmed bytes count');
  eq(confirmed.snapshot().percent, 20, 'as a share of both files');
  big.state = 'done';
  confirmed.touch(big);
  eq(confirmed.snapshot().movedBytes, 1000, 'a delivered file counts in full');
}

function testInboundRunState() {
  const tally = new RunTally({ classify });
  tally.reset(RUN_A);
  tally.expect({ files: 3, bytes: 300 });
  eq(inboundRunState(null), 'over', 'no run is over');
  eq(inboundRunState(tally.snapshot()), 'waiting', 'stated files that have not started are waited for');
  eq(inboundRunState(tally.snapshot(), { linkDown: true }), 'running', 'not while the connection is being restored');

  const a = file(100, 'receiving');
  tally.join(a);
  eq(inboundRunState(tally.snapshot()), 'running', 'a file is moving');
  a.state = 'paused';
  tally.touch(a);
  eq(inboundRunState(tally.snapshot()), 'running', 'a paused file keeps the run going');
  a.bytes = 100;
  a.state = 'done';
  tally.touch(a);
  eq(inboundRunState(tally.snapshot()), 'waiting', 'one of three is here and nothing moves');

  const b = file(100, 'failed');
  const c = file(100, 'done');
  tally.join(b);
  eq(inboundRunState(tally.snapshot()), 'waiting', 'two of three settled');
  tally.join(c);
  eq(inboundRunState(tally.snapshot()), 'over', 'every stated file arrived or failed');
  eq(inboundRunState(tally.snapshot(), { linkDown: true }), 'over', 'and a later drop does not reopen the run');
}

function testRateAndTimeLeft() {
  const meter = new RateMeter();
  eq(meter.rate(), 0, 'no speed before any sample');
  meter.sample(0, 0);
  meter.sample(500, 500_000);
  eq(meter.rate(), 0, 'no speed from half a second');
  meter.sample(1000, 1_000_000);
  eq(meter.rate(), 1_000_000, 'a steady megabyte a second');
  // Five seconds of 2 MB/s push the first, slower second out of the window.
  for (let t = 1250; t <= 9000; t += 250) meter.sample(t, 1_000_000 + (t - 1000) * 2000);
  eq(Math.round(meter.rate()), 2_000_000, 'follows a network that speeds up');
  meter.sample(9250, 10);
  eq(meter.rate(), 0, 'a smaller total starts over');

  eq(describeTimeLeft(0), '', 'nothing left');
  eq(describeTimeLeft(Infinity), '', 'no estimate without a speed');
  eq(describeTimeLeft(4), 'a few seconds left', 'a few seconds');
  eq(describeTimeLeft(11), '15 s left', 'seconds, rounded up to five');
  eq(describeTimeLeft(58), 'about 1 min left', 'close to a minute');
  eq(describeTimeLeft(150), 'about 3 min left', 'minutes');
  eq(describeTimeLeft(3600), 'about 1 h left', 'an hour');
  eq(describeTimeLeft(5100), 'about 1 h 25 min left', 'hours and minutes');

  // On the line: speed and time left while it moves; not while paused, nor before a speed is known.
  const tally = new RunTally({ classify });
  tally.reset(RUN_A);
  const only = file(100, 'sending');
  tally.join(only);
  only.bytes = 40;
  tally.touch(only);
  const line = (opts) => describeRun(tally.snapshot(), { formatBytes: fmt, ...opts }).text;
  eq(line({ rate: 20 }), '1 file · 40% · 40B of 100B · 20B/s · a few seconds left', 'speed and time left');
  eq(line({ rate: 20, linkDown: true }), '1 file · 40% · 40B of 100B', 'not while the link is down');
  eq(line({ rate: 0 }), '1 file · 40% · 40B of 100B', 'not before a speed is known');
}

export async function runTallyTest() {
  console.log('--- STARTING RUN TALLY TEST ---');
  testRunFields();
  testSendingRun();
  testMembership();
  testReceivingRun();
  testInboundRunState();
  testDescribeEdges();
  testRateAndTimeLeft();
  console.log('--- RUN TALLY TEST PASSED ---');
}
