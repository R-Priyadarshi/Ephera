/**
 * EPHERA — Resume after a dropped connection (Stage 26)
 *
 * COVERS:
 * 1. Resume metadata: what is accepted, what is refused.
 * 2. The receiver's decision: continue, start fresh, confirm again, or refuse.
 * 3. The sender counts the bytes the receiver confirmed (ACKs), never more than it
 *    sent, and remembers the count after the link is gone.
 * 4. A link that closes under a transfer is told apart from a cancel.
 * 5. META carries the file id and, for a resumed transfer, offset and total.
 * 6. Download mode can cut a half-received file back to the resume point, and gives
 *    the freed bytes back to the budget.
 * 7. End to end over a loopback link: cut off mid-file, continue from the confirmed
 *    offset on a new link under a new key, and the file comes out byte-identical.
 */

import { EpheraTransport } from '../transport.js';
import { EpheraSender } from '../sender.js';
import { EpheraReceiver, encodeAckFrame } from '../receiver.js';
import { SessionManager } from '../session/SessionManager.js';
import { DownloadBudget, MemoryDownloadSink } from '../download-sink.js';
import {
  createLinkNonce,
  deriveLinkSecret,
  deriveTransferKey,
  decryptChunk,
  decryptMeta,
} from '../crypto.js';
import { DEFAULT_FEATURES, FEATURE_RESUME } from '../capabilities.js';
import { createFileId, isFileId, readResumeFields, planInboundResume } from '../resume.js';

const CHUNK_BYTES = 64 * 1024 - 13;
const FID = '00112233445566778899aabbccddeeff';
const KDF_ITERATIONS = 1000;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function throwsWith(fn, label) {
  let threw = false;
  try { fn(); } catch { threw = true; }
  assert(threw, `FAIL: ${label} should be refused`);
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

// What the transport does when its data channel closes: tell the listeners, then tear down.
function dropLink(...transports) {
  for (const t of transports) {
    try { t._emit('close'); } catch {}
    try { t.destroy(); } catch {}
  }
}

function patternBytes(length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + (i >>> 8) * 7 + 5) & 0xff;
  return out;
}

function streamOf(bytes, pieceBytes = 96 * 1024) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(bytes.byteLength, offset + pieceBytes);
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  });
}

async function blobBytes(blob) {
  return new Uint8Array(await blob.arrayBuffer());
}

function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

function testMetadataRules() {
  assert(DEFAULT_FEATURES.includes(FEATURE_RESUME), 'FAIL: resume-v1 must be advertised');

  const id = createFileId();
  assert(isFileId(id), 'FAIL: createFileId must produce a valid id');
  assert(createFileId() !== id, 'FAIL: file ids must not repeat');
  assert(!isFileId('abc') && !isFileId(`${FID}0`) && !isFileId(FID.toUpperCase()) && !isFileId(null), 'FAIL: malformed file ids must be rejected');

  assert(readResumeFields({ v: 1, name: 'a' }, 10) === null, 'FAIL: a transfer without a file id has no resume fields');
  assert(readResumeFields({ fid: 'nope', off: 0, total: 10 }, 10) === null, 'FAIL: an invalid file id means no resume fields');

  const fresh = readResumeFields({ fid: FID }, 100);
  assert(fresh && fresh.offset === 0 && fresh.total === 100 && fresh.resumed === false, 'FAIL: fresh transfer fields');

  const resumed = readResumeFields({ fid: FID, off: 40, total: 100 }, 60);
  assert(resumed && resumed.offset === 40 && resumed.total === 100 && resumed.resumed === true, 'FAIL: resumed transfer fields');

  const fromZero = readResumeFields({ fid: FID, off: 0, total: 100 }, 100);
  assert(fromZero && fromZero.offset === 0 && fromZero.resumed === true, 'FAIL: a restart from zero is still a resumed transfer');

  throwsWith(() => readResumeFields({ fid: FID, off: 40 }, 60), 'offset without total');
  throwsWith(() => readResumeFields({ fid: FID, total: 100 }, 60), 'total without offset');
  throwsWith(() => readResumeFields({ fid: FID, off: -1, total: 100 }, 101), 'negative offset');
  throwsWith(() => readResumeFields({ fid: FID, off: 1.5, total: 100 }, 98.5), 'fractional offset');
  throwsWith(() => readResumeFields({ fid: FID, off: 40, total: 100 }, 61), 'offset + size beyond total');
  throwsWith(() => readResumeFields({ fid: FID, off: 40, total: 100 }, 59), 'offset + size short of total');
  throwsWith(() => readResumeFields({ fid: FID, off: 40, total: 100 }, null), 'resumed transfer without size');
  throwsWith(() => readResumeFields({ fid: FID, off: '40', total: 100 }, 60), 'offset that is not a number');
}

