# ARCHITECTURE FREEZE: STAGE 33.0

Stage 33.0 is declared frozen.

## What Stage 33 Changes

Three things a person notices, and fixes that make connections more dependable. How a file is
encrypted, checked and stored does not change.

### Accept or decline each batch

- Before any file of a batch is sent, the receiving device is shown an offer: the names and
  sizes, with small pictures of the images, and Accept and Decline. Nothing of the batch is
  sent before it accepts. "Ask me before each batch of files" (ticked by default) can be
  unticked: offers are then accepted by themselves once the device has chosen how to receive.
- An offer travels like a small file. Its META says `kind: 'offer'` and carries the offer's
  id (`offer`, 32 hex digits); its body is JSON:
  `{"v":1,"files":[[name,size],[name,size,path]],"more":[count,bytes],"thumbs":[[index,jpeg]]}`.
  `more` counts the files of a long batch that did not fit in the list; `thumbs` holds at most
  12 JPEG pictures of at most 24 KiB each (base64). A whole offer is at most 3 MiB, its list at
  most 2 MiB, and a device holds at most 4 offers waiting for an answer
  (`client/offer.js`).
- The answer is the offer's receipt, `accepted`, or an ABORT with `declined`, `busy` (too
  many offers waiting) or `not_accepted`. Then the files come as before, each naming the offer
  in its metadata. `OfferAdmission` lets in only the files listed, by name, folder path and
  size, and the counted ones up to their number and total size; anything else is refused.
- The sending device shows the batch as "Waiting for the other device to accept", with
  Withdraw, once 300 ms have passed without an answer, so an offer accepted by itself never
  flashes up. An offer outlives a dropped connection: one answered while the connection is
  down is answered once it is back.
- Feature `offer-v1` is optional: a peer that does not advertise it is sent files as before.

### A device that vanishes is noticed in seconds

- Each device sends a beat every second (`MSG_ALIVE`, `0x07`, nine bytes: the type and eight
  zero bytes, not read) once the other advertises `alive-v1`. Each second it also reads, from
  `getStats()`, the bytes received on each ICE candidate pair, and compares each pair with its
  own earlier count; counts are never added up, because a pair that is dropped would make
  the total go down.
- Three seconds with no new byte on any pair close the connection (`wentSilent`), and the
  room's own recovery (Stage 26) takes over: "Connection lost. Reconnecting…". A browser that
  does not report counts per pair gets no watch, and nothing changes for it.
