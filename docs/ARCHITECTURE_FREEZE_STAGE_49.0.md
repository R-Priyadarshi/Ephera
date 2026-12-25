# ARCHITECTURE FREEZE: STAGE 49.0

Stage 49.0 is declared frozen.

## What Stage 49 Changes

Talk live and Show my screen also go through Ephera's relay. A shared screen brings its sound
where the browser can take it. A call can have several devices in it. And the sound of a call
tells nothing on the way: its packets are all of one size, with no loudness beside them. The
rooms, the relay and the server stay as they were; what is new passes between the devices, inside
the connection they already have, and nothing new is stored anywhere.

Two new features are offered between devices: `live-relay-v1` (a call or a screen through the
relay) and `group-call-v1` (this device can be told that a call has others in it). With a device
that does not offer them a direct call or screen works as before, and what it cannot do is not
offered to it.

### Through the relay (`client/live-relay.js`, `client/relay.js`)

- **What.** The relay carries sealed messages and nothing else, so the page does the work that
  WebRTC does on a direct connection. It takes the sound 20 ms at a time (`client/live-ear.js`,
  on the browser's audio thread) and the picture a frame at a time, packs them with the browser's
  own encoders (Opus and VP8), and sends what has gathered ten times a second, on a beat kept by a
  worker (`client/live-clock.js`), since a browser slows the timers of a page that is behind
  another one. Each message is a record of the sealed channel (`LIVE` in `client/relay.js`),
  numbered and sealed as every other.
- **Lines.** `RelayMedia.line(name)` gives what the page uses of an `RTCRtpTransceiver`, as
  `RelayChannel` does of an `RTCDataChannel`: calls and screens are the same code in
  `client/app.js` whichever way they go. There are four: a call's sound and picture, a screen's
  picture and sound.
- **Without the encoders.** A browser that lacks them, or whose encoder fails, sends plain forms:
  sound at 24 kHz in eight bits a sample, pictures as JPEG. A device that cannot read the packed
  form says so and is sent the plain one.
- **What it costs.** The relay's allowance is counted in messages, so none is spent on nothing:
  silence longer than half a second is not sent, and a screen on which nothing moves sends two
  messages a second. A call takes about ten a second each way, and a side that sends nothing
  about two, which are its answers.
- **In time.** The relay delivers everything in order, so a slow network shows as delay. Each
  message takes all the sound there is; pictures follow in pieces no larger than the way takes in
  a tenth of a second. The receiving device works out how many bytes a second the way takes, from
  how much later larger messages come than the quickest, and says so in its answers. A model of
  what is still on its way (`_through`) keeps the voice from waiting behind pictures. Where every
  message leaves something behind for 700 ms, smaller pictures are sent; larger ones are tried
  after 6 s of calm, and later each time that fails.
- **How large.** A camera from 480 to 1280 px on its longer side, beginning at 640; a screen from
  1024 to 1920, beginning at 1600, since its text has to be read.
- **Files beside it.** While something live goes through, files keep at most 128 KiB waiting in
  the transport and 32 KiB in the channel, go in pieces of what an eighth of a second takes
  (`Pace.piece`), and at a pace that doubles when there is room and halves where things come late.
- **Refused.** A line that is not known, a length past the end of its message, or an entry over
  4 MiB ends the connection.

### A screen's sound (`client/app.js`)

- **Taken.** `takeScreen` asks the browser for the sound with the picture. Chrome and Edge offer
  it in their window for choosing a screen; the page's own sound, such as the voice of the other
  person, is left out, and a browser that cannot leave it out is not asked for the sound of the
  whole computer. A browser that refuses to be asked for sound is asked for the picture alone.
- **Sent.** The question to watch says that there is sound; the watching device then asks for both
  (`inStereo`), in two channels, at 128 kbit/s directly and 96 kbit/s through the relay. The
  picture and the sound belong to one stream, which keeps them in step.
- **Heard.** The view has a button to silence it, `#screen-sound`, shown only where there is sound.

### Calls of several (`client/group-call.js`, `client/app.js`)

- **Who.** The devices in a room are connected to the one that made it, never to each other, so
  that one alone can call several: all it has ticked. `call.legs` has one leg for each.
- **Voices.** `VoiceMix` gives each device the voices of all the others and never its own.
- **Pictures.** `PictureWall` draws the cameras of all the others side by side, each device's own
  left out, in as many columns as show them largest (`bestColumns`).
- **Told first.** The question to talk says how many others are in the call, and that they will
  hear the person who answers. Each device is told again whenever that number changes, before
  anything of its own reaches somebody new (`tellCounts`, `shareOut`). A call with others in it is
  never answered by itself, not even where two devices called each other.
- **In and out.** The list in the call shows each device and what it does. The device that made
  the room can call one more or take one out; the others go on. When the call is down to two it
  goes back to one between two, with nothing mixed.
- **Not passed on.** A screen that a joined device shows goes to the device that made the room,
  and to nobody else. The device that made the room can show its own to all.

### Sound that tells nothing on the way (`client/transport.js`, `client/even-sound.js`)

- **What it was.** Opus makes a packet larger or smaller with the words in it, and browsers write
  the loudness of each packet beside it, outside its seal (RFC 6464). Somebody who only sees sealed
  packets pass, such as the owner of a network, can learn something from both. For very sensitive
  conversations RFC 6562 says not to send packets whose size varies like that, and RFC 6464 that
  the loudness needs protection of its own.
- **What it is.** `evenSound` changes a connection's descriptions, both as they are sent and as
  they are taken: the line for the loudness is left out, and `cbr=1` asks for packets of one size.
  It covers a restart of the connection during a call, and a call with an earlier Ephera.
- **Firefox** pays no attention to `cbr` (141 and 161 tried). Its packets pass through a worker
  before they are sealed (`RTCRtpScriptTransform`), which fills them up as Opus provides for
  (RFC 6716, 3.2.5) to 160 bytes, or the next multiple a larger one needs; any browser plays them
  as they are. The worker is loaded once the connect screen is up, or when a call begins. Until it
  is there, and where it cannot be loaded, the sound goes as Firefox makes it, and never waits.
- **Through the relay** the encoder is asked for blocks of one size (`bitrateMode: 'constant'`).
- **What is left.** A direct call sends silence as it sends sound. Through the relay silence does
  not go, so the relay can tell when somebody speaks while no camera is on.

### The right line (`client/app.js`)

- **The fault.** WebKit gives the page a new object for a transceiver that nothing holds, so a mark
  kept in a `WeakSet` was lost, and a screen shown after a call could go out on the call's line and
  stay blank. `callTransceivers` now holds them, for as long as their connection lasts.

## Tests

- `client/test/live-relay.test.js` (new, in `npm test`): two ends of the engine joined by a line
  played in played time, which takes so many bytes a second and delivers each message a while
  later: a voice in time beside a camera on wide, narrow and changing lines, a file beside it,
  pictures given up half way, what silence and a still screen cost, a device that never answers,
  an answer that is lost, and messages that are refused; a screen shown after a call that ended at
  any of 60 moments; and how pictures are laid out side by side.
- `client/test/even-sound.test.js` (new, in `npm test`): descriptions in the order Chrome and in
  the order Firefox writes them ask for one size, leave the loudness out and change in nothing
  else; packets of every kind, filled up by every amount that is written differently, hold the
  sound they had, read by the rules of RFC 6716.
- `client/test/i18n.test.js`: every whole line of activity, state, outcome or step written in
  `client/app.js` reads in Hindi. Four that the suites had never seen did not.
- `client/test/relay.test.js`, `transport.backpressure.test.js`, `pause-pace.test.js` and
  `capabilities.negotiation.test.js`: live records through the channel, the smaller room for files,
  the pieces of a pace, and the two new features.
- `e2e/webrtc-app.e2e.cjs`: a screen with its sound, each ear with its own tone, silenced and heard
  again; `relay-live`, a call, a camera, a screen with sound and a file through the relay, a
  dropped connection, a browser with none of the encoders, and one from before this stage;
  `group-call`, a room of four, one of them from before this stage and so left out, with a tone and
  a colour for each, so that a test can tell who hears and sees whom: one declines, is brought in,
  is taken out, calls meanwhile, and one drops; and in the call that every packet of sound is of
  one size.
- `e2e/cross-browser.e2e.cjs`: every pairing of Chromium, Firefox and WebKit calls both ways and
  shows a screen both ways, directly and through the relay, before and after a call, told apart by
  their tones; every one sends its sound in packets of one size, counted from outside: directly by
  the browser's own statistics, and through the relay by the size of each sealed message as it
  leaves the page; a call of three with each engine in the middle, one device direct and one
  through the relay; and the Firefox set up as Tor Browser watches a screen, and is said to be
  unable to talk.
- `e2e/mobile-layout.e2e.cjs`: a call of three with its list of people at every phone width, in
  English and in Hindi.
- On a computer with an NVIDIA chip WebKit's Linux build leaves VP8 to the decoder GStreamer has
  for it (`nvvp8dec`, seen in 1.24.2), and the blank pictures of Stage 48 were that decoder's: it
  begins to draw at a whole frame only. In a second call over one connection it also stood still
  at the first frame now and then, 27 times in 342 calls here, while every count of frames went
  on and the frames, drawn by the browser that had sent them, moved. With the build's own decoder,
  which it uses anywhere else, second to sixth calls drew the camera after about 0.1 s, and no
  whole frame was asked for. `e2e/browsers.cjs` now starts WebKit with that one. The app still
  asks for a whole frame when a picture comes and is not drawn (Stage 48).
- WebKit's Linux build, which the tests use, sends no picture drawn on a canvas over a direct
  connection and turns a tone into noise; Safari has not been tried. There the tests check that
  sound of any kind arrives and that the picture was answered, and check the rest through the
  relay, where its camera, its screen and its voice arrive as they should.
