# ARCHITECTURE FREEZE: STAGE 27.0

Stage 27.0 is declared frozen.

## What Stage 27 Adds

Every file had a bar of its own, and nothing said how far a batch of them had got. Stage 27 adds
one line per direction above the transfer rows: how many files of how many, the percentage, the
bytes, and one bar for all of it. It appears for two files or more, on both devices. A single
file gets no such line; its own row says it all.

### What the line counts

A run is everything sent with one press of Send, plus whatever is sent while that is still
going. Pressing Send after the previous run has finished starts a new count.

- **Sending device.** Files are counted when their receipt arrives. Bytes are the bytes the
  receiver has confirmed: its flow-control ACKs while a file is streaming, and the whole file
  once its receipt is here. Not the bytes handed to the connection. With eight files in flight
  those can be a flow window per file ahead, about 24 MiB, and the line read 96% while the
  receiver had 13%.
- **Receiving device.** Files are counted when they are stored, bytes as they are written. The
  totals come from the sender.
- A file that fails leaves the sum, so the bar can still reach its end, and is named: "1 not
  delivered" on one side, "1 not received" on the other.
- While the connection is being restored the line says "Paused".
- When the run is over it says what arrived: "Sent 12 of 12 files · 22.9 MB".

### How the receiver learns the totals

Each file's metadata may carry three more fields: `run`, a random id for the run, and
`runFiles` and `runBytes`, how many files and bytes the run has when this file starts. Within a
run they only grow.

- Metadata travels only over the peer-to-peer link, and with a passphrase it is encrypted
  together with the file's name and size. Nothing about a batch goes through the signaling
  server.
- When the metadata would not fit its size limit with them, they are left out. The name and
  the size come first.
- The receiver uses them for the line and for nothing else. A value that makes no sense is
  ignored. Whether a file is accepted, complete or kept does not depend on them.
- A file is counted by its file id, so one that was cut off and sent again is one file.
- The receiver cannot see what the sender still has queued. When fewer files have arrived than
  were stated and nothing is running, it gives the next one three seconds to start, then calls
  the run over: "Received 11 of 12 files · 1 not received". It does not do this while the
  connection is being restored.

### Also

The hint shown during a transfer still said that an interrupted file has to be sent again from
the start. It now says that a file continues from where it stopped (Stage 26).

## Canonical Components

- `client/tally.js`: `RunTally`, `readRunFields`, `inboundRunState`, `describeRun`. Counters and
  file ids; no state outside the two tallies the app makes.
- `client/sender.js`: `run`, `runFiles`, `runBytes` in META, all three or none, and the first
  thing dropped when the metadata would not fit.
- `client/app.js`: `outboundTally`, `inboundTally`, `joinInboundRun`, `isInboundRunSettled`,
  `renderOverallProgress`, `scheduleOverallRender`, `resetOverallProgress`; `confirmedBytes` on
  a ledger transfer, set from ACKs in `onTransportControlFrame`; the hooks at the end of
  `updateTransferLedgerTransfer` and `dropTransferLedgerEntry`.
- `client/index.html`, `client/app.css`: `#transfers-overall`.
- `client/test/tally.test.js`; `client/test/metadata.test.js` (the fields arrive in the clear and
  encrypted, are left out when they make no sense, and are dropped first when there is no room).
- `e2e/webrtc-app.e2e.cjs`: `overall-progress` (one file: no line; twelve files: the receiver is
  told the total before most of them have started, both lines count up, the sender never claims
  more than the receiver has, both say "Paused" across a dropped link and end on the same
  figures; a second batch starts a new count; a stopped file is named on both sides; leaving
  the room takes the lines with it). `e2e/mobile-layout.e2e.cjs` checks the line on both
  devices at five phone widths. Nine parts were removed one at a time in a copy of the client:
  seven removals make a test fail, two do not (named in `RELEASE_READINESS.md` under "Review").

## Compatibility

No capability is negotiated. An older receiver ignores the three fields. With an older sender
the receiving side shows no line. The sending side needs nothing new from its peer: receipts,
and ACKs (`flow-v1`); without ACKs its bytes move one file at a time.

## Stage 27 Invariants (Non-Negotiable)

- The run totals are for display only. They never decide whether a file is accepted, complete
  or kept, and no transfer fails because of them.
- They travel only in a file's metadata, peer-to-peer. Never through signaling.
- They are the first thing left out when the metadata would not fit.
- The sending side counts bytes the receiver confirmed, never bytes it only handed over.
- On the receiving side a file counts once per run, however many attempts it took.
- The tallies hold counters and file ids, nothing of a file's content or name, and are cleared
  with the session.

## Known Limits Left Open

- Files smaller than a flow window (about 3 MiB) are confirmed in one step, by their receipt, so
  on the sending side a batch of small files moves a file at a time.
- The line follows the rows. A file the sender cancelled while it was paused stays paused on
  the receiving device until it is discarded there or expires (ten minutes), and the receiving
  line stays open that long.
- No estimate of the time remaining.

## Change Gate

Any change touching Stage 27 behavior must:

- Pass `npm run scan`
- Pass `npm test` (includes `tally.test.js` and `metadata.test.js`)
- Pass `npm run e2e` (includes `overall-progress`) and `npm run e2e:mobile`
