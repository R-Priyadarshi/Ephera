// Stage 37: a secret two devices agree on that a recording of their connection does not
// give away, even to someone who can later break X25519 with a quantum computer.
//
// ML-KEM-768 (FIPS 203, client/mlkem.js) and X25519 run side by side and both results
// are mixed, so the secret is as strong as the stronger of the two: X25519 still holds if
// a flaw is ever found in the newer ML-KEM, and ML-KEM holds against the quantum computer.
// It all travels over the data channel, inside WebRTC's own encryption, never through
// the server.
//
// The device with the lower link nonce offers: an ML-KEM encapsulation key and an X25519
// public key. The other answers: an ML-KEM ciphertext and its own X25519 public key. Both
// then mix the two shared secrets with both nonces and a hash of everything sent, and the
// 32 bytes that come out join the link secret (client/crypto.js).

import { ML_KEM_768, mlkemKeyGen, mlkemEncaps, mlkemDecaps } from './mlkem.js';

const X25519_BYTES = 32;
const SECRET_BYTES = 32;
const LABEL = new TextEncoder().encode('ephera/pq/v1');

export const PQ_OFFER_BYTES = ML_KEM_768.ekBytes + X25519_BYTES;
export const PQ_ANSWER_BYTES = ML_KEM_768.ctBytes + X25519_BYTES;

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const BASE_POINT = Uint8Array.of(9, ...new Uint8Array(31));

// The public key is worked out from the private one rather than exported: WebKit on Linux
// exports a value that is not the key it derives with, and every engine derives correctly.
async function x25519Pair() {
  const { privateKey } = await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
  return { privateKey, publicKey: await x25519(privateKey, BASE_POINT) };
}

// The browser refuses a point of small order (the all-zero result), as the WebCrypto
// standard asks; that refusal ends the exchange.
async function x25519(privateKey, peerPublicKey) {
  const peer = await crypto.subtle.importKey('raw', peerPublicKey, { name: 'X25519' }, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: peer }, privateKey, 256));
}

async function combine(mlkemSecret, xSecret, nonces, offer, answer) {
  const material = concat(mlkemSecret, xSecret);
  try {
    const key = await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveBits']);
    const transcript = new Uint8Array(await crypto.subtle.digest('SHA-256', concat(offer, answer)));
    const bits = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: concat(LABEL, nonces.low, nonces.high, transcript) },
      key,
      SECRET_BYTES * 8
    );
    return new Uint8Array(bits);
  } finally {
    material.fill(0);
    mlkemSecret.fill(0);
    xSecret.fill(0);
  }
}

function checkLength(bytes, length, what) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) throw new Error(`Invalid ${what}`);
}

/** The offering side: what to send, and what it keeps to read the answer. */
export async function makePqOffer() {
  const { ek, dk } = mlkemKeyGen();
  const x = await x25519Pair();
  return { offer: concat(ek, x.publicKey), state: { dk, x, offer: concat(ek, x.publicKey) } };
}

/** The answering side: its answer, and the secret. `nonces`: `{ low, high }` link nonces. */
export async function answerPqOffer(offer, nonces) {
  checkLength(offer, PQ_OFFER_BYTES, 'offer');
  const { ct, ss } = mlkemEncaps(offer.subarray(0, ML_KEM_768.ekBytes));
  const x = await x25519Pair();
  const xSecret = await x25519(x.privateKey, offer.subarray(ML_KEM_768.ekBytes));
  const answer = concat(ct, x.publicKey);
  return { answer, secret: await combine(ss, xSecret, nonces, offer, answer) };
}

/** The offering side, once the answer is in: the same secret. */
export async function finishPqOffer(state, answer, nonces) {
  checkLength(answer, PQ_ANSWER_BYTES, 'answer');
  try {
    const ss = mlkemDecaps(state.dk, answer.subarray(0, ML_KEM_768.ctBytes));
    const xSecret = await x25519(state.x.privateKey, answer.subarray(ML_KEM_768.ctBytes));
    return await combine(ss, xSecret, nonces, state.offer, answer);
  } finally {
    state.dk.fill(0);
  }
}
