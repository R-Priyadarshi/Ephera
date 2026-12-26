// Stage 49: a call or a screen through Ephera's own relay (client/relay.js), for two devices
// that cannot reach each other directly, or one that hides its address.
//
// A direct connection carries sound and pictures by itself. The relay carries sealed messages
// and nothing else, so here the page does that work: it takes the sound 20 ms at a time and
// the picture a frame at a time, packs both with the browser's own encoders (Opus and VP8),
// and sends what has gathered ten times a second. It is sealed like everything else that goes
// through the relay, which learns how much passes, and when, and never what.
//
// The relay's allowance is counted in messages, so none is spent on nothing: while nobody
// speaks no sound goes, and a screen on which nothing moves sends two messages a second.
//
// A browser without those encoders, or whose encoder fails, sends plain forms every browser
// can read: sound at 24 kHz in eight bits a sample, pictures as JPEG. A device that cannot
// read the packed form says so, and is sent the plain one.
//
// The relay passes everything on in order and loses nothing, so a slow network shows as delay.
// Sound never waits for a picture in this page: each message takes all the sound there is, and
// pictures go in pieces. Nor for long on the way: the device that receives tells how much the way
// takes and how late things come, and a piece is no larger than the way takes in a tenth of a
// second. Where pictures then wait too long for their turn smaller ones are sent, and larger ones
// once there has been room for a while.
//
// A line has what the page uses of an RTCRtpTransceiver, as RelayChannel has of an
// RTCDataChannel, so calls and screens are the same code whichever way they go (app.js).

import { Pace } from './pace.js';

const LINES = ['call-sound', 'call-picture', 'screen-picture', 'screen-sound'];
// One more, for what the two devices say to each other about these.
const WORDS = LINES.length;

// A message: when it went (ms on the sender's clock, 32 bits), then a piece of each line that has
// something waiting: the line, the piece's length (24 bits), the piece. The pieces of a line, put
// together, are its entries: a form, when it was taken, its length (32 bits each), its bytes. A
// line that was stopped says ANEW with its next piece: what came of an entry before it is void.
// An empty piece of ASK asks when this message came.
const ANEW = 0x80;
const ASK = WORDS + 1;
const PACKED = 0; // sound: Opus; a picture: a whole VP8 frame
const CHANGE = 1; // a picture: a VP8 frame that builds on the ones before it
const PLAIN = 2; // sound: eight bits a sample at 24 kHz; a picture: JPEG
// Words, from the device that receives to the one that sends.
const SEND_PLAIN = 3; // of this line
const SEND_WHOLE = 4; // of this line
const CAME = 5; // when a message went, how late it came (ms), and how many bytes a second the way
// takes, or 0 where that is not known yet (32 bits each)
const TIME_BYTES = 4;
const PIECE_BYTES = 4;
const ENTRY_BYTES = 9;
// Larger than any picture sent here; more than this is not taken in.
const MAX_ENTRY_BYTES = 4 << 20;

// The clock: a camera's pace. What has gathered goes every second beat.
const BEAT_MS = 50;
const CLOCK_AGAIN_MS = 500;
const GATHER_MS = 90;
// Changes this small, a cursor that blinks, wait longer, so a still screen costs little.
const SMALL_BYTES = 600;
const SMALL_WAIT_MS = 450;

const RATE = 48000;
const BLOCK_FRAMES = 960;
const BLOCK_MS = 20;
// Quieter than this for QUIET_AFTER_MS is silence, and does not go.
const QUIET = 0.004;
const QUIET_AFTER_MS = 500;
// What is sent of the moment before a voice is heard again.
const RUN_UP = 3;

// How far ahead of its turn sound is kept, for a network that is not even: at first, at
// least and at most. More than JUMP_MS ahead is made up at once, less a block at a time.
const LEAD_MS = 80;
const MIN_LEAD_MS = 50;
const MAX_LEAD_MS = 500;
const JUMP_MS = 300;
const EVERY_BLOCK = 8;

// The same word to the other device goes at most this often.
const TELL_EVERY_MS = 600;

// Later by LATE_MS than at its best is enough for a voice: no more of the pictures goes than the way
// takes in that time. How many bytes it takes in a millisecond the other device tells, of which a
// MARGIN stays unused; until then, and at least, it is taken for LEAST_RATE. Fewer bytes than
// TELLING_BYTES tell nothing about that, and of the messages with more each counts for less than
// the next by FADE.
const LATE_MS = 100;
const TOO_LATE_MS = 200;
const MARGIN = 0.1;
const LEAST_RATE = 30;
const TELLING_BYTES = 2 << 10;
const FADE = 0.7;
// While pictures go, the other device is asked how they come. Its answer goes with what it sends;
// while it sends nothing each is a message of its own, and goes no more often than this. One that
// takes this much longer than they usually do (at first: than USUALLY_MS) waits in a queue itself,
// and no more pictures go until it comes. One that never comes is asked for again.
const ASK_EVERY_MS = 500;
const USUALLY_MS = 1000;
const OVERDUE_MS = 300;
const ASK_AGAIN_MS = 3000;
// Where each message all this time has left some of a picture behind, pictures are too large for the
// way; where the way takes their bits, and only a whole one takes its time, LONGER times as long.
// After CALM_MS without that larger ones are tried, and each time they prove too large it takes
// longer until the next.
const LONG_WAIT_MS = 700;
const LONGER = 3;
const CALM_MS = 6000;
// Files on the same connection keep moving meanwhile, at this many bytes a second at first, at least
// and at most: twice as many whenever larger pictures are tried, half as many where things come late.
const FILES_FIRST = 64 << 10;
const FILES_LEAST = 32 << 10;
const FILES_MOST = 2 << 20;

