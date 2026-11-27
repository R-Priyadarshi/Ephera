# ARCHITECTURE FREEZE: STAGE 25.0

Stage 25.0 is declared frozen.

## What Stage 25 Adds

Stage 25 is the result of two independent reviews of Stages 21 to 24. It closes the gap between
what passphrase mode promised and what somebody **inside the channel** could still do, bounds what
a hostile peer can make a device do, and removes the last ways to crash or starve the server.

"Inside the channel" means able to read, drop, change and add DataChannel frames: a malicious
signaling server that interposed itself, or the other device when it does not know the passphrase.

### Passphrase keys are bound to the connection

Problem (all confirmed by running code, see "Canonical Components"):
- The key for a transfer was `PBKDF2(passphrase, transferId)`. Nothing tied it to a connection or a
  direction, so a frame sent back to its author, or recorded on an earlier connection, opened.
- A device's own passphrase proof, echoed back by a peer that did not know the passphrase, showed
  "Verified".
- A finished transfer ID was accepted again. Playing a recorded transfer back saved a second copy,
  and a truncated replay made the receiver encrypt a second, different receipt under a nonce it
  had already used.
- END was not authenticated and the stated size was never compared with what arrived: a transfer
  cut short on the wire was saved as "received" and shown to the sender as "delivered".
- With a passphrase set, a receipt or metadata frame whose "encrypted" flag was clear was accepted
  as plaintext: a forged "delivered", a renamed or redirected file.

Solution (`client/crypto.js`, `client/app.js`, `client/session/SessionManager.js`):
- Each device draws a fresh 16-byte **link nonce** per connection and sends it as the first frame
  on the data channel (a reserved-domain META frame with flag `0x02`; not secret).
- **Link secret** = `PBKDF2-SHA256(passphrase, label || lower nonce || higher nonce, 120k)`,
  once per connection. A peer nonce equal to the local one is refused.
- **Transfer key** = `HKDF-SHA256(link secret, label || sender nonce || receiver nonce || transferId)`.
  One connection, one direction, one transfer. The passphrase proof uses the same construction.
- A transfer ID is accepted once per connection; one receipt is encrypted per transfer.
- With a passphrase, metadata must be present, encrypted and state the size. The receiver keeps
  nothing unless every byte arrived (in plain mode too, whenever a size was stated). The sender
  accepts only an encrypted receipt for an encrypted transfer, and only one that states the bytes
  it sent.
- The binding is the required capability `link-binding-v1`. There is no fallback to unbound keys,
  and a sender without a key sends nothing.

Side effect: the slow derivation now happens once per connection instead of once per file on each
device, so a folder of many small files no longer pays 120,000 PBKDF2 iterations per file.

### Receiving

| Problem | Stage 25 |
|---|---|
| Without a passphrase nothing delayed the receiver, so it chose the file name before the sender's metadata arrived and saved `ephera-<id>.bin` | The target is chosen when the first CHUNK or END arrives |
| A 120-character name lost its uniqueness suffix to truncation and an existing file was overwritten | The suffix is fitted into the name; an existing file is never opened |
| Two files with the same name arriving together could both find the name free | Targets are resolved one at a time |
| A failed transfer left a 0-byte file, and the retry got a suffixed name | The file a failed transfer created is removed |
| Names over 255 bytes (long CJK names) or with characters Windows refuses failed to save | Names are bounded in UTF-8 bytes as well as characters; `< > : " \| ? *` and reserved device names are replaced |

### Hostile peer bounds

- The receive queue charges every chunk at least 4 KiB, so it is bounded in chunks as well as bytes
  (300,000 empty chunks used to queue unread).
- At most 64 inbound transfers at once and 200,000 per connection; a refused START is answered
  with ABORT. The dashboard itself sends at most 8 files at once and queues the rest.
- A frame the decoder cannot accept ends the connection with an on-screen explanation on both
  devices (it used to stop decoding silently and leave both sides waiting).
- Text DataChannel messages are ignored (a string used to be read as an allocation size).
- Receipts are opened with the key kept with the transfer; no key derivation can be triggered by
  sending receipts.

### Session entry

| Problem | Stage 25 |
|---|---|
| A second press on Join (or a press while an invite link was joining by itself) opened a second signaling socket that took the other seat; the devices never met | One room entry at a time; a superseded socket stands down; every attempt settles |
| A reconnect that got "Too many room operations" or "Server busy" never finished, and blocked all later attempts | Every attempt ends (adopted, refused, closed, timed out) and honours `retryAfterMs` |
| A reconnect socket from an earlier session could be adopted by the next one | Sessions and peer links carry an epoch; late work stands down |
| An offer that was never answered left both devices on "Connecting…" for good | 45 s deadline; the host keeps its room |
| Files staged for one session stayed armed for the next | Cleared on `cleanup()` |
| "Include relay settings" put TURN credentials in the query string | They travel in the fragment; the query string is still read |
| Several files dropped at once: only the first was staged | The whole drop is read while its event is being dispatched |

### Signaling server

Problem:
- A WebSocket refused for origin, per-address cap or global cap returned before an `error`
  listener was attached. One frame with a reserved opcode on it raised an unhandled `error` event
  and **stopped the process**. This predates Stage 21.
