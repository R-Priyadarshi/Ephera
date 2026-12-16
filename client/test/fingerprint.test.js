/**
 * EPHERA — Fingerprint Test (Stage 37)
 *
 * GOAL:
 * Both devices show the same short fingerprint for a file only when they hold the same
 * bytes, and only the other device of this connection can tell this one what it holds:
 *
 * - the SHA-256 here matches the published test vectors and WebCrypto's, however the
 *   input is split, and a file is read across slice boundaries without a byte lost;
 * - a sealed fingerprint opens only for its file, on its connection, in its direction;
 * - the link secret takes the quantum-safe secret, with or without a passphrase, and
 *   gives a different key with it than without.
 */

import { Sha256, digestBlob } from '../sha256.js';
import {
  createLinkNonce,
  deriveLinkSecret,
  deriveTransferKey,
  deriveFingerprintKey,
  sealFingerprint,
  openFingerprint,
  encryptChunk,
  decryptChunk,
  SEALED_FINGERPRINT_BYTES,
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

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const text = (s) => new TextEncoder().encode(s);

async function webDigest(bytes) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

function randomBytes(n) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  return out;
}

// FIPS 180-4 examples (NIST CSRC "SHA256.pdf"), including the million-a long message.
async function testPublishedVectors() {
  const vectors = [
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
  ];
  for (const [input, expected] of vectors) {
    assert(hex(new Sha256().update(text(input)).digest()) === expected, `SHA-256 of "${input.slice(0, 8)}"`);
  }
  const million = new Sha256();
  const a = text('a'.repeat(1000));
  for (let i = 0; i < 1000; i++) million.update(a);
  assert(hex(million.digest()) === 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0', 'SHA-256 of a million a');
}

// Every length around the 55/56/64-byte padding edges, and big inputs in random pieces.
async function testAnySplitGivesTheSameDigest() {
  for (let len = 0; len <= 200; len++) {
    const bytes = randomBytes(len);
    assert(hex(new Sha256().update(bytes).digest()) === await webDigest(bytes), `length ${len}`);
  }
  for (let round = 0; round < 20; round++) {
    const bytes = randomBytes(1 + Math.floor(Math.random() * 300000));
    const hash = new Sha256();
    for (let at = 0; at < bytes.length;) {
      const step = Math.floor(Math.random() * 1000);
      hash.update(bytes.subarray(at, at + step));
      at += step;
    }
    assert(hex(hash.digest()) === await webDigest(bytes), `${bytes.length} bytes in random pieces`);
  }
  const once = new Sha256();
  once.digest();
  await rejects(async () => once.digest(), 'A second digest');
  await rejects(async () => once.update(text('x')), 'Data after the digest');
}

async function testFileAcrossSlices() {
  const slice = 4 * 1024 * 1024;
  for (const size of [0, 1, slice - 1, slice, slice + 1, 2 * slice + 5]) {
    const bytes = randomBytes(size);
    assert(hex(await digestBlob(new Blob([bytes]))) === await webDigest(bytes), `a file of ${size} bytes`);
  }
}

async function link() {
  const a = createLinkNonce();
  const b = createLinkNonce();
  const pqSecret = randomBytes(32);
  const secretA = await deriveLinkSecret('', a, b, { pqSecret });
  const secretB = await deriveLinkSecret('', b, a, { pqSecret });
  return { a, b, pqSecret, secretA, secretB };
}

async function testSealedFingerprintOpensOnlyWhereItBelongs() {
  const { a, b, secretA, secretB } = await link();
  const fileId = randomBytes(16);
  const digest = randomBytes(32);

  const sealed = await sealFingerprint(await deriveFingerprintKey(secretA, a, b), fileId, digest);
  assert(sealed.byteLength === SEALED_FINGERPRINT_BYTES, 'Sealed fingerprint size');

  const opened = await openFingerprint(await deriveFingerprintKey(secretB, a, b), fileId, sealed);
  assert(hex(opened) === hex(digest), 'The other device reads the fingerprint');

  await rejects(async () => openFingerprint(await deriveFingerprintKey(secretB, a, b), randomBytes(16), sealed), 'Another file');
  await rejects(async () => openFingerprint(await deriveFingerprintKey(secretA, b, a), fileId, sealed), 'Sent back to its sender');

  const earlier = await link();
  await rejects(async () => openFingerprint(await deriveFingerprintKey(earlier.secretB, earlier.a, earlier.b), fileId, sealed), 'Another connection');

  const flipped = sealed.slice();
  flipped[20] ^= 1;
  await rejects(async () => openFingerprint(await deriveFingerprintKey(secretB, a, b), fileId, flipped), 'A changed fingerprint');
  await rejects(async () => sealFingerprint(await deriveFingerprintKey(secretA, a, b), fileId, randomBytes(31)), 'A short digest');
}

async function testQuantumSafeSecret() {
  const { a, b, pqSecret, secretA, secretB } = await link();
  const id = randomBytes(8);
  const chunk = randomBytes(100);

  // No passphrase: the quantum-safe secret alone gives both devices one key.
  const sealedChunk = await encryptChunk(await deriveTransferKey(secretA, a, b, id), id, 0, chunk);
  const openedChunk = await decryptChunk(await deriveTransferKey(secretB, a, b, id), id, 0, sealedChunk);
  assert(hex(new Uint8Array(openedChunk)) === hex(chunk), 'Quantum-safe secret alone');

  // With a passphrase, the key is not the passphrase's alone, nor the secret's alone.
  const both = await deriveLinkSecret('correct horse', a, b, { pqSecret, iterations: 10000 });
  const passOnly = await deriveLinkSecret('correct horse', a, b, { iterations: 10000 });
  const withBoth = await encryptChunk(await deriveTransferKey(both, a, b, id), id, 0, chunk);
  await rejects(async () => decryptChunk(await deriveTransferKey(passOnly, a, b, id), id, 0, withBoth), 'Passphrase without the secret');
  await rejects(async () => decryptChunk(await deriveTransferKey(secretB, a, b, id), id, 0, withBoth), 'Secret without the passphrase');

  await rejects(() => deriveLinkSecret('', a, b), 'Neither passphrase nor secret');
  await rejects(() => deriveLinkSecret('', a, b, { pqSecret: randomBytes(31) }), 'A short secret');
}

export async function runFingerprintTest() {
  console.log('--- STARTING FINGERPRINT TEST (STAGE 37) ---');

  await testPublishedVectors();
  await testAnySplitGivesTheSameDigest();
  await testFileAcrossSlices();
  await testSealedFingerprintOpensOnlyWhereItBelongs();
  await testQuantumSafeSecret();

  console.log('--- FINGERPRINT TEST (STAGE 37) PASSED ---');
}