// How large pictures are, step by step: their longer side, how many beats apart, and bits a
// second. A camera begins at the second step, a screen, whose text has to be read, at the third.
const CAMERA_STEPS = [[480, 2, 150e3], [640, 1, 400e3], [960, 1, 800e3], [1280, 1, 1300e3]];
const SCREEN_STEPS = [[1024, 4, 250e3], [1280, 2, 700e3], [1600, 2, 1300e3], [1920, 2, 2200e3]];
// JPEG has no frames that build on others: fewer of them, none larger than this, and twice the
// bits.
const PLAIN_SIDE = [640, 1280];
const PLAIN_BEATS = [4, 10];
const PLAIN_QUALITY = 0.6;
const PLAIN_TIMES = 2;
// The next picture is taken once no more than this much of those before it waits, or this many
// milliseconds of the picture's bits.
const FEW_BYTES = 4 << 10;
const FEW_MS = 200;
// Packed pictures that wait for their moment, at most.
const MAX_HELD = 40;

const now32 = () => Math.floor(performance.now()) >>> 0;
const isPicture = (line) => line < WORDS && LINES[line].endsWith('picture');
// Sound and words are taken into a message before pictures.
const ORDER = [...LINES.keys(), WORDS].sort((a, b) => isPicture(a) - isPicture(b));

/** Whether this browser can take part in a call or watch a screen through the relay. */
export const canCarryLive = typeof AudioContext === 'function' && typeof AudioWorkletNode === 'function'
  && typeof Worker === 'function' && typeof createImageBitmap === 'function';

/* ---------- The beat ---------- */

const onBeat = new Set();
let clock = null;
let restUntil = 0;

/**
 * Calls `fn` twenty times a second until `unbeat(fn)`, also while the page is in the background.
 * It is told whether there is time for pictures: they take no more than half of the page's time,
 * and none while the page is behind, so that on a slow device the sound still goes and comes.
 */
export function beat(fn) {
  onBeat.add(fn);
  if (!clock) startClock();
}

function startClock() {
  const own = new Worker(new URL('./live-clock.js', import.meta.url));
  own.onmessage = ({ data }) => {
    const began = performance.now();
    const spare = began >= restUntil && Date.now() - data <= 2 * BEAT_MS;
    for (const f of [...onBeat]) f(spare);
    if (spare) restUntil = 2 * performance.now() - began;
  };
  // Its script was lost on the way: once more, for as long as a beat is wanted.
  own.onerror = () => {
    own.terminate();
    setTimeout(() => { if (clock === own) startClock(); }, CLOCK_AGAIN_MS);
  };
  own.postMessage(BEAT_MS);
  clock = own;
}

export function unbeat(fn) {
  if (!onBeat.delete(fn) || onBeat.size) return;
  clock.terminate();
  clock = null;
}

/* ---------- The page's sound ---------- */

// One audio context for everything heard and said here, at 48 kHz. Firefox joins no two
// streams of different rates, so there it is at the rate of the device, which a microphone's
// stream has too, and blocks are brought to 48 kHz (live-ear.js) and back (fitted).
function openContext() {
  const own = new AudioContext({ latencyHint: 'interactive' });
  if (own.sampleRate === RATE) return own;
  const even = new AudioContext({ latencyHint: 'interactive', sampleRate: RATE });
  try {
    even.createMediaStreamSource(own.createMediaStreamDestination().stream);
    own.close();
    return even;
  } catch {
    even.close();
    return own;
  }
}

let sound = null;

/**
 * Keeps the page's sound on until `release()`. Browsers start sound only from a press, so the
 * page asks for it as the person calls, answers or watches.
 */
export function holdSound() {
  if (!sound) {
    const ctx = openContext();
    sound = { ctx, holds: 0, ear: null };
    // A phone stops it for a call of its own; it goes on afterwards.
    ctx.onstatechange = () => { if (ctx.state === 'suspended' || ctx.state === 'interrupted') ctx.resume().catch(() => {}); };
  }
  const held = sound;
  held.holds += 1;
  held.ctx.resume().catch(() => {});
  let open = true;
  return {
    ctx: held.ctx,
    ear: () => (held.ear ||= held.ctx.audioWorklet.addModule(new URL('./live-ear.js', import.meta.url)).catch((err) => {
      held.ear = null;
      throw err;
    })),
    release() {
      if (!open) return;
      open = false;
      held.holds -= 1;
      if (held.holds) return;
      if (sound === held) sound = null;
      held.ctx.onstatechange = null;
      held.ctx.close().catch(() => {});
    },
  };
}

// Half the rate, and eight bits a sample, finer where it is quiet (mu-law). Two channels
// become one.
function toPlain(block) {
  const out = new Uint8Array(BLOCK_FRAMES / 2);
  const share = BLOCK_FRAMES / block.length / 2;
  for (let i = 0; i < out.length; i += 1) {
    let x = 0;
    for (let c = 0; c < block.length; c += BLOCK_FRAMES) x += block[c + 2 * i] + block[c + 2 * i + 1];
    x *= share;
    out[i] = Math.round((Math.log1p(255 * Math.min(1, Math.abs(x))) / Math.log(256)) * 127) | (x < 0 ? 128 : 0);
  }
  return out;
}

