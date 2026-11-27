# ARCHITECTURE FREEZE: STAGE 23.0

Stage 23.0 is declared frozen.

## What Stage 23 Adds

Stage 23 adds **download mode**: a way to receive a file in browsers that cannot write into a
folder.

Problem:
- Streaming a received file to disk needs the File System Access API (`showDirectoryPicker`),
  which only Chromium desktop browsers ship.
- Everywhere else (Firefox, Safari, most phones) the only receive option was "discard".
  A person on those browsers could not keep a file at all.

Stage 23 solution:
- A third, explicit receive mode: the file is collected in bounded memory and, once complete,
  handed to the browser as an ordinary download.

## This Is An Exception, And It Is Bounded

The manifesto says: "Never buffer entire files in memory - stream only."
Download mode holds a whole file in memory. That is a deliberate, narrow exception, and these are
its limits:

- **Opt-in by the receiver.** Nothing is held unless the receiving person chooses this mode.
  Folder saving stays the first choice wherever the browser supports it.
- **RAM only.** Ephera writes nothing to disk, IndexedDB, Cache Storage, OPFS or a service worker.
  The bytes live in a `Blob` owned by the tab. (A browser may page large Blobs to its own
  temporary storage; that is the browser's memory management, not a store Ephera can read back.)
- **Hard budget.** One byte budget covers every file held at once: a quarter of the device memory
  the browser reports, clamped to 256 MiB .. 2 GiB, or 1 GiB when the browser reports nothing.
  The budget is enforced on the bytes that actually arrive, so a sender that lies about (or omits)
  the size still cannot push past it.
- **Fail closed.** A file that does not fit is refused before any of it is kept, and the sender is
  told why (`reason: "too_large"` in an abort receipt).
- **Session scoped.** Every held file is released when the person removes it, when the session
  ends for any reason, and on page unload.
- **Engine untouched.** `TransferSession` and the transport stay O(1). Accumulation happens only in
  the sink the receiver asked for (`client/download-sink.js`).

If this trade-off is not wanted, remove the `ready-download` choice from `client/index.html`:
the rest of the app does not depend on it.

## Receipt Contract

- `sink` gains a third value: `"download"` (file collected and handed to the browser).
  A sender shows `delivered (downloaded)`.
- An abort receipt may carry `reason` (`^[a-z][a-z_]{0,31}$`). `too_large` is the one defined
  reason. Unknown reasons are ignored.
- An abort receipt for a transfer that is still streaming stops the sender immediately.
- ABORT and META control frames are processed strictly in arrival order, so the reason carried by
  a receipt cannot be overtaken by the ABORT that follows it.

## Canonical Components

- `client/download-sink.js`
  - `DownloadBudget` (shared byte budget), `MemoryDownloadSink` (one file), `pickDownloadBudgetBytes`.
  - Chunks are folded into Blob parts every 8 MiB, so the JS heap only ever holds a small tail.
- `client/app.js`
  - Receive mode `download`; `offerHeldDownload()` (download + "Save again" / "Remove");
    `releaseHeldDownloads()` on every teardown path.
- `client/test/download-sink.test.js`
  - Byte-exact round trip; budget enforced mid-stream; budget shared across files; release and
    abort return memory; JS heap stays flat while collecting 96 MiB.
- `e2e/webrtc-app.e2e.cjs`
  - `download-mode`: downloaded bytes equal the sent file; sender learns `downloaded`; an
    over-budget file is refused on both sides with the reason and without tearing down the
    session; removing a held file frees the budget.
- `e2e/mobile-layout.e2e.cjs`
  - Download mode is the receive path exercised at every phone width.

## Stage 23 Invariants (Non-Negotiable)

- No persistence:
  - Download mode must never use any browser storage API.
- Bounded:
  - Total bytes held must never exceed the budget, regardless of what the sender declares.
- Explicit:
  - Download mode must never be selected on the receiver's behalf.
- Released on teardown:
  - No held file may survive cleanup.

## Change Gate

Any change touching Stage 23 behavior must:

- Pass `npm run scan` (no browser persistence API may appear in `client/`)
- Pass `npm test` (includes `client/test/download-sink.test.js`)
- Pass `npm run e2e` and `npm run e2e:mobile`

NOTE:
- Logical version name: `v0.23.0-download-mode-frozen`
