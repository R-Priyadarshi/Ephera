/**
 * EPHERA — Flow Control Test (Stage 22)
 *
 * GOAL:
 * A receiver that consumes more slowly than the sender produces must slow the
 * sender down instead of overflowing its bounded queue and aborting.
 *
 * COVERS:
 * 1. With a flow window, a slow consumer receives every byte, and the sender
 *    never has more than the window unacknowledged.
 * 2. Without a flow window (peer did not negotiate it), the same slow consumer
 *    still fails closed with a bounded queue (Stage 3 behaviour is preserved).
 * 3. ACK input is never trusted: bogus, stale or oversized ACKs cannot widen
 *    the window or move it backwards.
 * 4. Cancelling a sender that is parked on the window terminates promptly.
 */

import { EpheraTransport } from '../transport.js';
import { EpheraSender, MSG_ACK, MAX_FLOW_WINDOW_CHUNKS } from '../sender.js';
import { EpheraReceiver, encodeAckFrame, decodeAckedChunks } from '../receiver.js';
import { SessionManager } from '../session/SessionManager.js';

const CHUNK_BYTES = 64 * 1024 - 13;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Race a promise against a deadline without leaving the timer behind
// (a pending timer would keep the whole test process alive).
function withDeadline(promise, ms, onTimeout = null) {
  let timer = null;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (onTimeout) reject(new Error(onTimeout));
      else resolve();
    }, ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function createPatternStream(totalBytes, chunkBytes = CHUNK_BYTES) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(chunkBytes, totalBytes - offset);
      const u8 = new Uint8Array(size);
      u8[0] = offset & 0xff;
      offset += size;
      controller.enqueue(u8);
    },
  });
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

/**
 * Run one transfer A -> B with a consumer that takes `consumeDelayMs` per chunk.
 */
async function runTransfer({ totalBytes, flowWindowChunks, ackEvery, consumeDelayMs }) {
  const { a, b } = await createLoopback();

  const receiver = new EpheraReceiver(b);
  const sessions = new SessionManager();
  receiver.onSessionEvent = (event) => sessions.handleEvent(event);
  receiver.start();

  const stats = {
    receivedBytes: 0,
    consumedChunks: 0,
    maxUnacked: 0,
    maxQueuedBytes: 0,
    error: null,
  };

  let sender = null;

  // Sender side: route ACK frames coming back over the channel.
  a.addEventListener('chunk', (data) => {
    if (data[0] !== MSG_ACK || !sender) return;
    sender.handleAck(decodeAckedChunks(data));
  });

  let drained = null;
  sessions.onSession = (session) => {
    drained = (async () => {
      const reader = session.getStream().getReader();
      try {
        while (true) {
          // eslint-disable-next-line no-await-in-loop
          const { done, value } = await reader.read();
          if (done) break;
          stats.receivedBytes += value.byteLength;
          if (consumeDelayMs > 0) {
            // eslint-disable-next-line no-await-in-loop
            await sleep(consumeDelayMs);
          }
          stats.consumedChunks++;
          if (ackEvery > 0 && stats.consumedChunks % ackEvery === 0) {
            b.send(encodeAckFrame(session.transferId, stats.consumedChunks)).catch(() => {});
          }
        }
      } catch (err) {
        stats.error = err && err.message ? err.message : String(err);
      } finally {
        try { reader.releaseLock(); } catch {}
      }
    })();
  };

  sender = new EpheraSender(a, { weight: 1, flowWindowChunks });

  // Observe the sender's in-flight window from outside.
  const sample = setInterval(() => {
    if (!sender || sender.destroyed) return;
    const unacked = sender.chunkIndex - sender._ackedChunks;
    if (unacked > stats.maxUnacked) stats.maxUnacked = unacked;
    const queued = sender.chunkIndex - stats.consumedChunks;
    if (queued * CHUNK_BYTES > stats.maxQueuedBytes) stats.maxQueuedBytes = queued * CHUNK_BYTES;
  }, 1);

  let sendError = null;
  try {
    await sender.start(createPatternStream(totalBytes));
  } catch (err) {
    sendError = err && err.message ? err.message : String(err);
  }

  // Give the consumer time to finish or to observe the abort.
  const deadline = Date.now() + 15_000;
  while (drained === null && Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(5);
  }
  if (drained) await withDeadline(drained, 15_000);
  clearInterval(sample);

  receiver.destroy();
  sessions.destroy();
  a.destroy();
  b.destroy();

  return { ...stats, sendError, ackedBytes: sender.ackedBytes, ackTail: sender.ackTail };
}

