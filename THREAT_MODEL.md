# EPHERA — Threat Model & Security Analysis

**Document Type:** Security Analysis  
**Scope:** Architecture-level reasoning  
**First written:** 2025-12-24  
**Revised:** 2026-11-27 (Stages 21-24: nonce domains, flow control, download mode, session recovery); 2026-12-16 (Stages 33-34: join codes, several devices); 2026-12-25 (through Stage 49: calls and screens, also through the relay)

---

## 1. Threat Actors

### 1.1 Malicious Sender

**What they can observe:**
- Their own file content
- Room ID they created
- Connection state to receiver
- ICE candidates and SDP of receiver
- The receiver's readiness, crypto mode and protocol capabilities
- Flow-control acknowledgements (how fast the receiver consumes)
- The delivery receipt: saved, downloaded or discarded, and the byte count

**What they cannot observe:**
- Receiver's local file system or folder name
- Receiver's browser state beyond the connection
- Anything the receiver does with a file afterwards

**Data at risk:**
- None from Ephera's perspective — sender controls their own data

**Blast radius limitation:**
- A sender can only send; it cannot make the receiver keep anything
- File names and paths from the sender are sanitized before they touch the receiver's folder
  (no path traversal, no overwrite of an existing file)
- In download mode the receiver's memory use is capped by a budget enforced on the bytes that
  actually arrive, so a sender that lies about a file's size cannot exhaust the tab
- Acknowledgements are not trusted on the sending side either (see 1.2)

---

### 1.2 Malicious Receiver

**What they can observe:**
- Incoming stream content
- File metadata (name, type, size, relative path)
- Sender's ICE candidates and SDP

**What they cannot observe:**
- Sender's file system
- Sender's other transfers
- Room IDs they did not join

**Data at risk:**
- Sender's transmitted content (receiver sees everything sent)

**Blast radius limitation:**
- Ephera does not prevent a receiver from keeping received data
- Ephera guarantees no *server-side* or *Ephera-side* persistence
- A receiver cannot make a sender exceed its flow window or reorder chunks: acknowledgement values
  are clamped to what was sent and can only move forward
- Each inbound passphrase handshake costs a key derivation; that work is rate limited

---

### 1.3 Compromised Signaling Server

**What they can observe:**
- Room IDs and join keys (the server checks the key, so it necessarily sees it)
- Peer connection/disconnection events and their timing
- SDP offers/answers and ICE candidates (which include IP addresses)
- Each peer's protocol capabilities, readiness, and whether it uses a passphrase

**What they cannot observe:**
- File bytes, names, types or sizes, if it stays passive: they travel between the devices, and
  through Ephera's relay only sealed (1.8), and encrypted again in passphrase mode
- The passphrase: it is never sent to the server. In an invite link it lives in the URL fragment,
  which browsers do not transmit
- A join code's secret digits (Stage 33): the server hands out and sees only the room number at
  the start of the code
- An invite link's own secret (Stage 38): like the passphrase, it lives in the URL fragment
- Decrypted payload or metadata in **passphrase mode** (AES-256-GCM), unless the passphrase leaks

**Data at risk:**
- Connection metadata only
- Room existence patterns; timing correlation is possible
- If the server is malicious and performs an active MITM (terminating WebRTC as an endpoint for both
  sides), **plain mode** content is at risk. This is the reason passphrase mode exists and is the
  default for a new room
- A server that alters the candidates it passes on can make a relay used by one device invisible
  on the other, which would then say "Connected directly" (Stage 28, see 1.5). The device that
  uses the relay still says so, and what is sent is no less protected

**Blast radius limitation:**
- Server holds no file data — compromise yields zero payload recovery
- Server state is RAM-only — restart erases all room metadata
- No logs, no analytics, no persistence layer to exfiltrate
- In passphrase mode a MITM gets ciphertext it cannot open, and cannot make either side send:
  both devices must prove to each other, peer-to-peer, that they hold the same passphrase first.
  Sending a device's own proof back to it, or a proof recorded on an earlier connection, does not
  count as proof (Stage 25, see 2.4)
- A MITM also cannot cut a file short, replay an earlier transfer, rename a file or fake a
  delivery receipt without being noticed (see 2.5). What it can always do is stop the transfer
- A device that joins by code is checked with CPace bound to the connection's certificates
  (2.6). A MITM gets one guess at the code's five secret digits, and a wrong guess ends the
  session on both screens and spends the code
- A device that came by an invite link checks the connection the same way, with the link's own
  128-bit secret (2.11), even when the passphrase was left out of the link. A MITM cannot pass
  that check, and a device holding the secret refuses a device that cannot run it

**Where the public site runs (Stage 35):**
- Signaling runs on Cloudflare: a Worker and one Durable Object, which holds the rooms in
  memory only, with Workers Logs, traces and Logpush off. Cloudflare, like any host, sees the
  connections and their IP addresses at its edge, and is in this section's position.
- The same company serves the page, so it could serve different code. Every hour a public
  GitHub job compares every file the site serves with this repository, byte for byte
  (`scripts/verify-live.cjs`), and anyone can run it. It sees what one visitor is served at
  that moment: a site serving altered files only to some visitors would not show there.

---

### 1.4 Network Observer (ISP, Router, MITM)

