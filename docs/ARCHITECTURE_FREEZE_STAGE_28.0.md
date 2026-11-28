# ARCHITECTURE FREEZE: STAGE 28.0

Stage 28.0 is declared frozen.

## What Stage 28 Changes

The dashboard had the facts and showed them in the wrong place, in the wrong words, or not
at all. Stage 28 is about what the page says while files move. Nothing about how a file
travels, is encrypted or is stored changes.

### Progress on the first screen

The line of Stage 27 sat in the Transfers card, below the passphrase, receive and send
cards: about 1,100 px down on a laptop and 1,900 px, two screens, on a phone. It is now under
the title, above every card.

- It is there from the first file on. Stage 27 left it out for a single file because that
  file's row was right below it; it no longer is. One file reads "Sending 1 file · 40% ·
  2.0 MB of 5.0 MB", then "Sent 1 file · 5.0 MB", or "Not delivered 1 file".
- A narrow screen breaks the line between two figures, never inside one, and no line ends
  or begins with the dot that separates them.
- It sits outside the page's live regions. A bar that moves many times a second is not
  something to announce; its `progressbar` carries the text.

### The sending device keeps counting until the receipt

The sending side counts bytes the receiver has confirmed (Stage 27). It stopped counting when
the last chunk was handed to the connection, so a file smaller than one flow window, about
3 MiB, went from nothing to done in one step, and the last window of every file arrived in
one step too.

When a transfer has gone out completely, `EpheraSender` now keeps the sizes of the chunks
that were not acknowledged yet (`ackTail`). ACKs that arrive between the last chunk and the
receipt are counted from it.

- For the line only. They open no window, change no resume offset, and "Delivered" still
  takes the receipt.
- Never beyond what was sent: the list holds one size per chunk that went out.

### A file is in progress until it is confirmed

The sending page treated a file as finished the moment it had handed it over.

- With one file, the title kept what it said before Send was pressed, "The other device is
  ready" or "Done. Send more, or leave the room", for the whole transfer. Nothing repainted
  the page when a file started going out.
- The screen wake lock was let go with up to a flow window still on its way.
- Closing the tab at that moment asked nothing.

`hasLiveTransfers()` now includes files that were sent and are not confirmed. It decides the
title, the Transfer step, the wake lock and the question before the tab closes. The page is
repainted when a file starts going out and whenever a sent file stops being tracked: receipt,
refusal, a receipt that never comes.

### Direct or through a relay

The pill said "Connected directly" for every open connection. With a relay configured that
is false whenever the relay is what connects the two devices.

- The page reads the connection's own statistics: the candidate pair in use and the type of
  its two ends (`client/route.js`).
- Either end a relay candidate: "Connected through a relay". Both ends the device's own
  address or its address as seen from outside: "Connected directly". Anything else:
  "Connected". A peer-reflexive candidate is not called direct, because it can be a relay's
  address that was learned before it was announced.
- Read when the connection opens, 1.5 and 5 seconds later, then every 15 seconds: the pair
  can change in the first seconds and when a network does.
- Candidate types only. No address, port or server name is read, kept or shown. A device's
  own type is set by its browser. The other end's is the one it announced during setup.
- Where a relay is configured, the footer has one more sentence saying what it is.
- The diagnostics snapshot states the route.

### The encryption card folds once it is verified

After both devices have proved they hold the same passphrase there is nothing left to do in
that card, and it had the best place on the page. It folds to its title, its state and a
"Details" button that opens it. In every other state it is open as before: no passphrase
yet, one missing on the other side, one that does not match, one still being checked.

### Plain words in the rows

| Before | Now |
|---|---|
| `sending (45%)` | Sending · 45% |
| `sending, resumed (45%)` | Continuing · 45% |
| `sent (awaiting receipt)` | Sent · waiting for the other device to confirm |
| `delivered (saved)`, `delivered (downloaded)` | Delivered, and the line under it says what the other device did with the file |
| `decrypting + saving: photo.jpg (26%)` | Receiving · 26% |
| `received (decrypted, saved)` | Saved |
| `received (decrypted, download started)` | Received, and the line under it says the download has started |
| `saved -> Photos/photo.jpg` | Saved to Photos/photo.jpg |
| `paused at 40% (connection lost)` | Paused at 40% · connection lost |
| `aborted`, `cancelled by receiver` | Failed, Stopped by the other device |

