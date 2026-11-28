# ARCHITECTURE FREEZE: STAGE 30.0

Stage 30.0 is declared frozen.

## What Stage 30 Changes

What search engines can read, what they are shown, and what they are told. Nothing about how a
file travels, is encrypted or is stored changes. Nothing a person sees changes either, except
the words of one box on the landing page.

### The landing page is in the HTML

The landing page was drawn by its script after the page had loaded. Anything that reads a page
without running it (the first pass of most search engines, the crawlers behind AI answers, link
previews) found the dashboard's buttons and the message that Ephera needs JavaScript, and
nothing of what Ephera is.

- `npm run build:embed` now also draws the landing page into `client/index.html`, with React's
  own server renderer (`premium-dashboard/scripts/prerender.mjs`, `src/prerender.jsx`). All of
  it is there: what Ephera is, the three steps, what happens to your files and the limits, and
  the full guide, which stays folded (a `<details>` element; search engines read folded text).
- In the browser the landing page's script takes that HTML over (`hydrateRoot`) instead of
  drawing it again, and then marks the root `data-ready`. The intro and "About Ephera" wait for
  that mark, not for the HTML, which is there from the start: the buttons work only from then on.
- The browser's first drawing has to match the HTML exactly, or React throws the HTML away and
  draws everything again. So nothing in it depends on the device, the clock or the window:
  - The example shows its still moment in both ("3 of 4 files · 45%"). Whether the device asks
    for less motion is read before the first paint, so the example a person sees is already
    the right one, moving or not.
  - The copyright line names the year Ephera was first published, 2026, not the clock's year.
  - The example's two progress bars are sized from the script. Written into the HTML as style
    attributes, they were refused by the page's Content Security Policy (`style-src 'self'`).
- A visit that opens on the dashboard keeps that HTML out of sight from the first paint:
  `preloader-boot.js` marks the root `ephera-opens-dashboard`, and `renderShellView` takes over
  once `app.js` runs. It still does not fetch the landing page's script.
- The build is reproducible: built twice, `index.html` and the bundle are the same byte for
  byte. `npm run check:prerender` says whether `index.html` is up to date with the source.

### Search engines are shown what a person is shown

`preloader-boot.js` and `app.js` sent every automated browser to the dashboard. That was for the
tests, but search engines that run pages do so in automated browsers, so they could be shown
the dashboard instead of the landing page. Now how a browser is driven makes no difference.
Test pages ask for the dashboard themselves, with `?e2e=1`, which already marked them, or
`?dashboard=1`; the tests of the landing page now run as automated browsers, as a search
engine's would.

### What search engines are told

- `robots.txt`: everything may be read, and where the sitemap is.
- `sitemap.xml`: the one address, `https://ephera.onrender.com/`, and the day it last changed.
- In the head, `max-image-preview:large` (a search result may show the shared picture large),
  and the site's name as structured data (schema.org `WebSite`), which is where a search
  engine looks for the name to show above a result instead of the host's.
- A join link says `noindex` and drops the canonical address: it opens one room for a short
  while, and is neither a page to keep nor another address for the home page. Its secret key
  is after the `#`, which no server and no search engine is sent.
- `indexnow-key.txt`: the key that lets the site tell Bing and the other engines that use
  IndexNow that a page has changed. It is public by design.
- The server serves these three files by name, at the top only (`SEARCH_FILES` in
  `server/static.js`). Other text and XML files under `client/` stay unreachable.
- In the head, `google-site-verification`: the tag Google Search Console gave the site's owner
  (added the same evening), which shows Google that they control the site. It has to stay, or
  the site stops being verified. Like the IndexNow key, it is public by design.

### What it costs, and what it saves

The `<noscript>` message moved to the end of the body: it still covers the page, and
something that reads the HTML no longer meets it first. The scripts stay where they were.
Named in the head, they were fetched sooner but competed with the stylesheets and fonts, and
a first visit got slower, so that was not kept.

On a simulated slow phone (Chrome with its CPU slowed four times, 1.6 Mbit/s with 150 ms
round trips, text compressed as the host sends it; median of nine loads, before and after):

| | Before | After |
|---|---|---|
| First visit, downloaded | 247 KB | 257 KB |
| First visit, the intro appears | 0.81 s | 0.91 s |
| First visit, the page has loaded | 2.59 s | 2.35 s |
| First visit, largest paint | 2.90 s | 2.68 s |
| First visit, the intro is gone | 3.39 s | 3.17 s |
| Join link, downloaded | 146 KB | 155 KB |
| Join link, largest paint | 1.64 s | 0.66 s |

A first visit carries 10 KB more and its intro appears a tenth of a second later, but the
fonts are found as soon as the page is read instead of after the landing page has been drawn,
and the page is ready about a quarter of a second sooner. On a join link the dashboard's
first paragraph used to be painted only once `app.js` had run: until then the empty landing
area, a screen tall (`#landing-react-root` has `min-height: 100svh`), stood above it. It is
now hidden from the first paint.

### One box, reworded

Under "What happens to your files", the box headed "What it does not do" listed limits, and
one of them was something Ephera does do: continue after a dropped connection. It is headed
"Limits". "That file is sent again" read as if Ephera would send it again by itself; it says
it "has to be sent again from the start". The line on very large files says that it is the
receiving device that needs Chrome or Edge on a computer, and that the in-memory limit is
shown when you choose how to receive.

