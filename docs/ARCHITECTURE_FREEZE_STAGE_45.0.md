# ARCHITECTURE FREEZE: STAGE 45.0

Stage 45.0 is declared frozen.

## What Stage 45 Changes

Three things a person can now do: lock files into a sealed file to send any way they like,
show a video, a recording or a text once as well as a photo, and show their screen live to a
connected device. Nothing new is stored anywhere, and no server learns anything new: a sealed
file is made and opened on the device, and the screen goes inside the connection the security
code checks.

### Sealed files (`client/sealed.js`, `client/seal-sheet.js`)

- **Format, version 1.** A 40-byte header: `EPHERA SEALED 1\n`, the PBKDF2 rounds and the piece
  size (uint32, big-endian each), and a 16-byte salt new for each file. Then pieces sealed with
  AES-256-GCM under the header as associated data: piece 0 is the description, JSON
  `{name, type, size}` padded to 1,024 bytes, and the file follows in pieces of 1 MiB, the last
  one shorter or empty. The nonce of piece i is i in 11 bytes and a last-piece flag (STREAM), so
  a piece moved, dropped, repeated or cut off fails the opening, and so does any changed byte
  of the header.
- **The key.** PBKDF2-HMAC-SHA-256, 600,000 rounds, from seven words the page draws without
  bias from the 1,296 of `client/spoken-code.js` (72 bits). A person never chooses them, and new
  files get new words. Typed back, any case and any separators are taken, and a word not on the
  list is pointed out once it is finished.
- **What an opening refuses**, before it spends time on the key: a header that is not
  Ephera's (`not-sealed`), a newer version (`newer`), rounds outside 100,000 to 10,000,000, a
  piece size outside 64 KiB to 16 MiB, or a length no sealing could give (`damaged`). Wrong
  words fail on the description (`words`). Each has a sentence of its own.
- **Where the bytes go.** Sealing writes piece by piece to a file the person names where the
  browser can (`showSaveFilePicker`); elsewhere it is held in the tab's memory within download
  mode's budget (`MemoryDownloadSink`) and handed over as a download, with Save again. Opening
  checks the words and the first piece's bytes first: a program named like a document is
  pointed out (`describeDisguise`) and waits for Save anyway. Several files are sealed as one
  zip (`makeZip`). Plaintext buffers are zeroed after use; the words, the file and the held
  result are let go when the sheet closes, on Quick exit, when the page is left, and when an
  unused page clears itself.
- **On the first screen**, as a card of its own (`#sealed-card`), and in a sheet
  (`#seal-view`). It needs no room and no connection.

### Show only, wider (`client/app.js`, `client/file-check.js`)

- Besides photos, a video (MP4, WebM, QuickTime), a recording (MP3, M4A/AAC, Ogg, WAV, FLAC) or a
  text (`.txt`, `.md`, `.csv`, `.log`, or a `text/plain`, `text/markdown` or `text/csv` type) can
  go to be seen once: videos and recordings up to 100 MiB each, texts up to 1 MiB, photos up to
  25 MiB as before; at most ten and 200 MiB (`VIEW_HELD_MAX_BYTES`, was 100 MiB) at once.
- The sender checks each file's own bytes before it goes, as the receiver will: `mediaType`
  reads the container (ftyp brands, EBML `webm`, `OggS`, `RIFF/WAVE`, `fLaC`, `ID3`, MPEG and
  ADTS frames; HEIC and AVIF are not films), and `showableText` takes only valid UTF-8 with no
  NUL. A file that fails says so under Send.
- The receiver goes by the bytes alone (`readShown`), whatever the sender called it. A video or
  a recording plays once from a blob URL with no download, picture-in-picture or remote
  playback, and the URL is revoked when it closes; a recording shows only its controls. A
  text opens as a message to read once. What arrives is folded into a Blob every 8 MiB
  (`INLINE_FOLD_BYTES`), so a large video is not held as thousands of small parts.
- The meta frame says which (`{kind: 'view', show}`), and only to a device that takes it
  (`view-media-v1`); photos still go to a device that takes only photos.