Only what a row shows changes. The ledger's states, the activity log and what a transfer
reports to the tests are as they were.

### Smaller things

- "Choose at least one file to send" is no longer in the warning colour. Nothing is wrong
  when nothing is chosen. A reason that does block sending keeps the colour.
- The footer said "if a transfer is interrupted, send the file again", which stopped being
  true with Stage 26. It says what resume does and where it ends.
- The status line says "Sending 6 files", not "Sending 6 transfer(s)".

## Canonical Components

- `client/route.js`: `findSelectedCandidatePair`, `classifyConnectionRoute`,
  `readConnectionRoute`. Pure functions over a connection's statistics.
- `client/sender.js`: `ackTail`, set when a transfer went out completely, null otherwise.
- `client/tally.js`: `describeRun` for one file.
- `client/app.js`: `hasUnconfirmedOutbound`, `hasLiveTransfers`; `probeConnectionRoute`,
  `startRouteProbe`, `stopRouteProbe`, `connectionRoute`; the late-ACK branch in
  `onTransportControlFrame`; `securityExpanded` and the fold in `renderExperience`; `idle` on
  the send gate; `DELIVERED_TEXT`, `describeReceiveDestination`; `paintOverallRow`.
- `client/index.html`, `client/app.css`: `#transfers-overall` inside `#guide`, `.overall-parts`
  and `.overall-sep`, `#security-toggle` and `#security-body`, `#footer-relay`.
- `client/test/route.test.js`; `client/test/tally.test.js` (one file); `client/test/flow-control.test.js`
  (the tail after a transfer that went out completely).
- `e2e/webrtc-app.e2e.cjs`: every scenario that connects checks the route the page knows
  against the one the test set up, and that the pill does not contradict it;
  `relay-runtime-config` requires "Connected through a relay". `overall-progress` sends one
  file smaller than a flow window to a slow receiver: the sending page says "Transferring…",
  both devices show the line on the first screen, and the sender's figure moves between
  the last chunk and the receipt.
- `e2e/mobile-layout.e2e.cjs`, at five phone widths on both devices: the encryption card
  folds and opens, the line is under the title and above every card and is not cut off, the
  hint has the warning colour only when something blocks sending, and the footer no longer
  predates resume.

## Compatibility

Nothing is negotiated and nothing new is sent. The late ACKs are the ones a `flow-v1`
receiver already sends. With a receiver that sends none, the sending line moves as it did
before.

## Stage 28 Invariants (Non-Negotiable)

- The page says "directly" or "through a relay" only when the connection's own statistics
  show it. A peer-reflexive candidate is never called direct. No message sets it.
- Reading the route looks at candidate types only: no address, port or server name.
- ACKs after the last chunk are counted for the overall line only. They open no window,
  change no resume offset and never count more than was sent. "Delivered" takes the receipt.
- A file that was sent and is not confirmed is in progress: the title, the wake lock and the
  question before closing all treat it so.
- The overall line stays outside live regions.
- What a row says is wording. No decision reads it.

## Known Limits Left Open

- The sending line still trails the receiver by what is in flight, and a file smaller than
  one ACK interval, 512 KiB, is still confirmed in one step.
- The pill says only "Connected" when a browser's statistics do not name the pair in use, or
  when one end is peer-reflexive.
- A route that changes is noticed up to 15 seconds later.
- The other end's candidate type is the one announced during setup. A signaling server that
  alters candidates can make a relay used by the other device invisible on this one; the
  device that uses the relay still says so (`THREAT_MODEL.md`, 1.3).
- The receive card does not fold, and most messages on the "Latest:" line keep their older
  wording.
- No estimate of the time remaining.

## Change Gate

Any change touching Stage 28 behavior must:

- Pass `npm run scan`
- Pass `npm test` (includes `route.test.js`, `tally.test.js` and `flow-control.test.js`)
- Pass `npm run e2e` (includes `overall-progress`) and `npm run e2e:mobile`
- Pass `npm run e2e:relay:required` when it touches the route
