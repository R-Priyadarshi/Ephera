/**
 * EPHERA — Pause and speed limit (Stage 41)
 *
 * COVERS:
 * 1. Pace: a chunk on an idle line goes at once; the next waits for the one before it;
 *    transfers going the same way share one timeline; idle time is not saved up; 0 lifts
 *    the limit.
 * 2. A paused sender sends START and META and then nothing, sends the rest once resumed,
 *    and every byte arrives.
 * 3. Cancelling a paused sender ends it at once.
 * 4. A paced sender takes as long as the limit says.
 * 5. A pace that asks for small pieces (Stage 49) gets them, and every byte arrives.
 */

import { EpheraTransport } from '../transport.js';
import { EpheraSender, MSG_CHUNK } from '../sender.js';
import { EpheraReceiver } from '../receiver.js';
import { SessionManager } from '../session/SessionManager.js';
import { Pace } from '../pace.js';

const CHUNK_BYTES = 64 * 1024 - 13;

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function testPace() {
  let now = 1000;
  const pace = new Pace(() => now);
  assert(pace.delay(1_000_000) === 0, 'no limit made a chunk wait');

  pace.setLimit(1000); // 1000 bytes a second
  assert(pace.delay(500) === 0, 'a chunk on an idle line waited');
  assert(pace.delay(500) === 500, 'the second chunk did not wait for the first');
  // Another transfer going the same way books after both.
  assert(pace.delay(250) === 1000, 'a second transfer did not share the timeline');

  // A timer that fired 30 ms late: the next chunk goes at once, the one after keeps the line.
  now = 2280;
  assert(pace.delay(100) === 0, 'a late timer was not made up');
  assert(pace.delay(100) === 70, 'catching up ran past the timeline');
  // A tab in the background, woken a second late at most, still catches up.
  now = 3400;
  assert(pace.delay(100) === 0, 'a wake a second late was not made up');
  assert(pace.delay(100) === 0, 'a wake a second late was not made up in full');

  now += 5000;
  assert(pace.delay(100) === 0, 'after a quiet spell a chunk waited');
  assert(pace.delay(100) === 100, 'quiet time was saved up as a burst');

  assert(pace.piece === 125, 'a piece is not an eighth of a second');
  pace.setLimit(0);
  assert(pace.delay(1_000_000) === 0, 'lifting the limit left a wait');
  assert(pace.piece === Infinity, 'lifting the limit left pieces small');
  pace.setLimit(-5);
  assert(pace.bytesPerSecond === 0, 'a negative limit was taken');
}

async function createLoopback() {
  const a = new EpheraTransport();
  const b = new EpheraTransport();
  a.onSend = (data) => b._handleIncoming(data);
  b.onSend = (data) => a._handleIncoming(data);
  await a.open();
  await b.open();
  return { a, b };
}

function patternStream(totalBytes) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(CHUNK_BYTES, totalBytes - offset);
      offset += size;
      controller.enqueue(new Uint8Array(size));
    },
  });
}

// A receiving side that counts CHUNK frames and the bytes of the stream they make.
async function receiving(b) {
  const receiver = new EpheraReceiver(b);
  const sessions = new SessionManager();
  const seen = { chunks: 0, bytes: 0, done: null };
  b.addEventListener('chunk', (data) => {
    if (data[0] === MSG_CHUNK) seen.chunks += 1;
  });
  receiver.onSessionEvent = (event) => sessions.handleEvent(event);
  receiver.start();
  sessions.onSession = (session) => {
    seen.done = (async () => {
      const reader = session.getStream().getReader();
      try {
        for (;;) {
          // eslint-disable-next-line no-await-in-loop
          const { done, value } = await reader.read();
          if (done) return;
          seen.bytes += value.byteLength;
        }
      } catch {
        // An aborted transfer ends its stream with an error.
      }
    })();
  };
  return { seen, stop: () => { receiver.destroy(); sessions.destroy(); } };
}

