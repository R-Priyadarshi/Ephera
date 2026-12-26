# Project Map (Files + Responsibilities)

This is a **file-by-file map** of what exists in this repo (excluding `node_modules/` and `.git/`).

Ephera is not “storage”. It is an **ephemeral P2P transport engine**:
- WebRTC DataChannel moves bytes directly between two peers.
- A signaling server exists to exchange SDP/ICE so peers can connect, and (Stage 43) to relay
  the sealed messages of two peers that cannot reach each other directly.
- The engine is designed to be **zero-memory**: no disk writes, no DB/cache, no transfer history.

## Top-Level

- `.gitignore`
  - Ensures secrets/artifacts like `node_modules/` and `.ephera-dev-tls/` aren’t committed.
- `.dockerignore`
  - Keeps Docker builds from copying `node_modules/`, `.git/`, etc.
- `Dockerfile`
  - Container build for the app server (`npm start`), intended for HTTP behind a TLS reverse proxy.
- `package.json`
  - Root scripts:
    - `npm run dev` / `npm run dev:secure` for local usage.
    - `npm start` for a single-port deployable server (`server/serve.js`).
    - `npm run scan` runs a lightweight zero-memory compliance scan (guards against persistence regressions).
    - `npm test` for regression tests (client + server).
    - `npm run e2e` for real WebRTC E2E with Playwright.
    - `npm run e2e:relay` for relay-runtime E2E (dynamic TURN secret or static TURN creds).
    - `npm run e2e:relay:required` for required relay-runtime gating (fails if relay scenario is not executed).
    - `npm run e2e:perf` for heavier perf gates (100MB transfer + heap/buffer sampling).
    - `npm run e2e:soak` for optional soak gates (idle connection + extra connect/disconnect cycles).
    - `npm run e2e:fast` runs the smoke subset used on every push.
    - `npm run e2e:mobile` runs the layout gate (landing, intro, and a full two-device session at five widths up to 768 px; the landing page alone at five more up to 1440 px).
    - `npm run verify` runs `test` then `e2e`.
    - `npm run perf` runs `test` then `e2e:perf`.
    - `npm run gates` runs `scan`, `perf`, then `e2e:soak` (slow, “do everything” mode).
    - `npm run gates:full` runs `gates` then `e2e:relay:required`.
    - `npm run gates:relay-local` runs local compose-backed relay required gate (`scripts/relay-gate-local.cjs`).
    - `npm run build:app-images` draws the installed app's icons and screenshots, and the picture shown with a shared link (`scripts/app-images.cjs`).
    - `npm run verify:live -- <address>` compares every file a live site serves with the newest commits (`scripts/verify-live.cjs`, Stage 35).
  - `postinstall` runs `npm --prefix server install` so one install sets up the signaling dependency.
- `package-lock.json`
  - Dependency lock for the root package.
- `README.md`
  - “How to run” and “how to test” entry point.
- `LICENSE`
  - All rights reserved. Ephera is not open source.
- `THIRD_PARTY_NOTICES.md`
  - The components written by others that ship in the repository, with their licenses.
- `ZERO_MEMORY_MANIFESTO.md`
  - Non-negotiable constraints (no persistence, no logs, no recovery).
- `THREAT_MODEL.md`
  - Security analysis and what Ephera does/doesn’t protect against.
- `PERFORMANCE_HARDENING_CHECKLIST.md`
  - Manual verification gates for memory/backpressure/failure behavior.
- `deploy/docker-compose.turn.yml`
  - Reference compose profile for Ephera app server + coturn relay service.
- `deploy/turn.env.example`
  - Template env for TURN shared secret/TTL/ports/public host.
- `cloudflare/`
  - Stage 35: the copy of the app server that runs the public site on Cloudflare's free plan.
    `pages/` is the site on Cloudflare Pages (`wrangler.jsonc`; `dist/`, built by
    `scripts/build-cloudflare.cjs`), which passes `/signal`, `/relay`, `/healthz`, `/readyz`
    and `/runtime-config` to `worker/`: `worker.js` answers them, runs every room in one
    Durable Object, in memory, with `server/signaling-core.js`, and each relay session in a
    `RelayPipe` object of its own (Stage 43), and `wrangler.jsonc` configures it with every log
    off. `npm --prefix cloudflare run deploy` builds and deploys
    both. `test/worker.test.cjs` runs them beside the app server and compares the two;
    `test/e2e.cjs` runs the browser suite against them.
- `scripts/build-cloudflare.cjs`
  - Stage 35: copies the files the app server serves (`listStaticFiles`), from the committed
    tree or with `--worktree` from disk, into `cloudflare/pages/dist`, with a `_headers` file
    made from `server/security-headers.js`, and the files that make Pages pass the app
    server's own paths to the Worker (`_routes.json`, `_worker.js`) and answer "Not Found"
    (`404.html`).
- `scripts/verify-live.cjs`
  - Stage 35: the live check. Downloads every file of the app from a site and compares it,
    byte for byte, with the newest commits; names the commit and lists each file's SHA-256.
    `.github/workflows/live-check.yml` runs it every hour against the public site.

## `client/` (Browser Engine + App)

- `client/package.json`
  - Declares `"type": "module"` so Node can run `client/test/*.js` as ESM.
