# ARCHITECTURE FREEZE: STAGE 26.0

Stage 26.0 is declared frozen.

## What Stage 26 Adds

Large transfers on phones failed for two everyday reasons: the screen locked and the browser
suspended the page, or the network dropped for a moment and the whole file had to be sent again.
Stage 26 deals with both, without adding any storage.

### The screen stays on while a file moves

`client/wake-lock.js` asks the browser for a screen wake lock while at least one transfer is
running or waiting to continue, and gives it back when none is. The browser releases the lock when
the page is hidden; it is asked for again when the page is visible. A browser without the API, or
one that refuses, runs exactly as before. Nothing is stored.

### A dropped connection no longer ends the session

Before Stage 26 a peer link that closed ended the session on both devices. Now:

- Both devices keep the room and show "Connection lost. Reconnecting…", with the paused
  transfers still on screen. The device that made the room offers a new connection; the other
  answers.
- A network change usually takes the signaling socket down as well, often a little later. During
  recovery a closed signaling socket is reconnected by either device instead of ending the
  session, and the offer goes out once it is back.
- An offer that is not a renegotiation of the current connection (a new session id in its `o=`
  line) replaces the old connection even if this side had not noticed the drop yet.
- The new connection is a new connection in every respect: new link nonces, a new link secret,
  capability negotiation, readiness, and in passphrase mode a new proof. Nothing continues before
  the send gate is open again.
- If no connection is back within `LINK_RECOVERY_MS` (2 minutes), the session ends as it used to.
- A device that leaves on purpose (Leave room, closing or reloading the page) says so in its last
  `ready` message (`leaving: true`), and the other device ends at once instead of waiting.

### An interrupted file continues where it stopped

- Every transfer's metadata names the file with a random 128-bit id (`fid`). A continued transfer
  is an ordinary new transfer (new transfer id, so a new key) whose metadata adds `off` (where it
  starts) and `total` (the size of the whole file). `size` remains the number of bytes in this
  transfer, so the Stage 25 checks on size and receipt apply unchanged, per transfer.
- **Sender.** It continues from the number of bytes the receiver *confirmed* (flow-control ACKs,
  counted as plaintext bytes), never from what it had merely sent. It keeps the `File` it was
  given, not a copy of its bytes.
- **Receiver.** A file cut off by the link stays open in the tab: the `FileSystemWritableFileStream`
  in folder mode, the bounded in-memory sink in download mode. When a transfer names the same
  `fid`, the receiver positions the file at `off` and writes on. It accepts an offset only at or
  behind what it has written, so there is never a gap; everything after the offset is written again.
- A transfer that completed just before the drop, whose confirmation was lost, is recognised by
  its `fid` and confirmed again without being saved twice.
- An offset that cannot be honoured (nothing kept, or less than the offset) is refused with the
  reason `cannot_resume`; the sender says the file has to be sent again. Nothing partial is kept.
- **One receive loop per file.** The first attempt at a file can still be running on the
  receiver when its continuation arrives: a slow receiver had the rest of the file queued when
  the link dropped, or was in the middle of a write. That attempt then completes the file, or
  keeps the partial, by itself. A transfer that names a file an earlier attempt is still
  working on therefore waits for it (`claimInboundAttempt`, at most `INBOUND_ATTEMPT_WAIT_MS`,
  60 s) and is decided by what that attempt left; after that time it is refused. Decided any
  sooner, it was refused, or saved as a second copy, while the first attempt finished the file
  (found after release, see `CHANGELOG.md`).
- **Only to the same device.** Each page makes a random marker per session and sends it with its
  `ready` message. A paused transfer continues only if the reconnected device shows the marker the
  file was sent to. A different device that joins the room in the meantime is sent nothing; the
  sender is told and the paused rows are settled as "not sent".

### What is kept, and for how long

All of it is in the tab's memory. Nothing is written to browser storage (`npm run scan`).

| Kept | By | Bound | Released |
|------|----|-------|----------|
| The `File` reference, the file id, the confirmed offset | sender | one entry per interrupted file | when continued, cancelled, after `RESUME_HOLD_MS` (10 min), or by `cleanup()` |
| The half-received file, still open | receiver | `MAX_INBOUND_PARTIALS` (64); download mode stays inside its byte budget | when continued, discarded, after `RESUME_HOLD_MS`, or by `cleanup()`; a folder file is removed again |
| Ids of files completed in this session | receiver | `MAX_COMPLETED_FILE_IDS` (256) | after `RESUME_HOLD_MS` or by `cleanup()` |
| Sizes of chunks sent but not yet acknowledged | sender | one flow window | when acknowledged or when the transfer ends |
| Which files a receive loop is working on | receiver | one entry per open inbound transfer | when that loop ends |