function fromPlain(bytes, last) {
  const out = new Float32Array(BLOCK_FRAMES);
  let before = last;
  for (let i = 0; i < bytes.length && 2 * i < BLOCK_FRAMES; i += 1) {
    const size = Math.expm1(((bytes[i] & 127) / 127) * Math.log(256)) / 255;
    const x = bytes[i] & 128 ? -size : size;
    out[2 * i] = (before + x) / 2;
    out[2 * i + 1] = x;
    before = x;
  }
  return out;
}

// A block of 20 ms at 48 kHz as `frames` samples, following on from `last`.
function fitted(plane, last, frames) {
  if (frames === plane.length) return plane;
  const out = new Float32Array(frames);
  const step = plane.length / frames;
  for (let j = 0; j < frames; j += 1) {
    const p = j * step - 1;
    const i = Math.floor(p);
    const a = i < 0 ? last : plane[i];
    out[j] = a + (plane[i + 1] - a) * (p - i);
  }
  return out;
}

function peakOf(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) peak = Math.max(peak, Math.abs(samples[i]));
  return peak;
}

/* ---------- When what arrives is played ---------- */

// The other device's times, moved by one offset, so that sound runs without gaps and pictures
// keep in step with it.
class Timeline {
  constructor() {
    this._ctx = null;
    this._offset = null;
    this._lead = LEAD_MS;
    this._least = Infinity;
    this._since = 0;
    this._spare = 0;
    this._blocks = 0;
    this._last = -Infinity;
    this._heardAt = -Infinity;
    this._pictures = Infinity;
  }

  // When a block of sound taken at `t` is played, in the context's seconds, or null when it is
  // left out. A block that comes too late moves the offset, and more is kept ahead from then on.
  // When more has waited for a while than was needed, blocks are left out: quiet ones, or one
  // now and then, or, far behind, as many as it takes. After a silence nothing has to be made up:
  // the voice is heard as soon as it can be.
  sound(ctx, t, quiet) {
    const now = ctx.currentTime * 1000;
    this._heardAt = performance.now();
    if (this._ctx !== ctx) {
      this._ctx = ctx;
      this._offset = now + this._lead - t;
      this._watch(now);
    }
    if (t - this._last > 3 * BLOCK_MS) {
      this._offset = Math.min(this._offset, now + this._lead - t);
      this._spare = 0;
    }
    this._last = t;
    this._blocks += 1;
    if (this._spare >= BLOCK_MS && (quiet || this._spare > JUMP_MS || this._blocks % EVERY_BLOCK === 0)) {
      this._offset -= BLOCK_MS;
      this._spare -= BLOCK_MS;
      return null;
    }
    const ahead = t + this._offset - now;
    if (ahead < 5) {
      this._lead = Math.min(MAX_LEAD_MS, this._lead * 1.5);
      this._offset += this._lead - ahead;
      this._spare = 0;
      this._watch(now);
    } else {
      this._least = Math.min(this._least, ahead);
      if (now - this._since > 1000) {
        this._lead = Math.max(MIN_LEAD_MS, this._lead * 0.98);
        this._spare = Math.max(0, this._least - this._lead);
        this._watch(now);
      }
    }
    return (t + this._offset) / 1000;
  }

  // How long a picture taken at `t` waits, in ms: for the sound of its moment, or, with no
  // sound, until as long after the one before it as it was taken.
  picture(t) {
    const now = performance.now();
    if (now - this._heardAt < 1000) return t + this._offset - this._ctx.currentTime * 1000 + (this._ctx.outputLatency || 0) * 1000;
    this._pictures = Math.min(now - t, this._pictures + 1);
    return t + this._pictures + BEAT_MS - now;
  }

  // How little is ahead at its least, from here on.
  _watch(now) {
    this._least = Infinity;
    this._since = now;
  }
}

/* ---------- Sound ---------- */

class SoundSender {
  constructor(media, line) {
    this._media = media;
    this._line = line;
    this._channels = LINES[line] === 'screen-sound' ? 2 : 1;
    this._plain = typeof AudioEncoder !== 'function';
    this._taking = null;
    this.track = null;
  }

  async replaceTrack(track) {
    if (!track) this._media.drop(this._line);
    this._stop();
    this.track = track;
    if (!track) return;
    const hold = holdSound();
    const taking = { hold, source: null, node: null, encoder: null, t: null, loudAt: -Infinity, runUp: [] };
    this._taking = taking;
    this._media.sending(this, true);
    await hold.ear();
    if (this._taking !== taking) return;
    const { ctx } = hold;
    taking.source = ctx.createMediaStreamSource(new MediaStream([track]));
    taking.node = new AudioWorkletNode(ctx, 'ephera-ear', { channelCount: this._channels, channelCountMode: 'explicit' });
    taking.node.port.onmessage = ({ data }) => this._block(taking, data);
    // Only what leads to the speakers is run; nothing comes out of it but silence.
    taking.source.connect(taking.node).connect(ctx.destination);
  }

  plain() {
    this._plain = true;
    if (this._taking) this._closeEncoder(this._taking);
  }

  whole() {}

  beat() {}

  _stop() {
    const taking = this._taking;
    this._taking = null;
    if (!taking) return;
    this._media.sending(this, false);
    if (taking.node) {
      taking.source.disconnect();
      taking.node.disconnect();
      taking.node.port.onmessage = null;
      taking.node.port.postMessage(0);
    }
    this._closeEncoder(taking);
    taking.hold.release();
  }

  _closeEncoder(taking) {
    if (taking.encoder && taking.encoder.state !== 'closed') taking.encoder.close();
    taking.encoder = null;
  }

