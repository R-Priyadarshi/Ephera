# ARCHITECTURE FREEZE: STAGE 43.0

Stage 43.0 is declared frozen.

## What Stage 43 Changes

Two devices that cannot reach each other directly connect through Ephera's own relay, and so
does a device that hides its address without a TURN server of its own. Everything that passes
is sealed on the devices, so the relay carries what it cannot read. The site no longer depends
on a TURN plan with a monthly quota, and its default STUN server is Cloudflare's
(`stun:stun.cloudflare.com:3478`) in place of Google's. Nothing new is stored anywhere.

The zero-memory rule was changed for it, with the owner's agreement: no server may read, keep or
inspect file bytes (it used to say "receive, relay, or inspect"), and servers exist for
signaling, connection coordination and the relay.

### When the relay is used (`client/app.js`)

- **No direct route.** The device that made the room waits `RELAY_FALLBACK_MS` (8 s) for the
  data channel to open, then asks for the relay. A connection that fails before it opens asks
  at once; when the other device's fails, that device asks the first one to (`{relay: true}`).
- **From the start.** A device with Hide my address or Only connect through a relay ticked, and
  no TURN server, goes to the relay without making a description: as the device that made the
  room it asks at once, as the other device it answers an offer by asking for the relay. It
  sends no description and no candidate.
- **Only the device that made the room asks the rooms** (`{type: 'relay', to}`), after it has
  closed its own direct attempt (`transport.awaitRelay()`), so the two devices are never left on
  different routes. The other device takes whatever ticket it is given, and if its connection
  was open it treats that as a new connection, as it would a fresh offer.
