# ARCHITECTURE FREEZE: STAGE 38.0

Stage 38.0 is declared frozen.

## What Stage 38 Changes

Five protections, each on by default or one tick away:

- **Invite links a server cannot fake.** An invite link carries a secret of its own, which
  never reaches the server, and the device that opens it checks the connection with it.
- **Scan to check.** Two devices compare their connection by camera, all 256 bits of it.
- **Seen once.** A photo or a message can be sent to be seen once and never kept.
- **A page that clears itself.** A page nobody uses warns, then leaves and clears itself.
- **Disguised files.** The receiving device names a file that is not what its name says.

### Invite links

- `generateLinkKey()`: 16 bytes from `crypto.getRandomValues`, base64url (22 characters),
  made once per room by `createRoom` (not for a nearby room). `buildJoinLink` puts it in the
  fragment as `linkKey`, only where WebCrypto does X25519 (`joinCodesUsable`). The invite QR
  code is built from the same link.
- `client/invite-package.js`: `sanitizeLinkKey`; `parseInvitePackageText` reads `linkKey` from
  the fragment only and ignores one in the query. On load, `readInviteLinkKey` reads it before
  `stripRoomJoinKeyFromUrl` takes it, with the room key, out of the address bar.
- `client/join-code.js`: `joinCodeRun({ link: true })` runs CPace in a context of its own,
  "ephera invite link v1", bound like a join code's run to both certificate fingerprints and
  both link greetings. A link run and a code run never agree, even on the same secret.
- In `createPeerLink`: `heldSecret()` is what the connection is still to be checked with, a
  join code first, then the link's secret (`heldLinkKey`). The device that came by the link
  starts the run; the one that made the room takes part once its share arrives
  (`linkKeyStarted`). Neither seal carries the passphrase. While a secret is held nothing is
  sent, anything received is refused and no passphrase proof goes out; a peer that does not
  offer `link-key-v1` gets "The other device cannot check this invite link: make a new invite
  there and open it again". On a match, `checkedBy` is `link` and the passphrase handshake
  starts; on a mismatch, `linkKeyFailed` leaves and both screens say "The invite link did not
  match".
- `link-key-v1` is offered only with X25519, decided once, like `pq-v1`.

### Scan to check

- `deriveSecurityCode` returns `{ code, digest }`: the 40-bit code people compare, and the whole
  SHA-256 (base64url) of `ephera-security-code-v1\n` and the two sorted DTLS fingerprints.
- `#check-show` draws `ephera-check:` and the digests of every open connection, separated by
  commas (`paintCheckQr`, drawn again only when they change). `#check-scan` reads the other
  device's code with the camera reader the invites use (`CHECK_SCAN`). `applyCheckScan` marks
  each connection whose digest it finds as checked (`markScanned`, `checkedBy` `scan`), or says
  the codes differ and that someone may be in between.
- `#security-checked` says how the connection was checked: by join code, invite link or scan.
  In the device list, a checked device's code says so.

### Seen once

- Sending: `#seen-once` ("Show only") shows when the chosen files are 1 to 10 photos, JPEG, PNG,
  GIF or WebP by type, 25 MiB each and 100 MiB together, and waits for their cleaning like any
  file. Before sending, each one's first bytes must be a photo (`photoType`). They go one after
  another on each connection, with META `kind: 'view'` and no name. `#message-once` ("Read
  once") sends a message with `kind: 'text', once: true`. Neither is offered, continued after a
  drop or fingerprinted, and the sender's row does not show the message.
- `client/sender.js` `sanitizeMeta` keeps `kind: 'view'`, and `once` with `kind: 'text'` only.
- Receiving: a `view` sets its stated size aside against 100 MiB (`reserveSeenOnce`) and is
  refused past 25 MiB or past the size it stated. It is held whatever was chosen for files,
  and kept only if its first bytes are a photo. `offerSeenOnce` gives its row one **See** (or
  **Read**); `openSeenOnce` shows it in `#seen-once-view` and revokes the photo's object URL
  once it is decoded; `closeSeenOnce` (Close, Escape, the tab hidden) empties the view and
  releases what was set aside; `dropSeenOnce`, from `cleanup()`, lets the unseen ones go. The
  receipt's sink is `shown`.
- `view-once-v1`: a device that does not offer it is sent neither.

### A page that clears itself

- `IDLE_FORGET_MS` is 10 minutes and `IDLE_WARN_MS` 60 seconds. `pointerdown`, `pointermove`,
  `keydown`, `wheel` and `touchstart` count as use; once the warning shows, `pointermove` does
  not, so the warning cannot vanish on the way to **Keep it open**. `idleTick` runs every
  second and whenever the page becomes visible; becoming visible is not use.
- Anything on its way or waiting to continue counts as use (`hasLiveTransfers`,
  `anyLinkRecovering`, resumable and partial transfers). A page that never had a session,
  files or a message has nothing to forget.
- `forgetEverything` says goodbye (and lets it leave, without the server), runs `cleanup()`,
  empties the message box, the transfer list and the activity log, and says "Cleared because
  nobody was using it".
- On `?e2e=1` pages, `window.__e2eIdle = { idleMs, warnMs }` sets other times.

### Disguised files

- `client/file-check.js` `checkReceivedFile(name, head)` returns null, or `{ name, real, looks }`:
  a program's ending after a document, photo, video, sound or archive ending
  ("invoice.pdf.exe"); a program's first bytes under such an ending (MZ with a PE header in the
  first KiB, ELF, Mach-O, CAFEBABE, a Windows shortcut, "#!/"); or a name holding U+202A to
  U+202E or U+2066 to U+2069.
