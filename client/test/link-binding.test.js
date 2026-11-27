/**
 * EPHERA — Link Binding Test (Stage 25)
 *
 * GOAL:
 * A passphrase key belongs to one connection, one direction and one transfer, and a
 * transfer id is accepted once. This proves the things that used to work and must not:
 *
 * - a frame sent back to the device that made it does not open (echo / reflection);
 * - a frame recorded on an earlier connection does not open (replay);
 * - a transfer id that has ended cannot be started again;
 * - a sender that cannot get its key sends nothing in the clear;
 * - tiny chunks cannot pile up without limit in the receive queue;
 * - a frame the decoder cannot accept is reported, not swallowed.
 */

import { EpheraTransport } from '../transport.js';
import { EpheraSender } from '../sender.js';
import { EpheraReceiver } from '../receiver.js';
import { SessionManager, MAX_ACTIVE_SESSIONS } from '../session/SessionManager.js';
import { TransferSession } from '../session/TransferSession.js';
import {
  createLinkNonce,
  deriveLinkSecret,
  deriveTransferKey,
  encryptChunk,
  decryptChunk,
  encryptMeta,
  decryptMeta,
  encryptReceipt,
  decryptReceipt,
} from '../crypto.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

// Fewer iterations than production: these tests are about which keys match, not about
// how slow the derivation is.
const FAST = { iterations: 10_000 };

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

async function rejects(fn, label) {
  let threw = false;
  try {
    await fn();
  } catch {
    threw = true;
  }
  assert(threw, `${label} should have been rejected`);
}

function makeTransferId(lastByte = null) {
  const id = new Uint8Array(8);
  crypto.getRandomValues(id);
  id[0] &= 0x7f;
  if (lastByte !== null) id[7] = lastByte;
  return id;
}

/** Both ends of one connection, each seeing the nonces from its own side. */
async function connect(passphraseA, passphraseB = passphraseA) {
  const nonceA = createLinkNonce();
  const nonceB = createLinkNonce();
  const secretA = await deriveLinkSecret(passphraseA, nonceA, nonceB, FAST);
  const secretB = await deriveLinkSecret(passphraseB, nonceB, nonceA, FAST);
  return {
    a: {
      outbound: (id) => deriveTransferKey(secretA, nonceA, nonceB, id),
      inbound: (id) => deriveTransferKey(secretA, nonceB, nonceA, id),
    },
    b: {
      outbound: (id) => deriveTransferKey(secretB, nonceB, nonceA, id),
      inbound: (id) => deriveTransferKey(secretB, nonceA, nonceB, id),
    },
  };
}

async function testKeysMatchAcrossTheConnection() {
  const link = await connect('correct horse battery staple');
  const id = makeTransferId();
  const plain = enc.encode('the quick brown fox');

  const sent = await encryptChunk(await link.a.outbound(id), id, 0, plain);
  const opened = await decryptChunk(await link.b.inbound(id), id, 0, sent);
  assert(dec.decode(opened) === 'the quick brown fox', 'the receiver opens what the sender sealed');

  const meta = await encryptMeta(await link.a.outbound(id), id, 0x01, enc.encode('{"v":1}'));
  assert(dec.decode(await decryptMeta(await link.b.inbound(id), id, 0x01, meta)) === '{"v":1}', 'metadata opens');

  // The receipt travels back under the same transfer key.
  const receipt = await encryptReceipt(await link.b.inbound(id), id, 0x01, enc.encode('{"status":"ok"}'));
  const read = await decryptReceipt(await link.a.outbound(id), id, 0x01, receipt);
  assert(dec.decode(read) === '{"status":"ok"}', 'the sender opens the receipt');
}

async function testEchoDoesNotOpen() {
  const link = await connect('correct horse battery staple');
  const id = makeTransferId();
  const sealed = await encryptChunk(await link.a.outbound(id), id, 0, enc.encode('for B only'));

  // A's own frame comes back to A, which looks for something B encrypted.
  await rejects(async () => decryptChunk(await link.a.inbound(id), id, 0, sealed), 'a reflected chunk');

  const proof = await encryptMeta(await link.a.outbound(id), id, 0x01, enc.encode('{"kind":"handshake"}'));
  await rejects(async () => decryptMeta(await link.a.inbound(id), id, 0x01, proof), 'a reflected passphrase proof');

  // An echoed greeting would make both directions one key. It is refused outright.
  const nonce = createLinkNonce();
  await rejects(() => deriveLinkSecret('correct horse battery staple', nonce, nonce.slice(), FAST), 'a peer nonce equal to the local one');
}