- **Refused.** The rooms say `relay-unavailable` with `limit` (today's allowance is spent),
  `off`, `busy` (too many sessions waiting) or `gone`. Except for `gone`, both devices hear it,
  and the attempt ends on both at once: the device that made the room keeps its room, and both
  say why. After `limit` they say that the relay is back at midnight UTC.
- A drop on the relay is recovered like any other (Stage 26): the room brings the devices
  back, and a transfer continues from what the receiver confirmed.

The page names the route "Connected through a relay", as for a TURN server, and the activity
list says "Route: through Ephera’s relay".

### The desk (`server/relay-desk.js`)

Lives with the rooms, in memory. A request from the room's owner for one of its devices gives a
session id (16 random bytes) and two tokens (24 random bytes each), one ticket for each device.
A ticket is admitted once, for 60 seconds (`TICKET_TTL_MS`), compared in constant time. At most
1,024 sessions wait at once. It counts the messages relayed in a UTC day against
`RELAY_MESSAGES_PER_DAY` and stops issuing tickets once they are spent. A device that leaves its
room takes its waiting sessions along.

### The relay (`server/relay.js`; `RelayPipe` in `cloudflare/worker/worker.js`)

`WS /relay?s=<session>&t=<token>`. Once both tickets of a session are in, it says
`{"type":"ready"}` to both, and from then on passes each binary message, of at most 128 KB
(`RELAY_MAX_MESSAGE_BYTES`), to the other socket as it comes, and nothing else. It closes both:

| Code | When |
|------|------|
| 4001 | The other device went; on Cloudflare also a message that comes while it is not there |
| 4002 | Today's allowance is spent |
| 4003 | Text; on Cloudflare a message over 128 KB; on the app server a message before both devices were there, or more than 64 MB waiting to go out to one |
| 1009 | On the app server, a message over 128 KB, which its socket refuses (the other device gets 4001) |

The app reads only 4002; the others end the connection like any drop. Through Cloudflare a
device hears that the relay closed it within a few tens of milliseconds, except Chrome, which
waits about two seconds for the connection itself to end before it says so. A device that
closes its page is also reported by the rooms, in a message, which has no such wait. The relay reports what it
passed to the desk after every 1,000 messages and as the session ends. On the app server a
device whose partner has not come within 60 seconds is let go (4001); on Cloudflare its page
gives up at its own deadline.

On Cloudflare each session is a `RelayPipe` Durable Object with hibernating sockets. It is
billed only while it passes a message on, and between messages it may be put to sleep, so what
it must remember stays with the sockets, in memory, for as long as they are open: the side as a
tag, and how many messages each socket has sent since the last report as its attachment. A pipe
that goes quiet keeps its count. It never uses storage or alarms. The allowance is 50,000
messages a day: Cloudflare's free plan allows 100,000 Durable Object requests a day, and does
not say that it bills 20 incoming WebSocket messages as one request as the paid plan does, so
this leaves the rooms half even if every message counts whole. At about 18 messages a megabyte
(64 KB frames, an acknowledgement every eight), that is about 2.7 GB of files a day.

### The channel (`client/relay.js`)

`RelayChannel` looks to the transport like an `RTCDataChannel` (`send`, `bufferedAmount`,
`onbufferedamountlow`, `onmessage`, `close`), so the engine, flow control, resume and receipts
run on it unchanged.

1. **Exchange.** 'a' (the device that asked) sends HELLO: `[1]`, a quantum-safe offer
   (`client/pq-link.js`: an ML-KEM-768 encapsulation key and an X25519 key) and SHA-256 of 32
   random bytes. 'b' answers REPLY: `[2]` and its answer. 'a' sends REVEAL: `[3]` and the 32
   bytes, and 'b' checks them against the commitment. Each device's certificate is
   `ephera-relay ` and SHA-256 in hex, of HELLO and REVEAL for 'a' and of REPLY for 'b'. They
   stand in for the DTLS fingerprints in the security code and in the passphrase proof.
2. **Why the commitment.** A relay that answered each device with keys of its own would still
   need the two screens to show one code. Without the commitment it could try keys until they
   did; with it, 'a' is bound to its half before it sees 'b''s, and the relay has to choose its
   own halves before it learns the devices' ones. One try in about 2^40 succeeds.
3. **Keys.** The secret from the exchange (nonces `ephera/relay/v1` and the session) goes
   through HKDF-SHA-256 to one AES-GCM-256 key for each direction (`ephera/relay/v1 a>b`,
   `ephera/relay/v1 b>a`). A record's nonce is four zero bytes and a 64-bit count of the records
   sent in that direction, so a record changed, dropped, repeated or reordered does not open,
   and the channel closes. A record is a kind (frame, ping, pong) and the frame.
4. **Liveness.** A channel that has heard nothing for 10 seconds, and has not asked in 10
   seconds, sends a ping; the other device answers at once, from the socket's own event, which
   a background tab does not slow down. The transport calls a relayed link quiet after 30
   seconds (`RELAY_QUIET_MS`) rather than 3. An idle link costs two messages of the allowance
   every ten seconds.
5. **Order.** Opening, every record, and the close run one after another, so frames reach the
   engine in order and before the close that followed them.

### Settings

- App server: `RELAY` (`on`, the default, or `off`) and `RELAY_MESSAGES_PER_DAY` (no cap unless
  set). `/runtime-config` says `relay: true` when it is on, and only then does the page use it.
- Cloudflare: `/relay` is one of the paths Pages passes to the Worker; `RelayPipe` is a new
  Durable Object class (migration `v2`), SQLite-backed as the free plan requires, its storage
  never used. `RELAY=off` in the Worker's settings turns it off.
- The public site has no TURN server any more. A person can still set their own under
  Advanced, and then their devices use it in place of Ephera's relay.

## What Stays

Every frame between devices, the encryption above them (passphrase mode seals each chunk again
inside the relay's records), offers, resuming, receipts, several devices, and every element id
the app and its tests use. A direct connection is made exactly as before and is always tried
first, except where the person has asked for a relay. Without the server (Stage 36) there is
no relay.

## Tests

- `client/test/relay.test.js`: two channels through a stand-in relay: the certificates come out
  crosswise; frames of every size, the empty one and the largest, arrive in order and a larger
  one is refused; a record changed, dropped, reordered or repeated closes both; a broken
  commitment; two sessions joined by the relay pass nothing; a second `ready` or any other
  text; one ping and one answer; the drain event; a close that sends what was handed over
  first; the limit's close code kept. The transport on the relay: awaiting it, candidates
  ignored, certificates, quiet time, sending, and closing the other side. The constants shared
  with the server.
- `server/test/relay.test.js`: the desk's tickets once each, a wrong one, replacement,
  expiry, the waiting cap, a device that leaves, and the allowance with the UTC day turning;
  requests through the rooms both ways, `gone`, refusals to both, and `RELAY=off`; the pipe:
  wrong and reused tickets, `ready`, messages both ways up to 128 KB, text, an oversized
  message, an early one, and the allowance ending a session on both sides.
- `server/test/serve.test.js`: the relay on by default and `relay: true` in the runtime
  config, off with `RELAY=off` (no `/relay`), and a value that cannot be read refused.
- `cloudflare/test/worker.test.cjs`: the same pipe on the Cloudflare copy, and a session that
  goes quiet for 12 seconds, long enough for its object to be put to sleep, still reaching
  its allowance with what it passed before. With the count kept in the object instead, the
  same test fails.
- WebRTC `relay-fallback`: two pages with no direct route meet on the relay after 1.5 seconds,
  show the same code, and a file of 8 MB cut off partway continues on a new relay session from
  what the receiver had confirmed, saved byte for byte.
- WebRTC `hide-address-ephera-relay`, once hidden as the device that made the room and once as
  the one that joined: connected through Ephera's relay, the same code, a file whose
  fingerprints match, "Connected, your address hidden", and not one description or candidate
  in what the hiding page sent.
- WebRTC `relay-limit`: with the day's allowance spent, both pages say so within seconds, with
  midnight UTC, and the room stays open. `hide-address-no-relay` and
  `host-keeps-room-after-early-leave` now run with the relay off, since each needs a device
  that cannot connect, and `advanced-panel` expects the network line to name Ephera's relay
  where the server runs one.
