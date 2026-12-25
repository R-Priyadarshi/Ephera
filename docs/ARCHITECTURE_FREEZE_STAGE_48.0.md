# ARCHITECTURE FREEZE: STAGE 48.0

Stage 48.0 is declared frozen.

## What Stage 48 Changes

The Live card shows before a device is connected, greyed out; messages move into it; and where
a browser cannot show its screen live, as on a phone, it sends a recording of the screen to be
seen once. The app gains motion, the landing page a section on Live, and the landing page's bar
keeps its words whole on a phone. A picture that arrives and is not drawn is asked for again,
whole. A recording travels as any video to see once does (Stage 45), so that request is all that
is new between devices; nothing changes between devices and servers, and nothing new is stored
anywhere.

### Live, waiting (`client/index.html`, `client/app.js`)

- **What.** `#live-soon`: the Live card with Send a message, Talk live, and Show my screen or
  Send a screen recording, all greyed out (`disabled`), under "Opens once a device is
  connected." Each shows only where this browser will offer it (`canTalk`, `canShowScreen`).
- **When.** Whenever the transfer screen is not up: on the first screen, after its cards, and
  under the invite while the other device comes. Once a device is connected the transfer
  screen, with the Live card itself, takes its place.

### Live, open (`client/index.html`, `client/app.css`, `client/app.js`)

- **What.** `#live-card`: Talk live, Show my screen or Send a screen recording, the line under
  them, and the message box that was under Send, with its ids and rules unchanged. The card is
  always there on the transfer screen now, as the messages are.
- **Where.** On a computer it runs across the page under Receive and Send (`grid-column: 1 /
  -1`); up to 860px, after Send. The Stage 47 placement beside Send is gone with it.
- **The line under the buttons.** `#live-why` gives the title of the first greyed-out button,
  as in Stage 47, and otherwise, where Send a screen recording shows, how to make a recording.

### A screen as a recording (`client/app.js`)

- **Where.** `#send-recording` shows where `canShowScreen` is false (a phone's or a tablet's
  browser, or one without WebRTC), once a device is connected, and opens `#recording-input`
  (`accept="video/*"`).
- **When it can be pressed.** As soon as a video to see once can go (`getPageSendGate` with
  `RECORDING_GATE`: the other device takes messages, things to see once and videos), whatever
  the other device chose for files, as for any video to see once.
- **What goes.** One video, of a kind and size Show only takes (up to 100 MB, `VIEW_LIMITS`),
  checked by its own bytes (`showKind`), then cleaned as the boxes under Send ask
  (`startDetailsCheck`, the check `checkDetails` now uses too, and `entriesToSend` with that
  check), and sent by `sendSeenOnce` to the devices still connected and ready after the look.
  What is chosen under Send is not touched. Anything else is refused with a line that says
  why: not a video, too large, or not one that can be shown once.

### A picture that is not drawn (`client/app.js`)