## Canonical Components

- `client/resume.js`: `createFileId`, `readResumeFields`, `planInboundResume`, the limits above.
- `client/wake-lock.js`: `TransferWakeLock`.
- `client/sender.js`: `ackedBytes` (confirmed plaintext bytes, clamped to what was sent),
  `linkLost` (closed by the transport, as opposed to cancelled or refused); `fid`, `off`, `total`
  in META.
- `client/download-sink.js`: `MemoryDownloadSink.truncate`.
- `client/app.js`: `beginLinkRecovery`, `endLinkRecovery`, `giveUpLinkRecovery`,
  `scheduleRecoveryOffer`, `isFreshConnectionOffer`, `announceLeaving`, the recovery branch of
  `handleSignalingSocketClosed`;
  `registerOutboundResumable`, `interruptTransfersAwaitingReceipt`, `maybeResumeInterrupted`,
  `resumeInterruptedNow`, `settleDroppedResumable`; `keepInboundPartial`, `takeInboundPartial`,
  `discardInboundPartial`, `rememberCompletedFile`, `clearResumeState`; `claimInboundAttempt`,
  `releaseInboundAttempt`; `describeReceiverRefusal`; `localSessionToken` / `peerSessionToken`;
  `syncTransferWakeLock`.
- `client/capabilities.js`: optional feature `resume-v1`.
- `client/test/resume.test.js`, `client/test/wake-lock.test.js`.
- `e2e/webrtc-app.e2e.cjs`: `resume-after-drop` (cut off twice, from either device, saved file
  compared by SHA-256), `resume-after-network-loss` (each device in turn loses its peer link and
  its signaling socket together), `resume-many-files` (twelve files, some done, some in flight,
  some queued when the link drops; each arrives exactly once), `resume-slow-receiver` (two
  files the receiver is still writing when the link drops, one with nothing confirmed and one
  partly confirmed; each is confirmed once and saved once), `resume-download-mode`,
  `resume-refused` (the receiver discards its half; a device leaves while a transfer is paused),
  `resume-imposter` (a device without the passphrase joins instead), `resume-other-device` (no
  passphrase, a different device opens the link), `wake-lock`. The safeguards were each removed
  in a copy of the client to confirm the scenario that covers them fails there.

## Compatibility

`resume-v1` is optional. With a peer that does not advertise it, an interrupted file is not
continued and the sender is told to send it again. `fid` is ignored by an older receiver. Without
flow control (`flow-v1`) nothing is ever confirmed, so a continued transfer starts from zero.

A page loaded before Stage 26 still ends its session when the connection drops and does not say
that it is leaving. The newer page paired with it waits up to two minutes and then ends as well.

## Stage 26 Invariants (Non-Negotiable)

- Nothing needed to continue a transfer is written to browser storage. It lives in the tab and is
  released after a fixed time, on leaving the room, and on page unload.
- A transfer continues only on a connection that has passed every check a new transfer needs.
- A transfer continues only to the device it was sent to. No other device that joins the room is
  sent anything that was not sent to it on purpose.
- The sender continues from bytes the receiver confirmed, never from bytes it only sent.
- The receiver never accepts an offset beyond what it has written, and never a different total for
  the same file id.
- At most one receive loop works on a file at a time. A continuation is decided only after an
  earlier attempt at the same file has finished.
- A continued transfer has its own transfer id and key; no nonce is ever used twice.
- A file is still whole or absent: the receiver keeps it only when every byte of the stated total
  has arrived, and "delivered" still needs a receipt for the bytes of the transfer it confirms.
- The screen lock is held only while a transfer runs or waits to continue.

## Known Limits Left Open

- Reloading or closing the page loses what it held; nothing can be continued from a new page.
- The same-device marker travels through the signaling server. It tells devices apart; it does not
  authenticate them. A malicious signaling server is outside what it protects against, as it
  already is in plain mode.
- A browser may still suspend a page it has put in the background, with or without the wake lock.
  iOS does this readily. The transfer then continues only if the page comes back within the two
  minutes the other device waits.
- While a transfer is paused, the half-received file exists: in the tab's memory (download mode)
  or as an unfinished file in the chosen folder (folder mode), for at most ten minutes.

## Change Gate

Any change touching Stage 26 behavior must:

- Pass `npm run scan`
- Pass `npm test` (includes `resume.test.js` and `wake-lock.test.js`)
- Pass `npm run e2e` (includes the nine scenarios above) and `npm run e2e:cross-browser`
