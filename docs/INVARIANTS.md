# SYSTEM INVARIANTS

- Decoder Truth:
  - receiver.js behavior is identical with or without callbacks
  - receiver.js never branches on session or routing logic

- Abort Semantics:
  - Sender abort → session stream errors
  - Channel death → ALL sessions abort
  - Abort is terminal; no resurrection

- Memory Safety:
  - O(1) memory per active session
  - No buffers, arrays, or accumulation in the transfer engine
    (the one bounded, opt-in exception is the Stage 23 download sink, which sits outside the engine)
  - All references released on teardown

- Ownership Model:
  - Transport lifecycle → app.js
  - Routing → SessionManager
  - Stream lifecycle and ordering → TransferSession

- Signaling Independence (Stage 5):
  - After WebRTC P2P is open, loss of signaling must not terminate the P2P session
  - Best-effort signaling reconnect may occur, but must not restart/replace the active WebRTC transport
  - After reconnect, peers must re-announce ephemeral readiness/crypto mode (no persistence)

- Deletion Authority:
  - Sessions removed ONLY on END, ABORT, or channel death

- Fair Scheduling (Stage 4):
  - Concurrent senders must not starve each other
  - Weighting must influence early scheduling behavior
  - No stream buffering beyond bounded per-producer pending frame
  - Scheduler must not deadlock if another producer is slow or stalled

- Encryption Reinforcement (Stage 6):
  - If passphrase mode is enabled locally, transfers must fail closed on decrypt errors
  - Nonce uniqueness must hold per transfer and per chunk
  - No plaintext downgrade in passphrase mode

- Passphrase Verification Handshake (Stage 9):
  - In passphrase mode, peers may exchange a bounded encrypted META handshake over the DataChannel to confirm passphrase match
  - Handshake META must use a transferId from a disjoint domain so it can never be routed as session META (reserved: transferId[0] high bit set)
  - Outbound sending UX must be gated on verification success to avoid wasted encrypted transfers under passphrase mismatch

- Protocol Compatibility Contract (Stage 10):
  - Peers must exchange sanitized capabilities (`v`, protocol range, feature sets) before transfers are treated as compatible
  - Compatibility requires protocol range overlap and bilateral required-feature satisfaction
  - Local ready advertisement and outbound send must fail closed until compatibility is confirmed
  - Inbound sessions received while incompatible must be aborted (best-effort) and must not be streamed
  - Capability state is RAM-only and must reset on teardown/reconnect

- App-Server Shutdown Determinism (Stage 11):
  - `/readyz` must fail closed during shutdown (`stopping=true`)
  - Shutdown must be bounded even with stuck HTTP sockets (force-drain after grace window)
  - Forced drain must not persist or log request data

- Signaling Per-IP Admission Controls (Stage 12):
  - Per-IP connection and message-rate caps must be enforced independently of per-socket caps
  - Proxy-supplied client IP headers (`X-Forwarded-For`) must be ignored unless `TRUST_PROXY=1`
  - Per-IP accounting state must be bounded in RAM and released when IP has no active sockets

- Signaling Room-Abuse Throttling (Stage 13):
  - `create-room` / `join-room` attempts must be budgeted per IP with deterministic cooldown on abuse
  - Cooldown enforcement must be independent of per-socket and per-IP message-rate caps
  - Room-op throttle accounting must remain RAM-only and be released when IP has no active sockets

- Join Enumeration Resistance (Stage 14):
  - `join-room` negative outcomes that reveal room presence (`missing` vs `full`) must emit an indistinguishable error surface
  - Join-deny response shaping (bounded delay) must be configurable and RAM-only
  - Join-deny shaping must not bypass or weaken room-op budget/cooldown enforcement

- Ephemeral Room Admission Auth (Stage 15):
  - Room admission key must be RAM-only and scoped to room lifetime (destroyed with room/process)
  - `room-created` must return a join key, and `join-room` must require a matching key
  - Join auth failures must fail closed through the same non-enumerating denial surface (`Join unavailable`)

- Log-Safe Secret Link Handling (Stage 16):
  - Join-link secret material (`roomJoinKey`, optional `passphrase`) must be encoded in URL fragment (`#...`) rather than query params
  - Client link ingest must remain hash-first with query fallback for legacy links, then strip secrets from both query/hash immediately after read
  - Secret-link handling must remain RAM-only and must not introduce persistence or telemetry

