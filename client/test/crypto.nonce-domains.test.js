/**
 * EPHERA — Crypto Nonce Domain Test (Stage 21)
 *
 * GOAL:
 * One AES-GCM key is derived per transfer, so every message encrypted under it
 * must use its own nonce. This proves the three message kinds that share a
 * transfer key (payload chunks, transfer META, delivery receipt) can never
 * collide, and that a ciphertext from one domain cannot be opened as another.
 *
 * REGRESSION:
 * The receipt used to be encrypted with the META nonce. Two different
 * plaintexts under one (key, nonce) pair leak their XOR; with the receipt text
 * being predictable, that exposed the file name to anyone inside the channel.
 */

import {
  deriveAesGcmKey,
  encryptChunk,
  decryptChunk,
  encryptMeta,
  decryptMeta,
  encryptReceipt,
  decryptReceipt,
  MAX_CHUNK_INDEX,
} from '../crypto.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeTransferId() {
  const id = new Uint8Array(8);
  crypto.getRandomValues(id);
  id[0] &= 0x7f;
  return id;
}

function sharesKeystream(a, b, plainA, plainB) {
  const n = Math.min(plainA.length, plainB.length);
  for (let i = 0; i < n; i++) {
    if ((a[i] ^ b[i]) !== (plainA[i] ^ plainB[i])) return false;
  }
  return true;
}

async function rejects(fn, label) {
  let threw = false;
  try {
    await fn();
  } catch {
    threw = true;
  }
  if (!threw) throw new Error(`FAIL: ${label} should have been rejected`);
}

export async function runCryptoNonceDomainTest() {
  console.log('--- STARTING CRYPTO NONCE DOMAIN TEST (STAGE 21) ---');

  const passphrase = 'a1b2-c3d4-e5f6-a7b8-c9d0-e1f2';
  const transferId = makeTransferId();
  const flags = 0x01;

  // Sender and receiver derive the key independently, exactly like the app.
  const senderKey = await deriveAesGcmKey(passphrase, transferId, { iterations: 10_000 });
  const receiverKey = await deriveAesGcmKey(passphrase, transferId, { iterations: 10_000 });

  const metaPlain = enc.encode(JSON.stringify({ v: 1, name: 'quarterly-plan-confidential.pdf', type: 'application/pdf', size: 48213377 }));
  const receiptPlain = enc.encode(JSON.stringify({ v: 1, kind: 'receipt', status: 'ok', sink: 'saved', bytes: 48213377 }));

  const metaCt = await encryptMeta(senderKey, transferId, flags, metaPlain);
  const receiptCt = await encryptReceipt(receiverKey, transferId, flags, receiptPlain);

  // 1. No shared keystream between META and receipt.
  if (sharesKeystream(metaCt, receiptCt, metaPlain, receiptPlain)) {
    throw new Error('FAIL: META and receipt were encrypted with the same keystream (nonce reuse)');
  }

  // 2. Both round-trip in their own domain.
  if (dec.decode(await decryptMeta(receiverKey, transferId, flags, metaCt)) !== dec.decode(metaPlain)) {
    throw new Error('FAIL: META did not round-trip');
  }
  if (dec.decode(await decryptReceipt(senderKey, transferId, flags, receiptCt)) !== dec.decode(receiptPlain)) {
    throw new Error('FAIL: receipt did not round-trip');
  }

  // 3. A ciphertext from one domain cannot be opened as the other.
  await rejects(() => decryptMeta(senderKey, transferId, flags, receiptCt), 'receipt opened as META');
  await rejects(() => decryptReceipt(senderKey, transferId, flags, metaCt), 'META opened as receipt');

  // 4. A receipt is bound to its transfer and its flags.
  await rejects(() => decryptReceipt(senderKey, transferId, 0x00, receiptCt), 'receipt with altered flags');
  const otherId = makeTransferId();
  const otherKey = await deriveAesGcmKey(passphrase, otherId, { iterations: 10_000 });
  await rejects(() => decryptReceipt(otherKey, otherId, flags, receiptCt), 'receipt replayed onto another transfer');

  // 5. Payload chunks can never reach the reserved control indices.
  const chunk = new Uint8Array(32).fill(7);
  const lastCt = await encryptChunk(senderKey, transferId, MAX_CHUNK_INDEX, chunk);
  const lastPt = await decryptChunk(receiverKey, transferId, MAX_CHUNK_INDEX, lastCt);
  if (lastPt.length !== chunk.length || lastPt.some((b) => b !== 7)) {
    throw new Error('FAIL: chunk at MAX_CHUNK_INDEX did not round-trip');
  }
  for (const reserved of [MAX_CHUNK_INDEX + 1, 0xfffffffe, 0xffffffff, 0x100000000, -1, 1.5, NaN]) {
    // eslint-disable-next-line no-await-in-loop
    await rejects(() => encryptChunk(senderKey, transferId, reserved, chunk), `encryptChunk(${reserved})`);
    // eslint-disable-next-line no-await-in-loop
    await rejects(() => decryptChunk(senderKey, transferId, reserved, lastCt), `decryptChunk(${reserved})`);
  }

  // 6. Chunk 0 does not share a keystream with META or the receipt either.
  const chunkPlain = metaPlain.slice(0, 48);
  const chunkCt = await encryptChunk(senderKey, transferId, 0, chunkPlain);
  if (sharesKeystream(chunkCt, metaCt, chunkPlain, metaPlain) || sharesKeystream(chunkCt, receiptCt, chunkPlain, receiptPlain)) {
    throw new Error('FAIL: chunk 0 shares a keystream with a control frame');
  }

  console.log('--- CRYPTO NONCE DOMAIN TEST (STAGE 21) PASSED ---');
}