### Show my screen (`client/app.js`)

- **Asked first.** Show my screen (`#show-screen`, where `getDisplayMedia` exists, so on
  computers) asks the browser for a screen, a window or a tab, then sends `ask` to each
  connected device that can watch. That device shows A screen to watch, with Watch and No
  thanks. Nothing of the screen is sent before Watch.
- **Over the connection itself.** The messages are META frames with flag `0x40`
  (`META_FLAG_SCREEN`) in the reserved transfer-id domain, JSON of at most 16 KiB: `ask`,
  `watch`, `answer`, `no`, `end`, `busy`. Watch adds a receive-only video transceiver and sends
  its offer; the showing device answers with its screen on it (`replaceTrack`). The
  descriptions carry no addresses (`a=candidate` lines are taken out): the picture goes the way
  the connection already does. A request that will not be answered is rolled back. The receiver
  accepts these frames only on a checked connection, and the 16 KiB limit applies only to this
  flag.
- **Encryption.** The picture is WebRTC's own media encryption (DTLS-SRTP), keyed by the same
  DTLS handshake whose fingerprints the security code is made from. Ephera's own layer and the
  quantum-safe exchange cover files and messages, not the picture: frame-level encryption
  (`RTCRtpScriptTransform`) is in Firefox only, not in Chromium 140 or Safari, so it is not
  claimed.
- **Ending.** Stop watching or Esc, the sharer's button or the browser's own Stop sharing, a
  dropped or replaced connection, or the last watcher leaving all end it, and the browser stops
  taking the screen once nobody is left to show it to. Nothing of it is recorded; the viewer's
  video element is emptied.
- **Not through Ephera's relay**, which carries data only; the button says so there. It is
  offered on a direct connection and through a TURN server. One screen is watched at a time,
  and a device showing its screen answers another's `ask` with `busy`.
- Two new features in the hello (`screen-v1`, `view-media-v1`), 19 in all.

## Compatibility

- A device on Stage 44 or older: photos to see once still go to it; videos, recordings,
  texts and the screen are not offered, and the line under Send or the button's title says to
  reload it there.
- The sealed format has a version in its first line. An older Ephera says the file was sealed
  by a newer one.

## What Stays

Every frame, the encryption, the rooms, the relay, the Worker and every element id the app and
its tests used. Nothing in `cloudflare/worker/` or `server/` changed. The rows Ephera names
itself are now marked as its own words, so they read in Hindi too.

## Tests

- `client/test/sealed.test.js`: round trips (empty, small, whole pieces, several pieces), the
  header, a new salt each time, and every refusal: wrong or too few words, a changed salt,
  description, piece or last tag, rounds out of range, a newer version, a plain or tiny file,
  pieces dropped, cut, added, swapped or repeated, a last whole piece cut; long names; the
  first piece read alone.
- `client/test/file-check.test.js`: `mediaType` and `showableText`.
- `e2e/webrtc-app.e2e.cjs`: `seen-once-media` (a recorded video, a WAV, a text, a photo, a
  renamed file refused, an older device), `screen` (asked first with nothing sent, the picture
  moving, no new connection, stop and No thanks, both ways, files moving meanwhile, an older
  device), and `sealed` (two files as a zip, new words, Save again, wrong words, a word not on
  the list, a changed file refused at Open and, larger, at Save with nothing downloaded, the
  file picker with a disguised file, too large for download mode).
- `e2e/cross-browser.e2e.cjs`: each pairing of Chromium, Firefox and WebKit shows a screen both
  ways, and the picture moves on the other side; WebKit's test build makes no frames from a
  canvas, so as the sharer it is checked up to the picture being sent. Through the relay the
  button is disabled.
- The layout gate at every width, in English and Hindi, with the sealed card and sheet.

## Known Limits Left Open

- A screenshot, a camera or a screen recording on the other device can keep what it is shown.
- The screen is not quantum-safe, and needs a browser that can capture one: computers, not
  phones.
- Lost words cannot be found again, and a sealed file is only as strong as the words are
  secret: they should go by another way than the file.