- Ephemeral Peer Identity + Owner Authority (Stage 17):
  - Each signaling connection must receive an ephemeral RAM-only `peerId` (destroyed on disconnect/process death)
  - Each room must maintain an in-memory owner identity (`ownerPeerId`) and enforce owner-only privileged operations
  - Non-owner attempts for privileged room operations must fail closed (`Owner privileges required`)
  - Owner departure with remaining peers must deterministically transfer ownership in RAM-only state

- Owner Control UX Gating (Stage 18):
  - Client owner controls (`rotate-room-join-key`, `close-room`) must be locally gated to owner role and fail closed when signaling is unavailable
  - Client authority state (`peerId`, `ownerPeerId`, local role) must be RAM-only and reset on disconnect/cleanup
  - Client must handle owner-governance signaling events deterministically (`room-key-rotated`, `room-owner-changed`, `room-closed`)
  - Owner disconnect transfer must deterministically promote the remaining peer and unlock owner controls without reload

- Owner Operation Abuse Throttling (Stage 19):
  - Owner-op messages (`rotate-room-join-key`, `close-room`) must consume a bounded per-IP budget with cooldown
  - Exceeded owner-op budget must fail closed with `Too many owner operations; retry later` and bounded `retryAfterMs`
  - Owner-op throttling must also apply to non-owner abuse attempts and remain RAM-only

- TURN Secret Hygiene + Relay Required Aggregation (Stage 20):
  - Dynamic TURN runtime config must fail closed when `TURN_AUTH_SECRET` is weak (placeholder or length < 16)
  - Relay local gate must fail closed before runtime when relay secret/TTL env is invalid
  - CI aggregate required status (`required-checks`) must fail if any required upstream job fails
    (`fast-checks` always; `full-e2e` and `relay-required` on `main`, schedule and manual runs)

- Metadata (Stage 7):
  - META is optional and must be one-shot per transfer (duplicates abort the session)
  - META must be bounded in size and must not be persisted beyond the session
  - META may improve UX (filename/progress) but must not change stream integrity semantics

- Delivery Receipts + Peer Abort (Stage 8):
  - Receiver may send a bounded receipt META (`{ v: 1, kind: "receipt", ... }`) after completion (saved/discarded)
  - Receiver cancel/abort may send ABORT to request the sender stop sending (best-effort)
  - Control messages must be P2P (DataChannel) and must not depend on signaling availability
  - Control handling must not add per-CHUNK overhead beyond constant-time type filtering

- Nonce Domains (Stage 21):
  - One AES-GCM key is derived per transfer; no two messages under it may share a nonce, in either direction
  - Payload chunks use indices `0 .. 0xFFFFFFEF`; the receipt uses `0xFFFFFFFE`; transfer META uses `0xFFFFFFFF`
  - Receipt and META ciphertexts must not be interchangeable (distinct AAD domain)
  - A sender must fail closed rather than emit a chunk index above `MAX_CHUNK_INDEX`

- Flow Control (Stage 22):
  - When both peers advertise `flow-v1`, the sender must keep at most its window (48 chunks) unacknowledged
  - The window must stay below the receiver's bounded queue; the Stage 3 overflow abort remains the last line of defence
  - ACK values are untrusted input: they may only move the window forward and never past what was sent
  - Cancel, abort and channel death must release a sender waiting on the window
  - Without negotiated `flow-v1`, no `MSG_ACK` is sent and no window is applied
  - Flow control must not add buffering on either side

- Download Mode (Stage 23):
  - Holding a received file in memory is allowed only in the receiver-selected download mode
  - It must use no browser storage API and must be bounded by one shared byte budget, enforced on bytes that actually arrive
  - A file that does not fit must be refused before any of it is kept, and the sender told why
  - Every held file must be released on removal, on any session end, and on page unload

- App Server Request Safety (Stage 24):
  - No request may terminate the app server
  - Only the shipped browser client is served: no tests, build sources, dotfiles or unknown file types
  - Static requests accept `GET` and `HEAD` only

