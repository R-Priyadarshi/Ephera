# ARCHITECTURE FREEZE: STAGE 37.0

Stage 37.0 is declared frozen.

## What Stage 37 Changes

Four protections, each on by default or one tick away:

- **Quantum-safe keys.** Every connection between two current devices agrees a secret with
  ML-KEM-768 and X25519 together, and every file and message key is made from it.
- **Proof the file is untouched.** Both devices fingerprint each file (SHA-256) and show the
  same short form; each tells the other its fingerprint, sealed, and the row says whether
  they match.
- **Hide my address.** Before entering a room, a person can send everything through the relay,
  so the other device never sees this device's address.
- **Clean every file.** Besides the location (Stage 35), the device, the people named, the times
  and the editing history are removed from photos, videos, PDFs and Word, Excel, PowerPoint and
  OpenDocument files before they are sent.

### Quantum-safe keys

- `client/mlkem.js` is ML-KEM-768 (FIPS 203), written from the standard over SHA-3 and SHAKE
  (`client/sha3.js`, FIPS 202), and checked against NIST's ACVP vectors. No branch or division
  depends on a secret; decapsulation compares the whole ciphertext and picks its result with a
  mask (implicit rejection).
- `client/pq-link.js`: the device with the lower link nonce offers an ML-KEM encapsulation key
  and an X25519 public key; the other answers with a ciphertext and its own X25519 key. Both
  derive `HKDF-SHA256(ikm = ML-KEM secret || X25519 secret, salt = 32 zero bytes, info =
  "ephera/pq/v1" || low nonce || high nonce || SHA-256(offer || answer))`, 32 bytes. The secret
  is as strong as the stronger of the two. Offer and answer travel in reserved-domain META frames
  with `META_FLAG_PQ` (0x10), on the data channel only. Each X25519 public key is the private
  key times the base point, worked out with WebCrypto rather than exported: WebKit on Linux
  exports a value that is not the key it derives with, and every engine derives correctly
  (RFC 7748's vectors pass in Chromium, Firefox and WebKit).
- `client/crypto.js` `deriveLinkSecret(passphrase, local, peer, { pqSecret })`: the HKDF input is
  `"ephera/link-pq/v1" || PBKDF2 bits || pqSecret`, the PBKDF2 bits being empty without a
  passphrase. A room without a passphrase (a nearby room, or one whose passphrase was removed)
  is therefore still encrypted by Ephera itself, and its security state is `sealed`
  ("No passphrase, still encrypted"). The proof handshake runs as in passphrase mode, so
  nothing is sent before both devices hold the same keys. While a join code is being checked
  no proof is sent: the code brings the passphrase, and a proof made before it would only
  cost the other device a derivation ahead of the code's seal. A device that finds the code
  wrong sends its own seal before it leaves, so the other one finds the mismatch too, and the
  quantum-safe frames are worked on beside the queue of control frames, not in it.
- `pq-v1` is an optional capability, offered only where WebCrypto does X25519, decided once
  when there is first another device to tell. With an older device the keys are the
  passphrase's alone, as before, and the page claims nothing.
- The security card says "Quantum-safe…" once every connected device has agreed the secret.

### Proof the file is untouched

- `client/sha256.js` is SHA-256 (FIPS 180-4) taking a file a slice at a time;
  `client/fingerprint-worker.js` runs it off the page. One file at a time, each file once
  however many devices it goes to; without module workers the page does it in slices. The
  worker starts with what connecting without internet needs, once the connect screen is up,
  so a device that later has no server still has it; in a room it starts on the first file.
- The sender fingerprints the file it sent (after cleaning), once it has gone; the receiver the
  file as it kept it: the downloaded copy, or the saved file read back. A file received in test
  mode, a message and an offer have none.
- Each device sends its fingerprint in a reserved-domain META frame with
  `META_FLAG_FINGERPRINT | META_FLAG_ENCRYPTED` (0x21): the file id (16 bytes) and the
  fingerprint sealed with AES-256-GCM under `HKDF(link secret, "ephera/fingerprint/v1" ||
  sender nonce || receiver nonce)`, the file id in its AAD. Only a file this device has a row
  for is compared; anything else is dropped. Each new connection sends them again.
- The row shows the first 16 hex characters in fours and "Same on both devices" when the two
  match, or "Not the same on the other device". Copy gives the whole SHA-256, the same as
  `sha256sum` prints. `fingerprint-v1` is an optional capability used only when both have it.

### Hide my address

- `#hide-address` on the first screen. While it is on, every connection uses
  `iceTransportPolicy: 'relay'` with the relay servers only (no STUN server is asked either).
- With no relay available, nothing is started: no room is created or joined, and the notice
  says why. Connecting without internet is refused while it is on, as it needs local addresses.
- The pill says "Connected, your address hidden".

### Clean every file

- `client/hidden-details.js` sends each file to the cleaner of its kind, found from its bytes:
  `client/media-details.js` (Stage 35's `photo-location.js`, renamed and extended),
  `client/pdf-details.js` and `client/office-details.js`. Pictures inside a PDF or an Office file
  are cleaned as photos. Each says what it removed, of `location`, `device`, `people`, `time`
  and `history`.
- Photos and videos: camera and lens make, model and serial numbers, software, owner, artist
  and copyright names, dates, edit history and the EXIF thumbnail, in place: the file keeps its
  size and every other byte. A raw file keeps the camera details its converter needs to read it.
- PDFs: the Info dictionary, XMP, page-piece data, annotation authors and dates, earlier
  revisions and unused objects, written out again with a fresh `/ID`. Content, fonts and
  images are copied as they are. Signed and encrypted PDFs are sent as they are.
- Word, Excel, PowerPoint and OpenDocument: document properties, comment and revision authors
  and dates, the people list and the times in the ZIP, written out again. Properties the
  document shows on a page are kept. Signed, password-protected and old binary (.doc, .xls,
  .ppt) files are sent as they are.
- `#strip-details` ("Remove other hidden details") sits under the location box; both are ticked
  each time the page opens. The summary says what will be removed from which files, what is
  sent as it is and why, and which files could not be fully checked.

### Dropping files

The page, not only the send box, takes files dragged over it while the box is on screen, and
the whole window says "Release to add" (`body[data-drop]`). Any other file drag is cancelled
with `dropEffect = 'none'`: one the page does not cancel makes the browser open the file in
Ephera's place, which ends the session. The drag is over while an element it entered is still
in the page and not yet left; one replaced under the pointer never gets its `dragleave`, so
replaced elements are dropped, and a drag that left from one ends at the next `pointermove`,
which no drag fires.

## Canonical Components

- `client/mlkem.js`: `ML_KEM_768`, `mlkemKeyGen`, `mlkemEncaps`, `mlkemDecaps`
- `client/sha3.js`: `sha3_256`, `sha3_512`, `shake128`, `shake256` and their readers
- `client/pq-link.js`: `makePqOffer`, `answerPqOffer`, `finishPqOffer`
- `client/crypto.js`: `deriveLinkSecret` (`pqSecret`), `deriveFingerprintKey`,
  `sealFingerprint`, `openFingerprint`
- `client/sha256.js`: `Sha256`, `digestBlob`; `client/fingerprint-worker.js`
- `client/hidden-details.js`: `cleanFiles`; `client/media-details.js`: `cleanMedia`;
  `client/pdf-details.js`: `cleanPdf`; `client/office-details.js`: `cleanOffice`
- `client/capabilities.js`: `pq-v1`, `fingerprint-v1`
- `client/app.js`: `localCapabilities`; in `createPeerLink`, `startPq`, `handleInboundPq`,
  `linkKeying`, `watchFingerprint`, `fingerprintOwn`, `handleInboundFingerprint`; `relaysOnly`,
  `hidingNeedsRelay`; `checkDetails`, `detailsNote`, `entriesToSend`
- `client/index.html`: `#hide-address`, `#strip-details`, `#security-pq`

## Compatibility

A device from before Stage 37 offers neither capability: with it, keys come from the passphrase
alone, rows show no fingerprint, and nothing claims to be quantum-safe. Without a passphrase it
connects as before, with WebRTC's encryption only.

## Stage 37 Invariants (Non-Negotiable)

- Between two devices that both offer `pq-v1`, no key is made without the quantum-safe secret.
- The quantum-safe exchange and the fingerprints travel on the data channel only, never through
  the server, and a fingerprint is always sealed.
- A fingerprint is of the bytes sent or kept, never of anything else, and a match is claimed
  only when the other device's sealed fingerprint opened and is equal.
- With Hide my address on, no connection is made without a relay, and none asks a STUN server.
- Cleaning happens on the device, before anything is sent; a file is changed only where it says
  something chosen to be removed, and a file that cannot be cleaned without breaking it is sent
  as it is and said to be.
- Nothing of this is kept: secrets, fingerprints and check results live in the page's memory.

## Known Limits Left Open

- Hide my address uses Ephera's free relay, which carries a limited amount each month; once it
  is used up, a connection with the address hidden does not come up, and none is made
  without the relay.
- The relay operator sees both devices' addresses (as in Stage 28): hiding is from the other
  device, not from the relay.
- PDF/A files lose their PDF/A label, which lives in the removed XMP. Attachments inside a PDF
  and files inside an archive are sent as they are.
- Old binary Office files, signed and encrypted files are sent as they are.
- A device without WebCrypto's X25519 (browsers before 2024 or so) does not offer quantum-safe
  keys.

## Change Gate

Any change touching Stage 37 behavior must:

- Pass `npm run scan` and `npm test` (with `mlkem.test.js` against NIST's ACVP vectors,
  `pq-link.test.js`, `fingerprint.test.js`, `media-details.test.js`, `pdf-details.test.js` and
  `office-details.test.js`)
- Pass `npm run e2e` (`plain` as `sealed`, `quantum-safe`, `clean-every-file`, `location`,
  `resume-download-mode` with fingerprints, `hide-address-no-relay`) and the relay gate with
  `hide-address`
- Pass `npm run e2e:fast`, `npm run e2e:mobile`, `npm run e2e:cross-browser` and
  `npm run e2e:offline`
