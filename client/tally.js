// Ephera run tally: how far a whole batch of files has got, in one direction.
//
// A "run" is everything sent with one press of Send, plus whatever is added while that is
// still going. The sender counts its own run and states the totals in each file's metadata
// (`run`, `runFiles`, `runBytes`). Metadata travels only over the peer-to-peer link, and
// with a passphrase it is encrypted together with the file's name and size. The receiver
// uses the stated totals for display and for nothing else.
//
// Counters only: no file content, no names, nothing that outlives the session.

const RUN_ID_RE = /^[0-9a-f]{32}$/;
const MAX_RUN_FILES = 1_000_000;
// File ids remembered per run so that a second attempt at a file replaces the first.
const MAX_RUN_KEYS = 4096;

function isRunId(value) {
  return typeof value === 'string' && RUN_ID_RE.test(value);
}

/**
 * What a file's metadata says about the run it belongs to, or null. The values are a
 * hint for display: one that makes no sense is ignored, it is never an error.
 */
function readRunFields(obj) {
  if (!obj || typeof obj !== 'object' || !isRunId(obj.run)) return null;
  const files = obj.runFiles;
  const bytes = obj.runBytes;
  if (!Number.isSafeInteger(files) || files < 1 || files > MAX_RUN_FILES) return null;
  if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
  return { id: obj.run, files, bytes };
}

function emptyRun(id) {
  return {
    id: isRunId(id) ? id : '',
    // Everything that joined, whatever became of it.
    files: 0,
    bytes: 0,
    ok: 0,
    okBytes: 0,
    failed: 0,
    failedBytes: 0,
    paused: 0,
    // Of the files that have not failed.
    movedBytes: 0,
    // Stated by the sender; only the receiving side has these.
    expectedFiles: 0,
    expectedBytes: 0,
  };
}

/**
 * Members are the app's ledger transfers: objects with `totalBytes`, `bytes` and `state`.
 * The tally keeps what each one last contributed, so an update costs the same however
 * many files the run has.
 *
 * `classify(state)` returns 'ok', 'failed', 'paused' or 'open'.
 * `bytesOf(transfer)` returns how much of it has moved; by default its `bytes`. The
 * sending side counts what the receiver has confirmed instead of what it has handed to
 * the connection, which can be a whole file ahead.
 */
class RunTally {
  constructor({ classify, bytesOf } = {}) {
    this._classify = typeof classify === 'function' ? classify : () => 'open';
    this._bytesOf = typeof bytesOf === 'function' ? bytesOf : (transfer) => transfer.bytes;
    this._members = new WeakMap();
    this._keys = new Map();
    this._run = emptyRun('');
  }

  /** Start a new run. Members of the previous one no longer count. */
  reset(runId = '') {
    this._run = emptyRun(runId);
    this._keys.clear();
  }

  get runId() {
    return this._run.id;
  }

  has(transfer) {
    if (!transfer || typeof transfer !== 'object') return false;
    const member = this._members.get(transfer);
    return !!member && member.run === this._run;
  }

  /**
   * Add a transfer to the current run. Returns false if it already belongs to it.
   *
   * `key` names the file the transfer carries. A later transfer with the same key is
   * another attempt at that file and takes the place of the earlier one: a file that was
   * cut off and sent again is one file, not two.
   */
  join(transfer, key = '') {
    if (!transfer || typeof transfer !== 'object' || this.has(transfer)) return false;
    if (typeof key === 'string' && key) {
      const earlier = this._keys.get(key);
      if (earlier && earlier !== transfer) this.remove(earlier);
      this._keys.delete(key);
      if (this._keys.size >= MAX_RUN_KEYS) this._keys.delete(this._keys.keys().next().value);
      this._keys.set(key, transfer);
    }
    const member = { run: this._run, total: 0, moved: 0, cls: 'open' };
    this._members.set(transfer, member);
    this._run.files += 1;
    this._apply(transfer, member, true);
    return true;
  }

  /** The transfer's bytes or state changed. Returns true if the totals did. */
  touch(transfer) {
    if (!this.has(transfer)) return false;
    return this._apply(transfer, this._members.get(transfer), false);
  }