- Session Recovery (Stage 24):
  - A failure before a room is entered must leave no open socket and no disabled control behind
  - A host that has shared an invite keeps its room through a peer drop-out and through a signaling outage
  - Recovery state is RAM-only and is cleared on cleanup
  - Passphrase verification must converge whenever both devices hold the same passphrase, however it was entered;
    inbound handshake work must stay rate limited
  - ABORT and META control frames must be processed in arrival order
  - Every session ending the person did not ask for must be explained on screen
  - The dashboard must state one next action for every reachable state

- Signaling Payload Boundary (Stage 24):
  - The client may send only these application messages through the signaling server:
    `ready` (readiness and crypto mode) and `capabilities` (protocol versions and feature names),
    alongside SDP and ICE candidates
  - Nothing about a file (name, path, type, size, count, or any hint derived from them) may go through
    signaling; it belongs on the peer-to-peer channel, encrypted in passphrase mode
  - `npm run scan` fails if any other application message type is sent through signaling

- Connection Binding (Stage 25):
  - Every passphrase key the dashboard uses must be derived from the connection: both devices' fresh
    link nonces, the direction, and the transfer ID (`deriveLinkSecret` + `deriveTransferKey`).
    `npm run scan` fails if the dashboard derives a key from the transfer ID alone
  - The binding is a required capability and has no fallback: without the peer's nonce there is no key,
    and without a key nothing is sent
  - A peer nonce equal to the local one must be refused
  - A transfer ID must be accepted at most once per connection, and at most one receipt may be
    encrypted per transfer
  - With a passphrase: metadata must be present, encrypted and state the file size; a plaintext
    receipt must never confirm an encrypted transfer
  - A receiver must keep nothing unless the bytes it received match the size the sender stated;
    a sender must not show "delivered" unless the receipt states the number of bytes it sent

- Hostile Peer Bounds (Stage 25):
  - The receive queue must be bounded in chunks as well as in bytes
  - Concurrent inbound transfers and transfers per connection must be bounded; a refused transfer is
    answered with an abort
  - A frame the decoder cannot accept must end the connection and be explained on screen; it must
    never be swallowed
  - Non-binary DataChannel messages must be ignored
  - The dashboard must send at most a fixed number of files at once and queue the rest; nothing
    queued for one connection may be sent on the next, except to continue with the same device
    after a dropped connection (Stage 26)

- Receive Target Safety (Stage 25):
  - The output name is chosen only after the sender's metadata had its chance to arrive (first CHUNK or END)
  - An existing file must never be opened for writing: uniqueness is part of the name, never appended
    after length limits are applied, and concurrent transfers resolve their targets one at a time
  - A file a failed or cancelled transfer created must be removed again

- Signaling Server Robustness (Stage 25):
  - Every WebSocket must have an `error` listener before the connection handler can return
  - Refused and kicked sockets must be dropped by the server within a bounded time and must not
    count against connection caps
  - With trusted proxies the client address is the Nth entry from the right of `X-Forwarded-For`
    (N = trusted proxies), validated as an IP address; IPv6 clients are counted per /64
  - An address over its message budget must only cost the sockets that sent more than an equal share
  - Rate windows and cooldowns must outlive the sockets that caused them
  - A runtime error on a listening server must not stop the process

- Session Entry (Stage 25):
  - At most one signaling socket may exist per session; an attempt to enter a room must always
    settle (entered, refused, timed out, or superseded)
  - A connection attempt without an open channel must end at a deadline, with the room kept for the host
  - Files staged for one session must not survive `cleanup()`
  - Relay settings in invite links must travel in the URL fragment

- Dropped Connections And Resume (Stage 26):
  - A peer link that closes must not end the session: the room is kept and the connection is
    offered again, for a bounded time (`LINK_RECOVERY_MS`); after that the session ends
  - A device that leaves on purpose must say so, and the other device must end without waiting
  - Everything needed to continue a transfer must live in the tab's memory only, be bounded in
    number, and be released after a fixed time (`RESUME_HOLD_MS`), by `cleanup()`, and on unload
  - A transfer may continue only on a connection that passed every check a new transfer needs,
    and only to the device it was sent to (the per-session marker in `ready`)
  - The sender must continue from bytes the receiver confirmed, never from bytes it only sent
  - The receiver must never accept an offset beyond what it has written, or a different total for
    the same file id; an offset it cannot honour is refused and nothing partial is kept
  - A continued transfer is a new transfer: new transfer id, new key, its own receipt
  - A file completed before the drop must be confirmed again, never saved twice
  - At most one receive loop may work on a file at a time: a transfer that names a file an
    earlier attempt is still working on must wait for that attempt before it is decided, for
    a bounded time (`INBOUND_ATTEMPT_WAIT_MS`), and be refused after that