  _block(taking, block) {
    if (this._taking !== taking) return;
    // Blocks follow each other exactly; the clock is read again only after a stop.
    const now = performance.now() - BLOCK_MS;
    taking.t = taking.t === null || Math.abs(now - taking.t) > 200 ? now : taking.t + BLOCK_MS;
    const t = Math.round(taking.t);
    if (peakOf(block) > QUIET) taking.loudAt = t;
    if (this._plain) {
      this._packed(taking, t, PLAIN, toPlain(block));
      return;
    }
    try {
      if (!taking.encoder) {
        taking.encoder = new AudioEncoder({
          output: (chunk) => {
            const bytes = new Uint8Array(chunk.byteLength);
            chunk.copyTo(bytes);
            this._packed(taking, Math.round(chunk.timestamp / 1000), PACKED, bytes);
          },
          error: () => this.plain(),
        });
        // Every block of the same size, so that the size of a message tells nothing of what is said.
        taking.encoder.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: this._channels, bitrate: this._channels === 2 ? 96000 : 32000, bitrateMode: 'constant', opus: { frameDuration: BLOCK_MS * 1000 } });
      }
      const data = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: BLOCK_FRAMES, numberOfChannels: this._channels, timestamp: t * 1000, data: block });
      taking.encoder.encode(data);
      data.close();
    } catch {
      this.plain();
    }
  }

  // Silence is held back, and its last moments go once somebody speaks again.
  _packed(taking, t, form, bytes) {
    if (this._taking !== taking) return;
    if (t - taking.loudAt > QUIET_AFTER_MS) {
      taking.runUp.push([t, form, bytes]);
      if (taking.runUp.length > RUN_UP) taking.runUp.shift();
      return;
    }
    for (const held of taking.runUp.splice(0)) this._media.put(this._line, ...held);
    this._media.put(this._line, t, form, bytes);
  }
}

class SoundReceiver {
  constructor(media, line) {
    this._media = media;
    this._line = line;
    this._hold = holdSound();
    this._out = this._hold.ctx.createMediaStreamDestination();
    this._channels = LINES[line] === 'screen-sound' ? 2 : 1;
    this._decoder = null;
    this._times = [];
    this._last = [0, 0];
    this._left = null;
    this._until = 0;
    this.track = this._out.stream.getAudioTracks()[0];
  }

  take(form, t, bytes) {
    if (form === PLAIN) {
      const block = fromPlain(bytes, this._last[0]);
      this._play(t, [block]);
      return;
    }
    if (form !== PACKED) return;
    try {
      if (!this._decoder) {
        this._times = [];
        this._decoder = new AudioDecoder({
          output: (data) => {
            // A decoder counts on from its first time, whatever pauses come after.
            const at = this._times.shift();
            const planes = [];
            for (let c = 0; c < data.numberOfChannels; c += 1) {
              const plane = new Float32Array(data.numberOfFrames);
              data.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
              planes.push(plane);
            }
            data.close();
            this._play(at, planes);
          },
          error: () => this._unreadable(),
        });
        this._decoder.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: this._channels });
      }
      this._times.push(t);
      this._decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: t * 1000, duration: BLOCK_MS * 1000, data: bytes }));
    } catch {
      this._unreadable();
    }
  }

  close() {
    if (this._decoder && this._decoder.state !== 'closed') this._decoder.close();
    this._decoder = null;
    this.track.stop();
    this._hold.release();
  }

  _unreadable() {
    this._decoder = null;
    this._media.tell(SEND_PLAIN, this._line);
  }

  _play(t, planes) {
    const { ctx } = this._hold;
    if (ctx.state === 'closed') return;
    const at = this._media.timeline.sound(ctx, t, peakOf(planes[0]) < QUIET);
    const left = this._left;
    // Left out, or due before the one ahead of it has played, once time was made up on another line.
    const out = at === null || at < this._until - 0.001;
    this._left = out ? left || planes : null;
    if (out) return;
    this._until = at + BLOCK_MS / 1000;
    // What was left out fades into this block, so that nobody hears where.
    if (left) planes.forEach((plane, c) => { for (let i = 0; i < plane.length; i += 1) plane[i] += (left[c][i] - plane[i]) * (1 - i / plane.length); });
    const frames = Math.round((ctx.sampleRate * BLOCK_MS) / 1000);
    const buffer = ctx.createBuffer(planes.length, frames, ctx.sampleRate);
    planes.forEach((plane, c) => {
      buffer.copyToChannel(fitted(plane, this._last[c], frames), c);
      this._last[c] = plane[plane.length - 1];
    });
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this._out);
    source.start(Math.round(at * ctx.sampleRate) / ctx.sampleRate);
  }
}

/* ---------- Pictures ---------- */

class PictureSender {
  constructor(media, line) {
    this._media = media;
    this._line = line;
    this._screen = LINES[line] === 'screen-picture';
    this._steps = this._screen ? SCREEN_STEPS : CAMERA_STEPS;
    this._step = this._screen ? 2 : 1;
    this._plain = typeof VideoEncoder !== 'function';
    this._taking = null;
    this.track = null;
  }

  async replaceTrack(track) {
    if (!track) this._media.drop(this._line);
    this._stop();
    this.track = track;
    if (!track) return;
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([track]);
    const canvas = document.createElement('canvas');
    this._taking = { video, canvas, draw: canvas.getContext('2d', { alpha: false }), encoder: null, beats: 0, whole: true, cut: false, busy: false, last: null, nextAt: 0 };
    this._media.sending(this, true);
    video.play().catch(() => {});
  }