async function testSlowConsumerIsPacedNotAborted() {
  const totalBytes = 320 * CHUNK_BYTES; // ~20 MiB: 5x the receiver's bounded queue
  const windowChunks = 48;

  const out = await runTransfer({
    totalBytes,
    flowWindowChunks: windowChunks,
    ackEvery: 8,
    consumeDelayMs: 1,
  });

  if (out.error) throw new Error(`FAIL: slow consumer aborted despite flow control (${out.error})`);
  if (out.sendError) throw new Error(`FAIL: sender failed despite flow control (${out.sendError})`);
  if (out.receivedBytes !== totalBytes) {
    throw new Error(`FAIL: received ${out.receivedBytes} bytes, expected ${totalBytes}`);
  }
  if (out.maxUnacked > windowChunks) {
    throw new Error(`FAIL: sender exceeded its flow window (${out.maxUnacked} > ${windowChunks})`);
  }
  if (out.maxQueuedBytes >= 4 * 1024 * 1024) {
    throw new Error(`FAIL: receiver queue reached its overflow bound (${out.maxQueuedBytes} bytes)`);
  }
}

// Stage 28: once everything has gone out, the sizes of the chunks the receiver had not
// acknowledged yet stay readable, so a caller can keep counting ACKs until the receipt.
async function testUnackedTailIsKept() {
  // Smaller than one window: all of it is handed over before most ACKs come back.
  const totalBytes = 30 * CHUNK_BYTES + 100;
  const out = await runTransfer({
    totalBytes,
    flowWindowChunks: 48,
    ackEvery: 8,
    consumeDelayMs: 2,
  });

  if (out.error || out.sendError) throw new Error(`FAIL: small windowed transfer failed (${out.error || out.sendError})`);
  const tail = out.ackTail;
  if (!tail || !Array.isArray(tail.sizes)) throw new Error('FAIL: no tail after a transfer that went out completely');
  if (!Number.isInteger(tail.ackedChunks) || tail.ackedChunks < 0) throw new Error('FAIL: tail does not say how many chunks were acknowledged');
  if (tail.sizes.length === 0) throw new Error('FAIL: the last chunks of the file were never acknowledged, yet none is pending');
  if (!tail.sizes.every((n) => Number.isInteger(n) && n > 0)) throw new Error('FAIL: tail holds something other than chunk sizes');
  const pending = tail.sizes.reduce((sum, n) => sum + n, 0);
  if (out.ackedBytes + pending !== totalBytes) {
    throw new Error(`FAIL: acknowledged ${out.ackedBytes} + pending ${pending} is not the ${totalBytes} bytes sent`);
  }

  // Without a window nothing is tracked, so nothing is pending.
  const plain = await runTransfer({
    totalBytes: 4 * CHUNK_BYTES,
    flowWindowChunks: 0,
    ackEvery: 0,
    consumeDelayMs: 0,
  });
  if (plain.error || plain.sendError) throw new Error(`FAIL: small transfer without a window failed (${plain.error || plain.sendError})`);
  if (!plain.ackTail || plain.ackTail.sizes.length !== 0) throw new Error('FAIL: a transfer without a window reported pending chunks');
}

async function testWithoutWindowStillFailsClosed() {
  const out = await runTransfer({
    totalBytes: 320 * CHUNK_BYTES,
    flowWindowChunks: 0,
    ackEvery: 0,
    consumeDelayMs: 1,
  });

  if (out.error !== 'receiver backpressure overflow') {
    throw new Error(`FAIL: expected bounded-queue abort without flow control, got ${JSON.stringify(out.error)}`);
  }
  if (out.receivedBytes >= 320 * CHUNK_BYTES) {
    throw new Error('FAIL: unpaced slow consumer unexpectedly received everything');
  }
}