- Screen Wake Lock (Stage 26):
  - The lock may be held only while a transfer runs or waits to continue
  - A browser without the API, or one that refuses it, must behave exactly as before

- Overall Progress Of A Run (Stage 27):
  - The totals of a run (`run`, `runFiles`, `runBytes`) may travel only in a file's META,
    peer-to-peer, and must be the first thing left out when the META would not fit
  - They are for display only: they must never decide whether a file is accepted, complete or
    kept, and a value that makes no sense must be ignored, never fail a transfer
  - The sending side must count bytes the receiver confirmed, never bytes it only handed to
    the connection
  - On the receiving side a file must count once per run, however many attempts it took
  - The tallies may hold counters and file ids only, and must be cleared by `cleanup()`
- What The Page Says While Files Move (Stage 28):
  - The page may say "directly" or "through a relay" only when the connection's own
    statistics show it; a peer-reflexive candidate must never be called direct, and no message
    from signaling or from the peer may set it
  - Reading the route may look at candidate types only: no address, port or server name
  - ACKs that arrive after a transfer's last chunk may be counted for the overall line only:
    they must open no window, change no resume offset and never count more than was sent;
    "Delivered" still takes the receipt
  - A file that was sent and is not confirmed is in progress: the title, the screen wake lock
    and the question before the tab closes must treat it so
  - The overall line must stay outside live regions
  - What a transfer row says is wording: no decision may read it
- The Front Door (Stage 29):
  - The page must load nothing from another site: fonts, scripts, styles and pictures are
    served by it
  - The intro is the loading screen: it must never open onto a landing page that is not
    there, must never need a click, and must never stay for good; when the landing page
    cannot be fetched it must give way to the app
  - A visit that starts on the dashboard (a join link, a dashboard link) must not fetch the
    landing page's script, and no page load may fetch a QR library: each is fetched when it is
    first needed (since Stage 30 the landing page's HTML is part of `index.html`, out of sight
    on such a visit)
  - Something that could not be fetched must be said, must leave nothing half done, and must
    be fetched again when it is asked for again
  - Every weight a stylesheet asks of a font the site serves must have a file
  - The landing page must say nothing the app does not do; its example must be labelled as
    one and use the dashboard's own words
  - With motion switched off the intro must not play and the example must not move
  - Fetching on demand must not touch browser storage: what is fetched lives in the page
- Found on the Web (Stage 30):
  - Everything the landing page says must be in `index.html` as HTML, the folded guide
    included, so that it can be read without running anything
  - That HTML must be what the current source draws: written by `npm run build:embed`, never
    edited by hand, and committed with the bundle
  - The browser's first drawing of the landing page must match that HTML exactly; the landing
    page's script takes it over and must not draw it again. Nothing in that first drawing may
    depend on the device, the clock or the window
  - The intro and "About Ephera" must wait for the landing page's `data-ready` mark, never for
    its HTML, which is there from the start
  - How a browser is driven must not change what it is shown: search engines run pages in
    automated browsers. Test pages ask for the dashboard with `?e2e=1` or `?dashboard=1`
  - A visit that opens on the dashboard must not show the landing page's HTML, not even
    before `app.js` has run
  - A join link must ask search engines not to keep it (`noindex`, no canonical address)
  - The Google Search Console tags (`google-site-verification`, one for each address the site
    was verified at) must stay in the head of `index.html`: without them it stops being verified
  - Nothing written into the HTML may need a style attribute: the Content Security Policy
    refuses them
  - The comparison may say only what anyone can check about the other products, must keep
    the questions on which Ephera answers No, and must say when something else is the
    better choice. It stays a table named by its heading, readable down to 320 px
  - `robots.txt` must not keep search engines out of the page or of anything it needs to be
    drawn; the server serves it, `sitemap.xml` and `indexnow-key.txt` by name at the top only
