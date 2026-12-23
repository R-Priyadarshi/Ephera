# ARCHITECTURE FREEZE: STAGE 46.0

Stage 46.0 is declared frozen.

## What Stage 46 Changes

Three things a person can now do: talk live with a connected device, by voice and with video;
lock a short note into a link; and use Ephera from Tor Browser, or any browser with WebRTC
turned off. Nothing new is stored anywhere. A call goes inside the connection the security
code checks, a sealed note never reaches a server, and a browser without WebRTC goes through
the relay of Stage 43, sealed end to end.

### Talk live (`client/app.js`)

- **Asked first.** Talk live (`#talk-live`, on a secure page with WebRTC and a camera or
  microphone API) takes the microphone at the press, then sends `ring` to the one ticked device
  that offers `call-v1` on a checked connection not through Ephera's relay. That device shows
  the call with Answer and Decline, and alerts as an arrival does. Nothing is sent before
  Answer. Unanswered, the caller sends `hangup` with `why: 'unanswered'` after 45 s; the
  called device gives up 5 s later on its own, so each says the same thing.
- **Over the connection itself.** META frames with flag `0x40` (`META_FLAG_LIVE`, the screen's
  flag, renamed), JSON of at most 16 KiB: `ring`, `pickup`, `connect`, `decline` (`why:
  'unable'` from a browser that cannot answer), `engaged`, `hangup`, `mic`, `cam`.
- **Connecting.** Answer takes the microphone and sends `pickup` with an offer. The first call
  on a connection adds one sound and one picture transceiver; every later call uses the same
  two (`callPair`). The caller sets the offer, puts its microphone on, and replies `connect`
  with the answer. The descriptions carry no addresses (`a=candidate` lines are taken out). A
  call not live 15 s after Answer ends.
- **During the call.** Mute turns the microphone's track off and tells the other device
  (`mic`). Camera on asks for the camera only then and puts it on the picture transceiver
  (`cam`); Camera off stops it; Switch camera, shown once the device has two, changes front and
  back. A call is a row of its own in the list, with how long it lasted, and keeps the screen
  awake. One call at a time; a screen can be shown during one, and files keep moving.
- **Ending.** Hang up, Decline, a dropped or replaced connection, or the page closing end it.
  Every track stops at once, the picture and sound elements are emptied, and the two
  transceivers send nothing until the next call. Nothing of it is recorded.
- **Encryption.** WebRTC's own media encryption (DTLS-SRTP), keyed by the DTLS handshake whose
  fingerprints the security code is made from, as for a screen. Not Ephera's layer, so not
  claimed as quantum-safe.

### One reply to every request (`client/app.js`)

A request to watch a screen (`watch`) or to answer a call (`pickup`) carries an offer and now
gets exactly one reply: the answer (`answer`, `connect`), or a word that it was not taken
(`end`, `hangup`). The device that asked never takes its request back on its own stop: it
waits for that reply (`liveAsks`), and rolls back only on a reply that does not take it, or
after 15 s with none. The answering device holds every other live message (`liveHeld`) until
its answer has gone, so the two never see them out of order. When two requests cross, the
device that gives way (`givesWay()`: the guest, or offline the one that read the first code) takes
its own back and makes it again once the connection is stable; the other ignores the crossing
offer. Before a new offer, transceivers never agreed on and wanted by nothing are stopped
(`dropUnagreed`). This also mends Stage 45: stopping a screen at the moment the other device
pressed Watch could leave the next screen unable to show.

### Sealed notes (`client/sealed-note.js`, `client/note-sheet.js`)

- **Format, version 1**, in base64url after `#note=`: version (1 byte), PBKDF2 rounds in
  hundreds of thousands (1 byte), a 16-byte salt new for each note, then the padded note sealed
  with AES-256-GCM and its 16-byte tag. The 18 header bytes are the associated data and the
  nonce is zero: the salt makes each key new. The padded note is its UTF-8 length (uint16), the
  note, and zeros up to 64, 128, 256, 512 or 1,024 bytes, so a note is at most 1,000 bytes and
  the link tells only which size it is; the longest is 1,411 characters after `#note=`.
- **The key** is a sealed file's: seven words drawn by the page from 1,296 (72 bits),
  PBKDF2-HMAC-SHA-256 at 600,000 rounds (`deriveKey`, now exported by `client/sealed.js`).
- **What an opening refuses**, before it spends time on the key: no note or not base64url
  (`not-sealed`), a newer version (`newer`), rounds outside 100,000 to 10,000,000, a size not
  among the five, or a link far too long (`damaged`). Wrong words, or any changed byte, fail
  the tag (`words`); padding that is not zeros, or a length beyond it, is `damaged`.
- **The page.** Seal a note (`#note-start`, on the sealed card, now "Sealed files and notes")
  opens a sheet that seals, with Copy the link, Share the link where the browser can, and Copy
  the words. A page opened with `#note=` goes straight to the dashboard, takes the fragment out
  of the address bar (`history.replaceState`) as the page starts, and asks for the
  words; Open a note takes a pasted link. The note is shown only there, and closing the sheet
  clears the note, the link and the words from the page. No request or socket carries any of
  it.

