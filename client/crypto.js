/**
 * EPHERA — Application-Layer Crypto (Stage 6, CANONICAL)
 *
 * PURPOSE:
 * - Provide optional app-layer encryption even if signaling is compromised.
 *
 * DESIGN:
 * - Per-transfer AES-256-GCM
 * - Key derived via PBKDF2(passphrase, salt=transferId)
 * - Per-chunk nonce = transferId(8) || chunkIndex(4)  => 12 bytes
 * - Per-chunk AAD binds ciphertext to protocol header fields
 *
 * NONCE DOMAINS (one key per transfer, so every index may be used at most once):
 * - 0x00000000 .. MAX_CHUNK_INDEX   payload chunks (sender -> receiver)
 * - 0xFFFFFFFE                      delivery receipt (receiver -> sender)
 * - 0xFFFFFFFF                      transfer metadata (sender -> receiver)
 * The receipt and the metadata frame are different messages under the same
 * key, so they must never share a nonce: reusing one in GCM exposes the XOR of
 * both plaintexts and the authentication key.
 *
 * CONNECTION BINDING (Stage 25, what the app uses):
 * - Each device draws a fresh 16-byte nonce for every connection and tells the
 *   other one (not secret).
 * - Link secret = PBKDF2(passphrase, salt = label || lowerNonce || higherNonce).
 *   Slow on purpose, computed once per connection.
 * - Key for one transfer = HKDF(link secret, info = label || senderNonce ||
 *   receiverNonce || transferId). Fast.
 * - So a key belongs to one connection, one direction and one transfer. A frame
 *   recorded on an earlier connection, or sent back to the device that made it,
 *   is under a key the receiver never derives.
 * - `deriveAesGcmKey` (salt = transferId only) remains for the engine's own
 *   tests; it binds nothing and the app must not use it.
 *
 * QUANTUM-SAFE (Stage 37):
 * - When both devices can, they agree on a further 32-byte secret over the data channel
 *   (ML-KEM-768 and X25519 together, client/pq-link.js) and it joins the link secret.
 *   Someone who records the connection today and breaks its X25519 later, with a
 *   quantum computer, still cannot work out the keys.
 * - With it, a link secret exists without a passphrase too, so files between devices
 *   that set none are encrypted all the same.
 * - Fingerprints of files (Stage 37) travel under their own key per direction, each
 *   with a random nonce.
 *
 * ZERO-MEMORY:
 * - No persistence. The link secret lives in memory for one connection.
 * - Encrypt/decrypt chunk-by-chunk
 */

const MSG_CHUNK = 0x02;
const MSG_META = 0x05;

const GCM_TAG_BYTES = 16;
const DEFAULT_PBKDF2_ITERATIONS = 120_000;

// Highest index a payload chunk may use. Everything above is reserved for
// control-frame nonce domains (see header).
const MAX_CHUNK_INDEX = 0xffffffef;
const RECEIPT_NONCE_INDEX = 0xfffffffe;
const META_NONCE_INDEX = 0xffffffff;

// Extra AAD byte that marks a receipt, so a metadata ciphertext can never be
// replayed as a receipt (or the reverse) even if a nonce were ever shared.
const RECEIPT_AAD_DOMAIN = 0x52; // 'R'

const _enc = new TextEncoder();

const LINK_NONCE_BYTES = 16;
const LINK_SALT_LABEL = _enc.encode('ephera/link/v1');
const LINK_PQ_LABEL = _enc.encode('ephera/link-pq/v1');
const KEY_INFO_LABEL = _enc.encode('ephera/key/v1');
const FINGERPRINT_LABEL = _enc.encode('ephera/fingerprint/v1');
const PQ_SECRET_BYTES = 32;
const FINGERPRINT_BYTES = 32;
const GCM_NONCE_BYTES = 12;
// A fingerprint as sent: its nonce, the 32 bytes encrypted, and the tag.
const SEALED_FINGERPRINT_BYTES = GCM_NONCE_BYTES + FINGERPRINT_BYTES + GCM_TAG_BYTES;
const HKDF_SALT = new Uint8Array(32);

function _requireWebCrypto() {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    throw new Error('WebCrypto not available');
  }
}