- `client/index.html`
  - One page with three surfaces: the intro, the public landing (in `#landing-react-root`),
    and the transfer dashboard. Its head carries what browsers, search engines and chat apps
    read: title, description, canonical address, what search results may show, the site's
    name as structured data, icons and the card for a shared link.
  - Stage 30: the landing page is in it as HTML, on the one line of `#landing-react-root`,
    written by `npm run build:embed` (`premium-dashboard/scripts/prerender.mjs`). Do not edit
    that line by hand.
  - Without JavaScript nothing here can work; a `<noscript>` block says so and covers the rest.
  - The dashboard is a guided flow: start or join, invite, passphrase, receive and send, transfers.
    Everything else (room controls, network, browser check, connection details, transfer log, activity)
    sits under "Advanced settings and diagnostics".
- `client/app.css`
  - Styles for the app shell and the dashboard (no framework, no bundler). One column, one next action.
- `client/preloader-boot.js`
  - Runs before the page is drawn and decides what the visit needs first (Stage 29). A join
    link, a dashboard link or a test page (`?e2e=1`) goes straight to the dashboard: no intro,
    the landing page's script is not fetched, and its HTML stays out of sight
    (`ephera-opens-dashboard`). Any other visit gets the intro, and the landing page's script
    and heading font are asked for at once. How the browser is driven makes no difference
    (Stage 30): search engines run pages in automated browsers. A join link asks search
    engines not to keep it. Stage 31: keeps the browser's offer to install Ephera as an app
    (`window.__epheraInstall`) for the "Install app" buttons, which are drawn later.
    Stage 44: on the Privacy and Terms pages (`data-doc`) it picks the language and stops.
    Stage 50: if a part of the app did not arrive, and so none of it runs, it says so and offers
    to load the page again.
- `client/preloader.css`, `client/preloader.js`
  - The intro, which is also the loading screen: the app's mark being put together (Stage 50),
    which then goes to its place in the page's bar. It opens by itself once the landing page
    works (its root is marked `data-ready`) and it has played (1.7 s); "Skip intro" or the
    mark opens it as soon as the page works. If the landing page's script never arrives it
    shows the app after 12 s.
- `client/fonts.css`, `client/fonts/`
  - Stage 29: Sora (headings) and IBM Plex Mono (small labels and codes), served by the site.
    Everything else uses the fonts of the device.
- `client/favicon.ico`, `client/favicon.svg`, `client/apple-touch-icon.png`, `client/social.jpg`
  - The site's icon in three forms, and the picture shown when the link is shared.
- `client/manifest.webmanifest`, `client/icon-192.png`, `client/icon-512.png`,
  `client/icon-maskable-512.png`, `client/screenshot-wide.jpg`, `client/screenshot-phone.jpg`
  - Stage 31: what a browser needs to install Ephera as an app: the web app manifest (opens on
    the dashboard, in a window of its own), the icons, and the screenshots for the install
    dialog. `npm run build:app-images` (`scripts/app-images.cjs`) draws the pictures.
- `client/robots.txt`, `client/sitemap.xml`, `client/indexnow-key.txt`
  - Stage 30: for search engines. Everything may be read; the site's addresses and when each
    last changed (set by hand when a page changes); the key that lets the site tell Bing and
    others that a page changed (IndexNow). Served by name at the top only (`server/static.js`).
- `client/privacy.html`, `client/terms.html`
  - Stage 44: the Privacy and Terms pages, at `/privacy` and `/terms`. Plain HTML in the app's
    bar and colours (`app.css`), in English or Hindi (`preloader-boot.js`, `i18n.js`). Linked
    from the dashboard's footer and the landing page's, each opening a tab of its own so that a
    room carries on.
- `client/landing-react/`
  - Built output of `client/premium-dashboard/` (`npm run build:embed` there). Do not edit by hand.
    Fetched only by a visit that shows the landing page (`ensureLandingLoaded` in `app.js`). It
    takes over the landing page's HTML in `index.html` (`hydrateRoot`) and marks the root
    `data-ready`.
- `client/premium-dashboard/`
  - React + Tailwind source of the public landing page (despite the folder name). Not served.
    `HeroScene` with `DeviceScene` (an example of the two real screens, one at each side of the
    headline; its messages, call and shared screen are in `SceneLive`), `LiveSection`, `HowToUseSection` (three steps, `FactPictures`
    of what is worth knowing, and the full guide folded away), `PrivacySection` with
    `HowAFileTravels` (what happens when you press Send), `CompareSection` (Ephera and the six
    best-known services, and everything Ephera does), `FinalCta`. The people, the map, the
    photos and the page of a contract are in `Drawings`, the devices in `Devices`; `src/usePlay.js` says when a picture
    may move (Stage 50).
    `src/prerender.jsx` and `scripts/prerender.mjs` draw it into `client/index.html` at build
    time (Stage 30); `src/embed.jsx` takes that over in the browser. `src/installOffer.js`
    (Stage 31) draws "Install app" in `LandingNav` only while the browser offers it.
- `client/download-sink.js`
  - Stage 23 download mode: `DownloadBudget` and `MemoryDownloadSink`. The only place received bytes
    are held, and only when the receiver chose it. Bounded, RAM-only, released on teardown.
- `client/invite-package.js`, `client/invite-qr.js`
  - Parse a pasted invite (text, JSON or link) and build the QR payload (a plain join link).
- `client/resume.js`
  - Stage 26: the rules for continuing a transfer after a dropped connection (file ids, the
    resume fields in META, what the receiver accepts, how long anything is kept). No state of its own.