  // Smaller or larger pictures from here on. A smaller one goes in place of what still waits.
  resize(by) {
    const step = Math.min(this._steps.length - 1, Math.max(0, this._step + by));
    if (step === this._step) return;
    this._step = step;
    if (by > 0 || !this._taking) return;
    this._media.drop(this._line);
    Object.assign(this._taking, { whole: true, cut: true, nextAt: 0 });
  }

  get _bits() {
    return this._steps[this._step][2] * (this._plain ? PLAIN_TIMES : 1);
  }

  plain() {
    this._plain = true;
    if (this._taking) this._closeEncoder(this._taking);
  }

  whole() {
    if (this._taking) this._taking.whole = true;
  }

  _stop() {
    const taking = this._taking;
    this._taking = null;
    if (!taking) return;
    this._media.sending(this, false);
    taking.video.srcObject = null;
    this._closeEncoder(taking);
  }

  _closeEncoder(taking) {
    if (taking.encoder && taking.encoder.state !== 'closed') taking.encoder.close();
    taking.encoder = null;
  }

  beat() {
    const taking = this._taking;
    const { video, canvas } = taking;
    const [side, beats, bitrate] = this._steps[this._step];
    const now = performance.now();
    taking.beats += 1;
    if (this._media.held(this._line, now) > LONG_WAIT_MS * (this._media.takes(this._bits) ? LONGER : 1)) {
      this._media.narrow(now);
      return;
    }
    if (this._media.waiting(this._line) > Math.max(FEW_BYTES, (this._bits * FEW_MS) / 8000)) return;
    if (taking.beats % (this._plain ? PLAIN_BEATS[+this._screen] : beats) || taking.busy || now < taking.nextAt) return;
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth) return;
    if (taking.encoder && taking.encoder.encodeQueueSize > 1) return;
    const most = this._plain ? Math.min(side, PLAIN_SIDE[+this._screen]) : side;
    const scale = Math.min(1, most / Math.max(video.videoWidth, video.videoHeight));
    // Even sides, which the encoder works in.
    const width = Math.max(2, Math.round((video.videoWidth * scale) / 2) * 2);
    const height = Math.max(2, Math.round((video.videoHeight * scale) / 2) * 2);
    const t = now32();
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    taking.draw.drawImage(video, 0, 0, width, height);
    if (this._plain) this._still(taking, t);
    else this._frame(taking, t, width, height, bitrate, 1000 / (BEAT_MS * beats));
  }

  _frame(taking, t, width, height, bitrate, framerate) {
    try {
      if (!taking.encoder) {
        taking.encoder = new VideoEncoder({
          output: (chunk) => {
            const whole = chunk.type === 'key';
            // A change of a picture that did not go is of no use.
            if (this._taking !== taking || (taking.cut && !whole)) return;
            taking.cut = false;
            const bytes = new Uint8Array(chunk.byteLength);
            chunk.copyTo(bytes);
            this._media.put(this._line, Math.round(chunk.timestamp / 1000), whole ? PACKED : CHANGE, bytes);
          },
          error: () => this.plain(),
        });
        taking.set = '';
      }
      const set = `${width}x${height} ${bitrate}`;
      if (taking.set !== set) {
        taking.set = set;
        taking.whole = true;
        taking.encoder.configure({ codec: 'vp8', width, height, bitrate, framerate, latencyMode: 'realtime' });
      }
      const frame = new VideoFrame(taking.canvas, { timestamp: t * 1000 });
      taking.encoder.encode(frame, { keyFrame: taking.whole });
      frame.close();
      taking.whole = false;
    } catch {
      this.plain();
    }
  }

  // The next one waits until this one's share of the bits has passed. One that is the same as the
  // last does not go again, unless a whole one was asked for.
  async _still(taking, t) {
    taking.busy = true;
    try {
      const blob = await new Promise((resolve) => { taking.canvas.toBlob(resolve, 'image/jpeg', PLAIN_QUALITY); });
      const bytes = blob ? new Uint8Array(await blob.arrayBuffer()) : null;
      if (this._taking !== taking || !bytes) return;
      const { last } = taking;
      if (!taking.whole && last && last.length === bytes.length && last.every((b, i) => b === bytes[i])) return;
      taking.whole = false;
      taking.last = bytes;
      taking.nextAt = performance.now() + (bytes.length * 8000) / this._bits;
      this._media.put(this._line, t, PLAIN, bytes);
    } finally {
      taking.busy = false;
    }
  }
}

// Draws what arrives on a canvas the page shows: a browser that guards against being
// recognised gives a blank picture for a canvas read as a stream. A picture waits for its
// moment as it came, and is unpacked then.
class PictureReceiver {
  constructor(media, line) {
    this._media = media;
    this._line = line;
    this._decoder = null;
    this._begun = false;
    this._waiting = [];
    this._timer = null;
    this._stills = Promise.resolve();
    this._closed = false;
    this.canvas = document.createElement('canvas');
    this._draw = this.canvas.getContext('2d', { alpha: false });
    // Called with the size, once a picture of that size has been drawn.
    this.onpicture = null;
  }

  take(form, t, bytes) {
    if (form !== PLAIN && form !== PACKED && form !== CHANGE) return;
    this._waiting.push([form, t, bytes]);
    this._next();
  }

  close() {
    this._closed = true;
    clearTimeout(this._timer);
    this._waiting = [];
    if (this._decoder && this._decoder.state !== 'closed') this._decoder.close();
    this._decoder = null;
    this.canvas.remove();
    this.canvas.width = 0;
  }

