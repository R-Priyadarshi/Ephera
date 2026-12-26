# ARCHITECTURE FREEZE: STAGE 50.0

Stage 50.0 is declared frozen.

## What Stage 50 Changes

The landing page, the intro, details of the dashboard, the Hindi for them, and what a page says that
did not load completely. The rooms, the relay and what passes between devices are those of
Stage 49.

## The Landing Page

- **The headline**, "Nobody in between.", is what the app says once the security code has been
  compared ("Same code on both devices: nobody is in between."). `HeroScene` puts it literally
  between the two devices of the example: from 1120 px they stand at the sides, as tall as the
  words, with the promise above the line that joins them and what it means below it, so that the
  line runs through the middle of everything. On narrower screens the words come first and the
  devices stand side by side under them. The two are of one size at every width.
- **Two ways in.** Both buttons send `ephera:open-dashboard`; for "Join with a code" its detail has
  `join`, and `app.js` then puts the cursor in the box for the code and brings that into view.
- **The example** (`DeviceScene`, with `SceneLive` for the messages, the call and the screen) has
  four scenes: 13.5 s of a transfer, 9 s of messages, 10 s of a call, 8 s of a screen. They take
  turns until a visitor picks one, which plays once and stays. It reads nothing from a session. To
  a screen reader it is one picture with a name for each scene; the four buttons are outside it.
- **The line between the two** (`.scene-way`) carries light and nothing else: along with files and a
  shown screen from the first device to the second, once with each message, and from whoever
  speaks. It rests when nothing is sent. When the page opens, the line reaches from the first
  device to the second, and only then is there anything on their screens.
- **The shown screen is one picture**: its text has the same width on both devices and grows and
  shrinks with them, so its lines end at the same words.
- **The drawings** are in the page as SVG, and nothing is loaded for them: `Drawings` holds the two
  people, the page of the contract, the map and the two photos, `Devices` the four kinds of device.
  The people have no outlines: each part has a side in the light and a side in the shade. A drawing
  that is on the page more than once has its colours and photos in one place (`Shades`).
- **Whether a picture moves** is decided in one place, `usePlay.js`, and written on the picture as
  `data-play`: `on` while it can be seen, `held` while it cannot, so that it goes on from where it
  was, and nothing where it stands still, as drawn at build time and on a device that asks for less
  motion.
- **A picture is styled as it ends up.** The animations are all under `[data-play]` and only say
  how it gets there. So the finished picture is what a visitor sees without motion, without
  JavaScript, and in a browser that does not know one of the animations.
- **The screens keep their size.** The scenes lie on one another in one grid cell, rows still to
  come keep their room, and type inside a drawn screen follows the width of that screen, so no line
  of it wraps.
- **"What happens when you press Send"** (`HowAFileTravels`) says and draws the four steps the app
  takes. It pauses out of view and at its button, and each time round shows another pair of
  devices.
- **The comparison** has eleven questions. A question is in the table only where the services' own
  pages answer it for all six. Several devices at once, going on after a dropped connection and
  quantum-safe keys are not, since those pages leave some of the answers open; they are in the
  list under the table, "Everything Ephera does", which makes no claim about the others.
- **The full guide** (`HowToUseSection`) is one ordered list of seven steps, eleven chapters, twelve
  answers and a small dictionary. The steps share their look with the three of the short version,
  and the chapters and answers theirs with the lines of facts elsewhere on the page. Messages, calls
  and screens are one chapter, sealed files and notes another.
- **Line breaks** are the browser's: `text-wrap: balance` for headings, `pretty` for text. A browser
  that knows neither breaks lines as before. Hindi headings have lines 1.32 times their size apart,
  since Devanagari has marks above and below its letters. The headline in Hindi is held to two lines
  between the devices and on a phone: its width differs with the device's font, and with the
  version of the browser.
- **One font setting.** The page's text follows `--font-sans` in `app.css`, as the dashboard's does.
  In Hindi, Firefox on Linux takes the system's font to be one without Latin letters, and drew the
  names in a text in any other; there, and only there, Noto Sans is named first.

## Pictures Made From the App

`npm run build:app-images` also draws `social.jpg`, the picture shown with a shared link: the top of
the landing page itself, with its example of a call and the name in place of the buttons, so there
is no second design to keep in step with the first. The install window's screenshots are taken in
the dark, the colours the manifest names.

## The Intro

`preloader.css` and the markup in `index.html` draw the app's mark (`favicon.svg`) being put
together. When the page opens, the mark goes to its place in the bar. What the intro does has not
changed: it is the loading screen, opens by itself once the page works and it has played, sooner at
"Skip intro" or a click on the mark, and shows the app after 12 s if the page never comes. The name
under the mark is drawn in outlines, so no other font shows first.

## When a Part of the App Does Not Arrive

`app.js` runs only if every module it imports has arrived. `preloader-boot.js`, which needs none of
them, looks once every request has ended: if the app has shown neither of its views, it puts a
message with one button, "Load again", in front of everything, and the rest of the page is out of
reach. Its words are in the script, in English and in Hindi, since the translator is one of the
parts that may be missing. It does not load the page again by itself: without a network that would
replace a page that says what is wrong with the browser's own error.

