# ARCHITECTURE FREEZE: STAGE 29.0

Stage 29.0 is declared frozen.

## What Stage 29 Changes

The front door: what a visitor meets before the dashboard, and what each kind of visit has to
download to get there. Nothing about how a file travels, is encrypted or is stored changes.

### A landing page that says what this is

The landing page was 13,451 px tall on a laptop and 26,075 px on a phone, about 31 screens.
It described the app in the words of its own engineering (a signal pipeline, a zero-memory
architecture, a matrix of principles), showed a dashboard that does not exist, and still
said things that stopped being true with Stages 26 and 28: that an interrupted file has to
be sent again, and that there is no relay. On a phone its two-device diagram drew its line
across both devices.

It is now 3,914 px on a laptop and 6,731 px on a phone, in four parts:

- **What it is.** "Send files straight from one device to another", one sentence under it,
  and an example of the two screens during a transfer.
- **How it works.** Three steps and four things worth knowing. The full guide (seven cards,
  eight chapters, eight fixes, a glossary) is still there, folded behind one button.
- **Privacy.** Four statements of what happens to a file, and a list of what the app does
  not do.
- **Start.**

The example in the first part is drawn with the dashboard's own words: "Connected
directly", "Transferring…", "Sending 3 of 4 files · 40% · 20.8 MB of 52.1 MB", "Delivered",
"Saved". It is labelled as an example, is one picture to a screen reader, moves only while it
is on screen, and is a single still moment where motion is switched off.

### The intro opens by itself

The intro played for 2.35 s and then waited for a click on the logo. Its status line said
"Preparing direct path", "Opening ephemeral boundary" and "Verifying peer lane", none of
which was happening.

- It is the loading screen, and says "Loading". It stays until the landing page is in the
  document, the page has loaded and its fonts are there.
- When that is so and it has played for 1.7 s, it opens. Nobody has to click.
- "Skip intro", or a click on the logo, opens it as soon as the page is there, without
  waiting for it to finish playing. A click cannot open it onto a page that is not there.
- If the landing page has not arrived after 12 s, the intro gives way to the app itself,
  which does not need the landing page. It never opens onto an empty page and never stays
  for good.
- Where motion is switched off it does not play: it goes as soon as the page is there.

### A visit downloads what it needs

Every visit downloaded everything: the landing page, the dashboard and both QR libraries,
278 KB compressed, whether or not any of it was shown.

| Visit | Before | Now |
|---|---|---|
| First visit, which shows the landing page | 278 KB, 1,027 KB of script to run | 247 KB, 604 KB of script |
| Join link, which goes straight to the dashboard | 278 KB, 1,027 KB of script to run | 145 KB, 429 KB of script |

Compressed sizes, as a compressing server sends them; script sizes uncompressed, which is
what a phone has to read and run.

- **The landing page is fetched by the visits that show it.** A join link, a dashboard link
  and an automated browser go straight to the dashboard and do not fetch it.
  `preloader-boot.js` decides this before the page is drawn, and for a landing visit asks the
  browser for the landing page's script at once, so that it arrives alongside everything
  else. `app.js` runs it (`ensureLandingLoaded`). "About Ephera" on the dashboard fetches it
  when it is pressed; the dashboard stays in place until it is there.
- **A fetch that fails is tried again.** A first visit tries a second time by itself after
  1.5 s, and the intro waits for it. "About Ephera" says "Could not open the About page" and
  fetches again when it is pressed again. Some browsers keep a module that could not be
  fetched as failed for as long as the page lives, and newer ones fetch it again, so each
  further attempt has an address of its own (`?attempt=1`), which works with both.
- **The landing page no longer carries an animation library.** Its few fades are CSS. Its
  script went from 300 KB to 175 KB.
- **Neither QR library is part of the page.** What draws the invite code is fetched when a
  room is created, so "Show QR code" does not have to wait for it. What reads a code where
  the browser has no detector of its own is fetched when someone starts to scan. A fetch that
  fails is said ("Could not load the QR code generator", "Could not load the QR code reader"),
  leaves nothing half done, and is made again when it is asked for again. The camera asks
  about three times a second, so it repeats a failed fetch only every four seconds. The invite code of a room
  that was left while its generator was still on its way is not drawn.

### Fonts the site serves itself

The page named fonts it hoped the device had: eight to ten names per list. Each name a
device does not have costs a lookup for every run of text; WebKit on Linux spent about two
seconds on them before it drew anything.

- Headings use Sora and small labels and codes use IBM Plex Mono, both served from this
  site (`client/fonts/`, 62 KB together). Everything else uses the font of the device. The
  lists are two or three names long.
- A browser fetches a font file only when text on the page needs it. A join link fetches one
  of the three, 14 KB.
- Every weight a stylesheet asks of these two families has a file. Without one a browser
  fakes the weight by smearing another, which is what the intro's small labels got until the
  semi-bold file was added.