- Measured on this machine, with the other device's page crashed in the middle of a file:
  noticed after 4.0 s, where it took 17.0 s before (the browser's own ICE timeout).

### A connection description the browser refuses is made again

- Chrome 158 and 159 on GitHub's runners once refused a description they had just made
  ("Fingerprint provided but no identity available"). When a peer connection that was never
  used fails to make or apply its own offer or answer, the transport closes it without a
  trace and makes the step again, once, on a new one, with every candidate the other device
  had sent so far (at most 512). An offer from the other device that cannot be read is not
  retried, and neither is an ICE restart or a renegotiation of a connection in use.

### Join codes

- The device that made the room shows a code such as **427 913 802**, read out loud and
  typed on the other device under Join a room. The first group is a room number from the
  server (three digits; a digit more whenever half of the shorter numbers are in use). The
  next five digits are drawn on the device that shows the code and never reach the server.
  The last is a Damm check digit: any single wrong digit, and any two neighbours swapped, are
  caught before anything is sent ("One of the digits looks wrong").
- Server: `room-code` (owner of a waiting room only; an owner operation) answers
  `{ type: 'room-code', roomId, nameplate }`, and a new number replaces the old one.
  `join-code { nameplate }` (costs ten room operations, so an address can try twelve a
  minute) seats the device as `join-room` does, and tells the owner `peer-joined` with
  `code: true`. A number works once: anyone entering the room, by code or by invite, uses it
  up, and so does the room ending. An unknown number is answered "Join unavailable", after the
  usual delay.
- The two devices then check the whole code with CPace (`client/cpace.js`,
  draft-irtf-cfrg-cpace-21, CPACE-X25519-SHA512, initiator-responder). The code is the
  password; the run is bound to the connection by both DTLS certificate fingerprints (in CI,
  after "ephera join code v1") and both link greetings (the sid), ordered so that both
  devices give the same inputs (`joinCodeRun`, `client/join-code.js`). Each device sends its
  share in a reserved-domain META frame with flag `0x04`; each then sends a seal (`0x04` and
  the encrypted flag) under a key derived from the result with HKDF, as for files. The host's
  seal holds its passphrase; the guest's holds nothing but proves the key. A seal that opens
  means the codes match: the guest takes the passphrase, and the session goes on as an
  ordinary passphrase session.
- A seal that does not open ends the session on both devices: "The join code did not
  match". Until the codes are checked, nothing is sent, and anything the other device sends
  is refused.
- X25519 comes from WebCrypto; the Elligator 2 map is computed in constant time, as the draft
  requires. Every current browser has X25519; a browser without it shows no code and offers
  none. Feature `code-v1`: code frames go only to a peer that advertises it, or that has sent
  one.
- A relay in the middle (a dishonest server) ends each device's connection at itself, with
  certificates of its own, so the two runs it sits between never match. It can try one guess
  at the five secret digits, and a wrong one is seen on both screens and spends the code.

### The passphrase check always finishes

- A device stops proving its passphrase once it has verified the other's. If its last proof
  reached the other device before that device had the passphrase (a passphrase typed late, or
  one that came with a join code), the other device waited for good. A verified device now
  answers a proof from a device that is still proving itself.

### A page opened from an invite link is not listed nearby

- Since Stage 32 such a page looked for devices nearby while it started, and stopped a moment
  later as it began to join: for that moment it was listed on its network, and Firefox logged
  the socket it cut. Nothing is looked for now until the page has started, and by then it has
  begun to join. E2E `join-link-autojoin` checks that it opens no socket for it.

### Owner operations

- `room-code` is an owner operation, and every room asks for one code, so the default owner
  budget per address is now 120 a minute, the same as the room budget.

## Canonical Components

- `client/offer.js` (`writeOffer`, `readOffer`, `OfferAdmission`); `client/cpace.js`
  (`CpaceRun`); `client/join-code.js` (`makeJoinCode`, `formatJoinCode`, `readJoinCode`,
  `joinCodeRun`, `joinCodesSupported`)
- `client/transport.js` (`LinkLiveness`, `startLiveness`, `wentSilent`, the start-over in
  `createOffer` and `handleOffer`, `takeDescriptionRetries`); `client/receiver.js`
  (`MSG_ALIVE`, `encodeAliveFrame`)
- `client/capabilities.js` (`offer-v1`, `alive-v1`, `code-v1`)
- `server/rooms.js` (`assignNameplate`, `claimNameplate`); `server/signaling.js` (`room-code`,
  `join-code`, `ownedRoom`, `admitToRoom`)
- `client/app.js`: the offer functions (`offerBatch`, `addOutboundOfferRow`,
  `showInboundOffer`, `acceptInboundOffer`, `settleOutboundOffer`), `startLinkLiveness`,
  `noteDescriptionRetry`, and the join code functions (`requestJoinCode`, `handleRoomCode`,
  `noteRoomEntered`, `startCodeExchange`, `handleInboundCodeFrame`, `sendCodeSeal`,
  `joinCodeMatched`, `joinCodeFailed`, `joinWithCode`)
- `client/index.html`: `#ask-each-batch`, `#join-code-box`, `#join-code-entry`
- Tests: `client/test/offer.test.js`, `liveness.test.js`, `transport.start-over.test.js`,
  `cpace.test.js` (the draft's test vectors), `join-code.test.js`; the signaling suite's join
  code tests; E2E `offers`, `forged-offer`, `offer-reconnect`, `vanished`,
  `refused-description`, `join-code`, `join-code-mismatch`, and the cross-browser pairings by
  code

## Compatibility

A page without `offer-v1` is sent files as before; without `alive-v1` it is sent no beat;
without `code-v1` it is sent no code frame. An older page never asks for a code and never
uses one. A page that joined by code is an ordinary passphrase session once the code is
checked. Rooms, invites and transfers are as they were.

## Stage 33 Invariants (Non-Negotiable)

- Nothing of a batch is sent before the receiving device accepts its offer, when that device
  asks; only the files an accepted offer lists are let in.
- A device that has been silent for three seconds is treated as gone, and only a browser that
  reports per-pair counts is watched.
- Only the room number of a join code reaches the server. A room number works once.
- A join code is checked by CPace bound to both certificates of the connection; nothing is
  sent or taken before it matches, and a mismatch ends the session on both devices.

## Known Limits Left Open

- A join code's secret part is five digits: one guess in a hundred thousand, and each wrong
  guess is seen and spends the code. Someone who guesses a waiting room's three-digit number
  first can spend that code without learning anything; the host then makes a new one.
- A code works only while its room waits, for at most the ten minutes a waiting room lives.
- After a mismatch the host has to create a room again for a new code.
- Offers show at most 12 pictures, and a device answers at most 4 offers at a time.

## Change Gate

Any change touching Stage 33 behavior must:

- Pass `npm run scan` and `npm test`
- Pass `npm run e2e:fast` and `npm run e2e`
- Pass `npm run e2e:mobile`, `npm run e2e:cross-browser` and `npm run e2e:perf`