A change of network is enough: Chromium then ends every request that still waits. What is fetched
after the start is asked for again. A language's catalogue (`i18n.js`) is asked for twice, and again
each time the language is chosen, under an address of its own each time (`?attempt=`), as the landing
page's script is, since Chromium does not ask twice for a module that failed. The clock of live media
through the relay (`live-relay.js`) is started again every half second until it runs.

## The Bars

No bar depends on a blur. `backdrop-filter` is drawn by half in Chromium and not at all in Firefox
and WebKit where there is no graphics chip, and text behind a see-through bar is then sharp. Both
bars are solid, flat and as wide as the screen, with a hairline under them.

## The Dashboard

- The first heading, "Connect another device", says what that screen is for.
- **One grid.** The distances are four variables in `app.css`: `--gap` between cards, `--pad` inside
  them, and `--measure` for the longest line of text, smaller on a phone. From 861 px the cards stand
  in two columns. Two beside each other end level because the last row of the grid takes what height
  is left, not because either has a height of its own; Sealed files and Live share their rows
  (`subgrid`), so their buttons stand on one line. Where the server cannot be reached, connecting
  without it comes first and takes the whole width; where a browser has no WebRTC, its card is not
  there and the rest close up.
- **Buttons beside each other** share the row evenly and are never narrower than their words
  (`flex: 1 1 0; min-width: fit-content`). Four of them stand two by two where a row does not hold
  them.
- **The way to what has arrived** (`setAwaited` in `app.js`). A row that waits for an answer, or
  holds a message, something to see once or a file held back, is watched with an
  `IntersectionObserver`. While one is out of view, a button fixed to the foot of the screen, above
  a call's window, has its words and goes to it: first what needs an answer, then the oldest. An
  answer ends it, which is when the row has no buttons left; the rest are done with once they have
  been in view. The focus goes to the row, not to its first button, so that a key still held down
  accepts nothing. A nearby device's request is watched the same way.
- **What it says.** A message a person sees while using the dashboard is in everyday words. The
  reason in the terms of the protocol goes to the activity log and to Advanced settings, which are
  for whoever looks for it. `VERSIONS_DIFFER` in `app.js` is the one sentence for two devices that
  cannot understand each other.
- Boxes to tick are drawn in `app.css`, the same in every browser. Where a person has set colours of
  their own (`forced-colors`) the browser draws them.
- A message goes in one piece, so its row has no progress bar on either side. A row without a size,
  such as a call's, shows none.
- Hints and names of text boxes are translated like any other (`i18n.js`). What a text box holds is
  a person's own and is not.

## Tests

- The layout gate chooses each scene of the example at every width and checks that both screens show
  it alone, that neither changes size, and that each has a name of its own. It also checks that the
  two devices stand level and are of one size, that the line reaches from the one to the other at
  their middle, and that both show the same code.
- Run again with `--font-sans` set to DejaVu Sans, the wide font of a bare Linux machine, the layout
  gate reaches the landing page too, now that the page follows that setting. In its bar it counts
  the lines of the words alone: the box of an element inside a button starts higher than they do.
- The front door in each engine presses "Join with a code" and finds the cursor in the box for it,
  in view.
- It reads the landing page's layout with everything open, every chapter of the guide included, in
  English and in Hindi, and in Hindi also checks that no text has lines closer than 1.3 times its
  size.
- The intro's check names its new parts; what it asks of the intro is as before.
- A part of the app is kept from arriving, on a first visit and on a join link in Hindi, and in each
  of the three engines: the message is there, and the app is once it is loaded again.
- The front door in each engine names the two fonts a first visit fetches. It also loses the Hindi
  file once, which the page makes up for by itself, and twice, after which choosing Hindi brings it.
- The full E2E loses the clock of a call through the relay on its way to one device; both hear each
  other all the same. Its check that no QR library is part of the page load looks as the load ends,
  not after another page has loaded too, by when the page fetches them on purpose.
- The full E2E checks that a message's row has no bar on either side and a call's no size.
- `way-there` in the full E2E: a message, then an offer, which comes first; the key held down on the
  button accepts nothing; back at the top the offer is named again, and no longer once declined. The
  scenarios for nearby devices, a shown screen and disguised names look at the button as well. At
  each phone width the layout gate checks where the button stands and that it reaches Accept.
- The layout gate opens the dashboard at 861, 1024 and 1440 px too, on two devices: before a room,
  without internet, with an invite and its QR code, connected, with photos chosen and with photos
  offered. In each, and on the phones, `assertCardsLevel` asks that every card is as wide as the
  page's column or half of it, that two beside each other start and end level, and that no button
  has its words on two lines from 430 px on. It also asks that a sealed file's window is no wider
  than 560 px, and that no group of promises on the landing page ends in half a row.
- The Hindi checks read the hints in the fields too. They fail on the translator as it was.