### How it compares

Added after the first deploy of this stage, the same evening. A part between "Privacy" and
"Send your first file" compares Ephera with Bluetooth, with AirDrop and Quick Share, and with
upload links, on seven questions answered Yes, No or Partly: any distance, phones and
computers of any brand, fast for big files, no account, no copy on a server, without
internet, and whether the other person can download later. Ephera answers No to the last two.
A note under the table explains each Partly, and a box after it says when something else is
the better choice: no internet, a file to fetch later, two Apple devices side by side.

- Every cell is a fact about the other products that anyone can check. Browser tools like
  Ephera were left out: they differ too much from one to the next to be described fairly in
  one column.
- It is a table, named by its heading. On a phone each question takes a line of its own above
  its four answers, so that the four columns fit down to 320 px; the column names wrap between
  words, never inside one. The table keeps its roles for screen readers that drop table
  semantics when the layout changes.
- The landing page is 4,973 px tall on a laptop and 8,296 px on a phone (3,940 and 6,810
  before it). It adds 0.6 KB to the compressed page and 0.6 KB to the compressed stylesheet;
  the figures in the table above were measured before it was added.

## Canonical Components

- `client/premium-dashboard/src/components/CompareSection.jsx` and the `.compare-*` rules in
  `src/index.css`
- `client/premium-dashboard/scripts/prerender.mjs`, `src/prerender.jsx`; `src/embed.jsx`
  (`Ready`, `hydrateRoot`); `src/components/DeviceScene.jsx` (`useEffectBeforePaint`,
  `usePrefersReducedMotion`, `Progress`); `src/components/FinalCta.jsx` (`FIRST_PUBLISHED`)
- `client/index.html`: the landing page's root on one line, written by the build; the head
- `client/preloader-boot.js`: `joinLink`, `opensDashboard`, `ephera-opens-dashboard`
- `client/preloader.js`: `landingReady`, `waitForLanding`
- `client/app.js`: `defaultDashboardView`, `landingMounted`, `ensureLandingLoaded`,
  `renderShellView`
- `client/app.css`: `html.ephera-opens-dashboard .landing-shell`
- `client/robots.txt`, `client/sitemap.xml`, `client/indexnow-key.txt`; `server/static.js`
  (`SEARCH_FILES`)
- `server/test/static.test.js`: `testServesSearchFilesByNameOnly`
- `e2e/mobile-layout.e2e.cjs`: `runSearchEngineView` (the HTML alone; an automated browser
  dated five years on, shown the landing page, its HTML taken over, the comparison's four
  columns and seven rows), `runDashboardVisitsBeforeTheApp`,
  and `runPageHead` (robots, structured data, `robots.txt`, `sitemap.xml`, the key)
- `e2e/cross-browser.e2e.cjs`: in each engine the landing page's HTML is taken over, not redrawn

## Compatibility

Nothing between two devices changes. The Content Security Policy is unchanged: structured
data is a data block, which is never run, and nothing in the HTML needs a style attribute.
Nothing is kept in the browser.

## Stage 30 Invariants (Non-Negotiable)

- Everything the landing page says is in `index.html` as HTML, the folded guide included.
- That HTML is what the current source draws: written by the build, never by hand, and
  committed with the bundle.
- The browser's first drawing matches that HTML; the script takes it over and does not draw it
  again. Nothing in that first drawing depends on the device, the clock or the window.
- The intro and "About Ephera" wait for `data-ready`, never for the HTML.
- How a browser is driven does not change what it is shown.
- A visit that opens on the dashboard never shows the landing page's HTML.
- A join link asks search engines not to keep it.
- The Google Search Console tag stays in the head.
- Nothing written into the HTML needs a style attribute.
- The comparison says only what anyone can check about the other products, and says when
  something else is the better choice.
- `robots.txt` keeps search engines out of nothing the page needs.

## Known Limits Left Open

- Whether and where the site appears in results is the search engines' decision. Its owner
  has added it to Google Search Console, whose verification tag is in the head (what is left
  to do there: `RELEASE_READINESS.md`, "Still To Do"); Bing and the engines that share
  IndexNow were told.
- The address is a subdomain of the host's, `ephera.onrender.com`.
- Every visit carries the landing page's HTML, a join link included, where it stays out of
  sight: `index.html` is 71 KB, 14 KB compressed, where it was 30 KB and 5 KB.
- The landing page's stylesheet is still part of every visit.
- The service sleeps when nobody has used it for a while, outside the hours the keep-awake
  ping covers (06:00 to 02:00 IST). A crawler that comes then waits for it to wake.
- The sitemap's date is set by hand when the page changes.
- Checked in three browser engines on one computer, and as a search engine would see it from
  here. Not in Google's or Bing's own tools, which need the owner's account.

## Change Gate

Any change touching Stage 30 behavior must:

- Pass `npm run scan`
- Pass `npm test`
- Pass `npm run e2e` and `npm run e2e:fast`
- Pass `npm run e2e:mobile` and `npm run e2e:cross-browser`
- Rebuild with `npm run build:embed` in `client/premium-dashboard/` when the landing page's
  source changes, and commit `client/index.html` with `client/landing-react/`
