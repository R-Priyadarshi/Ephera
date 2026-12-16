# ARCHITECTURE FREEZE: STAGE 34.0

Stage 34.0 is declared frozen.

## What Stage 34 Changes

The device that made a room can connect to several devices at once. How a file is
encrypted, checked, offered and stored does not change: each connection is the Stage 33
connection it always was, made once per device.

### Several devices, one host

- The device that made the room (the host) holds one connection to each device that joins;
  a device that joins (a guest) holds one connection, to the host, as it always did. Guests
  never connect to each other.
- In `client/app.js` everything that belongs to one connection (its transport, its
  passphrase proof, join code run, offers, liveness, recovery and security code) lives in
  `createPeerLink()`. The page holds `links`, one per device, and `link`, the one its single
  device views show.
- Once one device is connected, Add a device asks the server for one more seat. The invite
  and a new join code are then for the next device ("Share this with the next device");
  Cancel takes the seat back, and the code and the invite stop letting anyone in. One seat
  is offered at a time, up to eight devices besides the host.
- The devices are listed above Send by kind and browser, read from the user agent ("Android
  phone · Chrome"); two alike are numbered. With several, each line has a tick box, a state
  ("Ready", "Connecting…", or what the device still has to do), its own security code and
  Remove; the passphrase card then shows no code of its own. Files and messages go to every ticked device that is connected, and Send waits,
  naming the device, until each of them is ready; each device accepts or declines its own
  batch, and each row says which device it is for. Any device can send back to the host.
- A device that leaves, is removed, typed a wrong join code or did not come back gives its
  seat up, and the other devices carry on. A device that drops off keeps its seat while it
  reconnects (Stage 26). When the last one goes, the session ends as before.

### Server

- `room-seats { seats }` (owner only; an owner operation) sets how many devices the room
  holds, the host included: at least 2, never fewer than are in it, at most
  `maxSeatsPerRoom` (9). It answers `{ type: 'room-seats', roomId, seats }`. A room with no
  seat left releases its join code's number.
- `remove-peer { peerId }` (owner only; an owner operation) takes a guest out of the room,
  if it is there, and tells it `room-removed`; either way the room holds one device fewer,
  and the owner is answered `room-seats`. A device on its way out cannot keep its seat for
  somebody else.
- `signal` takes an optional `to` and is relayed with `from`. It goes only between the owner
  and a guest: the owner names a guest, and a guest's goes to the owner. Without `to`, as from
  an older page, the owner's goes to everyone in the room. `peer-joined` and `peer-left` about
  a guest go to the owner only.
- `create-room` takes `hostKey`, a secret drawn by the host and kept only in its page and in
  the room's memory; it is never part of an invite. When the host of a room of several drops
  off, the room has no owner and keeps a seat for it. `join-room` with that key makes the host
  the owner again; the guests are told `room-owner-changed`, and the host is told
  `peer-joined` for each guest there. A room of two passes to the guest that is in it, as
  before.
- `join-room` and `join-code` take `sid`, the guest's session marker (32 hex digits), which
  the owner is told in `peer-joined`. A host back on the server knows from it which of its
  connections each guest is.

## Canonical Components

- `client/app.js`: `createPeerLink`, `links`, `multiDevice`, `seatFree`, `linkOfPeer`,
  `linkForArrival`, `endLink`, `releaseSeat`, `requestSeats`, `addDevice`, `withdrawSeat`,
  `removeDevice`, `sendTargets`, `getPageSendGate`, `renderDevices`, `LOCAL_DEVICE_NAME`,
  `sanitizeDeviceName`, `deviceLabel`
- `client/index.html`: `#devices`, `#device-list`, `#add-device`, `#withdraw-seat`
- `server/rooms.js` (`hostKey`, `seats`, `releaseRoomNameplate`); `server/signaling.js`
  (`room-seats`, `remove-peer`, `roomAudience`, `guestSeatFree`, `admitToRoom`, the routing of
  `signal`)
- Tests: the signaling suite's `testOwnerAddsSeats`, `testHostKeepsItsRoom`,
  `testRoomOfTwoPassesToTheGuest` and `testSessionMarkerReachesTheOwner`; the fuzz test's
  `room-seats`, `remove-peer` and `signal` with any `to`; E2E `several-devices` (four
  devices, a wrong code, a decline, ticked devices, a reply, the host back as owner, a leave
  and a removal) and `join-code` (the session marker)

## Compatibility

An older page that joins a Stage 34 host is one more guest, named "Device" and a number. An
older page that makes a room never asks for seats, so its room holds two, and its signals
reach the one other device as before. A room made without a host key passes to a guest when
its owner leaves, as before.

## Stage 34 Invariants (Non-Negotiable)

- A guest never receives another guest's signals, and is never told of another guest.
- A room holds no more devices than its owner opened seats for; a device gone for good gives
  its seat up, and a withdrawn seat takes its join code with it.
- Only the device holding the host key can own a room of several again once it has dropped
  off; the key is never part of an invite.
- Each connection proves its passphrase or join code on its own, and nothing is sent to a
  device before its own connection is verified and ready.
- Seats, host keys and session markers live in the room's memory and go with it.

## Known Limits Left Open

- The host sends each device its own copy, so its upload speed is shared between the devices
  it sends to.
- A guest can send only to the host, and when the host leaves, every connection ends.
- At most eight devices besides the host. Names come from the user agent, which a browser
  can change.

## Change Gate

Any change touching Stage 34 behavior must:

- Pass `npm run scan` and `npm test`
- Pass `npm run e2e:fast` and `npm run e2e`
- Pass `npm run e2e:mobile`, `npm run e2e:cross-browser` and `npm run e2e:perf`
