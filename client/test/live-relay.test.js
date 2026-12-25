/**
 * EPHERA — Calls and screens through the relay (Stage 49)
 *
 * GOAL:
 * Two ends of client/live-relay.js joined by a line that is played here, in played time: it
 * takes only so many bytes a second, and delivers each message a while later, in order.
 *
 * - whatever is put on a line comes out whole and in order, however large;
 * - a voice stays in time beside a camera, on a wide line and on a narrow one, and pictures
 *   become as large as the line allows, also when it changes on the way;
 * - a file on the same line keeps moving and leaves the voice its room, a narrow line included;
 * - a picture given up half way leaves nothing behind, and no change of it follows;
 * - silence and a still screen cost next to nothing, and answers no more than two a second;
 * - a device that answers nothing gets no pictures and still gets the voice;
 * - a screen shown after a call comes at once, at whatever moment the call ended, and one whose
 *   answer is lost goes on;
 * - a message that is not one of these is refused.
 *
 * Also: how pictures are laid out side by side (client/group-call.js).
 */

import { RelayMedia } from '../live-relay.js';
import { bestColumns } from '../group-call.js';

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

const CALL_SOUND = 0;
const CALL_PICTURE = 1;
const SCREEN_PICTURE = 2;
const SCREEN_SOUND = 3;
const WHOLE = 0;
const CHANGE = 1;
const STEP_MS = 10;
const PACK_MS = 20;

let now = 0;
let clock = null;
let frames = 0;

const pattern = (length, seed) => Uint8Array.from({ length }, (_, i) => (i * 31 + seed * 7) & 0xff);
const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);

// What the engine uses of a browser. The camera is a busy picture: a whole one takes a byte for
// every six points, a change its share of the bits asked for. Each is packed a moment later.
let packing = [];
const stand = {
  Worker: class {
    constructor() { clock = this; }
    postMessage() {}
    terminate() { clock = null; }
  },
  MediaStream: class {},
  HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
  document: {
    createElement: (name) => (name === 'video'
      ? { readyState: 4, videoWidth: 1280, videoHeight: 720, play: () => Promise.resolve() }
      : { width: 0, height: 0, getContext: () => ({ drawImage() {} }) }),
  },
  VideoFrame: class {
    constructor(_, { timestamp }) { this.timestamp = timestamp; }
    close() {}
  },
  VideoEncoder: class {
    constructor({ output }) { Object.assign(this, { output, state: 'configured', encodeQueueSize: 0 }); }
    configure(config) { this.config = config; }
    encode({ timestamp }, { keyFrame }) {
      const { width, height, bitrate, framerate } = this.config;
      const bytes = new Uint8Array(keyFrame ? (width * height) / 6 : bitrate / 8 / framerate);
      frames += 1;
      new DataView(bytes.buffer).setUint32(0, frames);
      this.encodeQueueSize += 1;
      packing.push([now + PACK_MS, () => {
        this.encodeQueueSize -= 1;
        if (this.state !== 'closed') this.output({ byteLength: bytes.length, type: keyFrame ? 'key' : 'delta', timestamp, copyTo: (to) => to.set(bytes) });
      }]);
    }
    close() { this.state = 'closed'; }
  },
};