- It runs on an offer by name (`describeDisguisedOffer`), on the first chunk of a new transfer
  by name and bytes, and at the end by name for an empty or continued file. `warnDisguised`
  says on the row what the file really is; in download mode `offerHeldDownload(..., { hold:
  true })` waits for **Save anyway**.
- `sanitizeFileName` removes those characters from every name shown or saved.

## Canonical Components

- `client/file-check.js`: `checkReceivedFile`, `plainFileName`, `photoType`, `HEAD_BYTES`
- `client/invite-package.js`: `sanitizeLinkKey`, `parseInvitePackageText` (`linkKey`)
- `client/join-code.js`: `joinCodeRun` (`link`)
- `client/capabilities.js`: `link-key-v1`, `view-once-v1`
- `client/sender.js`: `sanitizeMeta` (`view`, `once`)
- `client/app.js`: `generateLinkKey`, `readInviteLinkKey`, `deriveSecurityCode`,
  `securityDigestsShown`, `paintCheckQr`, `applyCheckScan`, `renderSecurityCheck`;
  `seenOnceEligible`, `sendSeenOnce`, `offerSeenOnce`, `openSeenOnce`, `closeSeenOnce`,
  `dropSeenOnce`; `idleTick`, `forgetEverything`; `describeDisguisedOffer`, `warnDisguised`;
  in `createPeerLink`, `heldLinkKey`, `heldSecret`, `linkKeyFailed`, `markScanned`
- `client/index.html`: `#security-checked`, `#security-scan`, `#check-show`, `#check-scan`,
  `#check-qr`, `#check-camera`, `#seen-once-row`, `#seen-once`, `#message-once`,
  `#seen-once-view`, `#idle-warning`, `#idle-keep`

## Compatibility

A device from before Stage 38 offers neither capability. Links it made carry no secret and work
as before; a link with a secret, opened on an older page, connects as before without the check.
Nothing to see once is sent to it.

## Stage 38 Invariants (Non-Negotiable)

- An invite link's secret travels in the fragment only, never to the server, and a check made
  with it is bound to the connection's certificates.
- A device holding a join code or a link's secret sends nothing, and takes nothing in, before
  the check has passed.
- Something sent to be seen once is never written anywhere on the receiving device, has no name
  there, and is let go once closed.
- A page never clears itself while anything is on its way or waiting to continue.
- A disguised file is never handed to the browser's downloads before the person asks for it.
- Nothing of this is kept: secrets, digests and what was seen once live in the page's memory.

## Known Limits Left Open

- Every device given the room's invite holds the same secret: it shows a device has the invite,
  not which one.
- A host whose passphrase was removed, facing a device that never starts the check, has the
  security code alone, as before.
- Seen once cannot stop a screenshot, a camera or the browser's developer tools.
- The disguised-file check is not a virus scanner.
- A phone that freezes pages in the background clears the page when it wakes, not at the tenth
  minute.

## Change Gate

Any change touching Stage 38 behavior must:

- Pass `npm run scan` and `npm test` (with `file-check.test.js`, the link runs of
  `join-code.test.js`, the link secrets of `invite-package.test.js` and the `view` and `once`
  markers of `metadata.test.js`)
- Pass `npm run e2e` (`invite-link`, `scan-check`, `seen-once`, `forget`, `disguised`)
- Pass `npm run e2e:fast`, `npm run e2e:mobile`, `npm run e2e:cross-browser` and
  `npm run e2e:offline`
