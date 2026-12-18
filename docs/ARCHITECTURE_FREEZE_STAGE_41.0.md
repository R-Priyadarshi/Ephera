# ARCHITECTURE FREEZE: STAGE 41.0

Stage 41.0 is declared frozen.

## What Stage 41 Changes

Three controls over how transfers move, and a picture on the landing page that no longer
suggests one kind of device. One message between devices is added, a pause notice, which a
device from an earlier stage ignores. Nothing new is stored anywhere.

### Pause

A button beside the overall line at the top (`#pause-transfers`), shown while something is on
its way and, as Continue, while paused. It holds everything this device sends and receives.

- **Sending.** `EpheraSender` takes `paused` and `setPaused()`. A paused sender holds its next
  CHUNK at the gate the flow window already uses (Stage 22), after START and META, so the
  other device has the file's row and waits for its next piece. Cancelling opens the gate and
  ends the transfer at once.
- **Receiving.** The receive loop stops taking pieces in. It does so only where the flow
  window was agreed, so the sender stops after at most one window instead of overflowing the
  bounded receive queue. A stop or a lost connection while paused is seen at once (the wait
  races the stream's `closed`).
- **Telling the other device.** `{ type: 'pause', payload: { on } }` as an app frame
  (`META_FLAG_APP`) over the connection, when the pause changes and when a connection opens
  while paused; never through the server. A device that receives it holds its own senders
  too, and its overall line and rows read "Paused by" and the device's name. App frames from
  a device online were ignored before this stage, so an older device ignores the notice;
  without a connection, an older device reads app frames and ignores the type.
- **What is not held.** Messages, offers and photos to see once: they are too small to matter,
  and an offer that waited would look like a device that does not answer.
- Nothing times out while paused: neither side has an idle timer on a transfer, and the
  sender's two minutes for a file's receipt, which a pause on the receiving device holds back
  when the whole file has already left, start again only once the pause ends. A file cut
  off while paused continues, once the connection is back, still paused. Leaving the room ends
  the pause with the session.

### Speed limit (`client/pace.js`)

A list above the transfers (`#speed-limit`): none, 10, 5, 2 or 1 MB/s, or 512 KB/s. One `Pace`
for each direction books every piece on a shared timeline: a piece is given the moment the
previous one's share of the second has passed, and waits for it, so the limit holds for all
transfers together and applies at once to those running. A wait that ends late, as a timer's
may by a few milliseconds, or by up to a second in a tab in the background, is made up by the
pieces after it, so the limit is kept on average and not undercut; a quiet spell longer than a
second is not saved up as a burst. The sender paces CHUNK frames; the receiver paces what it takes in, which the flow
window carries back. Messages, offers and photos to see once are not paced. The limit lives in
the page and is forgotten with it.

### A batch as one zip (`client/zip.js`)

A tick box under the receive choices, shown with Download when finished (`#zip-batches`). A
file of a batch of several (the run its sender stated, `client/tally.js`) that finishes waits
for the rest instead of being downloaded; when the batch is over (the overall line settles, or
another batch begins), its files go to the browser as one zip.

- **The zip** is a Blob made of the files' own Blobs and the headers between them: no second
  copy in memory. Stored entries, with UTF-8 names (flag bit 11), MS-DOS times of the moment
  it is made and each file's CRC-32, read once. Download mode holds at most 2 GiB, inside the
  4 GiB a zip without ZIP64 can describe; `makeZip` refuses more, and more than 65,535 files
  start a second zip.
- **Names** keep the folder layout the files came with. Two that would land on each other,
  also by letter case, or a file named like a folder another is in, become "name (2).ext". The
  zip is named after the folder all its files share, or files.zip.
- **Its row** has Save again and Remove; Remove gives back the memory of every file in it. The
  files' rows say "Saved in files.zip." A lone file left in a batch downloads as itself.
- **A file that is not what its name says** never goes into a zip: it waits for Save anyway on
  its own row, as since Stage 38.
- **The room ends before the batch does:** what came in whole is handed over, as one zip,
  and the memory is given back with the session's. After a quick exit nothing is.

### The landing page

"What happens when you press Send" shows another pair of devices each time round (laptop to
phone, phone to computer, phone to phone, tablet to laptop), with tablet and computer icons
drawn on the same grid as the others; a line under its title says "From any device to any
device" for when the picture stands still (reduced motion, held, or read as HTML alone), and
its last step names no device. The guide's "Any
phone or computer" is now "Any device to any device", and it has entries for Pause, Speed
limit and One zip for a batch.

## What Stays

The frames, the encryption, the flow window, offers, resuming, receipts, fingerprints and
every element id the app and its tests used. The overall rows are inside `.overall-lines`;
their ids are unchanged.

## Tests

- `client/test/pause-pace.test.js`: the shared timeline with a stand-in clock, late timers
  made up and quiet spells not saved up; a paused sender
  that sends no CHUNK until resumed, then every byte; a paused sender cancelled; and a
  megabyte at 2 MB/s taking as long as it should.
- `client/test/zip.test.js`: CRC-32's check value, also in pieces; names told apart and the
  zip's own name; and a zip read back from its end record to each local header, every name,
  size, CRC and byte checked.
- WebRTC `pause-speed-zip`: 2 MiB under a 512 KiB/s limit on the receiving device, and 3 MiB
  under the same limit on the sending device, each taking its time; paused on the sending device
  and then on the receiving one, with nothing coming in, "Paused by" on the other device's
  line and row, and the file whole afterwards; a pause on the receiving device that outlasts
  the sender's wait for a receipt (shortened for the test) once the whole file has left it,
  and the file still delivered; and three files arriving as one files.zip and
  nothing else, read back and checked against what was sent.
- The layout gate: the speed limit and the zip choice at every width, and a paused transfer
  on both devices, with Pause beside the overall line or under it and the line still on the
  first screen.
