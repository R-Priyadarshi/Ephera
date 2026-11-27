/**
 * EPHERA — Download Sink Test (Stage 23)
 *
 * GOAL:
 * Download mode is the one place received bytes are held instead of streamed
 * through. Prove that it is bounded, that it gives memory back, and that the
 * file it hands over is byte-identical to what arrived.
 */

import {
  DownloadBudget,
  DownloadBudgetExceededError,
  MemoryDownloadSink,
  pickDownloadBudgetBytes,
  DEFAULT_BUDGET_BYTES,
  MIN_BUDGET_BYTES,
  MAX_BUDGET_BYTES,
} from '../download-sink.js';

const MIB = 1024 * 1024;

function pattern(bytes, seed = 0) {
  const u8 = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) u8[i] = (i * 31 + seed) & 0xff;
  return u8;
}

function expectThrow(fn, check, label) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  if (!err) throw new Error(`FAIL: ${label} did not throw`);
  if (check && !check(err)) throw new Error(`FAIL: ${label} threw the wrong error (${err.name}: ${err.message})`);
}

async function testRoundTripIsByteExact() {
  const budget = new DownloadBudget(8 * MIB);
  // A small flush size forces many Blob parts plus a ragged tail.
  const sink = new MemoryDownloadSink(budget, { flushBytes: 100 * 1024 });

  const chunks = [pattern(64 * 1024, 1), pattern(64 * 1024, 2), pattern(1, 3), pattern(37_123, 4), pattern(64 * 1024, 5)];
  let total = 0;
  for (const c of chunks) {
    sink.write(c);
    total += c.byteLength;
  }
  sink.write(new Uint8Array(0)); // empty writes are ignored

  if (sink.bytes !== total) throw new Error(`FAIL: sink counted ${sink.bytes} bytes, expected ${total}`);
  if (budget.heldBytes !== total) throw new Error('FAIL: budget does not reflect bytes held while receiving');

  const held = sink.finish('application/pdf');
  if (held.bytes !== total || held.blob.size !== total) throw new Error('FAIL: finished file has the wrong size');
  if (held.blob.type !== 'application/pdf') throw new Error('FAIL: blob type was not applied');

  const out = new Uint8Array(await held.blob.arrayBuffer());
  let offset = 0;
  for (const c of chunks) {
    for (let i = 0; i < c.byteLength; i++) {
      if (out[offset + i] !== c[i]) throw new Error(`FAIL: byte mismatch at offset ${offset + i}`);
    }
    offset += c.byteLength;
  }

  // A finished file stays reserved until it is released, exactly once.
  if (budget.heldBytes !== total) throw new Error('FAIL: finished file was not kept in the budget');
  held.release();
  held.release();
  if (budget.heldBytes !== 0) throw new Error(`FAIL: release did not return the bytes (held ${budget.heldBytes})`);
  if (!held.released) throw new Error('FAIL: released flag not set');

  expectThrow(() => sink.write(pattern(1)), null, 'write after finish');
  expectThrow(() => sink.finish(), null, 'finish twice');
}

function testBudgetIsEnforcedWhileStreaming() {
  const budget = new DownloadBudget(1 * MIB);
  const sink = new MemoryDownloadSink(budget);

  // The sender's declared size is never trusted: the limit holds on real bytes.
  for (let i = 0; i < 16; i++) sink.write(pattern(64 * 1024, i)); // exactly 1 MiB
  expectThrow(
    () => sink.write(pattern(1)),
    (e) => e instanceof DownloadBudgetExceededError && e.code === 'EPHERA_DOWNLOAD_LIMIT' && e.limitBytes === 1 * MIB,
    'write past the budget'
  );
  if (sink.bytes !== 1 * MIB) throw new Error('FAIL: a rejected write was still counted');
  if (budget.heldBytes !== 1 * MIB) throw new Error('FAIL: a rejected write changed the budget');

  // Aborting gives everything back, and is idempotent.
  sink.abort();
  sink.abort();
  if (budget.heldBytes !== 0) throw new Error('FAIL: abort did not return the bytes');
  expectThrow(() => sink.write(pattern(1)), null, 'write after abort');
}