**What they can observe:**
- WebSocket traffic to signaling server (TLS encrypted)
- WebRTC DTLS handshake metadata
- IP addresses of peers (unless a TURN relay is used)
- Traffic volume and timing patterns
- That a STUN request went to the configured STUN server (by default Cloudflare's public one)

**What they cannot observe:**
- Payload content (DTLS encrypted)
- SDP content (WebSocket TLS encrypted)
- Room IDs (WebSocket TLS encrypted)

**Data at risk:**
- Traffic analysis: file size estimation from byte count
- Timing analysis: transfer duration reveals activity
- Of a call: that there is one, how long it lasts, and how much its picture moves. Not what is
  said: every packet of sound is of one size, and its loudness, which browsers otherwise write
  beside it unsealed, is left out (Stage 49, 2.14)
- IP correlation: both peers' IPs visible if direct P2P

**Blast radius limitation:**
- Content encryption is mandatory (WebRTC default)
- No plaintext payload ever leaves the browser unencrypted

---

### 1.5 TURN Relay Operator (only if a relay is configured)

TURN is optional and off by default. The public site used one from 2026-11-27 until Stage 43,
which replaced it with Ephera's own relay (1.8); a person can still set their own.

**What they can observe:**
- Both peers' IP addresses, and traffic volume and timing
- Encrypted packets only (DTLS, with AES-256-GCM underneath in passphrase mode)

**What they cannot observe:**
- Payload content or file metadata

**Note:** routing through a relay is a deliberate operator choice. It trades the "bytes go only
between the two devices" property for reachability on networks that block direct connections.

**Hide my address (Stage 37):** a person can choose the relay so that the other device learns the
relay's address in place of theirs. The relay operator still sees both addresses; the hiding is
from the other device. Without a TURN server of their own, the hiding goes through Ephera's relay
(1.8).

**What the page says (Stage 28):** "Connected through a relay" when the candidate pair in use
has a relay candidate at either end, "Connected directly" when both ends are the devices' own
addresses, and only "Connected" when it cannot tell. It reads this from the connection's own
statistics, candidate types only. The type of a device's own candidate is set by its browser, so
a device that uses a relay always knows. The type of the other end is the one that device
announced during setup, which passes through the signaling server (see 1.3).

---

### 1.6 Malicious Browser Extension

**What they can observe:**
- DOM state and JavaScript memory
- File content in streams (extension has page context access)
- All room IDs, connection state, the passphrase
- Potentially screen capture or input logging

**What they cannot observe:**
- Nothing — extension has full visibility

**Data at risk:**
- Everything — this is a compromised endpoint

**Blast radius limitation:**
- Ephera cannot protect against compromised browsers
- This is explicitly outside Ephera's threat model
- User must trust their browser environment

---

### 1.7 Anonymous Internet Client (abuse of the server)

**What they can try:**
- Crash or stall the server with malformed requests or message floods
- Enumerate or squat rooms; guess join keys
- Exhaust connection, room or message budgets

**Limits in place:**
- No request can terminate the app server: static paths are resolved by code that never throws,
  and the handler itself is wrapped (Stage 24). The same holds for WebSocket connections the
  server refuses or kicks: they are dropped within a second, do not count as connections, and a
  malformed frame on one is harmless (Stage 25)
- Only the shipped client is served; tests and build sources are not reachable
- Strict message validation, payload caps, connection/room caps, per-socket and per-IP rate limits,
  room-op and owner-op budgets with cooldowns (Stages 12, 13, 19)
- Join failures look identical whether the room is missing, full or the key is wrong, and are
  delayed (Stage 14); join keys carry 192 bits of entropy (Stage 15)
- Join codes (Stage 33): `room-code` is an owner operation and `join-code` costs ten room
  operations, so one address can try twelve room numbers a minute. A room number is gone once
  used, so trying numbers can spend other people's codes but never opens a session (2.6)
- Same-origin WebSocket policy by default on the app server (`server/serve.js`); the standalone
  signaling server needs `ENFORCE_SAME_ORIGIN=1` or `ALLOWED_ORIGINS`

**Shared addresses.** Behind a reverse proxy the per-IP limits see the proxy's address unless
`TRUST_PROXY` says how many proxies to trust; the address is then taken from the right-hand end of
`X-Forwarded-For`, which a client cannot forge (Stage 25). When that entry is a Cloudflare edge, as
on Render, the visitor is taken from `CF-Connecting-IP`, which Cloudflare sets; from any other
sender the header is ignored (Stage 32). Where many people still share one address (a carrier NAT,
a proxy that is not trusted), one of them flooding cannot get the others disconnected: only sockets
that sent more than an equal share of the address's budget are closed. What sharing an address
still allows is using up its connection slots. See `docs/DEPLOYMENT.md`.

### 1.8 Ephera's Relay (Stage 43)

When two devices find no direct route within a few seconds, or one of them hides its address
and has no TURN server of its own, their connection runs through Ephera's relay: two WebSockets
that the server joins, passing each message from one to the other (`server/relay.js`, and the
`RelayPipe` Durable Object on Cloudflare). Only the device that made the room asks the rooms for
it, so the two devices are never on different routes.

**What it can observe:**
- Both devices' IP addresses, as the rooms already do
- How many messages pass, how large they are, and when. Of a call or a screen (Stage 49) that
  tells when somebody speaks while no camera is on, and how much a picture moves
- That two devices of one room are connected through it

**What it cannot do:**
- Read anything. Before a message leaves a device it is sealed with AES-256-GCM, under keys from
  an ML-KEM-768 and X25519 exchange between the two devices that the relay only carries
  (`client/relay.js`). File contents, names, sizes, messages and fingerprints are all inside.
- Change, drop, repeat or reorder a message unnoticed. Each is numbered in its nonce, in each
  direction, so any of these fails to open and the connection ends.
- Sit in the middle unseen. The security code is computed from the exchange itself, in place of
  the DTLS fingerprints, and in passphrase mode the passphrase proof is bound to it too. The
  device that starts the exchange commits to its part before it sees the other's, so a relay
  that answers each device with keys of its own cannot choose them to make the two codes match:
  it has one chance in about a trillion (2^40), and the two screens show different codes.
- Keep anything. A message is held only while it is passed on; nothing is logged or stored. A
  ticket is good once, for 60 seconds, for one of the two devices it was given to; text, an
  oversized message or a message before both devices are there closes the session.

**Limits:** the relay passes a set number of messages in a UTC day (50,000 on the public site,
about 2.7 GB of files), so that on Cloudflare's free plan the rooms always keep their share.
Past it, sessions end and new ones are refused until 00:00 UTC, and both devices say so. The
count lives in the rooms' memory, so a restart of the server starts it again.

---

## 2. Cryptography

### 2.1 Layers

1. **WebRTC DTLS** — always on, negotiated by the browsers. Its fingerprints travel through the
   signaling server, so on its own it does not defend against an actively malicious server.
2. **Passphrase mode** (default for a new room) — application-layer AES-256-GCM that does not
   depend on the server at all.
3. **Quantum-safe keys** (Stage 37) — between two current devices, every key also takes a secret
   agreed with ML-KEM-768 and X25519 on the data channel, with or without a passphrase (2.10).

### 2.2 Passphrase mode

- Each device draws a fresh 16-byte nonce for every connection and tells the other one (not
  secret; the first frames on the data channel)
- Link secret: `PBKDF2-HMAC-SHA256(passphrase, salt = label || both nonces, 120,000 iterations)`,
  computed once per connection
- Key: `HKDF-SHA256(link secret, info = label || sender nonce || receiver nonce || transferId)`
  -> AES-256-GCM. A key therefore belongs to **one connection, one direction and one transfer**
  (Stage 25; before that it depended on the passphrase and the transfer ID only)
- Generated passphrases carry 96 bits of entropy. A short hand-typed passphrase is only as strong
  as it is: PBKDF2 slows guessing, it does not prevent it
- Each chunk is sealed separately; its AAD binds it to the transfer and its position, so chunks
  cannot be reordered, replayed into another transfer, or truncated without detection
- No downgrade: a device with a passphrase always encrypts and always expects ciphertext; if the
  two devices disagree about the mode, nothing is sent. The connection binding is a required
  capability, so it cannot be negotiated away, and a sender that cannot obtain its key sends
  nothing rather than plaintext

### 2.3 Nonce domains (Stage 21)

One key per transfer means every message under it needs its own nonce:

| Nonce index | Message | Direction |
|---|---|---|
| `0 .. 0xFFFFFFEF` | payload chunks | sender -> receiver |
| `0xFFFFFFFE` | delivery receipt | receiver -> sender |
| `0xFFFFFFFF` | transfer metadata | sender -> receiver |

Before Stage 21 the receipt reused the metadata nonce. Two plaintexts under one (key, nonce) pair
expose their XOR and the GCM authentication key; because the receipt's text is predictable, an
observer inside the channel could recover the file name, type and size and forge metadata for that
transfer. File content was never affected. Receipts now use their own nonce and their own AAD
domain, and a sender fails closed before a chunk index could reach a reserved value.

### 2.4 Passphrase verification

Before sending is unlocked, each device proves to the other, over the DataChannel, that it can
encrypt under the shared passphrase (an encrypted frame in a reserved ID domain, with a fresh
random ID and therefore a fresh key every time). The passphrase itself is never transmitted.
Proof is repeated until both sides are verified, so it converges however and whenever the
passphrase was entered.

The proof is made with a key for *this* connection in the direction *from the prover*. A device
looks for a proof made in the other direction, so its own proof sent back to it does not open, and
neither does one recorded earlier. Before Stage 25 either of those showed "Verified" to a device
whose peer did not know the passphrase (files it then sent were still encrypted and unreadable to
that peer, but the indicator was wrong).

### 2.5 What someone inside the channel can and cannot do (passphrase mode)

"Inside the channel" means able to read, drop, change and add frames between the two devices: a
malicious signaling server that interposed itself, or the other device if it does not know the
passphrase.

| Attempt | Result |
|---|---|
| Read a file, its name, type or size | Ciphertext only |
| Change, reorder or duplicate chunks | The chunk fails authentication; the transfer is aborted |
| Cut a file short and close the transfer early | The sender states the file's size in the encrypted metadata; the receiver keeps nothing unless every byte arrived (Stage 25) |
| Remove or replace the metadata (rename the file, redirect it into another folder) | Encrypted transfers require encrypted metadata; plaintext metadata is refused (Stage 25) |
| Play back an earlier transfer | A transfer ID is accepted once per connection, and keys differ on every connection (Stage 25) |
| Tell the sender a file was delivered | Only an encrypted receipt confirms an encrypted transfer, and it must state the number of bytes that were sent (Stage 25) |
| Make a device show "Verified" | Needs the passphrase (2.4) |
| Stop a transfer or the whole connection | Always possible; both devices say so |
| Guess a weak passphrase offline from a recorded proof | Possible. PBKDF2 slows it; a generated passphrase (96 bits) puts it out of reach |

### 2.6 Join codes (Stage 33)

A join code such as 427 913 802 is a three-digit room number from the server, five secret
digits drawn on the device that shows it, and a check digit. Five digits are far too few for a
passphrase, so a code is never used as one: the two devices check it with CPace
(draft-irtf-cfrg-cpace-21, X25519 and SHA-512), a password-authenticated key exchange.

- Each device sends one share. A recording of both shares lets nobody test guesses offline: the
  only way to try a code is to take part in a run, one guess per run.
- The run is bound to both DTLS certificate fingerprints of the connection and to both link
  greetings. A relay in the middle has its own certificate on each side, so the two runs it
  sits between never agree; it can only run CPace itself, with one guess.
- Both devices send a seal under the key the run gives. A seal that does not open ends the
  session on both devices ("The join code did not match"). Until a seal has opened nothing is
  sent and anything received is refused, and the host's seal is what carries its passphrase.
- A room number works once: anyone who enters the room uses it up. Someone who guesses a
  waiting room's number first (an address can try twelve a minute) takes the seat, fails the
  check with probability 99,999 in 100,000, and spends that code; the host sees the mismatch
  and makes a new one.
- The check digit only catches typing mistakes; it is public and adds no secrecy.

### 2.7 Several devices (Stage 34)

The device that made a room can add seats to it, one device at a time, up to eight guests. Each
guest has its own connection to the host, checked on its own: its own passphrase proof or join
code, its own security code, its own transfers and offers. Guests never connect to each other,
and the server tells only the host about a guest arriving or leaving.

| Attack | Outcome |
|--------|---------|
| Take a seat with an invite link that leaked | The same as with one guest: only while a seat is free. A room holds two devices until its host adds a seat, and a seat goes again when its device is gone for good or the host takes it back |
| Join with the right code's room number and a wrong code | That device is disconnected on both screens and its seat goes. The other devices stay connected and are never sent to it |
| Guess codes while a host adds devices | Each seat that waits has its own code, which works once; twelve room numbers a minute per address, as before |
| A guest signals another guest | Not delivered: the server passes signals only between the host and one guest |
| Pose as another guest | Each connection is its own DTLS session with its own security code. A device's name in the list is what it says about itself (its kind and browser), so two can look alike: they are numbered, and the codes tell them apart |
| Stay in the room after being removed | The server takes it out and its seat with it; it can only come back through a seat the host adds |
| Take the room over while its host reconnects | A room made with a host key keeps a seat for its host and passes to nobody; only that key makes a device its owner again |

### 2.8 What the files themselves say (Stage 35)

Photos and videos carry metadata the person did not write: GPS coordinates, place names,
a position in a video's header. Removing it is on by default; it happens on the device,
before anything is sent, and needs no network.

| Attack | Outcome |
|--------|---------|
| Read where a photo was taken from its EXIF, XMP or IPTC | Removed before sending: coordinates, the GPS directory and place names, in JPEG, HEIC, HEIF, AVIF, PNG, WebP, TIFF and raw files built on TIFF |
| Read it from the further pictures in a JPEG, or a motion photo's video | Removed too: the MPF pictures and the video are cleaned the same way |
| Read it from a video's header | Removed from MP4, MOV and 3GP (`©xyz`, `loci`, keyed location items, XMP) |
| Read it from a file Ephera cannot read in full | The summary says the file could not be fully checked, before anything is sent; what was found is still removed |
| Read it from a format or a place not listed (WebM, AVI, an archive, a file name, the picture) | Sent as it is: see "Known Limits" in `docs/ARCHITECTURE_FREEZE_STAGE_35.0.md` |
| Learn what arrived from the system's notification list | Pop-ups hold one of seven fixed sentences, never a name, a message or a device, and close when the page is in front again |

### 2.9 Connecting without internet (Stage 36)

With no server, the two devices swap QR codes instead: the first device's code carries its
connection offer and the passphrase, the second device's code its answer. Each code holds the
ICE credentials, the DTLS certificate's fingerprint and the device's addresses on the network,
and nothing that names a file, a device or a person. No STUN or TURN server is asked anything.

| Attack | Outcome |
|--------|---------|
| Photograph the first device's code | It holds the passphrase. A connection still needs the first device to scan the photographer's answer, which it does only when its owner points it there; both screens then show a security code the other device does not share |
| Show the first device a code of one's own | The first device takes one answer per code it shows, from the camera its owner points; the security codes then differ from the intended device's, and without the passphrase nothing passes its proof |
| Answer with a code that adds lines to the SDP | Refused: every field is checked against what a browser writes (characters, lengths, roles, address forms) before SDP is made of it, and a code is at most 2,048 characters |
| Make a device reach a server or an address outside the network | A code names only addresses in IPv4, IPv6 or `.local` form with a UDP port, and the connection has no ICE servers; addresses on other networks are unreachable without a route, as with any host candidate |
| Imitate the server's messages from inside a room | App frames are taken only between two devices connected without the server; in a room they are ignored |
| Learn the devices' addresses | The two devices learn each other's local addresses, as any direct connection does. A code shown on a screen shows them to whoever sees it |

### 2.10 Quantum-safe keys, fingerprints, a hidden address, hidden details (Stage 37)

The quantum-safe secret: the lower-nonce device offers an ML-KEM-768 encapsulation key and an
X25519 key, the other answers with a ciphertext and its X25519 key, and both derive 32 bytes with
HKDF from both shared secrets, both nonces and a hash of the exchange. It joins the PBKDF2 output
in the link secret, so every key needs it. Fingerprints are SHA-256 of the bytes sent or kept,
exchanged sealed under a key of their own from the same link secret.

| Attack | Outcome |
|--------|---------|
| Record a connection now, break X25519 later with a quantum computer | The keys also need the ML-KEM-768 secret, which that does not give |
| A flaw found in ML-KEM | The X25519 secret is still needed, and the passphrase where there is one |
| Strip `pq-v1` from the capabilities to force the older keys | The capabilities travel through the server (1.3), so a malicious server can. The passphrase still protects the files then, and the security card does not say "Quantum-safe" |
| Tamper with the offer or answer on the way | It travels inside DTLS. A changed ciphertext or key leaves the two devices with different secrets, so the proof fails and nothing is sent |
| A room with no passphrase | Encrypted by Ephera all the same ("No passphrase, still encrypted"). The exchange is not authenticated: a server that also swaps the DTLS fingerprints can sit in between, and the security code on both screens is what shows it |
| Claim a file matched when it did not | A fingerprint is sealed with a key only the other device of this connection has, and bound to its file; one that does not open, or another file's, is dropped |
| Learn the files from the fingerprints | They travel on the data channel only, sealed; the server never sees them |
| Learn this device's address as the other device, with Hide my address on | With a TURN server, only relay candidates are gathered and no STUN server is asked. Without one, the device connects through Ephera's relay and sends no description or candidate at all (Stage 43). With neither, nothing is started |
| Read who made a file, on what and when | Removed before sending, when ticked (the default): device and software, names, dates and editing history from photos, videos, PDFs and Office files, and pictures inside them |
| Read them from a file that cannot be cleaned without breaking it | Signed, password-protected and old binary Office files are sent as they are, and the summary says so before anything is sent |

### 2.11 Invite links, checking by camera, seen once, a page that clears itself, disguised files (Stage 38)

An invite link carries 16 random bytes of its own, `linkKey`, in the fragment. The device that
came by the link runs CPace with it as with a join code (2.6), in a context of its own ("ephera
invite link v1"), bound to both DTLS certificate fingerprints and both link greetings. The
device that made the room takes part once the other has started, and both send a seal under the
key the run gives; the seal carries nothing, not even the passphrase. The QR code for checking
carries, for each open connection, the whole SHA-256 that the security code is the first 40 bits
of.

| Attack | Outcome |
|--------|---------|
| A hacked server sits between a host and a device that came by the host's invite link | The secret never reaches the server, and a run through a middleman has different certificates on each side, so it never agrees. Both screens say "The invite link did not match", nothing is sent, and the host closes the room (or, with several devices, removes that one) |
| Change the secret in a link on its way, in a chat app | The same: the check fails on both devices |
| Strip `link-key-v1` from the capabilities | The device holding the secret does not go on: "The other device cannot check this invite link" |
| A fake device that never starts the check, at the host | The host goes on as before Stage 38, protected by its passphrase, which is on by default. A host whose passphrase was removed is protected by the security code alone, as before. A device can come by a join code, a pasted invite or typed room values as well as by the link, so the host cannot require the check of every device |
| Guess the secret | 128 bits, and one guess per connection, which ends it |
| Someone else given the same invite | Every device given the room's invite holds the same secret: it shows a device has the invite, not which one. Only someone who also controls the server could use that to sit between the host and another guest |
| Fake "Same code" when scanning | The QR code compares 256 bits, which no search for certificates comes near; the eight characters compared by eye are 40 of them |
| Keep a photo or a message sent to be seen once | It waits in the receiving tab's memory, unnamed, is shown once and let go when closed, when the tab is left or when the session ends; the photo's address in the page is revoked as soon as it is drawn. A screenshot, a camera or the browser's developer tools while it is shown can still keep it, and so can a receiving page that is not Ephera's own (one changed by whoever serves it, see 1.3): what Ephera holds back is the copy, not the sight |
| Send something else as a photo to see once | The receiving device shows only what its first bytes say is JPEG, PNG, GIF or WebP, and refuses anything else |
| Flood a device with things to see once | 25 MiB each at most, and 100 MiB waiting unseen; past that they are refused. Each holds no more than it declared |
| Read what a page left open shows | After ten minutes with no click, key, touch, scroll or pointer movement, a warning; a minute later the page leaves the session and clears its transfers, messages, activity log and transfer list. Never while anything is on its way or waiting to continue. A phone that put the page to sleep is judged when it wakes, and coming back to it does not count as using it |
| A program dressed as a document, photo or video | Named on the offer, when its name gives it away, and on its row from its first bytes: a Windows (MZ and PE header), Linux (ELF) or Mac (Mach-O) program, a Java class or universal Mac program (CAFEBABE), a Windows shortcut or a script ("#!/"). In download mode it waits for Save anyway |
| A name turned around with right-to-left characters ("photo", U+202E, "gpj.exe", which reads as "photoexe.jpg") | The characters are taken out of every name shown or saved, and the row says what the name really was |

These are warnings, not a virus scanner: a program under its own name ("setup.exe"), a document
with harmful macros or a harmful PDF are not flagged.

### 2.12 Sealed files, more to see once, a screen shown live (Stage 45)

A sealed file is made and opened on the device, with no server and no connection: seven words
drawn by the page (72 bits), PBKDF2-HMAC-SHA-256 with 600,000 rounds and a new 16-byte salt,
and AES-256-GCM over 1 MiB pieces under the STREAM construction, with the header as associated
data. A screen goes as WebRTC media on the connection the security code checks, and is asked
for over that connection's data channel (through Ephera's relay: 2.14).

| Attack | Outcome |
|--------|---------|
| Open a sealed file without the words | 72 bits, and each guess costs 600,000 rounds of HMAC-SHA-256 |
| Change, drop, move, repeat or cut off part of a sealed file on its way | Opening fails at that piece, and nothing of the file is saved; a change to the header or the description fails at once |
| Make a header that holds the page for minutes | Rounds outside 100,000 to 10,000,000 and pieces outside 64 KiB to 16 MiB are refused before any work |
| Seal a program as a document | Opening reads its first bytes and points it out; it waits for Save anyway |
| Send something else as a video, a recording or a text to see once | The receiving device goes by the bytes alone: a known video or audio container, or valid UTF-8 text with no NUL byte; anything else is refused, whatever it was called |
| Flood a device with things to see once | 100 MiB each at most for a video or a recording, 1 MiB for a text, 25 MiB for a photo, and 200 MiB waiting unseen; each holds no more than it declared |
| Push a screen at a device | It is asked first and sees nothing until it presses Watch; No thanks or nothing sends nothing |
| Watch a screen without being asked | A `watch` is answered with the screen only by a device that asked that one to watch; otherwise with `end`, or not at all |
| Learn an address from the screen's descriptions | They carry no candidates: the picture goes the way the connection already does |
| Watch through Ephera's relay | Sealed like all that goes through it (Stage 49, 2.14) |
| Large or malformed screen messages | 16 KiB at most, only in the reserved domain and only on a checked connection; anything else ends the connection as any bad frame does |

### 2.13 Talk live, sealed notes, browsers without WebRTC (Stage 46)

A call sends sound and, once asked for, a picture as WebRTC media on the connection the
security code checks (through Ephera's relay: 2.14); its messages go over that connection's data
channel, as a screen's do. A sealed note is made and opened on the device: seven words drawn by the page (72 bits),
PBKDF2-HMAC-SHA-256 with 600,000 rounds and a new 16-byte salt, and AES-256-GCM over the note
padded to one of five sizes, with the 18-byte header as associated data; the result is the
link's fragment. A browser without WebRTC connects only through Ephera's relay (Stage 43), with
everything sealed end to end.

| Attack | Outcome |
|--------|---------|
| Call a device that did not ask | It rings first; nothing is sent until it presses Answer, and Decline or 45 seconds send nothing |
| Answer a call nobody made | A `pickup` is taken only for the call this device is making to that one; anything else gets `hangup` |
| Turn on a microphone or camera from the other device | Only a press on this device turns either on; the other device can only ring |
| Learn an address from a call's descriptions | They carry no candidates: the call goes the way the connection already does |
| Talk through Ephera's relay | Sealed like all that goes through it (Stage 49, 2.14) |
| Read a sealed note from a server, a proxy or a link preview | The note is only the fragment, which browsers never send; the page makes no request with it, and a preview fetches the page without it |
| Open a note without the words | 72 bits, and each guess costs 600,000 rounds of HMAC-SHA-256 |
| Change a note's link on the way | Any changed byte fails the opening; a link cut short or padded wrong is called damaged |
| Guess a note from its link | The link tells only which of five sizes the note was padded to |
| Make a link that holds the page for minutes | Rounds outside 100,000 to 10,000,000, or a size not among the five, are refused before any work |
| See strangers through Tor as nearby | A visit Cloudflare marks as through Tor is shown to nobody and shown nobody; a visitor's own claim of the mark is dropped by the site |
| Learn a Tor user's own address | The rooms and the relay see a Tor exit; the other device sees the relay's address |

### 2.14 Calls and screens through the relay, a screen's sound, calls of several (Stage 49)

Through Ephera's relay the page packs sound and pictures itself (`client/live-relay.js`) and sends
them as records of the same sealed connection as everything else (1.8). Directly they stay WebRTC
media. In a call of several, the device that made the room holds a call with each of the others,
and gives each of them the voices and the pictures of the rest (`client/group-call.js`).

| Attack | Outcome |
|--------|---------|
| Hear a call or see a screen from the relay | Sealed with AES-256-GCM, under keys only the two devices hold |
| Change, drop, repeat or reorder what passes | Each record is numbered in its nonce: it fails to open, and the connection ends |
| Tell what is said from the size of what passes | Sound goes in packets, or through the relay in pieces, of one size. Firefox does not make them so, and a worker fills them up before they are sealed (`client/even-sound.js`); Firefox before 117 has no way to |
| Tell how loud it is | Browsers write that beside each packet, outside the seal. It is taken out of the descriptions of a connection, both as they are sent and as they are taken, so no browser does it, whichever version of Ephera the other device runs |
| Tell when somebody speaks | Directly, silence goes as sound does. Through the relay it does not go, since its allowance is counted in messages: with no camera on, the relay can tell |
| Send malformed or oversized live messages | Anything else than a known line, a length past the end of the message (128 KiB at most) or an entry over 4 MiB ends the connection |
| Report a false state of the way | It changes how large the pictures sent to that device are, and how fast its files come; nothing else |
| Ring somebody without saying that others listen | The ring says how many others there are, and each device is told when that changes. Both are the word of the device in the middle |
| Listen in from the middle of a call of several | The device that made the room hears and sees everyone, as all in the call do, and could keep it or pass it on, as any of them could. Every other device has checked its connection to it by the security code |
| Give away a screen's sound unasked | The browser's own window for choosing a screen decides whether its sound goes along; the other device hears it only after it presses Watch |

---

## 3. Memory Safety Analysis

### 3.1 User Data Memory Points

| Component | Data Location | Lifetime |
|-----------|---------------|----------|
| `EpheraTransport` | RTCDataChannel buffer | Chunk lifetime only (4 MiB high watermark) |
| `EpheraSender` | ReadableStream reader | Single chunk at a time; at most one flow window (about 3 MiB) unacknowledged |
| `TransferSession` | ReadableStream controller | Bounded queue (4 MiB); enqueued then released |
| Folder receive | `FileSystemWritableFileStream` | Chunk written, then released |
| Discard receive | — | Chunk verified, then released |
| **Download receive** (`MemoryDownloadSink`) | Blob owned by the tab | **Whole file**, until removed, session end, or unload |
| `app.js` | File reference | Released after the stream is taken |
| **Interrupted transfers** (Stage 26, see 3.5) | Sender: the file reference and an offset. Receiver: the half-received file, still open | Until continued, discarded, 10 minutes, or session end |

### 3.2 Download mode is the exception

Every row above is constant-space except one. Download mode exists because a browser without the
File System Access API can only hand a person a file as a completed Blob. Its limits:

- chosen explicitly by the receiver; never selected for them
- RAM only: no IndexedDB, Cache Storage, OPFS, service worker or `localStorage`
  (`npm run scan` fails the build if one appears)
- one byte budget for everything held at once (a quarter of reported device memory, 256 MiB to
  2 GiB; 1 GiB when the browser reports nothing), enforced on bytes that actually arrive
- a file that does not fit is refused before any of it is kept
- released on removal, on every session-ending path, and on page unload

A browser may page a large Blob to its own temporary storage. That is the browser's memory
management; Ephera cannot read it back and does not create it deliberately.

### 3.3 Destruction Guarantees

**Stream chunks:**
- Receiver enqueues chunk to controller, then releases reference
- No chunk array accumulation in the engine
- Constant-space behavior enforced

**File references:**
- Picker values are cleared once files are staged; the staged list is cleared on send and on cleanup

**Transport state:**
- `destroy()` nullifies all handlers and references
- RTCPeerConnection and RTCDataChannel explicitly closed
- Event listeners removed before close

**Session state:**
- `cleanup()` clears the passphrase, the join key, the receive folder handle, held downloads,
  recovery timers, everything kept for paused transfers, and every per-peer flag
- The activity list and transfer log are RAM-only, capped, and gone with the tab

### 3.5 Interrupted transfers (Stage 26)

When the connection drops mid-transfer, both devices keep what is needed to continue once the same
two devices are connected again in the same room. Its limits:

- RAM only, like everything else: nothing about a paused transfer is written to browser storage.
  In folder mode the half-received file is the unfinished file in the folder the receiver chose;
  it is removed again if the transfer is not completed
- bounded: at most 64 half-received files, download mode inside its byte budget, and every entry
  released after 10 minutes, on leaving the room, and on page unload
- the sender keeps the `File` reference the person gave it, not a copy of its bytes

What a peer can and cannot do with it:

| The other device… | Result |
|-------------------|--------|
| acknowledges more than it stored | The sender's count is clamped to what it sent. A receiver that over-reports only gets an offset it then has to refuse itself |
| names an offset beyond what the receiver holds, or another total for the same file | Refused (`cannot_resume`); the kept half is dropped. A gap is never accepted |
| names a file id the receiver does not hold | Treated as a new file from offset 0, or refused if it claims an offset |
| names a file an earlier transfer is still writing here | Waits for the earlier transfer, at most 60 seconds, then is refused. Meanwhile it holds one of the receiver's transfer slots, like any open transfer, and at most one flow window of its data |
| is a different device that joined the room while the first was away | Sent nothing. A transfer continues only to the device whose per-session marker it was sent to |
| does not know the passphrase | Cannot pass the proof on the new connection, so nothing continues; continued data would be under a key it cannot derive anyway |
| replays frames from before the drop | They do not open: the new connection has new nonces, so new keys (Stage 25) |

The marker that tells devices apart travels through the signaling server. It does not protect
against a malicious signaling server, which plain mode already has to trust (1.3).

### 3.6 Batch totals (Stage 27)

A file's metadata may state the run it belongs to and how many files and bytes that run has, so
that the receiver can show how far the whole batch has got. Both devices keep counters and file
ids for it, in RAM, cleared with the session. The totals go where the file's name and size go:
between the devices only, sealed through Ephera's relay, and encrypted with them when there is a
passphrase. The server never sees them.

| The other device… | Result |
|-------------------|--------|
| states totals that are false | The receiver's line is wrong. Nothing else reads them: which files are accepted, whether one is complete and what is kept do not depend on them |
| states totals that make no sense, or a new run id with every file | Ignored, or the line starts over. No transfer fails because of it |
| acknowledges bytes it did not store | The sender's line runs ahead, clamped to what was sent. "Delivered" still takes the receipt |

### 3.4 Why Recovery is Impossible

1. **No persistence layer exists** — there is no disk, database, or cache to recover from
2. **Garbage collection** — JavaScript runtime reclaims unreferenced memory
3. **Browser process isolation** — memory is not shared across origins
4. **No undo buffer** — streams are consumed, not replayed
5. **Session scoped** — all state dies with page unload

**Exception:** Browser memory forensics on a running process could theoretically extract data. This
requires physical access or kernel-level compromise — outside Ephera's threat model.

---

## 4. Failure Mode Analysis

### 4.1 Network Failure Mid-Stream

**Behavior:**
- ICE reports `disconnected` or `failed`; the initiator attempts an ICE restart if signaling is up
- If the path does not recover within the grace window, the transport is torn down
- Both devices keep the room and say "Connection lost. Reconnecting…". The device that made the
  room offers a new connection, for up to 2 minutes (Stage 26)

**Data state:**
- Sender: stream cancelled; the file reference and the offset the receiver confirmed are kept
- Receiver: stream errored; the half-received file stays open, unfinished and never reported as
  received. A partially collected download stays inside the download budget

**Recovery:** Once the same two devices are connected again and verified, each interrupted file
continues from the confirmed offset (3.5). If the connection is not back in 2 minutes, or the
other device left on purpose, the session ends and nothing partial is kept

---

### 4.2 Browser Crash

**Behavior:**
- Process terminates
- All JavaScript heap destroyed
- No cleanup callbacks fire

**Data state:**
- All memory released by OS
- No persistence to survive crash
- A file being written into a folder may be left incomplete on disk; that folder is the user's,
  outside Ephera's boundary

**Recovery:** Impossible — no crash recovery mechanism

---

### 4.3 Reload or Tab Close

**Behavior:**
- If a transfer is running, the browser asks for confirmation first
- `pagehide` tells the other device this one is leaving, then runs `cleanup()`; all connections
  close and anything held for a paused transfer is released
- A reloaded page starts with fresh state

**Recovery:** Impossible — no session persistence. The other device ends its session at once
instead of waiting for a reconnect

---

### 4.4 Tab Suspension (Browser Memory Saver)

**Behavior:**
- Browser may freeze the tab; WebSocket and WebRTC connections may close
- With flow control, a frozen receiver simply stops acknowledging and the sender waits at its window
- While a transfer runs, the page holds a screen wake lock where the browser offers one, so a
  phone does not lock its screen mid-transfer (Stage 26). The browser may still suspend a page
  that is put in the background

**Recovery:** If the channel survived, the transfer continues when the tab resumes. If it did not
and the page is back within 2 minutes, the devices reconnect and the transfer continues (4.1).
Otherwise the session ends and must be started again

---

### 4.5 Signaling Server Restart or Outage

**Behavior:**
- All in-memory rooms are destroyed on the server
- **Connected peers are unaffected**: an open P2P session, and any transfer on it, continues.
  Both clients reconnect to signaling in the background (Stage 5)
- **A host still waiting for its peer** reconnects and recreates its room under the same ID and
  key, so the invite it already shared keeps working (Stage 24)
- A device that had joined but not yet connected is told the room is gone

**Recovery:** Automatic for the two cases above; RAM-only on both sides, nothing is persisted to
make it possible. While the server is out of reach, two devices on one network can still
connect by swapping QR codes (Stage 36)

---

### 4.6 Peer Leaves Before Connecting

**Behavior:**
- The host discards the half-built connection and keeps the room
- The same invite works for the next attempt (Stage 24)

---

## 5. Guarantees

### 5.1 What Ephera Guarantees

| Guarantee | Mechanism |
|-----------|-----------|
| No server-side file storage | The server keeps nothing. File bytes reach it only through Ephera's relay, sealed, and only on their way (Stage 43) |
| No server-side logging of content | No logging code exists; the zero-memory scan fails on disk writes |
| No file metadata on the server | Names, types and sizes travel between the devices only; through Ephera's relay they are sealed |
| No recovery after session end | RAM-only state; no persistence layer |
| No admin access to content | Content reaches the server only sealed, through Ephera's relay, which cannot open it |
| End-to-end encryption | WebRTC DTLS (browser-enforced), or through Ephera's relay AES-256-GCM under keys from the devices' own exchange, + passphrase encryption (AES-256-GCM per chunk), verified before sending |
| No silent downgrade | Mode mismatch or unverified passphrase blocks sending |
| Keys bound to the connection | Fresh nonces from both devices and the direction go into every passphrase key; echoed or replayed frames do not open (Stage 25) |
| A file is whole or absent | The receiver compares what arrived with the size the sender stated (authenticated in passphrase mode) and keeps nothing on a mismatch |
| Deterministic cleanup | Explicit `destroy()` / `cleanup()` paths; no lazy teardown |
| Ephemeral rooms | Waiting-room TTL enforced (0-1 peer); auto-destroy when empty |
| Honest delivery state | "Delivered" only after the receiver's receipt; a partial file is never reported as received |
| A paused transfer continues only to the same device | Per-session marker checked on the new connection, after the checks every transfer needs (Stage 26) |

### 5.2 What Ephera Does NOT Guarantee

| Non-Guarantee | Reason |
|---------------|--------|
| Prevention of receiver saving data locally | Outside Ephera's control |
| Protection against compromised browser/extensions | Endpoint security is user responsibility |
| Anonymity of IP addresses | Direct P2P exposes IPs to the other peer; a relay, TURN or Ephera's, hides them from the peer but not from the relay |
| Protection against traffic analysis | Byte counts and timing visible to network observers |
| Protection against physical memory forensics | Requires OS/hardware-level protection |
| Secrecy against an active MITM in plain mode | Without a passphrase, a malicious signaling server could interpose |
| Strength of a weak hand-typed passphrase | Key stretching slows guessing; it does not prevent it |
| Connectivity on every network | Where there is no direct route, Ephera's relay carries the connection up to a daily allowance shared by everyone; past it, until 00:00 UTC, only a direct route or a TURN server of one's own will do |
| Guaranteed delivery | A dropped connection is retried for 2 minutes; after that the transfer is abandoned |
| Resume after a reload, a closed tab, or more than 10 minutes | What a paused transfer needs lives in the tab's memory only |
| Constant memory in download mode | The file is held (bounded) until it can be handed to the browser |
| That something seen once cannot be kept | A screenshot, a camera, or a receiving page that is not Ephera's own can keep it (Stage 38) |
| That a screen shown cannot be recorded | The watching device can record its own screen; Ephera records nothing (Stage 45) |
| That a screen is quantum-safe | Directly it has WebRTC's own encryption, not Ephera's layer: frame-level encryption is not in every browser yet (Stage 45). Through Ephera's relay it is under that connection's quantum-safe keys (Stage 49) |
| That lost words for a sealed file can be found | Nobody holds them, Ephera included |
| That a call cannot be recorded | Either device can record what it plays; Ephera records nothing (Stage 46) |
| That a call is quantum-safe | As a screen: through Ephera's relay it is, directly it has WebRTC's own encryption (Stages 46 and 49) |
| That the relay cannot tell when somebody speaks | It carries no silence, so while no camera is on it can; it never learns what is said (Stage 49) |
| That those in a call of several keep it to themselves | Each hears and sees the others, and the device in the middle passes everything on; how many there are is its word (Stage 49) |
| That a sealed note's link forgets itself | It cannot: anyone with the link and the words can open it again, and the link stays wherever it was sent (Stage 46) |
| That clearing a page clears what was saved | A page that clears itself clears what it shows and holds; files saved or downloaded stay where they were put, and the browser's list of downloads is the browser's |
| That every harmful file is caught | Only a file dressed as something it is not is named; Ephera is not a virus scanner |

---

## 6. Architecture Boundaries

```
┌─────────────────────────────────────────────────────────────────┐
│                     EPHERA TRUST BOUNDARY                       │
│                                                                 │
│  ┌─────────────┐          ┌─────────────┐                       │
│  │   Sender    │◄────────►│  Receiver   │  (WebRTC P2P:         │
│  │   Browser   │          │   Browser   │   files, metadata,    │
│  └──────┬──────┘          └──────┬──────┘   receipts, ACKs)     │
│         │                        │                              │
│         │  Signaling, relay      │                              │
│         └──────────┬─────────────┘                              │
│                    ▼                                            │
│           ┌───────────────┐                                     │
│           │   Signaling   │  (Room IDs, join keys, SDP, ICE,    │
│           │    Server     │   capabilities, readiness)          │
│           │   (RAM only)  │  (Relayed bytes sealed)             │
│           └───────────────┘  (No logs)                          │
│                                                                 │
└─────────────────────────────────────────────────────────────────┘
                              │
         ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─│─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─
                              │
              OUTSIDE EPHERA'S CONTROL
                              │
    ┌──────────┬──────────────┼──────────────┬─────────────────┐
    │          │              │              │                 │
┌───┴────┐ ┌───┴─────┐ ┌──────┴───────┐ ┌────┴─────┐ ┌─────────┴──────┐
│Browser │ │ Network │ │ STUN / TURN  │ │ Saved or │ │ Channel used   │
│Plugins │ │Observer │ │ (if relayed) │ │downloaded│ │ to share the   │
│        │ │         │ │              │ │  files   │ │ invite         │
└────────┘ └─────────┘ └──────────────┘ └──────────┘ └────────────────┘
```

---

## 7. Summary

Ephera provides **transport-layer ephemerality** with **zero server-side persistence**.

It protects against:
- Operator surveillance
- Server compromise (and, in passphrase mode, an actively malicious server)
- Post-session forensics (server-side)

It does not protect against:
- Malicious receivers saving data
- Compromised endpoints
- Traffic analysis
- IP exposure in P2P

The architecture enforces the manifesto's constraints through **absence of capability** — there is
no persistence layer to subvert. The one place a whole file is held, download mode, is opt-in,
bounded, RAM-only and released on every teardown path.