  /** The transfer never happened as far as the run is concerned. */
  remove(transfer) {
    if (!this.has(transfer)) return false;
    const member = this._members.get(transfer);
    this._retract(member);
    this._run.files -= 1;
    this._members.delete(transfer);
    return true;
  }

  /** Totals the sender stated. They only ever grow within a run. */
  expect({ files = 0, bytes = 0 } = {}) {
    const run = this._run;
    let changed = false;
    if (Number.isSafeInteger(files) && files > run.expectedFiles) {
      run.expectedFiles = files;
      changed = true;
    }
    if (Number.isSafeInteger(bytes) && bytes > run.expectedBytes) {
      run.expectedBytes = bytes;
      changed = true;
    }
    return changed;
  }

  snapshot() {
    const run = this._run;
    const files = Math.max(run.files, run.expectedFiles);
    const open = run.files - run.ok - run.failed;
    // Files that failed are out of the sum on both sides of the division.
    const totalBytes = Math.max(0, Math.max(run.bytes, run.expectedBytes) - run.failedBytes);
    const movedBytes = Math.min(run.movedBytes, totalBytes);
    const wanted = files - run.failed;
    let percent = 0;
    if (totalBytes > 0) percent = Math.floor((movedBytes / totalBytes) * 100);
    else if (wanted > 0) percent = Math.floor((run.ok / wanted) * 100);

    return {
      runId: run.id,
      // The larger of what joined and what the sender stated.
      files,
      joined: run.files,
      grossBytes: run.bytes,
      ok: run.ok,
      okBytes: run.okBytes,
      failed: run.failed,
      paused: run.paused,
      // Joined and neither delivered nor failed.
      open,
      movedBytes,
      totalBytes,
      percent: Math.max(0, Math.min(100, percent)),
    };
  }

  _apply(transfer, member, force) {
    const total = Math.max(0, Math.floor(Number(transfer.totalBytes) || 0));
    const cls = this._classify(String(transfer.state || ''));
    const raw = Math.max(0, Math.floor(Number(this._bytesOf(transfer)) || 0));
    const moved = cls === 'ok' ? total : Math.min(raw, total);
    if (!force && total === member.total && moved === member.moved && cls === member.cls) return false;

    if (!force) this._retract(member);
    member.total = total;
    member.moved = moved;
    member.cls = cls;

    const run = this._run;
    run.bytes += total;
    if (cls === 'failed') {
      run.failed += 1;
      run.failedBytes += total;
    } else {
      run.movedBytes += moved;
      if (cls === 'ok') {
        run.ok += 1;
        run.okBytes += total;
      } else if (cls === 'paused') {
        run.paused += 1;
      }
    }
    return true;
  }

  _retract(member) {
    const run = this._run;
    run.bytes -= member.total;
    if (member.cls === 'failed') {
      run.failed -= 1;
      run.failedBytes -= member.total;
    } else {
      run.movedBytes -= member.moved;
      if (member.cls === 'ok') {
        run.ok -= 1;
        run.okBytes -= member.total;
      } else if (member.cls === 'paused') {
        run.paused -= 1;
      }
    }
  }
}

/**
 * Receiving side: where a run stands. The receiver cannot see what the sender still has
 * queued, so it goes by the stated file count.
 *
 * 'over':    every file that was stated has arrived or failed here.
 * 'running': something is moving or paused, or the connection is being restored and
 *            the rest comes once it is back.
 * 'waiting': nothing is running although more files were stated. The caller gives the
 *            next one a moment to start before it calls the run over.
 */
function inboundRunState(snapshot, { linkDown = false } = {}) {
  if (!snapshot) return 'over';
  if (snapshot.open === 0 && snapshot.ok + snapshot.failed >= snapshot.files) return 'over';
  if (snapshot.open > 0 || linkDown) return 'running';
  return 'waiting';
}

// Speed over the last few seconds: long enough to ride out the bursts of a flow window being
// refilled, short enough to follow a network that slows down.
const RATE_WINDOW_MS = 5000;
// The first moments of a transfer say little about the rest.
const RATE_MIN_SPAN_MS = 750;

class RateMeter {
  constructor() {
    this.samples = [];
  }