  // Timers are slow in a page nobody sees: what waits there past its turn goes on anyway.
  _next() {
    while (this._waiting.length) {
      const wait = this._media.timeline.picture(this._waiting[0][1]);
      if (wait > 4 && this._waiting.length <= MAX_HELD) {
        clearTimeout(this._timer);
        this._timer = setTimeout(() => this._next(), Math.min(wait, MAX_LEAD_MS));
        return;
      }
      this._unpack(...this._waiting.shift());
    }
  }

  _unpack(form, t, bytes) {
    if (form === PLAIN) {
      this._stills = this._stills.then(async () => {
        const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        this._show(image, image.width, image.height);
      }).catch(() => {});
      return;
    }
    // Changes make sense only after a whole picture.
    if (form === CHANGE && !this._begun) {
      this._media.tell(SEND_WHOLE, this._line);
      return;
    }
    try {
      if (!this._decoder) {
        this._decoder = new VideoDecoder({
          output: (image) => this._show(image, image.displayWidth, image.displayHeight),
          error: () => this._unreadable(),
        });
        this._decoder.configure({ codec: 'vp8', optimizeForLatency: true });
      }
      this._begun = true;
      this._decoder.decode(new EncodedVideoChunk({ type: form === PACKED ? 'key' : 'delta', timestamp: t * 1000, data: bytes }));
    } catch {
      this._unreadable();
    }
  }

  _unreadable() {
    this._decoder = null;
    this._begun = false;
    this._media.tell(SEND_PLAIN, this._line);
  }

  _show(image, width, height) {
    if (!this._closed) {
      const { canvas } = this;
      const resized = canvas.width !== width || canvas.height !== height;
      if (resized) {
        canvas.width = width;
        canvas.height = height;
      }
      this._draw.drawImage(image, 0, 0, width, height);
      this._media.counts[this._line].drawn += 1;
      if (resized && this.onpicture) this.onpicture(width, height);
    }
    image.close();
  }
}

/* ---------- A connection's live media ---------- */

class Line {
  constructor(media, index) {
    this._media = media;
    this._index = index;
    this._receiver = null;
    this._kind = isPicture(index) ? PictureReceiver : SoundReceiver;
    this.sender = new (isPicture(index) ? PictureSender : SoundSender)(media, index);
  }

  // Made when the page first asks for it: until then, what comes on this line is not taken.
  get receiver() {
    if (!this._receiver) {
      this._receiver = new this._kind(this._media, this._index);
      this._media.changed();
    }
    return this._receiver;
  }

  release() {
    this.sender.replaceTrack(null);
    if (this._receiver) this._receiver.close();
    this._receiver = null;
    this._media.changed();
  }

  take(form, t, bytes) {
    if (this._receiver) this._receiver.take(form, t, bytes);
  }
}

// The first `most` bytes that wait on a line, taken from it.
function cut(queue, most) {
  const pieces = [];
  let left = most;
  while (queue.length && left) {
    const [first] = queue;
    if (first.length <= left) {
      pieces.push(queue.shift());
      left -= first.length;
    } else {
      pieces.push(first.subarray(0, left));
      queue[0] = first.subarray(left);
      left = 0;
    }
  }
  return pieces;
}

const lengthOf = (pieces) => pieces.reduce((n, piece) => n + piece.length, 0);

export class RelayMedia {
  /** `channel`: an open RelayChannel. */
  constructor(channel) {
    this._channel = channel;
    this._lines = LINES.map((_, i) => new Line(this, i));
    this._senders = new Set();
    // What waits on each line to go, and since when, and since when messages leave some of it
    // behind; what has come of each line's next entry.
    this._out = Array.from({ length: WORDS + 1 }, () => []);
    this._outSince = 0;
    this._heldSince = new Map();
    this._anew = new Set();
    this._in = this._out.map(() => new Uint8Array(0));
    this._beat = (spare) => this._onBeat(spare);
    // What comes: the quickest message of this stretch of time and of the one before it ([how long
    // it took, bytes]), how late the last one was, and when it came; the bytes of the last larger
    // ones, and how long the way was busy with them.
    this._quickest = [[Infinity, 0], [Infinity, 0]];
    this._quickestSince = 0;
    this._late = 0;
    this._cameAt = -Infinity;
    this._seenAt = -Infinity;
    this._bytes = 0;
    this._busy = 0;
    this._answeredAt = -Infinity;
    this._told = new Map();
    // What goes: the messages that nothing is known of yet ([when, bytes]), how many bytes the way
    // takes in a millisecond, and when it will be through with all of them.
    this._flight = [];
    this._rate = LEAST_RATE;
    this._known = false;
    this._through = 0;
    this._askedAt = -Infinity;
    this._waitsSince = null;
    this._usually = USUALLY_MS;
    this._calm = CALM_MS;
    this._stepAt = 0;
    this._grew = false;
    this.timeline = new Timeline();
    // What files that go over this connection keep to.
    this.pace = new Pace();
    // How much has gone and come on each line, and how many pictures were drawn, for the tests.
    this.counts = LINES.map((name) => ({ name, out: 0, in: 0, drawn: 0 }));
    channel.onlive = (bytes) => this._take(bytes);
  }

  line(name) {
    return this._lines[LINES.indexOf(name)];
  }

  // Whether anything live goes through this connection now: files then leave it room.
  changed() {
    const live = this._senders.size > 0 || this._lines.some((line) => line._receiver);
    if (live === this._channel.live) return;
    this._channel.live = live;
    this.pace.setLimit(live ? FILES_FIRST : 0);
  }