- The page loads nothing from another site: not a font, a script, a style or a picture.
  Finding a route between two devices still asks the STUN server, and the relay when one is
  needed; that is the connection, not the page.

### What the page says about itself

- The title was "Ephera". It is "Ephera · Send files straight from one device to another",
  with a description, the one address search engines should keep, and the card chat apps
  show for a shared link (`social.jpg`, 1200 × 630).
- The icon exists as `favicon.ico` (16, 32 and 48 px) for browsers that do not draw the SVG
  one, and as `apple-touch-icon.png` for a phone's home screen.
- With JavaScript switched off nothing here can work. The page showed a dashboard that could
  not; it now says that Ephera needs JavaScript, and nothing else.

### Smaller things

- The guide's first step named the address with `https://` in front, which did not fit on a
  320 px screen inside the folded guide. It names it without. A word too long for its box now
  breaks; it never runs out of its card.
- The guide said "Custom ICE servers" for the field the dashboard labels "ICE servers (JSON)",
  and "delivered" for the row that says "Delivered".

## Canonical Components

- `client/preloader-boot.js`: what a visit needs first. Must agree with `defaultDashboardView`
  in `client/app.js`.
- `client/preloader.js`: `openWhenDue`, `requestSkip`, `playDuration`, `maximumWait`.
- `client/app.js`: `ensureLandingLoaded`, `landingMounted`, `requestLandingView`,
  `landingViewBlocked`; `loadVendorScript`, `ensureQrGenerator`, `ensureJsQr`,
  `warmUpQrReader`; `renderInviteQr` with `inviteQrRequest`, `paintInviteQr`;
  `decodeQrWithJsQr` and `decodeQrFromSource` with `unavailable`.
- `client/index.html`: the head, the `<noscript>` block, and no script tag for the landing
  page or a QR library.
- `client/fonts.css`, `client/fonts/`; `client/favicon.ico`, `client/apple-touch-icon.png`,
  `client/social.jpg`.
- `client/premium-dashboard/src/`: `App`, `LandingNav`, `HeroScene`, `DeviceScene`,
  `HowToUseSection`, `PrivacySection`, `FinalCta`, `index.css`. Built into
  `client/landing-react/`.
- `e2e/webrtc-app.e2e.cjs`: `qr-on-demand`.
- `e2e/mobile-layout.e2e.cjs`: the landing page folded and open at ten widths; the intro held
  back until the landing page is let through, and then opening by itself, at the logo and at
  "Skip intro"; an intro that plays out; a skipped one; a landing page that arrives at the
  second attempt; one that never arrives; a dashboard link and "About Ephera"; "About Ephera"
  when the landing page cannot be fetched; fonts and their weights; requests that leave the
  site; the page without JavaScript; the page head and every file it names.
- `e2e/cross-browser.e2e.cjs`: the front door in Chromium, Firefox and WebKit.

## Compatibility

Nothing is negotiated and nothing new is sent between two devices. A page from before this
stage and one from after it transfer files as before.

Nothing is kept in the browser. What is fetched on demand lives in the page and is fetched
again by the next page, as everything is: the server still answers `Cache-Control: no-store`.
The Content Security Policy is unchanged; everything that is fetched comes from the site.

## Stage 29 Invariants (Non-Negotiable)

- The page loads nothing from another site.
- The intro never opens onto a landing page that is not there, never needs a click, and never
  stays for good. When the landing page cannot be fetched it gives way to the app.
- A visit that starts on the dashboard does not fetch the landing page. No page load fetches
  a QR library.
- Something that could not be fetched is said, leaves nothing half done, and is fetched again
  when it is asked for again.
- Every weight a stylesheet asks of a font the site serves has a file.
- The landing page says nothing the app does not do. Its example is labelled as one and uses
  the dashboard's words.
- With motion switched off the intro does not play and the example does not move.
- Fetching on demand does not touch browser storage.

## Known Limits Left Open

- The landing page's stylesheet, 31 KB and 7 KB compressed, is still part of every visit.
- The landing page is still a React bundle, 175 KB and 54 KB compressed.
- Every visit fetches everything it needs again. The server answers `no-store` on purpose,
  and no worker keeps a copy.
- The address in the page head, in the card for a shared link and in the guide is
  `ephera.onrender.com`. A copy served from another address would name the wrong one.
- What a chat app shows for the link was checked against the tags and the picture, not in the
  apps themselves.
- An automated browser is sent to the dashboard, so what a search engine's own browser is
  shown depends on how it presents itself.
- Checked in three browser engines on one computer. Not on a phone.

## Change Gate

Any change touching Stage 29 behavior must:

- Pass `npm run scan`
- Pass `npm test`
- Pass `npm run e2e` (includes `qr-on-demand`)
- Pass `npm run e2e:mobile` and `npm run e2e:cross-browser`
- Rebuild `client/landing-react/` when the landing page's source changes, and commit both