### Browsers without WebRTC, and Tor (`client/app.js`, the rooms, the Worker)

- **Through Ephera's relay.** Where `RTCPeerConnection` does not exist (`HAS_WEBRTC`), as in
  Tor Browser, a device starts on Ephera's relay (`startsOnEpheraRelay`), making or joining a
  room, and asks the other for it whatever that one could do. The page says Connected, your
  address hidden, and the other device Connected through a relay. Without a relay, the page
  says so and starts nothing. Show my screen, Talk live and connecting without internet are not
  offered there; the browser check reads "Ready through Ephera's relay".
- **Nearby, off for Tor.** Cloudflare gives a visit through Tor the country code `T1`. The
  site's `_worker.js` puts that in the `Ephera-Tor` header and drops any copy a visitor sent;
  the Worker reads Cloudflare's own mark too and passes it to the rooms, and a visit to the
  `workers.dev` address is sent on to the site. `server/signaling-core.js` (`cameThroughTor`)
  answers such a device's `nearby-join` with `nearby-off` (`reason: 'tor'`) and shows it to
  nobody; behind a trusted Cloudflare proxy, the app server reads `CF-IPCountry: T1` the same
  way. The page says nearby devices are off through Tor and asks no more.
- **Blank pictures.** Tor Browser, like some others against tracking, gives pages a blank
  picture for what they draw. `canvasReadsBack()` finds that out: Black out or crop and smaller
  copies say they cannot work and photos go as they are, and the camera takes no blank photo.

## Compatibility

- A device on Stage 45 or older is not offered a call (it does not offer `call-v1`); the
  button's title says to reload it there. Screens between Stage 45 and 46 work as before: the
  frames did not change, only how each side waits for the other.
- A browser without WebRTC needs a relay on the other side too, which every Ephera since Stage
  43 has.
- The note format has a version in its first byte: a note from a newer Ephera says to reload.

## What Stays

Every frame, the encryption, the rooms, the relay and every element id the app and its tests
used. The rooms' messages gain one, `nearby-off`, sent only to a visit through Tor.

## Tests

- `client/test/sealed-note.test.js`: round trips at every size and in Hindi and emoji, the
  smallest size each time, a new salt each time, 600,000 rounds by default, the longest link,
  and every refusal: a changed salt, note or tag, rounds changed, none or too many, a later
  version or version 0, a link a byte short or long, cut, missing its end or far too long, text
  that is not a note, six words, wrong words, and padding that lies; reading a note out of a
  whole link, a sentence or a fragment.
- `server/test/signaling.test.js`: a device marked as through Tor gets `nearby-off` and is
  never shown; a device on the same exit without the mark is grouped as before; a claim of the
  mark from outside Cloudflare is ignored.
- `cloudflare/test/worker.test.cjs`: a visitor's own `Ephera-Tor` through the site is dropped
  and it is grouped as before; the mark from Cloudflare's side makes `nearby-off`.
- `e2e/webrtc-app.e2e.cjs`: `call` (asked first with nothing sent, voice both ways, mute, the
  camera on, switched and off, a screen during the call, hang up with everything off, decline,
  unanswered and missed, no microphone either side, a second call on the same transceivers,
  both pressing at once, a hang-up racing the answer, a dropped connection ending it and a new
  call after, an older device), `no-webrtc` (joining, making, both, files each way and the same
  security code through the relay, what each side is offered, the browser check),
  `sealed-note` (sealed, too long, copied, opened from the link with the fragment gone, wrong,
  six and unknown words, nothing sent anywhere, closing clears it, pasted links not a note,
  damaged or cut short), `tor-nearby`, and `blank-pictures` (a page given blank pictures, as
  in Tor Browser: no editing and no photo from the camera, each said, and the photo still sent
  byte for byte); `screen` now also stops at the moment Watch is taken in, from either side,
  and shows the next screen both ways.
- `e2e/cross-browser.e2e.cjs`: in every pairing of Chromium, Firefox and WebKit a call both
  ways, each side hearing the other by the browser's own count of sound packets, and every
  microphone off after; through Ephera's relay neither a call nor a screen offered. A Firefox
  set up as Tor Browser 16 is at Safer (WebRTC, camera and microphone off, fingerprinting
  resisted, no JIT, WebAssembly or site fonts) connects to each engine through the relay,
  making the room by link and joining by code, with files both ways. A note sealed in each of
  the four opens in every other.
- The layout gate at every width: the sealed note's window sealed and opened, and a call
  ringing and then live with both cameras on, in English and Hindi, docked so that the end of
  the page is never under it.

## Known Limits Left Open

- A call can be recorded by either device's own means, and is not quantum-safe.
- A call and a screen need WebRTC: not in Tor Browser, and not through Ephera's relay.
- A sealed note's link cannot delete itself: anyone with it and the words can open it again,
  and it stays wherever it was sent.
- Tor Browser's Safest level turns off JavaScript, and with it Ephera.