  sending(sender, on) {
    if (on) this._senders.add(sender);
    else this._senders.delete(sender);
    this._stepAt = performance.now();
    if (this._senders.size) {
      beat(this._beat);
    } else {
      unbeat(this._beat);
      // An answer that was to go with the next message: there is none, and without it the other
      // device sends no more pictures.
      if (this._out[WORDS].length) this._send(this._stepAt);
    }
    this.changed();
  }

  waiting(line) {
    return lengthOf(this._out[line]);
  }

  // For how long each message has left some of this line behind.
  held(line, now) {
    return now - (this._heldSince.get(line) ?? now);
  }

  // What still waits on a line that was stopped does not go.
  drop(line) {
    if (!this._out[line].length) return;
    this._out[line].length = 0;
    this._heldSince.delete(line);
    this._anew.add(line);
  }

  // One entry, to go with the next message.
  put(line, t, form, bytes) {
    if (this._out.every((queue) => !queue.length)) this._outSince = performance.now();
    const entry = new Uint8Array(ENTRY_BYTES + bytes.length);
    const view = new DataView(entry.buffer);
    entry[0] = form;
    view.setUint32(1, t);
    view.setUint32(5, bytes.length);
    entry.set(bytes, ENTRY_BYTES);
    this._out[line].push(entry);
    if (line < WORDS) this.counts[line].out += bytes.length;
  }

  // A word to the other device about a line, at once, and not over and over: what is on its way
  // meanwhile would ask again each time.
  tell(form, line) {
    const word = `${form} ${line}`;
    const now = performance.now();
    if (now - (this._told.get(word) ?? -Infinity) < TELL_EVERY_MS) return;
    this._told.set(word, now);
    this.put(WORDS, now32(), form, Uint8Array.of(line));
    this._send(now);
  }

  _hear(form, about) {
    if (form === CAME) {
      const view = new DataView(about.buffer);
      this._came(view.getUint32(0), view.getUint32(4), view.getUint32(8) / 1000);
      return;
    }
    const line = this._lines[about[0]];
    if (line && form === SEND_PLAIN) line.sender.plain();
    if (line && form === SEND_WHOLE) line.sender.whole();
  }

  _onBeat(spare) {
    const now = performance.now();
    if (spare && this._clear) for (const sender of this._senders) sender.beat();
    if (now - this._stepAt > this._calm) {
      this._stepAt = now;
      if (this._grew) this._calm = CALM_MS;
      this._grew = true;
      this._resize(1);
      this._speedFiles(2);
    }
    const waited = now - this._outSince;
    if (waited < GATHER_MS) return;
    let pictures = 0;
    // An answer that never came is asked for again: pictures wait for it.
    let urgent = this._waitsSince !== null && now - this._askedAt > ASK_AGAIN_MS;
    this._out.forEach((queue, line) => {
      if (isPicture(line)) pictures += lengthOf(queue);
      else if (queue.length) urgent = true;
    });
    if (urgent || pictures >= SMALL_BYTES || (pictures && waited >= SMALL_WAIT_MS)) this._send(now);
  }

  // Whether pictures may go now: not while the browser itself has much to send yet, nor while an
  // answer is overdue.
  get _clear() {
    return this._channel.bufferedAmount < (64 << 10)
      && !(this._waitsSince !== null && performance.now() - this._waitsSince > this._usually + OVERDUE_MS);
  }

  get _showing() {
    return [...this._senders].some((sender) => sender.resize);
  }

  _resize(by) {
    for (const sender of this._senders) if (sender.resize) sender.resize(by);
  }

  // Whether the way takes this many bits a second, as far as is known.
  takes(bits) {
    return !this._known || this._rate * 8000 > bits;
  }

  // Pictures waited too long: smaller ones from here on, and files make room.
  narrow(now) {
    this._resize(-1);
    this._heldSince.clear();
    this._makeRoom(now);
  }

  _makeRoom(now) {
    this._speedFiles(1 / 2);
    this._stepAt = now;
    if (this._grew) this._calm = Math.min(this._calm * 1.5, 60_000);
    this._grew = false;
  }

  _speedFiles(times) {
    const pace = Math.min(FILES_MOST, Math.max(FILES_LEAST, this.pace.bytesPerSecond * times));
    if (this._channel.live && pace !== this.pace.bytesPerSecond) this.pace.setLimit(pace);
  }

  // One message: all the sound and words that wait, and of the pictures what the way takes in
  // LATE_MS, less what it is not through with yet.
  _send(now) {
    if (this._channel.readyState !== 'open') {
      this._out.forEach((_, line) => this.drop(line));
      return;
    }
    let room = this._channel.maxLiveBytes - TIME_BYTES - PIECE_BYTES;
    let share = this._clear ? Math.floor(this._rate * (LATE_MS - Math.max(0, this._through - now))) : 0;
    let size = 0;
    const taken = [];
    for (const line of ORDER) {
      const pieces = cut(this._out[line], Math.max(0, Math.min(room - PIECE_BYTES, isPicture(line) ? share : Infinity)));
      const length = lengthOf(pieces);
      if (!this._out[line].length) this._heldSince.delete(line);
      else if (!this._heldSince.has(line)) this._heldSince.set(line, now);
      if (!length) continue;
      room -= PIECE_BYTES + length;
      share -= PIECE_BYTES + length;
      size += PIECE_BYTES + length;
      taken.push([line, length, pieces]);
    }
    this._outSince = now;
    const since = now - this._askedAt;
    const free = now - this._seenAt < ASK_EVERY_MS;
    if (this._showing && (this._waitsSince !== null ? since > ASK_AGAIN_MS : size > TELLING_BYTES && (free || since > ASK_EVERY_MS))) {
      this._askedAt = now;
      this._waitsSince ??= now;
      size += PIECE_BYTES;
      taken.push([ASK, 0, []]);
    }
    if (!taken.length) return;
    // At first an empty one goes ahead: how much later the other comes tells how much the way takes.
    if (!this._known && size > TELLING_BYTES) this._post([], 0);
    this._post(taken, size);
  }