- Refused sockets were closed politely and stayed for up to 30 s, counted against the global cap.
- Over the per-address message budget the server closed whichever socket spoke next, so on a
  shared address (a proxy, a carrier NAT) one flooding client got the others disconnected.
- `TRUST_PROXY=1` took the left-most `X-Forwarded-For` entry, which a client can write itself.
- Rate windows and cooldowns were deleted when an address had no sockets left, so reconnecting
  bought a fresh budget.
- Any `error` event on the listening server shut the app server down.

Solution (`server/signaling.js`, `server/serve.js`):
- The `error` listener is the first statement of the connection handler.
- Refused and kicked sockets get one second to finish the close handshake, then are terminated;
  they are not counted as connections; a kicked socket frees its room seat at once.
- Only sockets that sent more than an equal share of an over-budget address are closed.
- `TRUST_PROXY` is the number of trusted proxies; the client address is that many entries from
  the right of `X-Forwarded-For`, validated as an IP address. IPv6 clients are counted per /64.
- Rate state is swept by age, not by socket count.
- An error after the server is listening is ignored; only a failure to start is fatal.
- `Strict-Transport-Security` is sent for HTTPS requests on real host names (never for localhost
  or bare addresses).

## Canonical Components

- `client/crypto.js`: `createLinkNonce`, `deriveLinkSecret`, `deriveTransferKey`.
- `client/app.js`: `getLinkSecret`, `deriveOutboundKey`, `deriveInboundKey`, `sendLinkHello`,
  `handleInboundLinkHello`; `applyMeta` and the size check in `handleIncomingSession`;
  `fitFileName`, `getUniqueReceiveFileHandle`, `resolveReceiveWriteTargetExclusive`;
  `beginRoomEntry`, `connectSignaling` (`standDown`), `attemptSignalingReconnect` (`finish`),
  `sessionEpoch` / `linkEpoch`, `CONNECT_DEADLINE_MS`; `acquireOutboundSlot`;
  `handlePeerProtocolError`.
- `client/session/SessionManager.js` (`_ended`, `onRefuse`), `client/session/TransferSession.js`
  (`queuedChunkCost`), `client/receiver.js` (`onProtocolError`), `client/sender.js` (`deriveKey`).
- `client/test/link-binding.test.js`: echo, replay, direction, transfer ID reuse, no-key-no-send,
  queue bound, invalid frame.
- `server/signaling.js`: `dropSocket`, `fairMessageShare`, `getClientIp`, `sweepIpRateState`.
- `server/test/signaling.test.js`: `testRefusedSocketCannotCrashServer`,
  `testRefusedSocketsDoNotUseUpCapacity`, `testKickedSocketIsDroppedAndFreesItsSeat`,
  `testAddressBudgetSparesLightSockets`, `testTrustProxyIgnoresForgedAddresses`,
  `testRoomOpsCooldownSurvivesReconnect`. `server/test/serve.test.js`:
  `testRefusedWebSocketCannotStopAppServer`, `testStrictTransportOnlyForRealHttpsHosts`.
- `e2e/webrtc-app.e2e.cjs`: `hostile-peer` (a test page plays the attacker at frame level: echo,
  truncation, forged receipt, replay, text message, garbage frame), `plain-download-name`,
  `double-join`, `receive-folder-names`, `connect-deadline`, `reconnect-refused`.
  Each was checked against a copy of the client with the corresponding fix removed, and fails there.
- `scripts/zero-memory-scan.cjs`: rule `unbound-passphrase-key`.

## Compatibility

Stage 25 changes the passphrase wire protocol. A page loaded before the deploy and a page loaded
after it report each other as incompatible ("Reload the page on both devices") instead of failing
passphrase verification. Plain-mode transfers between the two builds are refused the same way.

## Stage 25 Invariants (Non-Negotiable)

- A passphrase key belongs to one connection, one direction and one transfer. There is no fallback.
- A transfer ID is accepted once per connection; one receipt is encrypted per transfer.
- With a passphrase: no plaintext metadata, no plaintext receipt, no file without its stated size.
- A file is kept only if every stated byte arrived; "delivered" is shown only for a receipt that
  states the bytes that were sent.
- An existing file in the receive folder is never opened for writing.
- Nothing a peer sends may queue, allocate or derive without a bound, and a frame that cannot be
  decoded ends the connection visibly.
- No WebSocket connection, admitted or refused, may terminate the server; refused and kicked
  sockets hold no capacity.
- A client cannot choose the address its limits are counted under.
- One signaling socket per session; every attempt to enter a room settles; nothing queued or
  staged for one session reaches the next.

## Known Limits Left Open

- A weak hand-typed passphrase can be guessed offline by someone who recorded a proof. Closing
  that needs a password-authenticated key exchange, not a faster KDF.
- A host whose network changes can find its own old socket still holding its seat for up to a
  minute; the invite does not work until the server notices the old socket is dead.
- `/runtime-config` hands TURN credentials to any caller when TURN is configured. They are
  short-lived; limit what they are worth with coturn quotas (`docs/DEPLOYMENT.md`).

## Change Gate

Any change touching Stage 25 behavior must:

- Pass `npm run scan`
- Pass `npm test`
- Pass `npm run e2e` (includes `hostile-peer`) and `npm run e2e:cross-browser`

NOTE:
- Logical version name: `v0.25.0-connection-binding-frozen`