function sanitizePassphrase(value) {
  if (typeof value !== 'string') return null;
  const p = value.trim();
  if (!p) return null;
  // Prevent pathological inputs. This is not security-critical, just sanity.
  if (p.length > 256) return p.slice(0, 256);
  return p;
}

function makeNonce(transferId, chunkIndex) {
  if (!(transferId instanceof Uint8Array) || transferId.length !== 8) {
    throw new Error('Invalid transferId');
  }
  const n = new Uint8Array(12);
  n.set(transferId, 0);
  n[8] = (chunkIndex >>> 24) & 0xff;
  n[9] = (chunkIndex >>> 16) & 0xff;
  n[10] = (chunkIndex >>> 8) & 0xff;
  n[11] = chunkIndex & 0xff;
  return n;
}

function makeChunkAad(transferId, chunkIndex) {
  if (!(transferId instanceof Uint8Array) || transferId.length !== 8) {
    throw new Error('Invalid transferId');
  }
  const aad = new Uint8Array(13);
  aad[0] = MSG_CHUNK;
  aad.set(transferId, 1);
  aad[9] = (chunkIndex >>> 24) & 0xff;
  aad[10] = (chunkIndex >>> 16) & 0xff;
  aad[11] = (chunkIndex >>> 8) & 0xff;
  aad[12] = chunkIndex & 0xff;
  return aad;
}

function assertChunkIndex(chunkIndex) {
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > MAX_CHUNK_INDEX) {
    throw new Error('Invalid chunkIndex');
  }
}

function makeMetaNonce(transferId) {
  return makeNonce(transferId, META_NONCE_INDEX);
}

function makeReceiptNonce(transferId) {
  return makeNonce(transferId, RECEIPT_NONCE_INDEX);
}

function makeReceiptAad(transferId, flags = 0) {
  if (!(transferId instanceof Uint8Array) || transferId.length !== 8) {
    throw new Error('Invalid transferId');
  }
  const aad = new Uint8Array(11);
  aad[0] = MSG_META;
  aad.set(transferId, 1);
  aad[9] = flags & 0xff;
  aad[10] = RECEIPT_AAD_DOMAIN;
  return aad;
}

function makeMetaAad(transferId, flags = 0) {
  if (!(transferId instanceof Uint8Array) || transferId.length !== 8) {
    throw new Error('Invalid transferId');
  }
  const f = flags & 0xff;
  const aad = new Uint8Array(10);
  aad[0] = MSG_META;
  aad.set(transferId, 1);
  aad[9] = f;
  return aad;
}

async function deriveAesGcmKey(passphrase, transferId, { iterations = DEFAULT_PBKDF2_ITERATIONS } = {}) {
  _requireWebCrypto();

  const p = sanitizePassphrase(passphrase);
  if (!p) throw new Error('Passphrase required');
  if (!(transferId instanceof Uint8Array) || transferId.length !== 8) {
    throw new Error('Invalid transferId');
  }

  const it = Number.isFinite(iterations) ? Math.max(10_000, Math.floor(iterations)) : DEFAULT_PBKDF2_ITERATIONS;

  const material = await crypto.subtle.importKey(
    'raw',
    _enc.encode(p),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: transferId,
      iterations: it,
      hash: 'SHA-256',
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

function isLinkNonce(value) {
  return value instanceof Uint8Array && value.length === LINK_NONCE_BYTES;
}

function createLinkNonce() {
  _requireWebCrypto();
  const nonce = new Uint8Array(LINK_NONCE_BYTES);
  crypto.getRandomValues(nonce);
  return nonce;
}

// WebKit on Linux fails to make an X25519 key about once in 230 tries (OperationError,
// measured), and a new try works. Any other failure stands: a browser without X25519
// says NotSupportedError.
const X25519_KEY_TRIES = 4;

async function newX25519Key() {
  _requireWebCrypto();
  for (let tries = 1; ; tries += 1) {
    try {
      return (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])).privateKey;
    } catch (err) {
      if (tries >= X25519_KEY_TRIES || !err || err.name !== 'OperationError') throw err;
    }
  }
}

function sameBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function compareBytes(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function concatBytes(...parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * The secret two devices share for one connection.
 *
 * Both nonces go into the salt, in an order that does not depend on who is asking, so
 * both devices get the same secret. Because each device contributes a nonce it has just
 * drawn, neither can be walked back into a secret from an earlier connection.
 *
 * A peer nonce equal to the local one is refused: it is what an echo of this device's
 * own greeting looks like, and accepting it would make "to the peer" and "from the
 * peer" the same key.
 */
async function deriveLinkSecret(passphrase, localNonce, peerNonce, { iterations = DEFAULT_PBKDF2_ITERATIONS, pqSecret = null } = {}) {
  _requireWebCrypto();

  const p = sanitizePassphrase(passphrase);
  if (pqSecret !== null && !(pqSecret instanceof Uint8Array && pqSecret.byteLength === PQ_SECRET_BYTES)) {
    throw new Error('Invalid quantum-safe secret');
  }
  if (!p && !pqSecret) throw new Error('Passphrase required');
  if (!isLinkNonce(localNonce) || !isLinkNonce(peerNonce)) throw new Error('Invalid link nonce');
  if (sameBytes(localNonce, peerNonce)) throw new Error('Peer link nonce equals the local one');

  let bits = new Uint8Array(0);
  if (p) {
    const it = Number.isFinite(iterations) ? Math.max(10_000, Math.floor(iterations)) : DEFAULT_PBKDF2_ITERATIONS;
    const localFirst = compareBytes(localNonce, peerNonce) < 0;
    const salt = concatBytes(
      LINK_SALT_LABEL,
      localFirst ? localNonce : peerNonce,
      localFirst ? peerNonce : localNonce
    );
    const material = await crypto.subtle.importKey('raw', _enc.encode(p), 'PBKDF2', false, ['deriveBits']);
    bits = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations: it, hash: 'SHA-256' },
      material,
      256
    ));
  }

  // Without the quantum-safe secret the key is the passphrase's alone, as before Stage 37,
  // so a device without it still agrees with this one.
  const secret = pqSecret ? concatBytes(LINK_PQ_LABEL, bits, pqSecret) : bits;
  try {
    return await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  } finally {
    bits.fill(0);
    secret.fill(0);
  }
}

/**
 * The AES-GCM key for one transfer, or one passphrase proof, in one direction.
 * `senderNonce` belongs to the device that encrypts the payload; a receipt travels the
 * other way but belongs to the same transfer and uses the same key.
 */
async function deriveTransferKey(linkSecret, senderNonce, receiverNonce, transferId) {
  _requireWebCrypto();

  if (!linkSecret) throw new Error('Link secret required');
  if (!isLinkNonce(senderNonce) || !isLinkNonce(receiverNonce)) throw new Error('Invalid link nonce');
  if (sameBytes(senderNonce, receiverNonce)) throw new Error('Sender and receiver nonce are the same');
  if (!(transferId instanceof Uint8Array) || transferId.length !== 8) throw new Error('Invalid transferId');

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: HKDF_SALT,
      info: concatBytes(KEY_INFO_LABEL, senderNonce, receiverNonce, transferId),
    },
    linkSecret,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Stage 37: the key for the fingerprints one device tells the other, one per direction
 * and connection. A fingerprint may be told again after a reconnection, so each note has
 * a random nonce rather than a counter.
 */
async function deriveFingerprintKey(linkSecret, senderNonce, receiverNonce) {
  _requireWebCrypto();

  if (!linkSecret) throw new Error('Link secret required');
  if (!isLinkNonce(senderNonce) || !isLinkNonce(receiverNonce)) throw new Error('Invalid link nonce');
  if (sameBytes(senderNonce, receiverNonce)) throw new Error('Sender and receiver nonce are the same');

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: HKDF_SALT,
      info: concatBytes(FINGERPRINT_LABEL, senderNonce, receiverNonce),
    },
    linkSecret,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

// The note names its file in the AAD, so a fingerprint cannot be moved onto another file.
async function sealFingerprint(key, fileId, digest) {
  _requireWebCrypto();
  if (!(digest instanceof Uint8Array) || digest.byteLength !== FINGERPRINT_BYTES) throw new Error('Invalid fingerprint');
  const iv = crypto.getRandomValues(new Uint8Array(GCM_NONCE_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: concatBytes(FINGERPRINT_LABEL, fileId), tagLength: 128 },
    key,
    digest
  );
  return concatBytes(iv, new Uint8Array(sealed));
}

