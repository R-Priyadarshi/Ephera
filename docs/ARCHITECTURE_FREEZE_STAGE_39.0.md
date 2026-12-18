# ARCHITECTURE FREEZE: STAGE 39.0

Stage 39.0 is declared frozen.

## What Stage 39 Changes

What a visitor reads and sees. Nothing about how a file travels, is encrypted or is stored
changes, no message between devices changes, and the site serves the same files as before.

### The landing page says what the app does today

The landing page had not changed since Stage 35. It said Ephera does not work without
internet, which Stage 36 ended; it called Ephera transfer "between two devices", where Stage
34 lets one device send to eight others; its guide said a room "holds exactly two devices";
and it named none of what Stages 36 to 38 added.

- **What it is.** "Private file transfer, browser to browser" over the same heading, and four
  points under it: nothing stored, on a server or in the browser; encrypted end to end, with
  quantum-safe keys; checked on both screens; picks up again after a dropped connection.
- **How it works.** "Three steps, no sign-up." beside the three steps, the second of which
  now names nearby devices and swapping QR codes without internet; then four things worth
  knowing, one of them the page that clears itself.
- **What happens when you press Send.** Under the privacy heading, a picture of the server
  and the two devices beside four steps, as the app does them: the server introduces the two
  browsers and steps aside (signalling only); keys are agreed on the two devices with X25519
  and ML-KEM-768 and both show the same security code (`client/pq-link.js`,
  `deriveSecurityCode`, whose eight-character form the picture copies); the file crosses in
  pieces sealed with AES-256-GCM (`client/crypto.js`, `client/sender.js`); the receiver
  checks every piece and answers with a receipt, and both show the same fingerprint. The steps
  play in turn, 4.2 s each, only while the panel can be seen and the tab is in front; choosing
  a step or pressing Pause stops them, and a device that asks for less motion starts still.
  The picture is hidden from screen readers; the list of steps says everything it shows.
- **Privacy.** "Nobody in between. Nothing left behind." in three groups of four promises,
  then the limits: the two the page had, plus the browser quantum-safe keys need and the
  screenshot nothing can stop.
- **How it compares.** Ephera beside LocalSend, PairDrop, Wormhole, WeTransfer, AirDrop and
  Quick Share, where it stood beside Bluetooth, AirDrop and Quick Share as one column, and
  upload links. Eight questions: nothing to install, any brand, any distance, no copy on a
  server, encrypted end to end, no account, without internet, and downloading later. Every
  answer was checked on 18 December 2026 against the service's own site, help pages or code;
  where a service does something only in some cases the answer is Partly, and the note under
  the table says which. Ephera is Partly without internet and No for downloading later. The
  cases where something else is better name the service: AirDrop, Quick Share or LocalSend
  without internet, WeTransfer or Wormhole for later, AirDrop between two Apple devices.
- **The full guide.** A chapter item each for connecting without internet, quantum-safe keys,
  the invite link's own check, fingerprints, seen once, files that are not what they say,
  other hidden details, Show only, hiding the address and a page cleared because nobody was
  using it; the security code's item names checking by camera; dropping files works anywhere
  on the page; two more fixes (twelve) and two more words in the glossary.

Every statement was checked against the app's own labels and code: the room's size
(`MAX_ROOM_SEATS`, nine with the host), the ten-minute wait (`IDLE_FORGET_MS`), the limits
for Show only (`VIEW_MAX_FILES`, `VIEW_MAX_BYTES`), and that quantum-safe keys encrypt even
without a passphrase (`linkKeying()`).

### A calmer look

- The labels over headings were IBM Plex Mono in spaced capitals; they are now plain words
  in the accent colour, and two sections no longer have one. The comparison's column names
  and the footer lost their capitals too.
- The grid texture over the page, the glows behind How it works and the final panel, and the
  boxed two-device diagram with its glowing dots are gone. Panels have corners of
  20 px or less where they were 24 to 30 px.
- The three steps are a numbered list beside their heading.
- Buttons have the dashboard's shape (14 px corners) and its accent: the main one is filled.
- Sections are a little closer together. The page is 6,230 px tall at 1280 px (5,125
  before) and 10,883 px at 390 px (8,469 before), for the longer privacy section, the cards
  and the four steps of a file's journey.

### Cards and motion

- The things worth knowing, the three groups of promises, the limits, the comparison and the
  last panel are cards: a fine edge that starts in the accent colour at the top and fades,
  and a soft shadow. Nothing on them is a link, so they do not lift under a pointer; the
  small ones only brighten their edge. Each thing worth knowing and each group of promises has a line icon,
  drawn in the page as SVG (`Icon.jsx`), not loaded as a font or a file. On a phone a thing
  worth knowing has its icon beside its title.
- Sections rise into place, 22 px over 0.7 s, as they are scrolled to (`useReveal`, with an
  IntersectionObserver), and cards in a row follow one another 80 ms apart. What is on
  screen when the page opens is shown at once. Nothing moves when the device asks for less
  motion, everything prints, and the page as served, which is what a search engine or a
  browser without JavaScript gets, shows everything. The stagger is set in the style sheet:
  the page's security policy refuses style attributes.

### The comparison on a phone

Below 1024 px each question is a block: the question with Ephera's answer beside it, then a
small card for each of the six others, three to a row (six from 700 px). The comparison
opens with three questions and a button, "Show all 8 questions", that shows the other five
and folds them again; it only folds once the page runs, so the HTML as served has all eight.
From 1024 px it is a table with equal columns.

### The dashboard's first screen

- From 861 px wide, Connect without internet sits under Start a room, beside the taller Join
  a room, where Start a room used to end in a gap. With no server it still comes first,
  across the row, and on a phone the order is unchanged.
- Hide my address is a row of its own, bordered like the cards around it.
- Only Create a room and the join code's Join are filled buttons; the invite's Join and Show
  my code are outlined, as their cards' other buttons are.
- Card labels ("On the first device") are in plain words, not capitals.

## What Stays

The intro, the example of two screens during a transfer, the landing page drawn into
`index.html` at build time and taken over by React, the guide folded until it is asked for,
and every element id the app and its tests use.

## Tests

The layout gate checks the new structure: the steps beside their heading, three groups of
promises, twelve fixes, the new headings in the HTML a search engine reads, the comparison's
seven columns and eight rows, and that on a phone it opens with three rows, shows eight once
asked, and is never folded in the HTML; and that choosing a step of "What happens when you
press Send" shows it and stops the playing.
