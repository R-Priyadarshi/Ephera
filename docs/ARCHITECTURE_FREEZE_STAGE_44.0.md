# ARCHITECTURE FREEZE: STAGE 44.0

Stage 44.0 is declared frozen.

## What Stage 44 Changes

Ephera has a Privacy page and Terms of use, each a page of its own. Nothing that passes between
devices or servers changes, and nothing new is stored anywhere.

### The pages (`client/privacy.html`, `client/terms.html`)

- **Where.** `/privacy` and `/terms`. Cloudflare Pages gives `privacy.html` and `terms.html`
  those addresses itself (and sends `/privacy.html` and `/privacy/` on to `/privacy`); the app server answers
  the same two addresses exactly (`PAGES` in `server/static.js`), and nothing else new.
- **What they say.** Only what the code does: what the rooms and the relay handle and for how
  long (rooms and connections while they last; the count of recent requests per address that
  stops abuse, two minutes at most, `sweepIpRateState`), that the other device learns the
  address on a direct connection, who else takes part (Cloudflare as host and STUN server, the
  operators of servers a person sets under Advanced, Render for the old address), the camera
  and microphone, and that there is nothing to hand over. The Terms follow `LICENSE`: free to
  use, nothing promised, all rights reserved; the laws of India govern them.
- **Who.** Both name R Priyadarshi as the person who runs Ephera.
- **How they look.** Plain HTML with the app's bar, colours and light mode (`app.css`, a short
  section of its own). No script of their own: `preloader-boot.js` picks the language before
  the page is drawn and stops there (`data-doc`), and `i18n.js` translates and runs the switch.
  They ask for five files of the site's own and nothing else.

### Links to them

- The dashboard's footer and the landing page's have both links, a full tap tall. They open a
  tab of their own (`target="_blank"`), so that a room and its transfers on the app's tab carry
  on. The landing page's footer no longer has "Engineered by R. Priyadarshi".
- The language switch (`#language-switch`) moved from `app.js` into `i18n.js`, so the app and
  the two pages share it. A link marked `data-keep-language` takes the page's language along as
  `?lang=` when it is followed, only where the device would not choose that language by itself.
- `sitemap.xml` lists the two pages beside the home page.

## What Stays

Every frame, the encryption, the rooms, the relay and every element id the app and its tests
use. The switch behaves as it did. The footer's two paragraphs are as they were; the links are
a third line under them, so the start page at 320 px is about 48 px taller (the layout gate's
limit moved from 2,800 px to 2,850 px).

## Tests

- `server/test/static.test.js`: `/privacy` and `/terms`, with a query or a fragment, and
  `/privacy.html`, are the two pages as HTML; `/privacy/`, `/Privacy`, `/terms/x`, `/legal`
  and `/index` are not served.
- The layout gate's `runPrivacyAndTerms`: each page at 320 and 1280 px, with the site's headers,
  title, heading and canonical address; links home and to the other page, each served; no element outside the page and every tap target 44 px or more,
  apart from links inside a sentence; no console error, nothing from another site, and only
  its five files. In Hindi from the device: no English left but names, the title too, and the
  switch to English and back. A link followed in Hindi on an English device carries
  `?lang=hi`, and in English carries nothing; a device set to light gets the light page. From
  the dashboard in Hindi, the footer's Privacy link opens a new tab at `/privacy?lang=hi`, in
  Hindi, with the app still there; the landing page has both links.
- The layout gate at every width it checks, in English and in Hindi, and again in DejaVu Sans,
  with the footer's links.