- Installable as an App (Stage 31):
  - Ephera must be installable without a service worker, and nothing may be kept on the
    device to make it so
  - The manifest is served only by its name at the top, as `application/manifest+json`, and
    every icon and screenshot it names must exist at the size it names
  - The installed app opens on the dashboard and is otherwise the website
  - "Install app" may show only while the browser offers it, never in the HTML, never while a
    room is open, and only where its bar keeps to one row. Pressing it opens the browser's own
    dialog, which Ephera neither imitates nor suppresses
- Nearby Devices, Messages and Speed (Stage 32):
  - A message is shown and never saved, joins no run, is not continued after a drop, and is
    sent only to a peer that advertises `text-v1`; the receiver refuses one that says, or
    turns out to be, over 64 KB
  - No thumbnail makes a copy of a file
  - The security code comes from both devices' certificate fingerprints, has forty bits, and
    is the same on both screens for one connection
  - A device's network address is never sent to another device; nearby presence is memory
    only, while the first screen is open with Visible ticked
  - Behind Cloudflare the address is the visitor's, from `CF-Connecting-IP`, and that header is
    read only when the entry a trusted proxy gives is one of Cloudflare's addresses
  - Nothing connects nearby unless the device asked accepts, and a room is handed over once
- Offers, Vanished Devices and Join Codes (Stage 33):
  - When the receiving device asks before each batch, nothing of a batch is sent before it
    accepts the offer, and only the files an accepted offer lists are let in
  - A beat is sent only to a peer that advertises `alive-v1`; three seconds with no byte
    received on any candidate pair end the connection, and a browser without per-pair counts
    is not watched
  - A peer connection that was never used and fails to make its own description is replaced
    once; nothing else is retried that way
  - Only a join code's room number reaches the server, and a room number works once
  - A join code is checked by CPace bound to both certificates and both greetings of the
    connection; nothing is sent or taken before the codes match, and a mismatch ends the
    session on both devices
  - A verified device answers a passphrase proof from a device still proving itself
  - A page looks for devices nearby only once it has started, so a page opened from an
    invite link is never listed
- Several Devices (Stage 34):
  - A room holds two devices until its owner adds a seat, at most nine with the owner; a seat
    goes when its device is gone for good, is removed, or the owner takes it back
  - Signals pass only between the owner and one guest; a guest hears of no other guest
  - Every guest has its own connection, checked on its own (passphrase proof or join code),
    with its own security code, transfers and offers; a batch goes only to ticked devices that
    pass their own checks, and the Send gate names the device that blocks it
  - One device leaving, failing its code or being removed ends only its own connection; the
    session ends with the last one, as with a single guest
  - A room made with a host key passes to no guest while its owner reconnects; only that key
    makes a device its owner again
  - A device's name is its kind and browser from the user agent, and nothing else
- Location, Alerts, Cloudflare and the Live Check (Stage 35):
  - A location is only overwritten in place: the file keeps its size, name, type and date,
    nothing outside its metadata changes, and nothing is decoded or encoded again
  - With Remove location ticked, Send waits for the check, and every file a location was
    found in goes as its cleaned copy; a file that could not be fully checked is said so
    before it is sent
  - No alert, pop-up or title names a file, a message, a device or a person; pop-ups close
    when the page is in front again
  - The Worker and its Durable Object keep nothing: no storage, cache or storage binding, and
    Workers Logs, traces, Logpush and source maps off
  - Both servers serve the same files with the same headers, endpoints, close codes and
    limits, from shared code
  - The live site is compared with the public repository every hour, in public
- Connecting Without Internet (Stage 36):
  - Without the server, nothing is sent to anything but the other device: no ICE servers, no
    request to any site
  - A code carries only how to reach its device (ICE credentials, certificate fingerprint,
    DTLS role, host addresses) and, in the first device's code, the passphrase; every field is
    checked before any SDP is made of it
  - The first device makes a new offer each time it shows its code, and one is made with a
    passphrase if none was set
  - Each connection proves its passphrase and shows its security code before anything is
    sent, as with the server
  - The server's messages travel as app frames only between two devices connected without
    it; in a room such a frame is ignored
- Quantum-Safe Keys, Fingerprints, Hidden Address, Hidden Details (Stage 37):
  - Between two devices that both offer `pq-v1`, no key is made without the ML-KEM-768 and
    X25519 secret; with an older device nothing claims to be quantum-safe
  - The quantum-safe exchange and the fingerprints travel on the data channel only, and a
    fingerprint is always sealed and bound to its file
  - A match is shown only when the other device's fingerprint opened and is equal to this one's
  - With Hide my address on, no connection is made without a relay, and no STUN server is asked
  - Cleaning happens on the device before sending; a file that cannot be cleaned without
    breaking it is sent as it is, and the summary says so
  - Nothing of this is kept anywhere but the page's memory
