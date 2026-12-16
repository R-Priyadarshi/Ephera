# ARCHITECTURE FREEZE: STAGE 35.0

Stage 35.0 is declared frozen.

## What Stage 35 Changes

Photos and videos leave without where they were taken, the page tells the person when
something arrives, the public site moves to a host that never sleeps, and anyone can check
that it serves the code in this repository. How files are encrypted, checked, offered and
stored does not change.

### Location removed before sending

- `client/photo-location.js` `removeLocation(file)` reads a file's structure, never its name
  or type, and finds a location in: JPEG (EXIF GPS, XMP and Extended XMP, the IPTC place
  datasets 26, 27, 90, 92, 95, 100 and 101, the further pictures an MPF block lists, and the
  video of a motion photo, by Google's container directory or the older micro-video offset);
  HEIC, HEIF and AVIF (the Exif and XMP items, through `iinf` and `iloc`); PNG (`eXIf`, XMP in
  `iTXt`, checksums made again); WebP (`EXIF`, `XMP `); TIFF and the raw formats built on it;
  MP4, MOV and 3GP (`©xyz`, `loci`, keyed items whose name holds "location", XMP in `XMP_` and
  the XMP `uuid`).
- It overwrites them where they are. The GPS directory is zeroed with every value it points
  to and its entry taken out of the first directory, the entries after it moving up; XMP
  properties of a place are blanked with spaces; IPTC place values with spaces; a movie's
  location box becomes an empty `free` box of the same size. The result is a `File` of the
  same size, name, type and date, made of slices of the original and the changed bytes:
  nothing is copied, decoded or encoded again.
- A structure that cannot be read in full (cut short, pointing outside itself, or needing more
  than 256 MB of reading) makes the result `failed`; whatever was found is still removed.
- Files are checked as soon as they are chosen (`removeLocations`, four at a time, in order).
  The selection summary ends with what was found ("Location will be removed from 2 photos.",
  or with the box unticked "2 photos will be sent with where they were taken."), and says
  when a file could not be fully checked. Send waits for the check while the box is ticked
  ("Checking the files for location"). At Send, each file with a location is replaced by its
  cleaned copy for every device it goes to, and the activity log says how many.
- `#strip-location` ("Remove location from photos and videos") is ticked each time the page
  opens. Nothing remembers the choice.

### Alerts

- `client/alerts.js` `ArrivalAlerts` tells of seven kinds of arrival: a device connected
  (once per connection), a batch waiting for an answer, a message, and a run of files
  received, not all received, delivered or not all delivered (once, as the run settles).
- While the page is not in front (hidden, or its window not focused): the tab's title gets a
  count, "(2) Ephera · …", until the page is in front again; a two-note chime plays, at most
  once in 1.5 s; and, if allowed, a pop-up. While the page is on screen, a vibration
  (90, 60, 90 ms).
- Sound and vibration need the page to have been used: the first trusted click or key press
  creates the `AudioContext`, which sleeps between chimes. `#alert-sound` turns both off.
- Pop-ups are offered where the browser can show them from a page: `Notification` exists and
  `navigator.userAgentData.mobile` is not true. `#alert-popups` asks the browser, and the
  first pop-up confirms it; a browser that throws on `new Notification` (one that shows them
  only through a service worker) is found out there and the box hides. A pop-up's title is
  "Ephera" and its body one of seven fixed sentences; it carries no name, message or device,
  replaces the one before (`tag`), makes no sound of its own, and closes when the page is in
  front again. The browser remembers the permission; Ephera does not.

### The site on Cloudflare

- `cloudflare/` is the Cloudflare copy of the app server, on the free plan, at
  https://ephera.pages.dev. Cloudflare Pages (`cloudflare/pages/wrangler.jsonc`) serves the
  files of `cloudflare/pages/dist` without running any code; `scripts/build-cloudflare.cjs`
  copies there exactly the files `server/static.js` `listStaticFiles` says the app server
  serves, from the committed tree (or the working tree for tests), and writes `_headers` from
  `server/security-headers.js` (taking off the `Access-Control-Allow-Origin: *` Pages would
  add), `404.html` ("Not Found"), and `_routes.json` with a one-line `_worker.js`, which pass
  `/signal`, `/healthz`, `/readyz` and `/runtime-config`, and nothing else, to the Worker
  through the service binding `ROOMS`.
- `cloudflare/worker/worker.js` (`cloudflare/worker/wrangler.jsonc`) answers those as
  `server/serve.js` does, and "Not Found" to anything else; its own `workers.dev` address
  answers every request with 308 to the same path and query on the site. A signaling socket
  without `CF-Connecting-IP`, the address Cloudflare names each visitor with, is refused (403):
  Nearby devices and the limits per visitor go by it. Every signaling socket goes to one
  Durable Object, `Signaling`, named "ephera", which runs
  `server/signaling-core.js`: the same rooms, limits, close codes and abuse controls as the
  app server. `PageSocket` makes a Workers WebSocket look like a `ws` socket to it.
- A Worker cannot send a WebSocket ping, so there the server's ping is the message
  `{"type":"ping"}`, which pages answer with `{"type":"pong"}` (`answerServerPing` in
  `client/app.js`, and `client/nearby.js`); the core treats a pong message as the protocol's.
  A page that stops answering is let go with 1001.
- The signaling protocol moved, unchanged, from `server/signaling.js` to
  `server/signaling-core.js` (`attachSignaling(wss, options)`), which needs no particular
  WebSocket library; `server/signaling.js` puts it on `ws`. The ICE and TURN settings moved
  to `server/runtime-config.js`, the security headers to `server/security-headers.js`, so the
  two servers share them. Pages connect to `/signal`; the app server accepts any path.
- The old address, `ephera.onrender.com`, answers every request with 308 to the same path
  and query at the new one, except `/healthz` and `/readyz`; a request naming a whole address
  is sent to `/`.

### The live check

- `scripts/verify-live.cjs <address>` downloads every file `listStaticFiles` names, as the
  site serves it (the page itself at `/`), and compares its SHA-256 with the same file in the
  newest commits, newest first (20 unless `--commits` says otherwise). The files and headers
  of each commit are read with that commit's own `server/static.js` and
  `server/security-headers.js`. It passes when every file and the page's security headers
  match one commit, which it names with how far behind the newest it is, and lists each
  file's SHA-256. Exit status 0, 1 (no commit matches, with what differs from the newest) or
  2 (could not check).
- `.github/workflows/live-check.yml` runs it every hour against the live site; its log is
  public.
- `scripts/zero-memory-scan.cjs` now scans `cloudflare/` and fails on Durable Object storage,
  the cache, or any storage binding in the Worker or its configuration.

## Canonical Components

- `client/photo-location.js`: `removeLocation`, `removeLocations`, `scrubXmpText`
- `client/alerts.js`: `ArrivalAlerts`
- `client/app.js`: `checkLocations`, `locationPending`, `locationNote`, `entriesToSend`,
  `tellArrival`, `tellSettled`, `answerServerPing`; `client/index.html`: `#strip-location`,
  `#alert-sound`, `#alert-popups-row`, `#alert-popups`
- `cloudflare/worker/worker.js` (`Signaling`, `PageSocket`), `cloudflare/worker/wrangler.jsonc`,
  `cloudflare/pages/wrangler.jsonc`, `scripts/build-cloudflare.cjs`
- `server/signaling-core.js`, `server/signaling.js`, `server/runtime-config.js`,
  `server/security-headers.js`, `server/static.js` `listStaticFiles`, the move in
  `server/serve.js`
- `scripts/verify-live.cjs`, `.github/workflows/live-check.yml`
- Tests: `client/test/photo-location.test.js`, `client/test/alerts.test.js`,
  `server/test/verify-live.test.js`, the serve suite's `testOldAddressMovesOn`,
  `cloudflare/test/worker.test.cjs` (the two servers side by side), `cloudflare/test/e2e.cjs`
  (the browser suite against the Cloudflare copy), and E2E `location` and `alerts`

## Compatibility

A page from before Stage 35 still open when the site moves keeps its connection to the old
server until it is reloaded, and then opens at the new address; a room cannot hold one page
from each, so both devices load the page again. Stage 35 pages connect to `/signal` on either
server. A file sent with its location removed is an ordinary file to any receiving page.

## Stage 35 Invariants (Non-Negotiable)

- A location is only ever overwritten in place: never a byte added, removed or moved, never
  the picture or the sound decoded, and nothing outside the metadata changed.
- With Remove location ticked, Send does not go before the check, and every file it found a
  location in goes as its cleaned copy.
- No alert, pop-up or title names a file, a message, a device or a person.
- The Worker and its Durable Object keep nothing: no Durable Object storage, cache or storage
  binding (the scan fails on them), and Workers Logs, traces, Logpush and source maps off.
- Both servers answer with the same files, headers, endpoints, close codes and limits, from
  shared code; `cloudflare/test/worker.test.cjs` compares them side by side.
- The live check compares what any visitor is served with the public repository, and its
  results are public.

## Known Limits Left Open

- Location is removed only where these formats keep it. A place written anywhere else (a file
  name, a document, a camera's own notes, the picture itself) and the formats not listed
  above (Matroska and WebM, AVI, files inside archives) go as they are.
- Sound needs one click or key press on the page first; phones get no pop-ups; a phone's
  browser may silence or pause a page in the background.
- Cloudflare's free plan allows 100,000 requests a day that run code (a visit makes about
  three; files are free) and 100,000 Durable Object requests (an incoming WebSocket message
  counts as one twentieth). Past either, connecting fails until 00:00 UTC; the page itself
  still loads.
- A Durable Object with no socket open is dropped after a minute or two, and a deploy
  restarts it: rooms in its memory go. Connected devices keep their connection, and a room
  still waiting for its second device is made again by its page.
- The live check sees what one visitor is served once an hour. It cannot see what the server
  runs, or rule out a site that serves different files to different visitors.

## Change Gate

Any change touching Stage 35 behavior must:

- Pass `npm run scan` and `npm test`
- Pass `npm run e2e:fast` and `npm run e2e`
- Pass `npm --prefix cloudflare test` and `npm --prefix cloudflare run e2e`
- Pass `npm run e2e:mobile`, `npm run e2e:cross-browser` and `npm run e2e:perf`