- `client/wake-lock.js`
  - Stage 26: `TransferWakeLock`, which keeps the screen on while a transfer runs.
- `client/tally.js`
  - Stage 27: `RunTally` and the text of the one line that says how far everything that is
    moving has got, from the first file on (Stage 28). Counters and file ids only.
    Stage 32: `RateMeter` (bytes per second over five seconds) and `describeTimeLeft`.
- `client/nearby.js`
  - Stage 32: `NearbyClient`, the connection that shows devices on the same network while
    the first screen is open, asks and answers, and hands over or joins a room.
    Stage 46: off for a visit through Tor, which the rooms answer with `nearby-off`.
- `client/offer.js`
  - Stage 33: the offer a batch is announced with (names, sizes, small pictures), read with
    hard limits, and `OfferAdmission`, which lets in only the files an accepted offer lists.
- `client/cpace.js`
  - Stage 33: CPace (draft-irtf-cfrg-cpace-21, X25519 and SHA-512), with the draft's test
    vectors in `client/test/cpace.test.js`. X25519 from WebCrypto; Elligator 2 here, in
    constant time.
- `client/join-code.js`
  - Stage 33: join codes: made, shown, read back with a check digit, and the inputs both
    devices give CPace for one connection (`joinCodeRun`).
- `client/offline-code.js`
  - Stage 36: the QR codes two devices swap to connect without the server: what a browser
    needs to reach the other one (ICE credentials, certificate fingerprint, DTLS role, host
    addresses) and, in the first code, the passphrase. Every field is checked before SDP is
    made of it again.
- `client/media-details.js`
  - Stage 35 (`photo-location.js` until Stage 37): where a photo or video was taken, and since
    Stage 37 its device, names, times and edit history, overwritten in place before sending:
    JPEG (with MPF pictures and motion photos), HEIC/HEIF/AVIF, PNG, WebP, TIFF and raw, and
    MP4/MOV/3GP. Same size, every other byte kept, nothing decoded.
- `client/pdf-details.js`
  - Stage 37: a PDF without its Info, XMP, annotation authors and dates, earlier revisions and
    unused objects, written out again; signed and encrypted ones left as they are.
- `client/office-details.js`
  - Stage 37: Word, Excel, PowerPoint and OpenDocument files without their properties, comment
    and revision authors and dates, and ZIP times; signed, locked and old binary ones left.
- `client/hidden-details.js`
  - Stage 37: `cleanFiles`, each file to the cleaner of its kind, found from its bytes.
- `client/sha3.js`, `client/mlkem.js`
  - Stage 37: SHA-3 and SHAKE (FIPS 202) and ML-KEM-768 (FIPS 203), checked against NIST.
- `client/pq-link.js`
  - Stage 37: the quantum-safe offer and answer (ML-KEM-768 and X25519) and the secret both
    devices derive from them.
- `client/relay.js`
  - Stage 43: `RelayChannel`, a data channel through Ephera's relay. The two devices make a
    quantum-safe secret over it (with `client/pq-link.js`), the first committing to its half
    first, and seal every frame with AES-256-GCM under a counter; the exchange stands in for
    the DTLS fingerprints in the security code and the passphrase proof. Also the ticket check
    and the relay's own rules, the same as the server's. Stage 49: records of sound and pictures
    (`sendLive`, `onlive`).
- `client/live-relay.js`, `client/live-clock.js`, `client/live-ear.js`
  - Stage 49: calls and screens through the relay. `RelayMedia` packs sound and pictures with the
    browser's encoders, sends what has gathered ten times a second, measures what the way takes,
    and gives the page lines that work as WebRTC's transceivers do. The worker that keeps its beat
    in a page behind others, and the audio worklet that takes the sound.
- `client/group-call.js`
  - Stage 49: a call of several, on the device that made the room: everybody's voice for each
    device without its own (`VoiceMix`), and their pictures side by side (`PictureWall`).
- `client/even-sound.js`
  - Stage 49: the worker that fills Firefox's packets of sound up to one size before they are
    sealed. The other browsers are asked for that in a connection's description (`evenSound` in
    `client/transport.js`).
- `client/sha256.js`, `client/fingerprint-worker.js`
  - Stage 37: SHA-256 a slice at a time, and the worker that fingerprints files off the page.
- `client/alerts.js`
  - Stage 35: `ArrivalAlerts`, the chime, the count in the tab's title, the vibration and the
    pop-ups that tell of an arrival while the page is not in front. They name nothing.
- `client/sealed.js`
  - Stage 45: sealed files. Seven words drawn on the device, PBKDF2 and AES-256-GCM in 1 MiB
    pieces (STREAM), sealing to any writer and opening piece by piece; each way a file can be
    wrong is a `SealedError` of its own.
