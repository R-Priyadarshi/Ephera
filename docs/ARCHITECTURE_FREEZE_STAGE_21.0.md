# ARCHITECTURE FREEZE: STAGE 21.0

Stage 21.0 is declared frozen.

## What Stage 21 Adds

Stage 21 gives every message encrypted under a transfer key **its own nonce domain**.

Problem:
- Stage 6 derives one AES-256-GCM key per transfer (`PBKDF2(passphrase, salt = transferId)`).
- The sender encrypted the transfer META frame with nonce `transferId || 0xFFFFFFFF`.
- Stage 8 then had the receiver encrypt the delivery receipt with the same helper, so with the
  **same key and the same nonce**.
- Two different plaintexts under one (key, nonce) pair break GCM: the XOR of both plaintexts is
  exposed, and so is the authentication key. Because the receipt text is predictable, an observer
  inside the WebRTC channel could read the file name, type and size, and forge META frames for
  that transfer. That observer is exactly the attacker passphrase mode exists for.
- Payload chunks were never affected: they use `transferId || chunkIndex`.

Stage 21 solution:
- The receipt has its own nonce index and its own AAD domain.
- Chunk indices are bounded so they can never reach a reserved index.

## Nonce Domains

One key per transfer; every index is used at most once:

| Index | Used for | Direction |
|---|---|---|
| `0x00000000 .. 0xFFFFFFEF` (`MAX_CHUNK_INDEX`) | payload chunks | sender -> receiver |
| `0xFFFFFFFE` | delivery receipt | receiver -> sender |
| `0xFFFFFFFF` | transfer metadata | sender -> receiver |

AAD:
- chunk: `[MSG_CHUNK, transferId(8), chunkIndex(4)]`
- META: `[MSG_META, transferId(8), flags(1)]`
- receipt: `[MSG_META, transferId(8), flags(1), 0x52]`

The receipt AAD carries an extra domain byte, so a META ciphertext can never be opened as a
receipt (or the reverse) even if a nonce were ever shared again.

## Canonical Components

- `client/crypto.js`
  - `encryptReceipt` / `decryptReceipt`, `MAX_CHUNK_INDEX`.
  - `encryptChunk` / `decryptChunk` reject any index above `MAX_CHUNK_INDEX`.
- `client/sender.js`
  - Fails the transfer closed before the chunk index could exceed `MAX_CHUNK_INDEX`
    (about 281 TB at 64 KiB per chunk; the guard exists so the invariant is enforced, not assumed).
- `client/app.js`
  - Receipts are sealed with `encryptReceipt` and opened with `decryptReceipt`.
- `client/capabilities.js`
  - Advertises `receipt-v2` (informational; not a required feature).
- `client/test/crypto.nonce-domains.test.js`
  - Regression: META and receipt share no keystream; cross-domain opens fail; receipts are bound
    to their transfer and flags; reserved indices are rejected for chunks.

## Compatibility

- A peer running pre-Stage-21 code cannot open a Stage 21 receipt. The transfer itself is
  unaffected; the sender shows `sent (no receipt)` after the receipt timeout.
- Stage 21 code never emits the old receipt format. Both peers load the same build from the same
  origin, so a mismatch only exists for the moments a deployment is rolling out.

## Stage 21 Invariants (Non-Negotiable)

- Nonce uniqueness per key:
  - No two messages under one transfer key may share a nonce, in either direction.
- Domain separation:
  - Chunk, META and receipt ciphertexts must not be interchangeable.
- Bounded chunk counter:
  - A sender must fail closed rather than emit a chunk index above `MAX_CHUNK_INDEX`.

## Change Gate

Any change touching Stage 21 behavior must:

- Pass `npm test` (includes `client/test/crypto.nonce-domains.test.js`)
- Pass `npm run e2e` (receipt scenarios in passphrase mode)

NOTE:
- Logical version name: `v0.21.0-nonce-domains-frozen`