async function testAckInputIsNotTrusted() {
  const { a, b } = await createLoopback();
  const sender = new EpheraSender(a, { weight: 1, flowWindowChunks: 4 });

  // Nobody consumes on B: the sender must stop at exactly the window.
  const started = sender.start(createPatternStream(64 * CHUNK_BYTES));
  started.catch(() => {});
  await sleep(40);

  if (sender.chunkIndex !== 4) {
    throw new Error(`FAIL: sender did not stop at the window (sent ${sender.chunkIndex}, window 4)`);
  }

  for (const bogus of [-1, 1.5, NaN, Infinity, '3', null, undefined, {}]) {
    sender.handleAck(bogus);
  }
  await sleep(20);
  if (sender.chunkIndex !== 4 || sender._ackedChunks !== 0) {
    throw new Error('FAIL: a malformed ACK moved the flow window');
  }

  // An ACK far beyond what was sent is clamped to what was sent: the window
  // opens by exactly one window, not by the claimed amount.
  sender.handleAck(1_000_000);
  await sleep(40);
  if (sender._ackedChunks !== 4) {
    throw new Error(`FAIL: oversized ACK was not clamped (acked=${sender._ackedChunks})`);
  }
  if (sender.chunkIndex !== 8) {
    throw new Error(`FAIL: oversized ACK opened the window too far (sent ${sender.chunkIndex}, expected 8)`);
  }

  // A stale ACK cannot move the window backwards.
  sender.handleAck(2);
  if (sender._ackedChunks !== 4) throw new Error('FAIL: stale ACK moved the window backwards');

  // Cancelling while parked on the window must terminate promptly.
  const t0 = Date.now();
  sender.cancel('test cancel');
  let failed = false;
  try {
    await withDeadline(started, 2000, 'cancel timed out');
  } catch (err) {
    failed = true;
    if (err && err.message === 'cancel timed out') {
      throw new Error('FAIL: cancel() did not release a sender parked on the flow window');
    }
  }
  if (!failed) throw new Error('FAIL: cancelled transfer resolved as if it completed');
  if (Date.now() - t0 > 1500) throw new Error('FAIL: cancel was not prompt');

  // The window is capped so it can never exceed the receiver's bounded queue.
  const greedy = new EpheraSender(a, { weight: 1, flowWindowChunks: 1_000_000 });
  if (greedy._flowWindow !== MAX_FLOW_WINDOW_CHUNKS) {
    throw new Error(`FAIL: flow window was not capped (${greedy._flowWindow})`);
  }
  if (MAX_FLOW_WINDOW_CHUNKS * 64 * 1024 >= 4 * 1024 * 1024) {
    throw new Error('FAIL: maximum flow window does not fit inside the receiver queue bound');
  }
  greedy.destroy();

  a.destroy();
  b.destroy();
}

function testAckFrameEncoding() {
  const id = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const frame = encodeAckFrame(id, 0x01020304);
  if (!frame || frame.byteLength !== 13 || frame[0] !== MSG_ACK) throw new Error('FAIL: bad ACK frame');
  if (decodeAckedChunks(frame) !== 0x01020304) throw new Error('FAIL: ACK did not round-trip');
  if (decodeAckedChunks(encodeAckFrame(id, 0xffffffff)) !== 0xffffffff) throw new Error('FAIL: ACK lost the high bit');
  for (const bad of [-1, 1.5, 0x100000000, NaN]) {
    if (encodeAckFrame(id, bad) !== null) throw new Error(`FAIL: encodeAckFrame accepted ${bad}`);
  }
  if (encodeAckFrame(new Uint8Array(4), 1) !== null) throw new Error('FAIL: encodeAckFrame accepted a short transferId');
}

async function testDecoderAcceptsAckAndStaysStrict() {
  // A peer's decoder must treat a well-formed ACK as a known frame (and keep
  // running), but still reject a malformed one like any other protocol violation.
  const mk = () => {
    const t = { onChunk: null, onClose: null, onError: null };
    const r = new EpheraReceiver(t);
    const events = [];
    r.onSessionEvent = (e) => events.push(e);
    r.start();
    return { t, r, events };
  };

  const id = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]);

  const ok = mk();
  ok.t.onChunk(encodeAckFrame(id, 16));
  if (ok.r.destroyed) throw new Error('FAIL: decoder destroyed itself on a valid ACK');
  if (ok.events.length !== 1 || ok.events[0].type !== MSG_ACK || ok.events[0].ackedChunks !== 16) {
    throw new Error('FAIL: decoder did not surface the ACK event');
  }

  const sessions = new SessionManager();
  sessions.handleEvent(ok.events[0]);
  if (sessions.getSessionCount() !== 0) throw new Error('FAIL: an ACK created or mutated a session');
  sessions.destroy();

  const bad = mk();
  const tooLong = new Uint8Array(14);
  tooLong.set(encodeAckFrame(id, 16), 0);
  bad.t.onChunk(tooLong);
  if (!bad.r.destroyed) throw new Error('FAIL: decoder accepted a mis-sized ACK frame');
}

export async function runFlowControlTest() {
  console.log('--- STARTING FLOW CONTROL TEST (STAGE 22) ---');

  testAckFrameEncoding();
  await testDecoderAcceptsAckAndStaysStrict();
  await testAckInputIsNotTrusted();
  await testSlowConsumerIsPacedNotAborted();
  await testWithoutWindowStillFailsClosed();
  await testUnackedTailIsKept();

  console.log('--- FLOW CONTROL TEST (STAGE 22) PASSED ---');
}