function testBudgetIsSharedAcrossFiles() {
  const budget = new DownloadBudget(1 * MIB);
  const first = new MemoryDownloadSink(budget);
  first.write(pattern(700 * 1024));
  const held = first.finish();

  // A finished-but-not-removed file still occupies the budget.
  if (budget.canHold(400 * 1024)) throw new Error('FAIL: budget ignored a held file');
  const second = new MemoryDownloadSink(budget);
  expectThrow(() => second.write(pattern(400 * 1024)), (e) => e instanceof DownloadBudgetExceededError, 'second file over the shared budget');
  second.abort();

  held.release();
  if (!budget.canHold(400 * 1024)) throw new Error('FAIL: releasing a held file did not free the budget');
  const third = new MemoryDownloadSink(budget);
  third.write(pattern(400 * 1024));
  third.abort();

  budget.take(123);
  budget.reset();
  if (budget.heldBytes !== 0 || budget.freeBytes !== 1 * MIB) throw new Error('FAIL: reset did not clear the budget');
  budget.release(10 * MIB);
  if (budget.heldBytes !== 0) throw new Error('FAIL: budget went negative');
  if (budget.take(-5) !== true || budget.heldBytes !== 0) throw new Error('FAIL: nonsense amounts must be no-ops');
}

function testBudgetSizing() {
  if (pickDownloadBudgetBytes(null) !== DEFAULT_BUDGET_BYTES) throw new Error('FAIL: default budget without a navigator');
  if (pickDownloadBudgetBytes({}) !== DEFAULT_BUDGET_BYTES) throw new Error('FAIL: default budget without a memory hint');
  if (pickDownloadBudgetBytes({ deviceMemory: 0.25 }) !== MIN_BUDGET_BYTES) throw new Error('FAIL: tiny devices get the floor');
  if (pickDownloadBudgetBytes({ deviceMemory: 2 }) !== 512 * MIB) throw new Error('FAIL: 2 GiB device should get 512 MiB');
  if (pickDownloadBudgetBytes({ deviceMemory: 4 }) !== 1024 * MIB) throw new Error('FAIL: 4 GiB device should get 1 GiB');
  if (pickDownloadBudgetBytes({ deviceMemory: 8 }) !== MAX_BUDGET_BYTES) throw new Error('FAIL: large devices are capped');
  if (pickDownloadBudgetBytes({ deviceMemory: 'lots' }) !== DEFAULT_BUDGET_BYTES) throw new Error('FAIL: junk hint must fall back');
  if (new DownloadBudget(-1).limitBytes !== DEFAULT_BUDGET_BYTES) throw new Error('FAIL: invalid limit must fall back');
  expectThrow(() => new MemoryDownloadSink({}), null, 'sink without a real budget');
}

async function testHeapStaysFlatWhileCollecting() {
  if (typeof globalThis.gc !== 'function') return;
  // 96 MiB through a sink must not leave ~96 MiB of Uint8Arrays on the JS heap:
  // chunks are folded into Blob parts and dropped.
  const budget = new DownloadBudget(128 * MIB);
  const sink = new MemoryDownloadSink(budget);
  globalThis.gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 96 * 16; i++) sink.write(new Uint8Array(64 * 1024));
  globalThis.gc();
  const during = process.memoryUsage().heapUsed;
  if (during - before > 24 * MIB) {
    throw new Error(`FAIL: JS heap grew by ${Math.round((during - before) / MIB)} MiB while collecting 96 MiB`);
  }
  const held = sink.finish();
  if (held.blob.size !== 96 * MIB) throw new Error('FAIL: collected size mismatch');
  held.release();
}

export async function runDownloadSinkTest() {
  console.log('--- STARTING DOWNLOAD SINK TEST (STAGE 23) ---');

  await testRoundTripIsByteExact();
  testBudgetIsEnforcedWhileStreaming();
  testBudgetIsSharedAcrossFiles();
  testBudgetSizing();
  await testHeapStaysFlatWhileCollecting();

  console.log('--- DOWNLOAD SINK TEST (STAGE 23) PASSED ---');
}