- **The fault.** WebKit's Linux build begins to draw a video at a whole frame (a key frame) only.
  It misses that frame when the video is not ready in time, and never gets one when a picture
  went over the connection before: the line is used again, and the encoder goes on from its last
  frame. So a second screen on one connection, the camera in a second call, and now and then a
  first screen stayed blank while their frames came and were decoded. Chromium and Firefox draw
  at any frame. Safari has not been tried. (Stage 49 found that this is not WebKit but a decoder
  on the test computer's graphics chip: see `docs/ARCHITECTURE_FREEZE_STAGE_49.0.md`, Tests.)
- **The request.** `askUntilDrawn` looks at the video half a second after a screen is asked for,
  or after the other device says its camera is on. While frames are decoded (`framesDecoded` of
  its receiver) and none is drawn (`readyState`), it sends `redraw`, waiting twice as long before
  each next one, until the picture is drawn, or stops being wanted.
- **The answer.** `redrawFor` starts the encoder of the screen or the camera that device is being
  sent anew (`restartEncoder`: its encodings off and on again), which begins with a whole frame.
  One restart at a time, and none within a quarter of a second of the last, however often it is
  asked. The lines are kept, so the connection's description grows no longer. A Stage 45 to 47
  page ignores `redraw`, and its picture stays as it was.
- **The right line.** `screenTransceiver` passes over a line the two devices never agreed on
  (`mid` still `null`), which a device's own request leaves behind when it is taken back and then
  given up. A screen shown next went out on that line, and never arrived.

### Motion (`client/app.css`, `client/app.js`)

- **Entrances.** `rise-in` (from transparent and 8px lower, 0.26s) on the first screen's cards,
  the invite, the security card, the waiting Live card, the transfer screen's cards, each row as
  it is added and the call panel, 45ms apart in order (`--i`); `fade-in` on what is seen once,
  the screen being watched and the windows (`.sheet`). They play when an element starts being
  drawn, so a screen plays them as it opens, with no script.
- **Connected.** `ring-out` plays once on the bar's dot when its state turns open or secure.
- **Moving.** `sheen` crosses an overall line while its tone is live: moving, neither paused
  nor waiting for the connection.
- **Arrived.** `tick-draw` draws a tick beside a row's status while it reads Delivered or
  Received (`data-done`, which `setStatus` sets).
- **Feel.** A `.choice` lifts 1px under a pointer, on devices that have one; a `.btn` presses in.
- **Seen once.** Closed with its button, `dissolveSeenOnce` fades and blurs the view for 260ms,
  then `closeSeenOnce` wipes it as before. Any other way it closes (Esc, another tab, a new
  item, the end of the session) is at once and cancels a dissolve under way.
- **Less motion.** The rule that turns every animation and transition off for
  `prefers-reduced-motion` covers all of it, and `motionAllowed()` skips the dissolve. Quick
  exit is unchanged and instant.

### Light mode (`client/app.css`, `client/app.js`, `client/privacy.html`, `client/terms.html`)

- **Colours.** The page `#faf9f6`, cards `#ffffff`, insets `#f3f0ea`; lines of a warm brown
  (`rgba(110, 85, 52, ...)`: 0.14, 0.24 and 0.38); text `#1f1b16`, `#4a4239` and `#6b6258`; a
  warm shadow; the accent and the colours of a state as before, but for a darker amber
  (`#a15000`). Asked for more contrast, the lines and the quieter text grow stronger.
- **Hairlines.** `--hairline` draws the quiet lines (`var(--line)`: cards, dividers, rows),
  0.5px on a light page with two or more device pixels to a CSS pixel and 1px everywhere else,
  or with more contrast asked for. Buttons, fields and choices keep 1px.
- **The browser's bar.** `syncThemeColor` sets `theme-color` to the page under it: `#050b14`
  for the landing page, which stays dark, and for the app in the dark, `#faf9f6` for the app in
  the light; it follows the device when that changes. The Privacy and Terms pages name the
  same light colour.
- **Checked.** `client/test/colors.test.js` reads both themes from app.css and holds every text
  colour to 4.5:1 on the page, a card, an inset, a card under the pointer and each tinted panel,
  and a filled button's ink to 4.5:1 on its colours; at the time of writing the lowest are
  5.29:1 in the dark and 4.61:1 in the light.

### The landing page (`client/premium-dashboard/src/`)

- **Live.** `components/LiveSection.jsx`, after the opening: Messages, Talk live and Show my
  screen, with icons of their own in `Icon.jsx` (`message`, `call`, `screen`), and four facts:
  the sound and the picture never pass through Ephera's servers (a direct connection, with
  only Cloudflare's STUN server to find it), they travel inside the connection whose
  certificates the security code is worked out from, the browser asks before the microphone,
  the camera or the screen is used, and nothing is recorded. Its cards share the guide's
  styles (`:is(.how-know-grid, .live-grid)`).
- **Words.** The opening, the privacy section, the closing lines, `README.md`, and the
  description in the page's head, its JSON-LD and `manifest.webmanifest` name messages, calls
  and screens; the title stays as it was.
- **The bar.** `components/LandingNav.jsx`: its buttons never wrap (`white-space: nowrap`, less
  padding to their sides under 640px), and the brand is one row 44px high that wraps its name
  out of sight where the buttons need the room: under 360px in English, under 390px in Hindi.

### The guide (`client/premium-dashboard/src/components/HowToUseSection.jsx`)

- Messages are typed under Live, and on a phone Send a screen recording stands in for Show my
  screen, in English and Hindi; the landing page and its prerendered HTML are rebuilt from it.

## Tests

- `e2e/webrtc-app.e2e.cjs`, a new scenario (`screen-recording`), with a page that has no
  `getDisplayMedia`, as a phone's browser has none: before a room, the waiting card shows Send
  a message, Talk live and Send a screen recording, all greyed out; connected, the waiting card
  is gone, the open card holds the messages and Send a screen recording, and the line under it
  says how; a text file is refused; a recording arrives on the other device as a video to see
  once, with nothing to download, while the file chosen under Send stays chosen. The other
  device, which can show its screen, has Show my screen and no recording button.
- The same file: at 1280px the card runs under Receive and Send (the same edges, 20px under the
  taller); through Ephera's relay a browser with WebRTC is told why its buttons are off, and
  one without is offered a recording.
- The same file, the motion: on a connected page the transfer screen's four cards rise in 0,
  45, 90 and 135ms apart, the dot rings and an arrived file has its tick, and on a page set to
  less motion none of them plays; a recording seen once is still shown, dissolving, just after
  Close, then gone, its source with it, counted once. A text read once closes at once with less
  motion asked for. The checks that measure the Live card exactly wait for the cards to come
  to rest.
- The same file, the screen: with a line left behind by a request that was taken back, the first
  screen still shows; with a page made to say that nothing is drawn, that page asks for a whole
  frame, and again after a longer wait, the other sends one each time, and once the picture is
  drawn nobody asks; asked 300 times at once, the other's encoder starts anew five times at
  most and the picture goes on. Each fails with its part of the fix taken out.
- `e2e/cross-browser.e2e.cjs`: the same through the relay in every engine, and the Firefox set
  up as Tor Browser offered a recording. Each pairing shows a screen twice each way, and in both
  its calls each side with a camera turns it on; every picture has to move on the other side, in
  colour, since a browser can give the size of a picture that stays black. Its stand-in
  microphone, camera and screen are set on the prototype of `navigator.mediaDevices`: WebKit forgets a property set on the object itself
  once it cleans up memory, and a call then asked for the real microphone, which a test
  browser refuses. The Firefox set up as Tor Browser is read in up to three pages, since
  Firefox lets about one read in a hundred show what was drawn, and is closed if a check of it
  fails.
- `e2e/browsers.cjs` (`press`), `e2e/cross-browser.e2e.cjs` and `e2e/offline.e2e.cjs`: every
  button is brought into view at once and pressed once the page has come to rest, as a person
  scrolls to a button and presses it. Pressed while a card or row still moved, Playwright
  scrolled to it again, smoothly as this page scrolls, and WebKit and Firefox could lose the
  press; once WebKit lost a press of Send with nothing moving.
- `e2e/mobile-layout.e2e.cjs`: the waiting card comes after the sealed file's card, its
  buttons greyed out, at every width, is gone once a device is connected, and is checked for
  clipping. At 320px the first screen is 3,717px tall in the system font and 3,791px in
  DejaVu Sans, and the gate's limit moved from 3,450px to 3,850px; Create a room is where it
  was. The landing page's bar is one row, with no button breaking a word, at every width and
  in Hindi, and the Privacy page, on a device set to light, has the light page's colour.
- `client/test/colors.test.js` (new, in `npm test`): the contrast of both themes, as above.