async function testReplayFromAnEarlierConnectionDoesNotOpen() {
  const passphrase = 'correct horse battery staple';
  const id = makeTransferId();

  const first = await connect(passphrase);
  const recorded = await encryptChunk(await first.a.outbound(id), id, 0, enc.encode('yesterday'));
  const recordedReceipt = await encryptReceipt(await first.b.inbound(id), id, 0x01, enc.encode('{"status":"ok"}'));

  // Same two people, same passphrase, same transfer id, a new connection.
  const second = await connect(passphrase);
  await rejects(async () => decryptChunk(await second.b.inbound(id), id, 0, recorded), 'a chunk from an earlier connection');
  await rejects(async () => decryptReceipt(await second.a.outbound(id), id, 0x01, recordedReceipt), 'a receipt from an earlier connection');

  // Even if one side could be handed its old nonce again, the other side's is new.
  const staleNonce = createLinkNonce();
  const freshNonce = createLinkNonce();
  const otherFresh = createLinkNonce();
  const before = await deriveLinkSecret(passphrase, staleNonce, freshNonce, FAST);
  const after = await deriveLinkSecret(passphrase, staleNonce, otherFresh, FAST);
  const old = await encryptChunk(await deriveTransferKey(before, staleNonce, freshNonce, id), id, 0, enc.encode('x'));
  await rejects(async () => decryptChunk(await deriveTransferKey(after, staleNonce, otherFresh, id), id, 0, old), 'a chunk replayed against one stale nonce');
}

async function testWrongPassphraseAndWrongTransferDoNotOpen() {
  const id = makeTransferId();
  const other = makeTransferId();

  const mismatched = await connect('correct horse battery staple', 'incorrect horse');
  const sealed = await encryptChunk(await mismatched.a.outbound(id), id, 0, enc.encode('secret'));
  await rejects(async () => decryptChunk(await mismatched.b.inbound(id), id, 0, sealed), 'a chunk under another passphrase');

  const link = await connect('correct horse battery staple');
  const chunk = await encryptChunk(await link.a.outbound(id), id, 0, enc.encode('secret'));
  await rejects(async () => decryptChunk(await link.b.inbound(other), id, 0, chunk), 'a chunk under another transfer key');
}

async function loopback() {
  const transportA = new EpheraTransport();
  const transportB = new EpheraTransport();
  const sentByA = [];
  transportA.onSend = (data) => {
    sentByA.push(data instanceof Uint8Array ? data.slice() : new Uint8Array(data));
    transportB._handleIncoming(data);
  };
  transportB.onSend = (data) => transportA._handleIncoming(data);
  await transportA.open();
  await transportB.open();
  return { transportA, transportB, sentByA };
}

function streamOf(text) {
  const bytes = enc.encode(text);
  let done = false;
  return new ReadableStream({
    pull(controller) {
      if (done) {
        controller.close();
        return;
      }
      done = true;
      controller.enqueue(bytes);
    },
  });
}

async function testSenderUsesTheSuppliedKey() {
  const link = await connect('correct horse battery staple');
  const { transportA, transportB } = await loopback();

  const receiver = new EpheraReceiver(transportB);
  const sessions = new SessionManager();
  receiver.onSessionEvent = (event) => sessions.handleEvent(event);
  receiver.start();

  const received = [];
  sessions.onSession = (session) => {
    // Take the stream now: a short transfer can be over before the key is ready.
    const reader = session.getStream().getReader();
    received.push((async () => {
      const key = await link.b.inbound(session.transferId);
      let text = '';
      let index = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        text += dec.decode(await decryptChunk(key, session.transferId, index++, value));
      }
      return text;
    })());
  };

  const sender = new EpheraSender(transportA, { weight: 1, deriveKey: (id) => link.a.outbound(id) });
  await sender.start(streamOf('bound to this connection'));
  assert((await Promise.all(received))[0] === 'bound to this connection', 'a transfer sent with a supplied key arrives intact');

  receiver.destroy();
  sessions.destroy();
  transportA.destroy();
  transportB.destroy();
}

async function testNoKeyMeansNothingInTheClear() {
  const { transportA, transportB, sentByA } = await loopback();

  const sender = new EpheraSender(transportA, { weight: 1, deriveKey: async () => null });
  await rejects(() => sender.start(streamOf('must never leave unencrypted')), 'a transfer whose key is unavailable');

  const secret = enc.encode('must never leave unencrypted');
  const leaked = sentByA.some((frame) => {
    outer: for (let i = 0; i + secret.length <= frame.length; i++) {
      for (let j = 0; j < secret.length; j++) {
        if (frame[i + j] !== secret[j]) continue outer;
      }
      return true;
    }
    return false;
  });
  assert(!leaked, 'no plaintext frame is sent when the key is unavailable');
  assert(!sentByA.some((frame) => frame[0] === 0x02), 'no CHUNK frame is sent when the key is unavailable');

  transportA.destroy();
  transportB.destroy();
}