function testReceiverDecisions() {
  const fields = (off, total, resumed = true) => ({ fileId: FID, offset: off, total, resumed });

  assert(planInboundResume(null).action === 'fresh', 'FAIL: no fields -> fresh');
  assert(planInboundResume(fields(0, 100, false)).action === 'fresh', 'FAIL: new file -> fresh');
  assert(planInboundResume(fields(0, 100)).action === 'fresh', 'FAIL: restart from zero with nothing kept -> fresh');

  const partial = { totalBytes: 100, writtenBytes: 70 };
  const at50 = planInboundResume(fields(50, 100), { partial });
  assert(at50.action === 'resume' && at50.offset === 50, 'FAIL: offset behind what was written -> resume there');
  assert(planInboundResume(fields(70, 100), { partial }).action === 'resume', 'FAIL: offset equal to what was written -> resume');
  assert(planInboundResume(fields(0, 100), { partial }).action === 'resume', 'FAIL: restart from zero continues into the kept file');

  // The receiver never accepts a gap: an offset past what it holds would leave bytes
  // it never received in the middle of the file.
  const gap = planInboundResume(fields(71, 100), { partial });
  assert(gap.action === 'refuse' && gap.dropPartial === true, 'FAIL: offset past what was written -> refuse and drop');

  const otherSize = planInboundResume(fields(50, 120), { partial });
  assert(otherSize.action === 'refuse' && otherSize.dropPartial === true, 'FAIL: a different total is a different file');

  assert(planInboundResume(fields(50, 100)).action === 'refuse', 'FAIL: offset with nothing kept -> refuse');

  const completed = { totalBytes: 100 };
  assert(planInboundResume(fields(90, 100), { completed }).action === 'already', 'FAIL: completed file -> confirm again');
  assert(planInboundResume(fields(0, 100), { completed }).action === 'already', 'FAIL: completed file resent from zero -> confirm again');
  assert(planInboundResume(fields(0, 100, false), { completed }).action === 'fresh', 'FAIL: a new transfer is never mistaken for a completed one');
  assert(planInboundResume(fields(90, 120), { completed }).action === 'refuse', 'FAIL: completed with a different total -> refuse');
}

async function testSenderCountsConfirmedBytes() {
  const { a, b } = await createLoopback();
  const sender = new EpheraSender(a, { flowWindowChunks: 8, meta: { name: 'f.bin', size: 20 * CHUNK_BYTES, fid: FID } });

  // Receiver side: count what arrives, acknowledge by hand.
  let chunksSeen = 0;
  b.addEventListener('chunk', (frame) => {
    if ((frame[0] & 0xff) === 0x02) chunksSeen += 1;
  });

  const done = sender.start(streamOf(patternBytes(20 * CHUNK_BYTES), CHUNK_BYTES)).then(() => 'done', (err) => err);
  const transferId = sender.transferId.slice();
  const ack = (n) => {
    try { sender.handleAck(n); } catch {}
  };

  // The window is 8: the sender parks there until something is acknowledged.
  for (let i = 0; i < 200 && chunksSeen < 8; i++) await sleep(5);
  await sleep(30);
  assert(chunksSeen === 8, `FAIL: sender should park on the window (saw ${chunksSeen} chunks)`);
  assert(sender.ackedBytes === 0, 'FAIL: nothing is confirmed before the first ACK');

  ack(3);
  assert(sender.ackedBytes === 3 * CHUNK_BYTES, `FAIL: 3 chunks confirmed should be ${3 * CHUNK_BYTES} bytes, got ${sender.ackedBytes}`);

  // Stale, negative, fractional and absurd ACKs change nothing or are clamped to what was sent.
  ack(2);
  ack(-5);
  ack(2.5);
  assert(sender.ackedBytes === 3 * CHUNK_BYTES, 'FAIL: a stale or malformed ACK must not move the confirmed count');

  for (let i = 0; i < 200 && chunksSeen < 11; i++) await sleep(5);
  await sleep(30);
  const sentSoFar = chunksSeen;
  ack(1_000_000);
  assert(sender.ackedBytes <= sentSoFar * CHUNK_BYTES + CHUNK_BYTES, 'FAIL: an oversized ACK must be clamped to what was sent');
  const confirmedBeforeDrop = sender.ackedBytes;
  assert(confirmedBeforeDrop > 3 * CHUNK_BYTES, 'FAIL: the clamped ACK should still advance the count');

  // The link closes under the transfer.
  assert(sender.linkLost === false, 'FAIL: linkLost must start false');
  dropLink(a, b);
  const outcome = await done;
  assert(outcome !== 'done', 'FAIL: a transfer whose link closed must not report success');
  assert(sender.linkLost === true, 'FAIL: a closed link must be reported as link loss');
  assert(sender.ackedBytes === confirmedBeforeDrop, 'FAIL: the confirmed count must survive teardown');
  assert(encodeAckFrame(transferId, 1), 'sanity: ack frame encodes');
}