  _post(taken, size) {
    const message = new Uint8Array(TIME_BYTES + size);
    const view = new DataView(message.buffer);
    const t = now32();
    view.setUint32(0, t);
    let at = TIME_BYTES;
    for (const [line, length, pieces] of taken) {
      view.setUint32(at, ((line | (this._anew.delete(line) ? ANEW : 0)) << 24) | length);
      at += PIECE_BYTES;
      for (const piece of pieces) {
        message.set(piece, at);
        at += piece.length;
      }
    }
    if (this._showing) this._flight.push([t, message.length]);
    else this._flight.length = 0;
    this._through = Math.max(this._through, t) + message.length / this._rate;
    this._channel.sendLive(message);
  }

  _take(message) {
    const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
    const sentAt = view.getUint32(0);
    const now = performance.now();
    this._watch(sentAt, now, message.length);
    let asked = false;
    for (let at = TIME_BYTES; at < message.length;) {
      const head = view.getUint32(at);
      const line = (head >>> 24) & ~ANEW;
      const length = head & 0xffffff;
      at += PIECE_BYTES;
      if (line > ASK || at + length > message.length) throw new Error('Unexpected live message');
      if (line === ASK) {
        asked = true;
        continue;
      }
      if ((head >>> 24) & ANEW) this._in[line] = new Uint8Array(0);
      if (line < WORDS) this._seenAt = now;
      this._gather(line, message.subarray(at, at + length));
      at += length;
    }
    // Sound and pictures that come much too late are told of unasked.
    if (asked || (this._seenAt === now && this._late > TOO_LATE_MS && now - this._answeredAt > ASK_EVERY_MS / 2)) this._answer(sentAt, now);
  }

  // The next piece of a line, and whatever entries it completes.
  _gather(line, piece) {
    const before = this._in[line];
    const bytes = new Uint8Array(before.length + piece.length);
    bytes.set(before);
    bytes.set(piece, before.length);
    const view = new DataView(bytes.buffer);
    let at = 0;
    while (bytes.length - at >= ENTRY_BYTES) {
      const length = view.getUint32(at + 5);
      if (length > MAX_ENTRY_BYTES) throw new Error('Live entry too large');
      if (bytes.length - at - ENTRY_BYTES < length) break;
      const body = bytes.slice(at + ENTRY_BYTES, at + ENTRY_BYTES + length);
      if (line === WORDS) {
        this._hear(bytes[at], body);
      } else {
        this.counts[line].in += length;
        this._lines[line].take(bytes[at], view.getUint32(at + 1), body);
      }
      at += ENTRY_BYTES + length;
    }
    this._in[line] = at ? bytes.slice(at) : bytes;
  }

  // How much longer a message took than the quickest of the last while: the clocks of two devices
  // differ, but by the same amount all along. The way was busy that long with what it has more than
  // the quickest, or, where it had to wait for the one before it, with all of it since that came.
  _watch(sentAt, now, bytes) {
    const took = now - sentAt;
    if (now - this._quickestSince > 10_000) {
      this._quickest = [[Infinity, 0], this._quickest[0]];
      this._quickestSince = now;
    }
    if (took < this._quickest[0][0]) this._quickest[0] = [took, bytes];
    const [best, few] = this._quickest[+(this._quickest[1][0] < this._quickest[0][0])];
    this._late = took - best;
    const since = now - this._cameAt;
    this._cameAt = now;
    const more = this._late < since ? bytes - few : bytes;
    if (more < TELLING_BYTES) return;
    this._bytes = this._bytes * FADE + more;
    this._busy = this._busy * FADE + Math.min(this._late, since);
  }

  // The answer goes with the next message, or at once from a device that sends nothing itself.
  _answer(sentAt, now) {
    this._answeredAt = now;
    const about = new DataView(new ArrayBuffer(12));
    about.setUint32(0, sentAt);
    about.setUint32(4, this._late);
    about.setUint32(8, this._bytes && (this._bytes * 1000) / Math.max(this._busy, 1));
    this.put(WORDS, now32(), CAME, new Uint8Array(about.buffer));
    if (!this._senders.size) this._send(now);
  }

  // A message arrived this late, and all before it: from there on, how long the way takes for those
  // after it. More than a few seconds are a clock that stood still while its device slept.
  _came(sentAt, late, rate) {
    const now = performance.now();
    if (this._waitsSince !== null && sentAt >= Math.floor(this._waitsSince)) {
      this._usually = Math.min(now - this._waitsSince, this._usually + LATE_MS / 5);
      this._waitsSince = null;
    }
    if (rate) {
      this._known = true;
      this._rate = Math.max(LEAST_RATE, rate * (1 - MARGIN));
    }
    while (this._flight.length && this._flight[0][0] <= sentAt) this._flight.shift();
    this._through = this._flight.reduce((through, [t, bytes]) => Math.max(through, t) + bytes / this._rate, sentAt + Math.min(late, ASK_AGAIN_MS));
    if (late > TOO_LATE_MS) this._makeRoom(now);
  }
}
