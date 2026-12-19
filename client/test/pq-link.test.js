/**
 * EPHERA — Quantum-Safe Link Test (Stage 37)
 *
 * GOAL:
 * The offer and answer of client/pq-link.js give both devices the same 32-byte secret, and
 * anything that tampers with the exchange leaves them with different ones (so nothing
 * opens) or ends it:
 *
 * - an offer answered and finished gives one secret on both sides, new each time;
 * - that secret is the HKDF of both shared secrets, both nonces and the whole exchange,
 *   worked out here again from the parts;
 * - it changes the link's keys: with it, without it, and with another one, each differs;
 * - a changed ML-KEM ciphertext, a changed X25519 key or different nonces give another;
 * - X25519's all-zero point and wrong sizes are refused;
 * - a key the browser fails to make (WebKit on Linux, now and then) is made again, up to
 *   four tries, and a browser that cannot make one at all is not asked twice.
 */

import { makePqOffer, answerPqOffer, finishPqOffer, PQ_OFFER_BYTES, PQ_ANSWER_BYTES } from '../pq-link.js';
import { ML_KEM_768, mlkemDecaps } from '../mlkem.js';
import {
  createLinkNonce,
  compareBytes,
  concatBytes,
  deriveLinkSecret,
  deriveTransferKey,
  encryptMeta,
  decryptMeta,
} from '../crypto.js';

function assert(condition, message) {
  if (!condition) throw new Error(message);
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

const same = (a, b) => a.length === b.length && compareBytes(a, b) === 0;

function nonces() {
  const a = createLinkNonce();
  const b = createLinkNonce();
  return compareBytes(a, b) < 0 ? { low: a, high: b } : { low: b, high: a };
}

async function exchange({ n = nonces(), answerNonces = n, changeAnswer = null } = {}) {
  const { offer, state } = await makePqOffer();
  assert(offer.byteLength === PQ_OFFER_BYTES, 'Offer size');
  const { answer, secret } = await answerPqOffer(offer, answerNonces);
  assert(answer.byteLength === PQ_ANSWER_BYTES, 'Answer size');
  const received = changeAnswer ? changeAnswer(answer.slice()) : answer;
  return { offerer: await finishPqOffer(state, received, n), answerer: secret };
}

async function testBothSidesAgree() {
  const first = await exchange();
  assert(first.offerer.byteLength === 32 && same(first.offerer, first.answerer), 'Both sides have one secret');
  const second = await exchange();
  assert(!same(first.offerer, second.offerer), 'A new exchange gives a new secret');
}

async function testSecretIsTheMix() {
  const n = nonces();
  const { offer, state } = await makePqOffer();
  const dk = state.dk.slice();
  const { answer, secret } = await answerPqOffer(offer, n);
  const mlkem = mlkemDecaps(dk, answer.subarray(0, ML_KEM_768.ctBytes));
  const peer = await crypto.subtle.importKey('raw', answer.subarray(ML_KEM_768.ctBytes), { name: 'X25519' }, false, []);
  const x = new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: peer }, state.x.privateKey, 256));
  const transcript = new Uint8Array(await crypto.subtle.digest('SHA-256', concatBytes(offer, answer)));
  const ikm = await crypto.subtle.importKey('raw', concatBytes(mlkem, x), 'HKDF', false, ['deriveBits']);
  const info = concatBytes(new TextEncoder().encode('ephera/pq/v1'), n.low, n.high, transcript);
  const expected = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info },
    ikm,
    256
  ));
  assert(same(secret, expected), 'The secret is HKDF(ML-KEM || X25519, nonces, transcript)');
}