async function testPausedSenderHoldsThenSendsEverything() {
  const { a, b } = await createLoopback();
  const { seen, stop } = await receiving(b);
  const totalBytes = 12 * CHUNK_BYTES + 7;

  const sender = new EpheraSender(a, { weight: 1, paused: true });
  const sending = sender.start(patternStream(totalBytes));
  await sleep(150);
  assert(sender.paused, 'the sender does not say it is paused');
  assert(seen.chunks === 0, `a paused sender sent ${seen.chunks} chunks`);

  sender.setPaused(false);
  await sending;
  for (let i = 0; i < 100 && !seen.done; i++) await sleep(5);
  await seen.done;
  assert(seen.bytes === totalBytes, `received ${seen.bytes} of ${totalBytes} bytes after the pause`);

  stop();
  a.destroy();
  b.destroy();
}

async function testCancelWhilePaused() {
  const { a, b } = await createLoopback();
  const { stop } = await receiving(b);
  const sender = new EpheraSender(a, { weight: 1, paused: true });
  const sending = sender.start(patternStream(4 * CHUNK_BYTES)).then(() => 'finished', (err) => err.code);
  await sleep(50);
  sender.cancel('Transfer cancelled by sender');
  let timer = null;
  const outcome = await Promise.race([sending, new Promise((r) => { timer = setTimeout(() => r('still waiting'), 1000); })]);
  clearTimeout(timer);
  assert(outcome === 'EPHERA_TRANSFER_CANCELLED', `a paused sender that was cancelled ended with: ${outcome}`);
  stop();
  a.destroy();
  b.destroy();
}

async function testPacedSenderKeepsToTheLimit() {
  const { a, b } = await createLoopback();
  const { seen, stop } = await receiving(b);
  const pace = new Pace();
  pace.setLimit(2 * 1024 * 1024);
  const totalBytes = 1024 * 1024;

  const started = performance.now();
  const sender = new EpheraSender(a, { weight: 1, pace });
  await sender.start(patternStream(totalBytes));
  const took = performance.now() - started;
  for (let i = 0; i < 100 && !seen.done; i++) await sleep(5);
  await seen.done;

  // The first chunk goes at once, so a megabyte at two a second takes just under half a second.
  assert(took >= 420, `1 MiB at 2 MiB/s took ${Math.round(took)} ms`);
  assert(seen.bytes === totalBytes, `received ${seen.bytes} of ${totalBytes} bytes under the limit`);
  stop();
  a.destroy();
  b.destroy();
}

async function testSmallPieces() {
  const { a, b } = await createLoopback();
  const { seen, stop } = await receiving(b);
  const totalBytes = 2 * CHUNK_BYTES + 7;
  // From the second piece on they are small, as when a call begins half way.
  let asked = 0;
  const pace = { delay: () => 0, get piece() { asked += 1; return asked > 1 ? 4000.5 : undefined; } };
  await new EpheraSender(a, { weight: 1, pace }).start(patternStream(totalBytes));
  for (let i = 0; i < 100 && !seen.done; i++) await sleep(5);
  await seen.done;
  assert(seen.bytes === totalBytes, `received ${seen.bytes} of ${totalBytes} bytes in small pieces`);
  assert(seen.chunks === 1 + Math.ceil(CHUNK_BYTES / 4000) + 1, `small pieces came as ${seen.chunks} chunks`);
  stop();
  a.destroy();
  b.destroy();
}

export async function runPausePaceTest() {
  console.log('--- STARTING PAUSE AND SPEED LIMIT TEST (STAGE 41) ---');

  testPace();
  await testPausedSenderHoldsThenSendsEverything();
  await testCancelWhilePaused();
  await testPacedSenderKeepsToTheLimit();
  await testSmallPieces();

  console.log('--- PAUSE AND SPEED LIMIT TEST (STAGE 41) PASSED ---');
}