function startFrame(id) {
  return { type: 0x01, transferId: id };
}

async function testTransferIdIsAcceptedOnce() {
  const sessions = new SessionManager();
  const refused = [];
  let opened = 0;
  sessions.onSession = () => { opened += 1; };
  sessions.onRefuse = (id, reason) => refused.push(reason);

  const id = makeTransferId();
  sessions.handleEvent(startFrame(id));
  sessions.handleEvent({ type: 0x03, transferId: id, totalChunks: 0 });
  assert(opened === 1 && sessions.getSessionCount() === 0, 'a transfer starts and ends');

  // The same id again, as a recorded transfer played back would be.
  sessions.handleEvent(startFrame(id.slice()));
  assert(opened === 1, 'an ended transfer id does not start a second session');
  assert(refused.length === 1 && refused[0] === 'replayed', `the replay is reported (got ${JSON.stringify(refused)})`);

  // Aborted transfers are remembered as well.
  const aborted = makeTransferId();
  sessions.handleEvent(startFrame(aborted));
  sessions.handleEvent({ type: 0x04, transferId: aborted });
  sessions.handleEvent(startFrame(aborted));
  assert(opened === 2 && refused.length === 2, 'an aborted transfer id is not accepted again');

  // A START for a transfer that is still running is ignored, as before.
  const live = makeTransferId();
  sessions.handleEvent(startFrame(live));
  sessions.handleEvent(startFrame(live));
  assert(opened === 3 && refused.length === 2, 'a duplicate START for a running transfer is ignored');

  sessions.destroy();
}

async function testActiveTransfersAreBounded() {
  const sessions = new SessionManager();
  const refused = [];
  let opened = 0;
  sessions.onSession = () => { opened += 1; };
  sessions.onRefuse = (id, reason) => refused.push(reason);

  for (let i = 0; i < MAX_ACTIVE_SESSIONS + 5; i++) sessions.handleEvent(startFrame(makeTransferId()));
  assert(opened === MAX_ACTIVE_SESSIONS, `at most ${MAX_ACTIVE_SESSIONS} transfers run at once (got ${opened})`);
  assert(refused.length === 5 && refused.every((r) => r === 'too_many_active'), 'the rest are refused');

  sessions.destroy();
}

async function testTinyChunksCannotPileUp() {
  const session = new TransferSession(makeTransferId());
  session.handleStart();
  const reader = session.getStream().getReader();

  // Nobody is reading. A 4 MiB byte bound alone would take millions of empty chunks.
  let accepted = 0;
  for (let i = 0; i < 100000 && !session.destroyed; i++) {
    session.handleChunk(i, new Uint8Array(0));
    if (!session.destroyed) accepted += 1;
  }
  assert(session.destroyed, 'the transfer is aborted instead of queueing without limit');
  assert(accepted <= 2048, `only a bounded number of tiny chunks wait in the queue (got ${accepted})`);
  await rejects(async () => {
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
  }, 'reading an overflowed transfer');
}

async function testInvalidFrameIsReported() {
  const { transportA, transportB } = await loopback();
  const receiver = new EpheraReceiver(transportB);
  const reasons = [];
  let events = 0;
  receiver.onProtocolError = (reason) => reasons.push(reason);
  receiver.onSessionEvent = () => { events += 1; };
  receiver.start();

  await transportA.send(new Uint8Array([0x01, 1, 2, 3, 4, 5, 6, 7, 8]));
  assert(events === 1 && reasons.length === 0, 'a valid frame is decoded');

  await transportA.send(new Uint8Array([0x7f, 1, 2, 3, 4, 5, 6, 7, 8]));
  assert(reasons.length === 1 && reasons[0] === 'unknown frame type', `an invalid frame is reported (got ${JSON.stringify(reasons)})`);
  assert(receiver.destroyed, 'decoding stops');

  await transportA.send(new Uint8Array([0x01, 1, 2, 3, 4, 5, 6, 7, 9]));
  assert(events === 1 && reasons.length === 1, 'nothing is decoded or reported after that');

  transportA.destroy();
  transportB.destroy();
}

export async function runLinkBindingTest() {
  console.log('--- STARTING LINK BINDING TEST (STAGE 25) ---');

  await testKeysMatchAcrossTheConnection();
  await testEchoDoesNotOpen();
  await testReplayFromAnEarlierConnectionDoesNotOpen();
  await testWrongPassphraseAndWrongTransferDoNotOpen();
  await testSenderUsesTheSuppliedKey();
  await testNoKeyMeansNothingInTheClear();
  await testTransferIdIsAcceptedOnce();
  await testActiveTransfersAreBounded();
  await testTinyChunksCannotPileUp();
  await testInvalidFrameIsReported();

  console.log('--- LINK BINDING TEST (STAGE 25) PASSED ---');
}