function played(run) {
  const before = Object.fromEntries(Object.keys(stand).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(stand)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  now = 5000;
  performance.now = () => now;
  try {
    run();
  } finally {
    delete performance.now;
    for (const [name, was] of Object.entries(before)) {
      if (was) Object.defineProperty(globalThis, name, was);
      else delete globalThis[name];
    }
  }
}

// Two ends and the line between them; `rate`: bytes a second, each way, which may change. The way
// may be uneven (`jitter`: up to so many ms more), and in `parts`, as to the relay and from there:
// each takes in a whole message before it passes it on.
function join({ rate = Infinity, delay = 30, jitter = 0, parts = 1, deaf = false } = {}) {
  const line = { rate, deaf };
  const onItsWay = [[], []];
  let chance = 1;
  const uneven = () => { chance = (chance * 48271) % 2147483647; return (jitter * chance) / 2147483647; };
  const ends = [0, 1].map(() => ({ readyState: 'open', bufferedAmount: 0, maxLiveBytes: 131000, live: false, onlive: null, free: Array(parts).fill(0), last: 0, messages: 0 }));
  ends.forEach((end, i) => {
    end.sendLive = (message) => {
      assert(message.length <= end.maxLiveBytes, 'no message is larger than the relay takes');
      let at = now;
      end.free.forEach((free, part) => { at = end.free[part] = Math.max(free, at) + (message.length * 1000) / line.rate; });
      end.last = Math.max(end.last, at + delay + uneven());
      end.messages += 1;
      if (!(line.deaf && i === 0)) onItsWay[i].push({ at: end.last, message });
    };
  });
  const [a, b] = ends.map((end) => new RelayMedia(end));
  const run = (ms, each = () => {}) => {
    for (const until = now + ms; now < until;) {
      now += STEP_MS;
      while (packing.length && packing[0][0] <= now) packing.shift()[1]();
      onItsWay.forEach((queue, i) => {
        while (queue.length && queue[0].at <= now) ends[1 - i].onlive(queue.shift().message);
      });
      each();
      if (now % 50 === 0 && clock) clock.onmessage({ data: Date.now() });
    }
  };
  return { a, b, ends, line, run };
}

function listen(media, line) {
  const got = [];
  media._lines[line]._receiver = { take: (form, t, bytes) => got.push({ form, t, bytes, at: now }), close() {} };
  return got;
}

// Whatever still goes from this end, stopped.
const stop = (media) => [...media._senders].forEach((sender) => media.sending(sender, false));

// Something that speaks: a block of 80 bytes every 20 ms.
function speak(media) {
  media.sending({ beat() {} }, true);
  return () => { if (now % 20 === 0) media.put(CALL_SOUND, now, WHOLE, pattern(80, now)); };
}

function testWhole() {
  const { a, b, run } = join();
  a.sending({ beat() {}, resize() {} }, true);
  const got = [CALL_SOUND, CALL_PICTURE, SCREEN_PICTURE, SCREEN_SOUND].map((line) => listen(b, line));
  const put = [[], [], [], []];
  for (const [i, size] of [0, 1, 599, 40_000, 80, 300_000, 12_288, 3].entries()) {
    for (const line of [CALL_PICTURE, SCREEN_PICTURE, ...(size < 1000 ? [CALL_SOUND, SCREEN_SOUND] : [])]) {
      const entry = { form: i % 3, t: 4_000_000_000 + i, bytes: pattern(size, i + line) };
      a.put(line, entry.t, entry.form, entry.bytes);
      put[line].push(entry);
    }
  }
  run(8000);
  put.forEach((entries, line) => {
    assert(got[line].length === entries.length, `line ${line}: ${got[line].length} of ${entries.length} entries came`);
    entries.forEach((entry, i) => assert(got[line][i].form === entry.form && got[line][i].t === entry.t && same(got[line][i].bytes, entry.bytes), `line ${line}: entry ${i} came as it went`));
  });
  assert(a.counts[CALL_PICTURE].out === b.counts[CALL_PICTURE].in, 'both ends count the same');
  stop(a);
}

// Every change that comes builds on the picture before it: the frames are numbered.
function inOrder(pictures) {
  let last = null;
  for (const { form, bytes } of pictures) {
    const frame = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
    assert(form === WHOLE || frame === last + 1, `a change (${frame}) that builds on a picture that never came (${last})`);
    last = frame;
  }
}

function testVoiceFirst() {
  for (const { rate, delay, jitter = 0, parts, late, settled, width, first = 2000, before = 1000 } of [
    { rate: 2_000_000, delay: 20, late: 60, settled: 60, width: 960 },
    { rate: 2_000_000, delay: 20, jitter: 25, late: 60, settled: 60, width: 960, before: 0 },
    { rate: 200_000, delay: 60, late: 150, settled: 150, width: 960 },
    { rate: 60_000, delay: 40, late: 150, settled: 150, width: 480 },
    { rate: 60_000, delay: 40, jitter: 25, late: 150, settled: 150, width: 480, before: 0 },
    { rate: 30_000, delay: 40, jitter: 25, late: 150, settled: 120, width: 480, first: 2500, before: 0 },
    { rate: 500_000, delay: 400, late: 150, settled: 120, width: 960, first: 3500 },
    { rate: 300_000, delay: 100, jitter: 250, late: 150, settled: 120, width: 480, before: 0 },
    { rate: 200_000, delay: 60, jitter: 25, parts: 2, late: 150, settled: 120, width: 640, before: 0 },
    { rate: 60_000, delay: 40, jitter: 25, parts: 2, late: 150, settled: 120, width: 480, first: 2500, before: 0 },
  ]) {
    const { a, b, run } = join({ rate, delay, jitter, parts });
    const heard = listen(b, CALL_SOUND);
    const seen = listen(b, CALL_PICTURE);
    const say = speak(a);
    run(before, say);
    const { sender } = a.line('call-picture');
    sender.replaceTrack({});
    const began = now;
    run(12_000, say);
    // A block goes with the next message, up to 100 ms after it was spoken.
    const over = ({ at, t }) => at - t - delay - jitter - 110;
    const label = `${rate / 1000} KB/s${parts ? ' twice' : ''}, ${delay}${jitter ? ` to ${delay + jitter}` : ''} ms`;
    assert(heard.length > 570, `${label}: the voice came (${heard.length} blocks)`);
    assert(Math.max(...heard.map(over)) <= late, `${label}: the voice is never later than ${late} ms (${Math.max(...heard.map(over))})`);
    assert(Math.max(...heard.filter((h) => h.t > began + 2000).map(over)) <= settled, `${label}: nor than ${settled} ms once settled`);
    assert(seen.length > 60 && seen[0].form === WHOLE && seen[0].at - began < first, `${label}: pictures came (${seen.length}), the first after ${seen[0].at - began} ms`);
    inOrder(seen);
    assert(sender._steps[sender._step][0] >= width, `${label}: pictures of ${sender._steps[sender._step][0]}, not less than ${width}`);
    a.line('call-picture').release();
    assert(clock, 'the clock runs for the voice');
    stop(a);
    assert(!clock, 'and stops with it');
  }
}

// A phone that walks out of good reception, and back into it.
function testNarrowing() {
  const { a, b, line, run } = join({ rate: 1_000_000 });
  const heard = listen(b, CALL_SOUND);
  const seen = listen(b, CALL_PICTURE);
  const say = speak(a);
  const { sender } = a.line('call-picture');
  sender.replaceTrack({});
  run(20_000, say);
  assert(sender._step === 3, 'the largest pictures on a wide line');
  line.rate = 50_000;
  const poor = now;
  run(15_000, say);
  const over = (from, to) => Math.max(...heard.filter(({ t }) => t >= from && t < to).map(({ at, t }) => at - t - 140));
  assert(over(poor, poor + 2000) < 1500, `a voice held up by what was on its way (${over(poor, poor + 2000)} ms)`);
  assert(over(poor + 2000, now) <= 150, `is back in time soon after (${over(poor + 2000, now)} ms)`);
  assert(sender._step < 2 && seen.some(({ at }) => at > now - 2000), 'and smaller pictures go on');
  inOrder(seen);
  line.rate = 1_000_000;
  run(60_000, say);
  assert(sender._step === 3, 'which are large again once there is room');
  a.line('call-picture').release();
  stop(a);
}

// A file beside a voice: it keeps to the pace it is given, in pieces no larger than it says, and
// waits while 128 KB of it wait on the line (client/transport.js).
function testFileBeside() {
  for (const { rate, late, settled, least } of [
    { rate: 5_000_000, late: 40, settled: 40, least: 600_000 },
    { rate: 300_000, late: 650, settled: 650, least: 60_000 },
    { rate: 60_000, late: 600, settled: 600, least: 25_000 },
  ]) {
    const { a, b, ends: [end], run } = join({ rate });
    const heard = listen(b, CALL_SOUND);
    const say = speak(a);
    run(1000, say);
    const began = now;
    let sent = 0;
    let piece = 0;
    let next = now;
    run(40_000, () => {
      say();
      while (now >= next && (end.free[0] - now) * rate < 128_000 * 1000) {
        end.free[0] = Math.max(end.free[0], now) + (piece * 1000) / rate;
        sent += piece;
        piece = Math.min(64 << 10, a.pace.piece);
        next = now + a.pace.delay(piece);
      }
    });
    const over = (from) => Math.max(...heard.filter(({ t }) => t >= from).map(({ at, t }) => at - t - 140));
    const label = `a file beside a voice at ${rate / 1000} KB/s`;
    assert(over(began) <= late, `${label}: the voice is never later than ${late} ms (${over(began)})`);
    assert(over(began + 5000) <= settled, `${label}: nor than ${settled} ms once settled (${over(began + 5000)})`);
    assert(sent / 40 >= least, `${label}: the file moves (${Math.round(sent / 40)} bytes a second)`);
    stop(a);
    assert(a.pace.bytesPerSecond === 0, 'and goes freely again after the call');
  }
}

function testGivenUp() {
  const { a, b, run } = join({ rate: 60_000 });
  const seen = listen(b, CALL_PICTURE);
  a.sending({ beat() {}, resize() {} }, true);
  a.put(CALL_PICTURE, 1, WHOLE, pattern(200_000, 1));
  run(500);
  assert(seen.length === 0 && b._in[CALL_PICTURE].length > 0, 'half of a picture came');
  a.drop(CALL_PICTURE);
  a.drop(CALL_PICTURE);
  a.put(CALL_PICTURE, 2, WHOLE, pattern(5000, 2));
  run(2000);
  assert(seen.length === 1 && seen[0].t === 2 && same(seen[0].bytes, pattern(5000, 2)), 'only the next one came, whole');
  stop(a);
}

function testCosts() {
  // Nothing to say, nothing to show.
  const quiet = join();
  quiet.a.sending({ beat() {}, resize() {} }, true);
  quiet.run(5000);
  assert(quiet.ends[0].messages === 0, 'silence costs no message');
  stop(quiet.a);

  // A cursor that blinks: small changes, gathered.
  const still = join();
  listen(still.b, SCREEN_PICTURE);
  still.a.sending({ beat() { still.a.put(SCREEN_PICTURE, now, CHANGE, pattern(40, 1)); }, resize() {} }, true);
  still.run(10_000);
  assert(still.ends[0].messages <= 24 && still.ends[1].messages <= 4, `a still screen costs two messages a second (${still.ends[0].messages}, ${still.ends[1].messages} back)`);
  stop(still.a);

  // A device that only watches answers on its own, now and then.
  const film = join({ rate: 1_000_000 });
  listen(film.b, SCREEN_PICTURE);
  film.a.line('screen-picture').sender.replaceTrack({});
  film.run(3000);
  const before = film.ends.map((end) => end.messages);
  film.run(10_000);
  const [out, back] = film.ends.map((end, i) => end.messages - before[i]);
  assert(out <= 105 && back <= 21, `a film costs ten messages a second and two back (${out}, ${back})`);
  film.a.line('screen-picture').release();
}

function testNoAnswer() {
  const { a, ends, run } = join({ deaf: true });
  const say = speak(a);
  a.line('call-picture').sender.replaceTrack({});
  run(6000, say);
  const pictures = a.counts[CALL_PICTURE].out - a.waiting(CALL_PICTURE);
  assert(pictures <= 40 << 10, `few pictures go unanswered (${pictures})`);
  assert(a.waiting(CALL_SOUND) < 500 && ends[0].messages > 50, 'the voice goes on');
  a.line('call-picture').release();
  assert(ends[0].live, 'live as long as somebody speaks');
  stop(a);
  assert(!ends[0].live, 'and not after');
}

// A device may owe an answer when the call ends, which was to go with the next thing it says.
function testAfterCall() {
  for (let moment = 0; moment < 600; moment += STEP_MS) {
    const { a, b, run } = join({ rate: 1_000_000 });
    const [one, other] = [speak(a), speak(b)];
    a.line('call-picture').sender.replaceTrack({});
    run(2000 + moment, () => { one(); other(); });
    a.line('call-picture').release();
    stop(a);
    stop(b);
    run(300);
    const seen = listen(b, SCREEN_PICTURE);
    a.line('screen-picture').sender.replaceTrack({});
    run(1000);
    a.line('screen-picture').release();
    assert(seen.length, `a call that ended after ${2000 + moment} ms leaves the next screen blank`);
  }
}

function testAnswerLost() {
  const { a, b, line, run } = join({ rate: 1_000_000 });
  const seen = listen(b, SCREEN_PICTURE);
  a.line('screen-picture').sender.replaceTrack({});
  run(3000);
  line.deaf = true;
  run(1500);
  line.deaf = false;
  const [again, before] = [now, seen.length];
  run(3500);
  a.line('screen-picture').release();
  assert(before && seen.some(({ at }) => at > again + 2500), 'pictures go on once the other device answers again');
}

function testRefused() {
  const piece = (line, length, there = length) => {
    const message = new Uint8Array(8 + there);
    new DataView(message.buffer).setUint32(4, ((line << 24) | length) >>> 0);
    return message;
  };
  const refuses = (message, label) => {
    const { b } = join();
    let threw = false;
    try { b._take(message); } catch { threw = true; }
    assert(threw, label);
  };
  refuses(piece(CALL_SOUND, 100, 20), 'a piece longer than its message');
  refuses(piece(9, 4), 'a line there is not');
  refuses(new Uint8Array(6), 'a message cut short');
  const huge = piece(CALL_PICTURE, 9);
  new DataView(huge.buffer).setUint32(8 + 5, 0x7fffffff);
  refuses(huge, 'an entry larger than any picture');
}

function testColumns() {
  const camera = [640, 480];
  const phone = [480, 640];
  assert(bestColumns([camera], 960, 720) === 1, 'one fills the space');
  assert(bestColumns([camera, camera, camera, camera], 960, 720) === 2, 'four go two by two');
  assert(bestColumns([phone, phone], 960, 720) === 2, 'upright ones side by side');
  assert(bestColumns([camera, camera], 480, 1200) === 1, 'in a tall space one above the other');
  assert(bestColumns(Array.from({ length: 7 }, () => camera), 960, 720) === 3, 'seven in three columns');
}

export async function runLiveRelayTest() {
  console.log('\n=== EPHERA LIVE RELAY TEST (Stage 49) ===\n');
  played(() => {
    testWhole();
    testVoiceFirst();
    testNarrowing();
    testFileBeside();
    testGivenUp();
    testCosts();
    testNoAnswer();
    testAfterCall();
    testAnswerLost();
    testRefused();
  });
  testColumns();
  console.log('PASS: entries whole and in order, voice before pictures, a line that narrows, a file beside a voice, pictures given up, costs, no answer, a screen after a call, refusals, columns\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runLiveRelayTest().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