- Ephera's Relay (Stage 43):
  - Data goes through the relay only when no direct route has opened (8 seconds, or the
    connection has failed), or when a device hides its address or takes only relays and has no
    TURN server of its own
  - Only the device that made the room asks for a relay session, after it has closed its own
    direct attempt, so two devices are never left on different routes
  - Nothing leaves a device for the relay unsealed: AES-256-GCM, keys from the devices' own
    ML-KEM-768 and X25519 exchange, a counter in every nonce; a record that does not open, in
    the order it was sealed, ends the connection
  - The security code and the passphrase proof are bound to the relay exchange, whose first
    part is committed to before the second is seen
  - A device hiding its address on the relay sends the other no description and no candidate
  - The relay passes binary messages between the two holders of one session's tickets and
    nothing else; a ticket is good once, for 60 seconds; it keeps nothing, and its daily count
    lives in memory only (attached to the sockets on Cloudflare, never in storage)
  - Past the day's allowance, sessions end and new ones are refused until 00:00 UTC, and both
    devices are told why
- Sealed Files, More to See Once, a Screen Shown Live (Stage 45):
  - A sealed file is made and opened on the device: no server sees the file or its words, and
    nothing of it stays anywhere but what the person saves
  - The words are seven of 1,296 (72 bits), drawn by the device; nobody types words in to
    seal, and words that sealed something are not used again
  - Each piece is sealed with AES-256-GCM, bound to the header and to its place, under a key
    from the words by PBKDF2-SHA-256 at 600,000 rounds and a new salt each time
  - A header outside what Ephera makes (another version, rounds outside 100,000 to
    10,000,000, pieces outside 64 KiB to 16 MiB) is refused before any work is done
  - Nothing of a sealed file that does not open, or is cut short, is saved
  - Show only takes photos, videos, recordings and texts, known by their bytes on both
    devices: at most ten at once and 200 MiB held unseen; a photo up to 25 MiB, a video or a
    recording up to 100 MiB, a text up to 1 MiB; anything but a photo goes only to a device
    that offers `view-media-v1`
  - A screen is offered only on a checked connection that is not through Ephera's relay, and
    nothing of it is sent until the other device presses Watch and asks for it
  - The descriptions for a screen go over the connection itself and carry no addresses
  - A connection carries one screen at a time, and once nobody is watching or asked to, the
    browser stops taking the screen
- Talk Live, Sealed Notes, Browsers Without WebRTC (Stage 46):
  - A call is offered only on a checked connection that is not through Ephera's relay, to one
    device at a time that offers `call-v1`, and nothing of it is sent until that device
    presses Answer
  - The microphone is asked for only by a press of Talk live or Answer, and the camera only by
    Camera on or Switch camera; Hang up, a call unanswered after 45 seconds, or a lost
    connection stops every track at once
  - Each connection keeps one sound and one picture transceiver for calls, made by the device
    that answers the first call and used again for every later one
  - A request to watch a screen or to answer a call gets exactly one reply: the description,
    or a word that it was not taken. The device that asked waits for it and takes its request
    back only if none comes within 15 seconds. When two requests cross, the device that gives
    way takes its own back and makes it again once the other is answered
  - A sealed note is sealed and opened on the device and is only ever the link's fragment: no
    request, socket or server sees it, and the page takes it out of the address bar as soon as
    it has read it
  - A note is at most 1,000 bytes of UTF-8, padded to 64, 128, 256, 512 or 1,024 bytes, under
    seven words of 1,296 (72 bits), PBKDF2-SHA-256 and AES-256-GCM with its 18-byte header as
    associated data; a version, rounds or size outside these is refused before any work
  - Closing the note sheet clears the note, the link and the words from the page
  - A browser without WebRTC connects through Ephera's relay from the start, or not at all; it
    is never offered a call or a screen
  - The rooms show no device as nearby whose visit Cloudflare marks as through Tor (T1), and
    only the site's own front sets that mark: one a visitor sends is dropped

If a behavior is not listed here, it is forbidden.