- `client/seal-sheet.js`
  - Stage 45: `SealSheet`, the sheet on the first screen that seals and opens: the files, the
    words, where the bytes go (a file the person names, or download mode's memory), and
    letting everything go when it closes.
- `client/sealed-note.js`
  - Stage 46: sealed notes. A note of up to 1,000 bytes, padded to one of five sizes and
    sealed with a sealed file's words and key into the `#note=` fragment of a link; opening it
    refuses each way a link can be wrong with a `SealedError`.
- `client/note-sheet.js`
  - Stage 46: `NoteSheet`, the sheet that seals a note into a link and opens one, from the
    page's own address or a pasted link, and clears everything when it closes.
- `client/route.js`
  - Stage 28: whether a connection is direct or goes through a relay, from the candidate pair
    in use in the connection's own statistics. Candidate types only.
- `client/vendor/`
  - `qrcode-generator.js` and `jsQR.js`, kept in the repository so that QR codes need no other
    site and fit the CSP. Neither is part of the page (Stage 29): `app.js` fetches the first
    when a room is created and the second when someone scans (`loadVendorScript`), and since
    Stage 36 both once the connect screen is up (`prefetchForOffline`).
- `client/app.js`
  - Wiring between the engine, signaling and the page:
    - Stage 34: `createPeerLink()` holds one connection to one other device: its transport,
      checks, transfers, offers and what continues them after a drop. A guest has one; the
      device that made the room has one in `links` per device, routed by `from` and `peerId`
      (`linkOfPeer()`, `linkForArrival()`), and ends one with `endLink()`. Seats, the device
      list, the Send gate across ticked devices: `requestSeats()`, `renderDevices()`,
      `getPageSendGate()`
    - `getGuide()` / `renderExperience()`: the single "what to do next" line, the four steps, and
      which cards are on screen
    - `setAwaited()` / `renderWayThere()` (Stage 50): the button at the foot of the screen that
      goes to an offer, an invitation or a message that has arrived out of view
    - `showNotice()`: plain-language explanation whenever a session ends or a join fails
    - Session recovery (Stage 24): `failBeforeRoom()`, `handleRoomMessage()`,
      `handleSignalingSocketClosed()`, `resetPeerLink()`, `handleTransportEnded()`
    - Passphrase proof loop (`ensurePassphraseHandshakeLoop()`): keeps offering proof until both
      devices are verified, however the passphrase was entered
    - Receive modes: folder (streams to disk), download (Stage 23), discard
    - Flow control (Stage 22): acknowledges consumed chunks; routes ACKs to outbound senders
  - Also:
    - WebSocket signaling (create/join room, relay SDP/ICE)
    - Ephemeral room admission key handling (`roomJoinKey`) for create/join/reconnect
    - Secret-link hygiene for `roomJoinKey`/`passphrase`:
      - Generate join links with secrets in URL fragment (`#...`), not query
      - Accept legacy query secrets as fallback, then strip from address bar
    - Creates `EpheraTransport` and hooks it to the signaling channel
    - Sets up `EpheraReceiver + SessionManager` for inbound transfers
    - Streams outbound files with `EpheraSender` (supports concurrent sends + weights)
    - Tracks outbound `transferId`s to support:
      - Delivery receipts (receiver -> sender)
      - Peer abort propagation (receiver cancel -> sender abort)
    - Passphrase verification handshake (P2P, encrypted META) to prevent wasted transfers under passphrase mismatch
    - Secure mode passphrase UX (never stored; used only in memory)
    - Owner authority UX:
      - Displays local/owner signaling identities (`peerId`, `ownerPeerId`)
      - Gated owner-only controls for room key rotation and room close
      - Handles owner-governance signaling events (`room-key-rotated`, `room-owner-changed`, `room-closed`)
    - Folder-based receive via File System Access API (secure contexts only)
    - Key hardening invariant: **signaling loss must not kill an active P2P session**
- `client/transport.js`
  - WebRTC transport + backpressure + Stage 4 fair scheduling:
    - `send(frame)` serializes all `channel.send()` to enforce backpressure correctness
    - `sendStream(readable, { weight })` streams framed messages fairly across concurrent producers
    - ICE candidate queueing to tolerate early candidate arrival
    - Deterministic teardown on close/error
    - Stage 33: `LinkLiveness` and `startLiveness` (a beat each second; three seconds with no
      byte received on any candidate pair close the connection), and a peer connection that
      fails to make its own first description is made again, once
- `client/sender.js`
  - Protocol framing for outbound transfers:
    - `START -> META? -> CHUNK* -> END` (or `ABORT`)
    - Chunk sizing (~64KB frames), backpressure-safe via `transport.sendStream()`
    - Stage 6 optional encryption (AES-256-GCM per chunk) when passphrase is set
    - Stage 7 optional metadata frame (filename/type/size) with bounds
    - Stage 21 bounded chunk counter (`MAX_CHUNK_INDEX`)
    - Stage 22 flow window: `flowWindowChunks`, `handleAck()`
- `client/receiver.js`
  - Binary protocol decoder:
    - Parses incoming framed messages
    - Emits session events (start/chunk/end/abort/meta/ack) without owning session lifecycle
    - `encodeAckFrame()` for Stage 22 flow-control acknowledgements
    - `MSG_ALIVE` and `encodeAliveFrame()` for the Stage 33 beat
- `client/session/SessionManager.js`
  - Routes decoded events to per-transfer sessions by `transferId`
  - Owns session creation/removal and channel-death semantics (abort all)
- `client/session/TransferSession.js`
  - Per-transfer lifecycle:
    - Enforces chunk ordering
    - Exposes a single `ReadableStream`
    - Abort isolation (one session abort does not kill others)
    - Bounded buffering policy (abort if consumer stalls too hard)
    - Holds optional one-shot META (Stage 7)
- `client/crypto.js`
  - Application-layer crypto (passphrase mode):
    - Stage 25, what the dashboard uses: a link secret per connection
      (`deriveLinkSecret`: PBKDF2 over the passphrase and both devices' link nonces) and a key
      per transfer and direction (`deriveTransferKey`: HKDF) -> AES-256-GCM
    - `deriveAesGcmKey` (PBKDF2 with salt = transferId) remains for the engine's own tests only;
      the scan fails if `client/app.js` uses it
    - Per-chunk nonces derived from `transferId || chunkIndex`
    - AAD binds ciphertext to protocol header fields
    - Stage 21 nonce domains: chunks, receipt (`encryptReceipt`) and META never share a nonce
- `client/meaning.js`
  - “Meaning” advisory hints (category/size-range/mime-hint). Receive-only since 2026-11-27: the app
    no longer sends them, because they travelled through the signaling server. An older peer's hint
    is still shown under Advanced.
- `client/capabilities.js`
  - Stage 10 protocol compatibility contract:
    - Sanitizes capability payloads
    - Evaluates protocol-range + required-feature compatibility
    - Produces deterministic fail-closed reason codes for gating

### `client/test/` (Canonical Engine Regression)

All tests here run against the real engine stack using loopback transports (fast, deterministic).

- `client/test/run-all.js`
  - Runs the full client regression suite (Stage 3 + Stage 4 + Stage 6 + Stage 7 + Stage 10).
- `client/test/run-stage3.js`
  - Runs only the Stage 3 regression set (structured concurrency / abort semantics / memory test).
- `client/test/concurrency.test.js`
  - Multiple concurrent transfers share one transport; ensures correct interleaving and isolation.
- `client/test/abort.test.js`
  - Verifies abort is terminal and isolated.
- `client/test/channel-death.test.js`
  - Verifies transport close aborts all sessions.
- `client/test/memory.test.js`
  - Repeated transfers to catch reference leaks; forces GC under Node (`--expose-gc`) and asserts sessions are collectible.
- `client/test/receiver-backpressure-overflow.test.js`
  - Verifies bounded receiver buffering: stalled consumer triggers deterministic abort (no unbounded JS-side accumulation).
- `client/test/transport.backpressure.test.js`
  - Validates DataChannel backpressure gating in `transport.send()` (wait/resume + destroy unblocks).
- `client/test/fairness.equal-weights.test.js`
  - Stage 4 scheduler fairness regression (equal weights interleave progress).
- `client/test/fairness.weighted-priority.test.js`
  - Weighted priority regression (high weight dominates early without starving low weight).
- `client/test/scheduler.liveness.test.js`
  - Scheduler deadlock/liveness regression (slow producer must not block others).
- `client/test/encryption.passphrase.test.js`
  - Stage 6 encryption regression (passphrase encrypt/decrypt correctness).
- `client/test/capabilities.negotiation.test.js`
  - Stage 10 compatibility regression (version overlap + required-feature contracts + pending/invalid states).
- `client/test/metadata.test.js`
  - Stage 7 META framing/routing regression (bounded + one-shot).
- `client/test/handshake-domain.test.js`
  - Stage 9 reserved transferId domain regression.
- `client/test/invite-package.test.js`, `client/test/invite-qr.test.js`
  - Invite parsing and QR payload regressions.
- `client/test/crypto.nonce-domains.test.js`
  - Stage 21: META, receipt and chunks never share a keystream; cross-domain opens fail.
- `client/test/flow-control.test.js`
  - Stage 22: a slow consumer is paced instead of aborted; ACK input cannot widen the window.
- `client/test/download-sink.test.js`
  - Stage 23: byte-exact round trip, budget enforced mid-stream, memory given back.
- `client/test/link-binding.test.js`
  - Stage 25: echoed and replayed frames do not open; a transfer ID is accepted once; a sender
    without a key sends nothing; tiny chunks cannot pile up; an invalid frame is reported.
- `client/test/resume.test.js`
  - Stage 26: resume metadata and the receiver's decisions; the sender counts confirmed bytes and
    tells a lost link from a cancel; a file cut off mid-way continues on a new link under a new
    key and comes out byte-identical.
- `client/test/wake-lock.test.js`
  - Stage 26: the screen lock is requested only during transfers, re-requested when the page is
    visible again, and its absence or refusal changes nothing.
- `client/test/tally.test.js`
  - Stage 27: the totals a file's metadata may state, how files that finish, fail, pause and are
    sent again move the count, when a run is over on the receiving side, and the line's text,
    for one file too (Stage 28).
- `client/test/route.test.js`
  - Stage 28: direct, relay or not known for every combination of candidate types, and the
    pair in use found in each of the ways browsers mark it.
- `client/test/media-details.test.js`
  - Stage 35: every format built byte by byte with a known location; each comes out the same
    size, without it, and changed nowhere else. Damaged, overlapping, unreadable and oversized
    files too. Stage 37: every other detail, what is kept, and each output cleaned again unchanged.
- `client/test/pdf-details.test.js`, `client/test/office-details.test.js`
  - Stage 37: built files with every detail the cleaners remove, what they keep, and every case
    they refuse.
- `client/test/mlkem.test.js`
  - Stage 37: NIST's ACVP vectors for ML-KEM-768 (`client/test/fixtures/mlkem768-acvp.json`)
    and the FIPS 202 examples for SHA-3.
- `client/test/relay.test.js`
  - Stage 43: two channels through a stand-in relay: the exchange, every frame size, records
    changed, dropped, reordered or repeated, a broken commitment, two sessions joined, ping,
    drain and close; the transport on the relay; liveness with the relay's longer quiet.
- `client/test/pq-link.test.js`, `client/test/fingerprint.test.js`
  - Stage 37: both devices get one secret, tampering gives two; SHA-256 against FIPS 180-4 and
    WebCrypto however it is split; a sealed fingerprint opens only for its file, connection
    and direction.
- `client/test/alerts.test.js`
  - Stage 35: the count, the chime and its pause, vibration, sound off, and pop-ups allowed,
    refused, impossible on a phone or in a browser that throws, and taken back.
- `client/test/sealed.test.js`
  - Stage 45: sealed files round trip, and every change, cut, swap or wrong word is refused.
- `client/test/sealed-note.test.js`
  - Stage 46: sealed notes round trip at every size, and every changed byte, cut, padding,
    version, round count or wrong word is refused.
- `client/test/live-relay.test.js`
  - Stage 49: two ends of `client/live-relay.js` joined by a line played in played time: a voice
    in time beside a camera on wide, narrow and changing lines, a file beside it, pictures given
    up half way, what silence and a still screen cost, and messages that are refused.
- `client/test/even-sound.test.js`
  - Stage 49: descriptions, in the order each browser writes them, ask for packets of one size and
    leave the loudness out; a packet filled up holds the sound it had, by RFC 6716.

## `server/` (Stateless Signaling)

- `server/README.md`
  - Signaling purpose and guarantees (RAM-only rooms, no logs, no payload).
- `server/package.json` / `server/package-lock.json`
  - Minimal dependency set for signaling (`ws`).
- `server/signaling-core.js`
  - Stage 35: the signaling protocol, apart from any one kind of server (`attachSignaling`):
    everything listed under `server/signaling.js` below. Runs on `ws` here and on a Durable
    Object on Cloudflare (`cloudflare/worker/worker.js`), where pings are `{"type":"ping"}` messages.
    Stage 46: `cameThroughTor()`, from the mark the Worker passes on, or behind a trusted
    Cloudflare proxy from `CF-IPCountry: T1`; such a visitor is shown to nobody as nearby.
- `server/runtime-config.js`, `server/security-headers.js`
  - Stage 35: the ICE/TURN settings behind `/runtime-config`, and the headers every response
    carries, shared by `server/serve.js` and the Cloudflare copy. Stage 43: `RELAY` (on unless
    `off`), told to the page as `relay: true`.
- `server/relay-desk.js`
  - Stage 43: who may use Ephera's relay. Hands out a session's two tickets, each good once for
    60 seconds, admits them, and counts the messages relayed in a UTC day against
    `RELAY_MESSAGES_PER_DAY`. In memory, with the rooms; shared with the Cloudflare copy.
- `server/relay.js`
  - Stage 43: the relay on the app server, at `/relay`: joins the two sockets of one session
    and passes binary messages between them, nothing else, and reports what passed to the desk.
- `server/signaling.js`
  - Puts `server/signaling-core.js` on a `ws` WebSocketServer (Stage 35). Before, the module itself:
    - Validates message shapes + room IDs
    - Relays opaque `signal` payloads only (no inspection)
    - Enforces `maxPayload`, max peers per room, optional Origin allowlist
    - Enforces connection and room pressure caps (`MAX_CONNECTIONS`, `MAX_ROOMS`)
    - Enforces per-IP admission pressure caps (`MAX_CONNECTIONS_PER_IP`, `MAX_MESSAGES_PER_IP_PER_WINDOW`)
    - Enforces per-IP room operation throttle (`MAX_ROOM_OPS_PER_IP_PER_WINDOW`, `ROOM_OPS_WINDOW_MS`, `ROOM_OPS_COOLDOWN_MS`)
    - Shapes `join-room` denials (`JOIN_DENY_DELAY_MS`) with unified `Join unavailable` miss/full surface
    - Enforces ephemeral room admission auth (`roomJoinKey`) for joins
    - Mints ephemeral per-connection `peerId` and tracks in-room owner identity (`ownerPeerId`)
    - Enforces owner-only room controls (`rotate-room-join-key`, `close-room`) with deterministic owner transfer on owner leave
    - Stage 33: `room-code` (a room number for a waiting room's join code, owner only) and `join-code` (enter a room by its number, ten room operations' worth)
    - Stage 34: `room-seats` and `remove-peer` (owner only), signals between the owner and one guest (`to`, `from`), a `hostKey` that keeps a room for its owner, and a guest's `sid` passed on to the owner
    - Enforces per-IP owner-op abuse throttle (`MAX_OWNER_OPS_PER_IP_PER_WINDOW`, `OWNER_OPS_WINDOW_MS`, `OWNER_OPS_COOLDOWN_MS`)
    - Enforces per-socket message-rate caps (`MAX_MESSAGES_PER_WINDOW`, `MESSAGE_RATE_WINDOW_MS`)
    - Optional proxy-aware IP attribution via `TRUST_PROXY=N` (Nth entry from the right of `X-Forwarded-For`)
    - Supports optional strict same-origin Origin policy (`enforceSameOrigin`)
    - Ping/pong keepalive to terminate dead sockets
- `server/nearby.js`
  - Stage 32: nearby devices. Groups connections by network address, gives each a made-up
    name, and passes questions, answers and one room between two devices. Memory only.
- `server/rooms.js`
  - In-memory room store:
    - Waiting-room TTL (0–1 peer) only
    - Room destroyed when empty
    - Stage 33: room numbers for join codes (`assignNameplate`, `claimNameplate`), one per
      waiting room, gone when used, when anyone enters the room, or when it ends
    - Active rooms (2 peers, or the seats their owner added) are not killed by an absolute timer
    - Stage 34: `seats` and `hostKey` on a room; a room with a host key waits for its owner
- `server/index.js`
  - CLI entrypoint for signaling-only server (intentionally silent).
- `server/serve.js`
  - Combined “app server”:
    - Static client + same-origin signaling on one port
    - Enforces same-origin WebSocket `Origin` by default (`ENFORCE_SAME_ORIGIN=1`)
    - Optional HTTPS if `TLS_KEY_PATH` + `TLS_CERT_PATH` are provided
    - Health endpoints: `/healthz`, `/readyz`
    - Runtime client config endpoint: `/runtime-config` (supports `ICE_SERVERS_JSON` + `ICE_TRANSPORT_POLICY`)
    - Optional dynamic TURN credential minting (`TURN_URLS_JSON` + `TURN_AUTH_SECRET` + `TURN_TTL_SECONDS`)
    - Deterministic shutdown drain for stuck HTTP sockets (`SHUTDOWN_GRACE_MS`)
    - Conservative security headers; no request logs
    - The request handler cannot be crashed by a request (Stage 24)
    - Stage 35: the old public address answers 308 to the same path at the new one, except the health checks
- `server/static.js`
  - The one static-file resolver, shared by `server/serve.js`, `dev.js` and `dev-secure.js`.
    Never throws; serves only the shipped client (no tests, build sources, dotfiles or unknown types).
    Stage 30: `robots.txt`, `sitemap.xml` and `indexnow-key.txt` by name at the top only
    (`SEARCH_FILES`); other text and XML files stay unreachable. Stage 31: the web app
    manifest the same way (`APP_FILES`). Stage 35: `listStaticFiles`, every file it serves,
    for the Cloudflare build and the live check. Stage 44: `/privacy` and `/terms` exactly
    (`PAGES`), as Cloudflare Pages serves `privacy.html` and `terms.html`.

### `server/test/` (Signaling Regression)

- `server/test/signaling.test.js`
  - Exercises signaling behaviors: relay, room/full/collision semantics, TTL, payload caps, per-IP controls, room-op throttle, and owner-op abuse throttle.
- `server/test/relay.test.js`
  - Stage 43: the desk's tickets, expiry, waiting cap and daily allowance at UTC midnight; relay
    requests and refusals through the rooms; the pipe's messages both ways and every refusal.
- `server/test/serve.test.js`
  - Verifies static/security headers, path guards, app-server health/readiness/runtime-config endpoints, and same-origin WS signaling.
  - `testHostileStaticPathsNeverCrashServer`: NUL bytes, broken encodings, traversal, private paths, wrong methods.
- `server/test/static.test.js`
  - Unit tests for the static resolver.
- `server/test/verify-live.test.js`
  - Stage 35: the live check against sites served from a repository made for it: its newest
    commit, an older one, a changed file, a missing file and a weaker header.
- `server/test/signaling.stress.test.js`, `server/test/signaling.fuzz.test.js`
  - Concurrency stress and seeded fuzzing of the signaling protocol.
- `server/test/run-all.js`
  - Runs the signaling suite and prints start/pass markers.

## `docs/` (Governance)

- `docs/INVARIANTS.md`
  - System-level “constitution” (what behaviors are allowed).
- `docs/GATES.md`
  - Change gates: what must pass before altering frozen components.
- `docs/ARCHITECTURE_FREEZE_STAGE_3.3.md`
  - Stage 3 structured concurrency freeze (session routing/lifecycle ownership).
- `docs/ARCHITECTURE_FREEZE_STAGE_4.0.md`
  - Stage 4 scheduler fairness freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_5.0.md`
  - Stage 5 transport hardening freeze (signaling reconnect + ICE restart gating).
- `docs/ARCHITECTURE_FREEZE_STAGE_6.0.md`
  - Stage 6 passphrase encryption freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_7.0.md`
  - Stage 7 metadata frame freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_8.0.md`
  - Stage 8 delivery receipts + peer abort freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_9.0.md`
  - Stage 9 passphrase verification handshake freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_10.0.md`
  - Stage 10 protocol compatibility freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_11.0.md`
  - Stage 11 app-server shutdown determinism freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_12.0.md`
  - Stage 12 signaling per-IP admission controls freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_13.0.md`
  - Stage 13 signaling room-abuse throttling freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_14.0.md`
  - Stage 14 signaling join-enumeration resistance freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_15.0.md`
  - Stage 15 room admission auth freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_16.0.md`
  - Stage 16 log-safe secret-link handling freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_17.0.md`
  - Stage 17 ephemeral peer identity + owner authority freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_18.0.md`
  - Stage 18 owner-control UX gating freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_19.0.md`
  - Stage 19 owner-op abuse throttling freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_20.0.md`
  - Stage 20 TURN secret hygiene + relay required aggregation freeze.
- `docs/ARCHITECTURE_FREEZE_STAGE_21.0.md`
  - Stage 21 nonce domains (receipt no longer shares the META nonce).
- `docs/ARCHITECTURE_FREEZE_STAGE_22.0.md`
  - Stage 22 receiver-driven flow control.
- `docs/ARCHITECTURE_FREEZE_STAGE_23.0.md`
  - Stage 23 download mode (the bounded exception to stream-only receiving).
- `docs/ARCHITECTURE_FREEZE_STAGE_24.0.md`
  - Stage 24 app-server request safety + session recovery + the one-next-action contract.
- `docs/ARCHITECTURE_FREEZE_STAGE_25.0.md`
  - Stage 25 connection-bound passphrase keys, hostile-peer bounds, receive-target safety,
    signaling-server robustness (the fixes that came out of two independent reviews).
- `docs/DEPLOYMENT.md`
  - Reverse proxy examples + “disable access logs” guidance.

## `e2e/` (Real WebRTC)

- `e2e/webrtc-app.e2e.cjs`
  - Headless Chrome E2E:
    - Opens two real browser pages
    - Establishes WebRTC DataChannel via signaling
    - Sends one or more files and asserts byte counts
    - Covers: same-origin signaling, secure-by-default, plain mode, multi-file, passphrase mode,
      protocol mismatch gating, passphrase mismatch gating,
      peer-left (receiver signaling close), signaling restart, signaling server crash mid-transfer,
      sender tab close mid-transfer, receiver cancel mid-transfer, repeated connect/disconnect cycles (no reload),
      `npm start` app-server path, relay-runtime-config path (`E2E_RELAY_RUNTIME=1`),
      join-link fragment secret assertions (no secret query params),
      owner-authority control flows (`owner-authority-ui`, `owner-disconnect-transfer-ui`),
      and a forced-GC session leak gate.
    - Optional perf mode (`npm run e2e:perf` / `E2E_PERF=1`):
      100MB transfer with heap + `bufferedAmount` sampling (automated approximation of manual performance gates).
    - Stage 22-24 scenarios: `slow-receiver-flow-control`, `download-mode`, `failed-join-recovers`,
      `host-keeps-room-after-early-leave`, `waiting-host-survives-signaling-restart`.
    - Stage 25 scenarios: `hostile-peer` (a script injected into the test pages drops, rewrites,
      records and replays single DataChannel frames, so the test can be the attacker: echoed
      proof, truncated transfer, forged receipt, replay, text message, garbage frame),
      `plain-download-name`, `double-join` (also: staged files do not survive a session),
      `receive-folder-names` (no overwrite, same-named files, portable names, no leftovers),
      `connect-deadline`, `reconnect-refused` (its own app server with a tiny room-op budget).
      Local runs only; they are not part of the remote lists.
    - When a channel never opens, the error carries both pages' state and activity log.
- `e2e/mobile-layout.e2e.cjs`
  - Layout gate at 320, 360, 390, 430 and 768 px: no horizontal overflow, no overlapping or clipped
    content, touch targets of at least 44 px, no text squeezed into a sliver.
  - Covers the intro, the landing, and a complete two-device session (typed passphrase, download
    mode, delivery, the Advanced panel, and the notice shown when the other device leaves).
  - Stage 29: the landing page with its guide folded and open; the intro held back until the
    landing page is let through, then opening by itself, at a click on the logo and at
    "Skip intro"; a landing page that arrives at the second attempt and one that never
    arrives; a dashboard link that fetches nothing of the landing page until "About Ephera";
    fonts and their weights; nothing loaded from another site; the page without JavaScript; the
    page head and every file it names.
  - Stage 30: what a search engine reads in the HTML alone, and what it is shown when it runs
    the page in an automated browser (the landing page, its HTML taken over, not redrawn);
    join links and dashboard links before `app.js` has run; `robots.txt`, `sitemap.xml`, the
    IndexNow key and the structured data.
  - Stage 31: the manifest and every picture it names at its size; Chrome's own verdict that
    Ephera can be installed, in an ordinary profile, with no service worker; the "Install app"
    buttons at each width, after a press, after an install and with a room open.
  - Stage 44: the Privacy and Terms pages at 320px and 1280px, light and dark: their own files
    only, every tap target full size, all of it in Hindi from the
    device or the switch, links that keep the language, and the app's links opening a tab of
    their own in the app's language.
- `e2e/cross-browser.e2e.cjs`
  - Cross-browser gate (`npm run e2e:cross-browser`): Chromium, Firefox and WebKit on opposite ends in
    every pairing. Drives the real UI (create, open the invite link, wait for "Verified", download
    mode), sends files in both directions and compares the SHA-256 of what was downloaded.
  - Stage 29: before the pairings each engine goes through the front door by itself: the
    intro that opens onto the landing page, the landing page fetched on demand and fetched
    again after a failure, and the invite QR code drawn by a library fetched once the
    connect screen is up (Stage 36).
    Stage 30: in each engine the landing page's HTML is taken over, not drawn again.
  - Uses the full `playwright` package; engines that are not installed are reported as skipped.
- `e2e/offline.e2e.cjs`
  - Stage 36 gate (`npm run e2e:offline`): two pages load, the server is stopped, and they
    swap codes read from pictures, connect, send files both ways, continue a file cut off in
    the middle after swapping again, and leave, in every pairing of Chromium, Firefox and
    WebKit. Before that each engine shows "No internet" when its browser is offline.
- `e2e/browsers.cjs`
  - What the cross-browser and offline gates share: the app server, launching the engines,
    and sending files between two pages with the received bytes compared by SHA-256.
  - Stage 49, for the main suite too: which tones a page plays (`hears`), and that the sound it
    sends goes in packets of one size (`speaksEvenly`).
- `e2e/staging-smoke.cjs`
  - Three-check smoke test against a deployed URL.
