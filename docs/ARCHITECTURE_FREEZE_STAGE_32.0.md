# ARCHITECTURE FREEZE: STAGE 32.0

Stage 32.0 is declared frozen.

## What Stage 32 Changes

Five things a person notices. How a file is encrypted, checked and stored does not change.

### Speed and time left

- `RateMeter` (`client/tally.js`) measures bytes per second over the last five seconds, and
  says nothing for the first 0.75 s. A running total that goes down starts it over.
  `describeTimeLeft` words the estimate as a person plans by: "a few seconds left",
  "15 s left", "about 3 min left", "about 1 h 25 min left".
- The line at the top adds the speed and the time left while a run moves; not while it is
  paused, nor before a speed is known. The sending figure is still what the receiver has
  confirmed. While a run is live the line is redrawn at least once a second, so the estimate
  of a stalled transfer does not stand still.
- Each row's speed uses the same meter, in place of a snapshot of the last 250 ms.

### Messages

- Text or a link, up to 64 KB, from the Send card: "Send message", or Ctrl+Enter.
- A message travels like a small file: START, META, CHUNK, END, encrypted with the passphrase
  as files are, and confirmed by a receipt. Its META says `kind: 'text'`. Feature `text-v1`
  is optional: a peer that does not advertise it is sent no message.
- The receiver holds it in memory (refused beyond 64 KB) and shows it whatever it chose for
  files: a message does not wait for that choice. Copy copies it; when the whole message is
  one web address, Open link opens it in a new tab with no opener and no referrer. A message
  joins no run, is not continued after a drop, and is never saved. Its receipt says `shown`.
- Paste: files on the clipboard, such as a screenshot, are chosen as if they had been
  dropped; text pasted outside a text field goes into the message box.

### Thumbnails

- Common photo formats (PNG, JPEG, GIF, WebP, AVIF, BMP; no SVG) up to 32 MB. The sender's
  thumbnail is its own file. The receiver's is the copy it already holds for a download, or
  the saved file read back from its folder. No copy is made for a thumbnail, and Remove takes
  the thumbnail with the copy. A file that is not a picture after all shows none.

### Security code

- Eight characters of Crockford's base32 (no I, L, O or U), shown as "7KQ2 9XWM": forty bits
  of SHA-256 over the two devices' DTLS certificate fingerprints, sorted so that both work out
  the same text. The same code on both screens means the connection runs between them:
  whoever introduced them cannot sit in between without the two codes differing.
- Forty bits, and the order of the exchange, keep a middleman from making the codes match. It
  has to give the device that joins a certificate before it learns that device's own, so it
  can only search on the other side, for one particular code out of about a trillion. With six
  digits, a million certificates made in advance would have been enough.
- Shown in the encryption card, where it stays when the card is folded. A new connection has
  new certificates, and a new code.

### Nearby devices

- `server/nearby.js`: devices whose connections to the server come from the same network
  address see each other while Ephera's first screen is open, each under a made-up name such
  as "Teal Otter", with its kind (phone, tablet or computer). The address is the one the rate
  limits already use: IPv4 as it is, IPv6 by its /64. Behind Cloudflare, as on Render, it is
  the visitor's, from `CF-Connecting-IP`, read only when a trusted proxy saw the request come
  from a Cloudflare address. It is never sent to anyone. Memory only, and a name is new on
  every connection.
- To the server: `nearby-join`, `nearby-leave`, `nearby-request`, `nearby-answer`,
  `nearby-room`, `nearby-cancel`. From it: `nearby-you`, `nearby-peers`, `nearby-request`,
  `nearby-answer`, `nearby-room`, `nearby-cancel`, and `error`.
- One question at a time per device. A device already asking or being asked answers no at
  once. Six questions a minute. An unanswered question, or an acceptance not followed by a
  room, lapses after 30 seconds. Only the device asked can answer; a room is handed over
  once, to the device that accepted; leaving cancels whatever was open.
- `client/nearby.js` (`NearbyClient`) keeps a second connection to the server, open only while
  the first screen is on screen with Visible ticked, and while a room it has made is being
  handed over. The device that asked makes a fresh room without a passphrase and hands it
  over; the other joins it. Both then show the security code. Unticking Visible leaves.
- Without a passphrase, the server that introduced them could in principle sit in between.
  The security code is what shows that it did not.

## Canonical Components

- `client/tally.js` (`RateMeter`, `describeTimeLeft`, `describeRun`'s `rate`)
- `client/capabilities.js` (`text-v1`); `client/sender.js` (`kind` in the metadata)
- `client/nearby.js`; `server/nearby.js`; `server/signaling.js` (the `nearby-*` messages)
- `client/app.js`: `renderOverallProgress` (meters, heartbeat), `getSendGateState({ text })`,
  `getMessageGateState`, `sendMessage`, `showReceivedMessage`, `readSingleLink`, `handlePaste`,
  the message branch of `handleIncomingSession`, `canPreview`, the rows' `setMessage` and
  `setThumbnail`, `deriveSecurityCode`, `showSecurityCode`, `createRoom`, `joinRoom`,
  `syncNearby`, `renderNearby`, `startNearbyRoom`, `joinNearbyRoom`
- `client/index.html`: `#message-input`, `#send-message`, `#security-code`, `#nearby-card`
- Tests: `client/test/tally.test.js`, `metadata.test.js`, `nearby.test.js`; the signaling
  suite's nearby tests; E2E `overall-progress`, `text-message`, `forged-message`, `previews`, `nearby`

## Compatibility

A page without `text-v1` is sent no message, and never sees the new metadata field or the
`shown` receipt. An older page never sends the new server messages, and the server ignores
nothing it relied on before. Rooms, invites and transfers between files are as they were.

## Stage 32 Invariants (Non-Negotiable)

- A message is shown and never saved, joins no run, and is sent only to a peer that
  advertises `text-v1`.
- No thumbnail makes a copy of a file.
- The security code is derived from both devices' certificate fingerprints, has forty bits,
  and is the same on both screens for one connection.
- A device's network address is never sent to another device, and nearby presence is memory
  only, for as long as the first screen is open with Visible ticked.
- Nothing connects nearby unless the device asked accepts, and a room is handed over once.

## Known Limits Left Open

- Nearby devices see each other only when both reach the server from the same address. A
  phone on mobile data and a laptop on Wi-Fi do not, and neither, sometimes, does a device on
  IPv6 with one on IPv4.
- Where many people share one address (some mobile carriers, public Wi-Fi), strangers see
  each other's made-up names and can ask. Nothing connects unless accepted.
- Nearby sessions have no passphrase. People check the security code; the app cannot.
- A message is at most 64 KB, is not continued after a drop, and is kept nowhere: it is gone
  when the tab is closed.
- Accepting or declining each batch, with thumbnails before accepting, is left to Stage 33.

## Change Gate

Any change touching Stage 32 behavior must:

- Pass `npm run scan` and `npm test`
- Pass `npm run e2e:fast` and `npm run e2e`
- Pass `npm run e2e:mobile` and `npm run e2e:cross-browser`
- Rebuild with `npm run build:embed` in `client/premium-dashboard/` when the landing page's
  source changes