  // `bytes` is a running total; a smaller one means it started over.
  sample(now, bytes) {
    const samples = this.samples;
    const last = samples[samples.length - 1];
    if (last && bytes < last.bytes) samples.length = 0;
    samples.push({ at: now, bytes });
    while (samples.length > 2 && now - samples[1].at >= RATE_WINDOW_MS) samples.shift();
  }

  // Bytes per second, or 0 while there is too little to go on.
  rate() {
    const samples = this.samples;
    if (samples.length < 2) return 0;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const span = last.at - first.at;
    return span >= RATE_MIN_SPAN_MS ? ((last.bytes - first.bytes) * 1000) / span : 0;
  }

  reset() {
    this.samples.length = 0;
  }
}

// What a person plans by, not a count that jumps every second.
function describeTimeLeft(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 10) return 'a few seconds left';
  const fives = Math.ceil(seconds / 5) * 5;
  if (fives < 60) return `${fives} s left`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} min left`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `about ${hours} h ${rest} min left` : `about ${hours} h left`;
}

/**
 * The one line shown for a run, from its first file on. It sits at the top of the page,
 * away from the rows, so a single file has it too.
 *
 * `settled`: nothing is moving and nothing more is expected.
 * `linkDown`: the connection is being restored.
 * `rate`: bytes per second lately (a RateMeter's); with it a moving run also gives its speed
 * and the time left.
 *
 * `parts` are the pieces of `text`; a narrow screen breaks the line between them, not
 * inside one.
 */
function describeRun(snapshot, {
  direction = 'out',
  settled = false,
  linkDown = false,
  // What to call a run that is held on purpose ("Paused", "Paused by …"); '' when it is not.
  hold = '',
  rate = 0,
  formatBytes = (n) => `${n} B`,
} = {}) {
  const out = direction !== 'in';
  if (!snapshot || snapshot.files < 1) {
    return { visible: false, label: '', parts: [], text: '', percent: 0, tone: 'live' };
  }

  const one = snapshot.files === 1;
  const missing = Math.max(0, snapshot.files - snapshot.ok);
  const missingText = out ? 'not delivered' : 'not received';
  const parts = [one ? '1 file' : `${snapshot.ok} of ${snapshot.files} files`];

  // One file that did not arrive: "Sent 1 file" would say the opposite.
  if (settled && one && missing > 0) {
    return {
      visible: true,
      label: out ? 'Not delivered' : 'Not received',
      parts,
      text: parts.join(' · '),
      percent: snapshot.percent,
      tone: 'attention',
    };
  }

  if (settled) {
    if (snapshot.okBytes > 0) parts.push(formatBytes(snapshot.okBytes));
    if (missing > 0) parts.push(`${missing} ${missingText}`);
    return {
      visible: true,
      label: out ? 'Sent' : 'Received',
      parts,
      text: parts.join(' · '),
      percent: missing > 0 ? snapshot.percent : 100,
      tone: missing > 0 ? 'attention' : 'done',
    };
  }

  const paused = !!hold || linkDown || (snapshot.open > 0 && snapshot.paused === snapshot.open);
  parts.push(`${snapshot.percent}%`);
  if (snapshot.totalBytes > 0) {
    parts.push(`${formatBytes(snapshot.movedBytes)} of ${formatBytes(snapshot.totalBytes)}`);
  }
  const remaining = snapshot.totalBytes - snapshot.movedBytes;
  if (!paused && rate > 0 && remaining > 0) {
    parts.push(`${formatBytes(rate)}/s`);
    const left = describeTimeLeft(remaining / rate);
    if (left) parts.push(left);
  }
  if (snapshot.failed > 0 && !one) parts.push(`${snapshot.failed} ${missingText}`);
  return {
    visible: true,
    label: hold || (paused ? 'Paused' : (out ? 'Sending' : 'Receiving')),
    parts,
    text: parts.join(' · '),
    percent: snapshot.percent,
    tone: paused ? 'paused' : 'live',
  };
}

export {
  MAX_RUN_FILES,
  isRunId,
  readRunFields,
  RunTally,
  inboundRunState,
  describeRun,
  RateMeter,
  describeTimeLeft,
};