async function testSecretChangesTheKeys() {
  const local = createLinkNonce();
  const peer = createLinkNonce();
  const transferId = new Uint8Array(8).fill(7);
  const pq = crypto.getRandomValues(new Uint8Array(32));
  const key = async (passphrase, pqSecret) => deriveTransferKey(
    await deriveLinkSecret(passphrase, local, peer, { iterations: 10_000, pqSecret }), local, peer, transferId
  );
  const sealed = await encryptMeta(await key('a-b-c', pq), transferId, 1, new Uint8Array([1, 2, 3]));
  const opens = async (k) => decryptMeta(await k, transferId, 1, sealed).then(() => true, () => false);
  assert(await opens(key('a-b-c', pq.slice())), 'The same passphrase and secret open it');
  assert(!(await opens(key('a-b-c', null))), 'The passphrase alone does not');
  assert(!(await opens(key('a-b-c', crypto.getRandomValues(new Uint8Array(32))))), 'Another secret does not');
  assert(!(await opens(key(null, pq.slice()))), 'The secret without the passphrase does not');
  // Without a passphrase the link secret is the label and the secret, worked out here again.
  const enc = new TextEncoder();
  const link = await crypto.subtle.importKey('raw', concatBytes(enc.encode('ephera/link-pq/v1'), pq), 'HKDF', false, ['deriveKey']);
  const expected = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: concatBytes(enc.encode('ephera/key/v1'), local, peer, transferId) },
    link,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const bare = await encryptMeta(expected, transferId, 1, new Uint8Array([1]));
  assert(await decryptMeta(await key('', pq.slice()), transferId, 1, bare).then(() => true, () => false), 'No passphrase: HKDF of the label and the secret');
}

async function testTamperingGivesAnotherSecret() {
  // ML-KEM's implicit rejection: a changed ciphertext decapsulates to an unrelated secret.
  const ct = await exchange({ changeAnswer: (a) => { a[10] ^= 1; return a; } });
  assert(!same(ct.offerer, ct.answerer), 'A changed ML-KEM ciphertext');

  const x = await exchange({ changeAnswer: (a) => { a[PQ_ANSWER_BYTES - 1] ^= 0x40; return a; } });
  assert(!same(x.offerer, x.answerer), 'A changed X25519 key');

  const n = await exchange({ answerNonces: nonces() });
  assert(!same(n.offerer, n.answerer), 'Different link nonces');
}

async function testBadInputIsRefused() {
  const n = nonces();
  const { offer, state } = await makePqOffer();
  await rejects(() => answerPqOffer(offer.subarray(1), n), 'A short offer');
  const zeroPoint = offer.slice();
  zeroPoint.fill(0, PQ_OFFER_BYTES - 32);
  await rejects(() => answerPqOffer(zeroPoint, n), 'The all-zero X25519 point');

  const { answer } = await answerPqOffer(offer, n);
  await rejects(() => finishPqOffer(state, answer.subarray(1), n), 'A short answer');
}

// The browser's key maker, failing with `name` the first `times` calls.
async function withFailingKeys(name, times, fn) {
  const subtle = globalThis.crypto.subtle;
  const real = subtle.generateKey;
  let calls = 0;
  subtle.generateKey = (...args) => {
    calls += 1;
    return calls <= times ? Promise.reject(new DOMException('refused', name)) : real.apply(subtle, args);
  };
  try {
    await fn();
  } finally {
    delete subtle.generateKey;
  }
  return calls;
}

async function testKeyFailureIsRetried() {
  let x;
  const calls = await withFailingKeys('OperationError', 3, async () => {
    x = await exchange();
  });
  assert(calls === 5, 'Three refusals, then the offer\'s key and the answer\'s');
  assert(same(x.offerer, x.answerer), 'A key made on a later try works like any other');

  assert(await withFailingKeys('OperationError', 4, () => rejects(makePqOffer, 'Four refusals')) === 4, 'Four tries at most');
  assert(await withFailingKeys('NotSupportedError', 1, () => rejects(makePqOffer, 'No X25519')) === 1, 'No X25519: one try');
}

export async function runPqLinkTest() {
  console.log('--- STARTING QUANTUM-SAFE LINK TEST (STAGE 37) ---');

  await testBothSidesAgree();
  await testSecretIsTheMix();
  await testSecretChangesTheKeys();
  await testTamperingGivesAnotherSecret();
  await testBadInputIsRefused();
  await testKeyFailureIsRetried();

  console.log('--- QUANTUM-SAFE LINK TEST (STAGE 37) PASSED ---');
}
