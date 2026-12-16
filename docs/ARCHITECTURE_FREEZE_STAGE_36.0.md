# ARCHITECTURE FREEZE: STAGE 36.0

Stage 36.0 is declared frozen.

## What Stage 36 Changes

Two devices on one network can connect without Ephera's server: when there is no internet,
or the server cannot be reached. They swap QR codes in its place. The connection is the
Stage 35 connection in every other way: the same passphrase proof, security code, offers,
flow control, resume and receive modes.

### The codes

- The first device ("Show my code") makes a connection offer and shows it as a QR code. The
  second ("Scan a code") reads it, makes its answer and shows that; the first reads it, and
  the two connect across the network they share: the same Wi-Fi, or one on the other's
  hotspot.
- `client/offline-code.js` makes a code of what the other browser needs to reach this one and
  nothing more: the media section's `mid`, the ICE username fragment and password, the SHA-256
  fingerprint of the DTLS certificate, the DTLS role, and up to eight host addresses, each an
  IPv4 or IPv6 address or a browser's `<uuid>.local` name, with its UDP port. The first
  device's code also carries the passphrase (base64url of its UTF-8 bytes): one is made if
  none was set, so every connection without the server is encrypted with one.
- A code is one line: `EPHERA1 O|A <mid> <ufrag> <pwd> <fingerprint> <setup> <addresses>
  [<passphrase>]`, a few hundred characters. `readOfflineCode` checks every field against what a
  browser writes (the characters, lengths, roles and address forms above, at most 2,048
  characters in all) before it makes SDP of it again, so a code cannot add a line of its own.
- The connection is made with no ICE servers at all: nothing is sent to a STUN or TURN
  server, and each side waits until it has gathered its addresses (`gatheredDescription`, at
  most five seconds) before its code is drawn.
- A code is used once. The first device makes a new offer each time it shows its code.
- The second device keeps its camera on while it makes its answer: a page that is using the
  camera may name its real address (Chrome does), which the first device can reach where it
  cannot look up a made-up name.

### Without the server

- What the server carries between two devices in a room (each one's abilities, readiness and
  a goodbye) goes over the connection itself: a META frame in the handshake range, flagged
  `META_FLAG_APP` (`0x08`), whose payload is the JSON message. Such a frame is taken only
  during a session without the server, and only `capabilities` and `ready` are.
- Nothing can carry an ICE restart, so a connection whose ICE fails is over at once, and a
  connection that drops is replaced by swapping codes again: the first device shows a new
  code, the second reads it. Interrupted transfers continue from where they stopped (Stage
  26), within the same two minutes.
- An attempt that does not connect is tried again by swapping codes. A second device whose
  own attempt fails within two minutes of reading the first code makes its code again at
  once: Firefox gives up on an attempt about five seconds after making its code when it
  cannot reach the first device by the name it gave.
- Leave sends the goodbye at once and waits for it to leave the browser (at most 400 ms)
  before closing, so the other device is told rather than left reconnecting.

### What the page shows

- The connect screen has a card for it, "Connect without internet". When the page has no
  network (`navigator.onLine` is false) or the nearby devices' connection to the server
  (Stage 32) has failed, the pill says "No internet" or "Server unreachable", the guide says
  what to do, and this card comes first.
- While the codes are swapped, one card shows the step (1 or 2 of 2), the code or the camera,
  and "QR from a picture" for a device whose camera will not focus. Once connected, the pill
  says "Connected without internet".
- The page cannot fetch anything once the server is out of reach, so while the connect
  screen is up it fetches what draws and reads the codes and every font it draws with
  (`prefetchForOffline`, 1.5 s after the screen appears; a page that goes on into a room does
  not).

### Also in Stage 36

- The transport's send loop no longer leaves a rejected promise behind when the channel
  closes under it (it was reported as an uncaught error after every dropped connection).

## Canonical Components

- `client/offline-code.js`: `encodeOfferCode`, `encodeAnswerCode`, `readOfflineCode`
- `client/transport.js`: `gatheredDescription`, `sendAtOnce`, `flushed`, `GATHER_WAIT_MS`
- `client/app.js`: in `createPeerLink`, `createTransport({ withoutServer })`,
  `watchConnectAttempt`, `describeOffer`, `describeAnswer`, `acceptAnswer`, `sendAppFrame`,
  `handleInboundAppFrame`, `letGoodbyeLeave` and `META_FLAG_APP`; on the page, `offline`,
  `startOfflineAsFirst`, `startOfflineAsSecond`, `showOfflineCode`, `makeOfflineAnswer`,
  `readScannedOfflineCode`, `offlineAttemptFailed`, `restartOfflinePairing`,
  `leaveOfflinePairing`, `renderOffline`, `getOfflineGuide`, `serverUnreachable`,
  `prefetchForOffline`, and the camera's two targets, `JOIN_SCAN` and `OFFLINE_SCAN`
- `client/index.html`: `#offline-card`, `#offline-pair-card`
- Tests: `client/test/offline-code.test.js`; `e2e/offline.e2e.cjs` (`npm run e2e:offline`),
  with the helpers it shares with the cross-browser gate in `e2e/browsers.cjs`

## Compatibility

A page from before Stage 36 has no card for this, so both devices need this version. A code
starts with `EPHERA1`; a later format takes a new prefix, and a code of another version is
refused as not a code.

## Stage 36 Invariants (Non-Negotiable)

- Without the server, nothing is sent anywhere but to the other device: no ICE servers, no
  request to any site.
- A code carries only what is listed above. It never names a file, a device or a person.
- The passphrase is shown only in the first device's code, on its screen, and is never kept.
- Each connection proves its passphrase and shows its security code before anything is sent,
  as with the server.
- An app frame (`META_FLAG_APP`) is never taken in a room: the server's messages cannot be
  imitated by a device in one.
- Codes, like everything else, live in the page's memory only.

## Known Limits Left Open

- Both devices must have opened Ephera while they had internet. The page keeps nothing for
  later by design: no service worker and no storage.
- Each device reads the other's code, so each needs a camera, or a photo of the other code.
- The two must be able to reach each other on the network: guest and public Wi-Fi often
  keep devices apart, a phone's hotspot does not.
- Two devices only: a third needs the server.
- When the first device cannot be reached by the name its browser gave (where a network does
  not pass those lookups), a second device in Firefox makes a new code every five seconds,
  and the first device has to read the newest one.

## Change Gate

Any change touching Stage 36 behavior must:

- Pass `npm run scan` and `npm test`
- Pass `npm run e2e:offline` with Chromium, Firefox and WebKit (every pairing), and once with
  `OFFLINE_HIDE_ADDRESSES=1`
- Pass `npm run e2e:fast`, `npm run e2e`, `npm run e2e:mobile` and `npm run e2e:cross-browser`