async function testCancelIsNotLinkLoss() {
  const { a, b } = await createLoopback();
  const sender = new EpheraSender(a, { flowWindowChunks: 4, meta: { name: 'f.bin', size: 10 * CHUNK_BYTES } });
  const done = sender.start(streamOf(patternBytes(10 * CHUNK_BYTES), CHUNK_BYTES)).then(() => 'done', (err) => err);
  await sleep(40);
  sender.cancel('Transfer cancelled by sender');
  await done;
  assert(sender.linkLost === false, 'FAIL: a cancel must not be reported as link loss');
  a.destroy();
  b.destroy();
}

async function testNoWindowNoConfirmedBytes() {
  // Without a negotiated flow window the receiver sends no ACKs: nothing is ever
  // confirmed, so a resume would start from zero.
  const { a, b } = await createLoopback();
  const sender = new EpheraSender(a, { meta: { name: 'f.bin', size: 3 * CHUNK_BYTES } });
  await sender.start(streamOf(patternBytes(3 * CHUNK_BYTES), CHUNK_BYTES));
  assert(sender.ackedBytes === 0, 'FAIL: no window -> no confirmed bytes');
  a.destroy();
  b.destroy();
}

async function testDownloadSinkTruncate() {
  const budget = new DownloadBudget(4 * 1024 * 1024);
  const sink = new MemoryDownloadSink(budget, { flushBytes: 64 * 1024 });
  const data = patternBytes(300 * 1024);
  for (let off = 0; off < data.byteLength; off += 50 * 1024) {
    sink.write(data.subarray(off, Math.min(data.byteLength, off + 50 * 1024)));
  }
  assert(budget.heldBytes === data.byteLength, 'FAIL: budget should hold what was written');

  throwsWith(() => sink.truncate(data.byteLength + 1), 'keeping more than was received');
  throwsWith(() => sink.truncate(-1), 'negative length');
  throwsWith(() => sink.truncate(1.5), 'fractional length');

  const keep = 123_457;
  sink.truncate(keep);
  assert(sink.bytes === keep, 'FAIL: sink should report the kept length');
  assert(budget.heldBytes === keep, 'FAIL: truncated bytes must go back to the budget');

  // Write the rest again from the resume point.
  sink.write(data.subarray(keep));
  const held = sink.finish('application/octet-stream');
  assert(held.bytes === data.byteLength, 'FAIL: finished size mismatch');
  assert(sameBytes(await blobBytes(held.blob), data), 'FAIL: truncate + rewrite must reproduce the file exactly');
  held.release();
  assert(budget.heldBytes === 0, 'FAIL: release must return everything to the budget');

  const empty = new MemoryDownloadSink(budget);
  empty.write(data.subarray(0, 1000));
  empty.truncate(0);
  assert(empty.bytes === 0 && budget.heldBytes === 0, 'FAIL: truncate(0) must drop everything');
  empty.abort();
}

/**
 * One transfer over a loopback link in passphrase mode, received into `sink`.
 * `dropAfterChunks`: cut the link once the receiver has stored that many chunks.
 */
async function runBoundTransfer({ data, meta, sink, dropAfterChunks = 0, passphrase }) {
  const { a, b } = await createLoopback();
  const nonceA = createLinkNonce();
  const nonceB = createLinkNonce();
  const secretA = await deriveLinkSecret(passphrase, nonceA, nonceB, { iterations: KDF_ITERATIONS });
  const secretB = await deriveLinkSecret(passphrase, nonceB, nonceA, { iterations: KDF_ITERATIONS });

  const receiver = new EpheraReceiver(b);
  const sessions = new SessionManager();
  receiver.onSessionEvent = (event) => sessions.handleEvent(event);

  const result = { meta: null, stored: 0, linkLost: false, transferId: null };
  const received = new Promise((resolve) => {
    sessions.onSession = (session) => {
      const reader = session.getStream().getReader();
      let metaEvent = null;
      session.onMeta = (e) => { metaEvent = e; };
      (async () => {
        try {
          const key = await deriveTransferKey(secretB, nonceA, nonceB, session.transferId);
          let next = await reader.read();
          if (!metaEvent) metaEvent = session.getMeta();
          const plain = await decryptMeta(key, session.transferId, metaEvent.flags, metaEvent.meta);
          result.meta = JSON.parse(new TextDecoder().decode(plain));
          let index = 0;
          while (!next.done) {
            const out = await decryptChunk(key, session.transferId, index, next.value);
            index += 1;
            sink.write(out);
            result.stored += out.byteLength;
            b.send(encodeAckFrame(session.transferId, index)).catch(() => {});
            if (dropAfterChunks && index === dropAfterChunks) {
              // Let the ACK reach the sender, then the network goes away.
              await sleep(20);
              dropLink(a, b);
              sessions.handleClose();
            }
            next = await reader.read();
          }
          resolve('complete');
        } catch (err) {
          resolve(err && err.message ? err.message : 'failed');
        }
      })();
    };
  });
  receiver.start();

  const sender = new EpheraSender(a, {
    flowWindowChunks: 8,
    deriveKey: (id) => deriveTransferKey(secretA, nonceA, nonceB, id),
    meta,
  });
  a.addEventListener('chunk', (frame) => {
    if ((frame[0] & 0xff) !== 0x06 || frame.byteLength !== 13) return;
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    sender.handleAck(view.getUint32(9));
  });

  const sendOutcome = await sender.start(streamOf(data)).then(() => 'sent', (err) => (err && err.message) || 'failed');
  const receiveOutcome = await received;
  result.linkLost = sender.linkLost;
  result.ackedBytes = sender.ackedBytes;
  result.sendOutcome = sendOutcome;
  result.receiveOutcome = receiveOutcome;
  try { a.destroy(); } catch {}
  try { b.destroy(); } catch {}
  return result;
}