async function openFingerprint(key, fileId, sealed) {
  _requireWebCrypto();
  if (!(sealed instanceof Uint8Array) || sealed.byteLength !== SEALED_FINGERPRINT_BYTES) {
    throw new Error('Invalid fingerprint note');
  }
  const digest = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: sealed.subarray(0, GCM_NONCE_BYTES), additionalData: concatBytes(FINGERPRINT_LABEL, fileId), tagLength: 128 },
    key,
    sealed.subarray(GCM_NONCE_BYTES)
  );
  return new Uint8Array(digest);
}

async function encryptChunk(key, transferId, chunkIndex, plaintextU8) {
  _requireWebCrypto();
  assertChunkIndex(chunkIndex);

  const pt = plaintextU8 instanceof Uint8Array ? plaintextU8 : new Uint8Array(plaintextU8);
  const nonce = makeNonce(transferId, chunkIndex);
  const aad = makeChunkAad(transferId, chunkIndex);

  const buf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: nonce,
      additionalData: aad,
      tagLength: 128,
    },
    key,
    pt
  );

  return new Uint8Array(buf);
}

async function decryptChunk(key, transferId, chunkIndex, ciphertextU8) {
  _requireWebCrypto();
  assertChunkIndex(chunkIndex);

  const ct = ciphertextU8 instanceof Uint8Array ? ciphertextU8 : new Uint8Array(ciphertextU8);
  const nonce = makeNonce(transferId, chunkIndex);
  const aad = makeChunkAad(transferId, chunkIndex);

  const buf = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: nonce,
      additionalData: aad,
      tagLength: 128,
    },
    key,
    ct
  );

  return new Uint8Array(buf);
}

async function encryptMeta(key, transferId, flags, plaintextU8) {
  _requireWebCrypto();

  const pt = plaintextU8 instanceof Uint8Array ? plaintextU8 : new Uint8Array(plaintextU8);
  const nonce = makeMetaNonce(transferId);
  const aad = makeMetaAad(transferId, flags);

  const buf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: nonce,
      additionalData: aad,
      tagLength: 128,
    },
    key,
    pt
  );

  return new Uint8Array(buf);
}

async function decryptMeta(key, transferId, flags, ciphertextU8) {
  _requireWebCrypto();

  const ct = ciphertextU8 instanceof Uint8Array ? ciphertextU8 : new Uint8Array(ciphertextU8);
  const nonce = makeMetaNonce(transferId);
  const aad = makeMetaAad(transferId, flags);

  const buf = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: nonce,
      additionalData: aad,
      tagLength: 128,
    },
    key,
    ct
  );

  return new Uint8Array(buf);
}

async function encryptReceipt(key, transferId, flags, plaintextU8) {
  _requireWebCrypto();

  const pt = plaintextU8 instanceof Uint8Array ? plaintextU8 : new Uint8Array(plaintextU8);

  const buf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: makeReceiptNonce(transferId),
      additionalData: makeReceiptAad(transferId, flags),
      tagLength: 128,
    },
    key,
    pt
  );

  return new Uint8Array(buf);
}

async function decryptReceipt(key, transferId, flags, ciphertextU8) {
  _requireWebCrypto();

  const ct = ciphertextU8 instanceof Uint8Array ? ciphertextU8 : new Uint8Array(ciphertextU8);

  const buf = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: makeReceiptNonce(transferId),
      additionalData: makeReceiptAad(transferId, flags),
      tagLength: 128,
    },
    key,
    ct
  );

  return new Uint8Array(buf);
}

export {
  GCM_TAG_BYTES,
  DEFAULT_PBKDF2_ITERATIONS,
  MAX_CHUNK_INDEX,
  LINK_NONCE_BYTES,
  sanitizePassphrase,
  createLinkNonce,
  newX25519Key,
  isLinkNonce,
  sameBytes,
  compareBytes,
  concatBytes,
  deriveLinkSecret,
  deriveTransferKey,
  deriveFingerprintKey,
  sealFingerprint,
  openFingerprint,
  PQ_SECRET_BYTES,
  FINGERPRINT_BYTES,
  SEALED_FINGERPRINT_BYTES,
  deriveAesGcmKey,
  encryptChunk,
  decryptChunk,
  encryptMeta,
  decryptMeta,
  encryptReceipt,
  decryptReceipt,
};