async function testResumeEndToEnd() {
  const passphrase = 'resume-test-passphrase';
  const file = patternBytes(1_400_000);
  const budget = new DownloadBudget(8 * 1024 * 1024);
  const sink = new MemoryDownloadSink(budget, { flushBytes: 128 * 1024 });

  // First connection: cut off after the receiver stored 6 chunks.
  const first = await runBoundTransfer({
    data: file,
    meta: { name: 'movie.bin', size: file.byteLength, fid: FID },
    sink,
    dropAfterChunks: 6,
    passphrase,
  });
  assert(first.meta && first.meta.fid === FID, 'FAIL: META must carry the file id');
  assert(first.meta.off === undefined && first.meta.total === undefined, 'FAIL: a first transfer states no offset');
  assert(first.linkLost === true, 'FAIL: the sender must see the link loss');
  assert(first.sendOutcome !== 'sent', 'FAIL: a cut-off transfer must not report success');
  assert(first.receiveOutcome === 'channel closed', `FAIL: receiver should see the channel close, got "${first.receiveOutcome}"`);
  assert(first.stored > 0 && first.stored < file.byteLength, 'FAIL: the first attempt should be partial');

  // The sender continues from what was confirmed; that can be less than what arrived.
  const offset = first.ackedBytes;
  assert(offset > 0, 'FAIL: some bytes should have been confirmed before the drop');
  assert(offset <= first.stored, `FAIL: confirmed (${offset}) can never exceed stored (${first.stored})`);

  const fields = readResumeFields({ fid: FID, off: offset, total: file.byteLength }, file.byteLength - offset);
  const plan = planInboundResume(fields, { partial: { totalBytes: file.byteLength, writtenBytes: first.stored } });
  assert(plan.action === 'resume' && plan.offset === offset, 'FAIL: receiver should agree to continue at the confirmed offset');
  sink.truncate(plan.offset);

  // Second connection: new link nonces, so a new link secret and new transfer key.
  const second = await runBoundTransfer({
    data: file.subarray(offset),
    meta: { name: 'movie.bin', size: file.byteLength - offset, fid: FID, off: offset, total: file.byteLength },
    sink,
    passphrase,
  });
  assert(second.meta.fid === FID && second.meta.off === offset && second.meta.total === file.byteLength, 'FAIL: resumed META must state file id, offset and total');
  assert(second.meta.size === file.byteLength - offset, 'FAIL: resumed META size must be the bytes of this transfer');
  assert(second.sendOutcome === 'sent' && second.receiveOutcome === 'complete', `FAIL: resumed transfer should complete (${second.sendOutcome}/${second.receiveOutcome})`);
  assert(second.linkLost === false, 'FAIL: a completed transfer is not a link loss');

  const held = sink.finish('application/octet-stream');
  assert(held.bytes === file.byteLength, `FAIL: resumed file size ${held.bytes} != ${file.byteLength}`);
  assert(sameBytes(await blobBytes(held.blob), file), 'FAIL: resumed file must be byte-identical to the original');
  held.release();
  assert(budget.heldBytes === 0, 'FAIL: budget must be empty after release');
}

export async function runResumeTest() {
  console.log('--- STARTING RESUME TEST ---');
  testMetadataRules();
  testReceiverDecisions();
  await testSenderCountsConfirmedBytes();
  await testCancelIsNotLinkLoss();
  await testNoWindowNoConfirmedBytes();
  await testDownloadSinkTruncate();
  await testResumeEndToEnd();
  console.log('--- RESUME TEST PASSED ---');
}
