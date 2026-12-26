# FUTURE CHANGE GATES

- ANY future change touching frozen components must:
  - Pass all Stage 3.3 tests
  - Pass all Stage 4 fairness tests
  - Pass Stage 6 crypto tests (passphrase mode)
  - Pass Stage 7 metadata tests
  - Pass Stage 8 control/receipt regressions (covered by WebRTC E2E)
  - Pass Stage 9 passphrase handshake regressions (covered by WebRTC E2E)
  - Pass Stage 10 protocol compatibility regressions (`client/test/capabilities.negotiation.test.js` + WebRTC `protocol-mismatch`)
  - Pass Stage 11 app-server shutdown regressions (`server/test/serve.test.js` hung-connection shutdown + env validation)
  - Pass Stage 12 signaling per-IP admission regressions (`server/test/signaling.test.js`: per-IP cap + trust-proxy behavior)
  - Pass Stage 13 signaling room-abuse throttle regressions (`server/test/signaling.test.js`: room-op budget + cooldown)
  - Pass Stage 14 signaling join-enumeration resistance regressions (`server/test/signaling.test.js`: shaped join denial + indistinguishable miss/full errors)
  - Pass Stage 15 signaling room-admission-auth regressions (`server/test/signaling.test.js`: room join key required/match + custom key contract)
  - Pass Stage 16 secret-link hygiene regressions (WebRTC E2E URL-fragment assertions + autojoin flow)
  - Pass Stage 17 owner-authority regressions (`server/test/signaling.test.js`: peer identity contract + owner-only room ops + owner transfer)
  - Pass Stage 18 owner-control UX regressions (WebRTC E2E `owner-authority-ui` + `owner-disconnect-transfer-ui` scenarios)
  - Pass Stage 19 owner-op abuse throttling regressions (`server/test/signaling.test.js`: owner-op cooldown + non-owner abuse throttle + close-room cooldown)
  - Pass Stage 20 TURN secret hygiene + relay gate aggregation regressions (`server/test/serve.test.js`: weak TURN secret fail-fast; relay required gate path remains non-skippable in CI via `required-checks`)
  - Pass Stage 21 nonce-domain regressions (`client/test/crypto.nonce-domains.test.js`)
  - Pass Stage 22 flow-control regressions (`client/test/flow-control.test.js` + WebRTC `slow-receiver-flow-control`)
  - Pass Stage 23 download-mode regressions (`client/test/download-sink.test.js` + WebRTC `download-mode`)
  - Pass Stage 24 request-safety regressions (`server/test/static.test.js`, `server/test/serve.test.js` hostile-path test)
  - Pass Stage 24 session-recovery regressions (WebRTC `failed-join-recovers`, `host-keeps-room-after-early-leave`, `waiting-host-survives-signaling-restart`)
  - Pass Stage 25 connection-binding regressions (`client/test/link-binding.test.js` + WebRTC `hostile-peer`, `plain-download-name`, `double-join`, `receive-folder-names`, `connect-deadline`, `reconnect-refused`)
  - Pass Stage 25 signaling-robustness regressions (`server/test/signaling.test.js`: refused/kicked sockets, fair message share, forged `X-Forwarded-For`, cooldown across reconnects; `server/test/serve.test.js`: refused WebSocket cannot stop the app server)
  - Pass Stage 26 resume and wake-lock regressions (`client/test/resume.test.js`, `client/test/wake-lock.test.js` + WebRTC `resume-after-drop`, `resume-after-network-loss`, `resume-many-files`, `resume-download-mode`, `resume-refused`, `resume-imposter`, `resume-other-device`, `wake-lock`)
  - Pass Stage 27 overall-progress regressions (`client/test/tally.test.js`, `client/test/metadata.test.js` + WebRTC `overall-progress`; the layout gate checks the line at five phone widths)
  - Pass Stage 28 first-screen regressions (`client/test/route.test.js`, `client/test/tally.test.js`, `client/test/flow-control.test.js` + WebRTC `overall-progress` and the route check in every scenario that connects; the layout gate checks the folded encryption card, where the line sits, the send hint and the footer at five phone widths; `relay-runtime-config` in the relay gate requires "Connected through a relay")
  - Pass Stage 29 front-door regressions (WebRTC `qr-on-demand`; the layout gate's intro, landing, dashboard-link, About, no-JavaScript and page-head checks; the front-door walk of each engine in the cross-browser gate)
  - Pass Stage 30 search regressions (`server/test/static.test.js` search files; the layout gate's search-engine view, dashboard visits before the app, and page-head checks of robots, structured data, `robots.txt`, `sitemap.xml` and the IndexNow key; in the cross-browser gate each engine takes the landing page's HTML over without drawing it again)
  - Pass Stage 31 install regressions (`server/test/static.test.js` app manifest; the layout gate's install checks: the manifest and every picture it names at its size, Chrome's own installability verdict in an ordinary profile, no service worker, and the "Install app" buttons of the landing page and the dashboard at each width, after a press, after an install and with a room open; the manifest link in the page-head check)
  - Pass Stage 32 regressions (`client/test/tally.test.js` speed and time left; `client/test/metadata.test.js` the message marker; `client/test/nearby.test.js`; the signaling suite's nearby tests and the visitor's address behind Cloudflare; WebRTC `overall-progress`, `text-message` with the security code, `forged-message`, `previews` and `nearby`)
  - Pass Stage 33 regressions (`client/test/offer.test.js`, `liveness.test.js`, `transport.start-over.test.js`, `cpace.test.js` with the draft's test vectors, `join-code.test.js` with a relay in the middle; the signaling suite's join code tests; WebRTC `offers`, `forged-offer`, `offer-reconnect`, `vanished`, `refused-description`, `join-code` and `join-code-mismatch`; the layout gate's offer on a phone; the cross-browser pairings by code)
  - Pass Stage 34 regressions (the signaling suite's seat, removal, host key and session marker tests and the fuzzer's seat, removal and addressed-signal messages; WebRTC `several-devices`: four devices by invite and by code, a wrong code from one, sending to all and to the ticked ones, a decline, a reply, a leave and a removal; every single-guest scenario unchanged)
  - Pass Stage 35 regressions (`client/test/media-details.test.js`, named `photo-location.test.js` until Stage 37: every format built byte by byte with a known location, found gone, nothing else changed, damaged and oversized files said to be unchecked; `client/test/alerts.test.js`; `server/test/verify-live.test.js`; the serve suite's `testOldAddressMovesOn`; `npm --prefix cloudflare test`, the Cloudflare copy side by side with the app server, and `npm --prefix cloudflare run e2e`, the browser suite against it; WebRTC `location` and `alerts`)
  - Pass Stage 36 regressions (`client/test/offline-code.test.js`: codes made from each engine's SDP, read back into SDP, and every malformed or hostile code refused; `npm run e2e:offline`: with the server stopped, the page says so, two devices swap codes read from pictures, connect with matching security codes, send files both ways, continue a file cut off in the middle after swapping again, and leave, in every pairing of Chromium, Firefox and WebKit, and once with `OFFLINE_HIDE_ADDRESSES=1`)
  - Pass Stage 37 regressions (`client/test/mlkem.test.js` against NIST's ACVP vectors, `pq-link.test.js`, `fingerprint.test.js` with the FIPS 180-4 vectors, `media-details.test.js` cleaning every format twice, `pdf-details.test.js`, `office-details.test.js`; WebRTC `plain` as `sealed`, `quantum-safe` with a copy whose fingerprint differs and with an older device, `clean-every-file`, `resume-download-mode` with fingerprints, `hide-address-no-relay`, `drop-send-bay` with files dropped outside the box, refused on the start screen and a drag that leaves ended even from a replaced element, and `hide-address` in the relay gate, offered a STUN server it has to leave out; the cross-browser gate, whose pairings agree quantum-safe keys between engines; the offline gate, whose resumed file has one fingerprint on both devices without the server)
  - Pass Stage 38 regressions (`client/test/file-check.test.js`: double endings, turned names, a program's first bytes under a document's name, and photos by their bytes; `join-code.test.js` link runs, in a context of their own and with a relay in the middle; `invite-package.test.js` a link's secret read from the fragment only; `metadata.test.js` the `view` and `once` markers; WebRTC `invite-link` with a secret that never reaches the server, a changed link and a device that cannot check it, `scan-check` with a code that differs and the same one both ways, `seen-once` with a photo and a message and something named a photo that is not one, `forget` with no warning during a transfer, Keep it open and a cleared page, and `disguised` named on the offer and held until Save anyway)
  - Pass Stage 39 regressions (layout gate: the three steps beside their heading, three groups of promises, twelve fixes in the guide, and the new headings in the HTML a search engine reads; the comparison's seven columns and eight rows of Yes, No or Partly, folded to three rows on a phone until asked, never in the HTML; choosing a step of "What happens when you press Send")
  - Pass Stage 40 regressions (`client/test/spoken-code.test.js`: the word list, four words for every code and back, and only the screen's own form; WebRTC `capture-and-tools`: the same four words on both devices, a photo and a voice note made from a stand-in camera and microphone with no EXIF and every track stopped on closing, an Esc that closes a window not counted towards a quick exit, a photo blacked out and cropped and another made smaller checked pixel by pixel on arrival, plain names on arrival, a file's fingerprint checked with no transfer, and Esc twice leaving for a blank page without adding to the tab's history; the layout gate's camera and black-out windows and the fingerprint panel at every width, and three promises more)
  - Pass Stage 41 regressions (`client/test/pause-pace.test.js`: the shared timeline, a paused sender that sends nothing until resumed and then every byte, one cancelled while paused, and a paced megabyte that takes its time; `client/test/zip.test.js`: CRC-32, names told apart, and a zip read back record by record; WebRTC `pause-speed-zip`: a speed limit kept on either device, a pause on either device with nothing coming in and "Paused by" on the other, each file whole afterwards, no receipt lost to a long pause, and a batch arriving as one zip and nothing else; the layout gate's speed limit, zip choice and a paused transfer on both devices at every width)
  - Pass Stage 42 regressions (`client/test/i18n.test.js`: the lookup order, places, parts, sentences and status lines, a name kept as it is, and the Hindi catalogue's places, script and NFC; `transport.start-over.test.js`: a refused setup tried again up to twice; WebRTC `hindi`: one device in Hindi by its address and one by its browser, no English sentence left, a file and a message named "Send" kept as they are, an offer answered in Hindi, and English and back with the session still working; the layout gate's Hindi runs at 320, 390 and 1280 px with every layout check, the switch both ways, and `?lang=en`; and at every width of the layout gate, in both languages and in DejaVu Sans, the dashboard's bar with the brand and every button on its first row and nothing in the connection pill cut off; WebRTC `advanced-panel`: every control under Advanced used on real pages, Connection details true for one device and for two, the live statistics with no address in them, copied and switched off, a file sent at priority 7, the activity list searched, filtered, copied, saved and cleared, the network line and the invite link's fragment, Generate, Check and join and Fill from pasted invite on a fresh page that then joins, a fingerprint copied whole, the browser check, and the readouts in Hindi; `invite-package.test.js`: "Passphrase: none" reads as no passphrase; `pq-link.test.js`: an X25519 key the browser fails to make is made again, up to four tries)
  - Pass Stage 43 regressions (`client/test/relay.test.js`: the exchange, certificates crosswise, every frame size, a changed, dropped, reordered or repeated record, a broken commitment, two sessions joined by the relay, extra text, ping, drain and close; the transport over the relay; the server's `relay.test.js`: tickets once each, expiry, the waiting cap and the daily allowance at UTC midnight, both devices told, and the pipe's refusals; the Cloudflare test's relay part, including a count that survives the pipe being put to sleep; WebRTC `relay-fallback`: no direct route, the same code on both devices, a drop partway through a file that then continues on a new relay session; `hide-address-ephera-relay` from either device, with no description or candidate sent; `relay-limit`: both devices told at once; `hide-address-no-relay` with the relay off)
  - Pass the language check: `E2E_TEXT_PROBE=<file> npm run e2e`, then `node scripts/lang-check.cjs <file>`, which lists every text the suite showed that would still read in English in Hindi (CI runs it on the fast and the full E2E)
  - Pass the zero-memory scan: `npm run scan` (since Stage 35 it also fails on any Cloudflare storage in `cloudflare/`)
  - Pass WebRTC E2E: `npm run e2e`
  - Pass the layout gate: `npm run e2e:mobile` (landing, intro, and a full two-device session at five widths up to 768 px; the dashboard at three more up to 1440 px, where cards beside each other have to start and end level; and the landing page alone at five more up to 1440 px)
  - Pass the cross-browser gate when the change touches the wire protocol, crypto, flow control,
    receipts or a receive sink, or how the page loads its scripts and fonts:
    `npm run e2e:cross-browser` (Chromium, Firefox and WebKit: the front door in each, then every
    pairing, both directions, downloaded bytes compared by SHA-256)
  - Rebuild `client/landing-react/` and the landing page's HTML in `client/index.html`
    (`npm run build:embed` in `client/premium-dashboard/` does both) and commit them together
    with any change to the landing page's source; `npm run check:prerender` there says whether
    `index.html` is up to date
  - Run `npm run build:app-images` when the logo, the dashboard's first screen, or the top of the
    landing page changes, and commit the app's icons, its screenshots and the
    picture for a shared link with the change
  - Re-run manual memory heap snapshot
  - Explicitly list affected invariants (or state 'none')

## CI Required Checks

Branch protection should require this CI job check before merge:

- `required-checks` (aggregates the jobs below; fails if any required upstream job fails)

Upstream CI jobs validated by `required-checks`:

- `fast-checks` (every push and pull request): `npm run scan`, `npm test`, `npm run e2e:fast` and the language check on what it showed, `npm run e2e:mobile` (with Noto Sans Devanagari installed, as the runner has no font for Hindi), `npm run e2e:offline` (Chromium only)
- `cloudflare` (every push and pull request): `npm --prefix cloudflare test`, on Node 22, which Wrangler needs
- `full-e2e` (`main`, schedule, manual): `npm run e2e` and the language check on what it showed
- `relay-required` (`main`, schedule, manual): `npm run gates:relay-local` -> includes `npm run e2e:relay:required`
- `nightly-signaling-stress` (schedule, manual): `npm run test:server:stress-heavy`

Not run in CI (run locally before a release): `npm run e2e:perf` (100 MB transfer with heap and
buffer sampling), `npm run e2e:soak`, `npm run e2e:cross-browser` (needs
`npx playwright install firefox webkit`; set `CROSS_BROWSER_REQUIRE=firefox,webkit` so a missing
engine fails instead of being skipped), and `npm run e2e:offline` with Firefox and WebKit (the
same install; `OFFLINE_REQUIRE=chromium,firefox,webkit`).

Chromium ends every request that still waits when a network interface comes or goes, and a container
being started is enough. A page that loads at that moment opens without its app and says so; a failed
E2E prints `notLoaded` for it, with the requests that failed. Where containers come and go, run the
browser suites in a network of their own: `unshare --map-current-user --keep-caps -n`, with `lo` up
and one `dummy` interface that has an address and the default route.

A browser's sound moves at the pace of the machine's sound device. Where that hangs, every check that
listens hears nothing. Playing a second of silence (`paplay`) shows whether it does. The suites can
have a sound server of their own: `pulseaudio -n` with `module-null-sink` and
`module-native-protocol-unix`, and `PULSE_SERVER` set to its socket.

Note: GitHub disables scheduled workflows after 60 days without repository activity. If the nightly
runs stop, re-enable the workflow with `gh workflow enable ci.yml`. The same applies to
`keep-awake.yml`, which keeps the old address awake during the day so that it sends visitors
on at once, and to `live-check.yml`, the hourly public comparison of the live site with this
repository (Stage 35).

Workflow file:

- `.github/workflows/ci.yml`

Recommended repository setting:

- GitHub Settings -> Branches -> Branch protection rules -> Require status checks to pass before merging
  - Mark `required-checks` as required.

NOTE:
- Logical version name: v0.3.3-engine-frozen
- Logical version name (Stage 4): v0.4.0-fairness-frozen
- Logical version name (Stage 5): v0.5.0-transport-hardened-frozen
- Logical version name (Stage 6): v0.6.0-crypto-frozen
- Logical version name (Stage 7): v0.7.0-meta-frozen
- Logical version name (Stage 8): v0.8.0-control-frozen
- Logical version name (Stage 9): v0.9.0-passphrase-handshake-frozen
- Logical version name (Stage 10): v0.10.0-protocol-compat-frozen
- Logical version name (Stage 11): v0.11.0-server-shutdown-frozen
- Logical version name (Stage 12): v0.12.0-signaling-ip-controls-frozen
- Logical version name (Stage 13): v0.13.0-signaling-room-throttle-frozen
- Logical version name (Stage 14): v0.14.0-signaling-join-enumeration-frozen
- Logical version name (Stage 15): v0.15.0-room-admission-auth-frozen
- Logical version name (Stage 16): v0.16.0-log-safe-secret-links-frozen
- Logical version name (Stage 17): v0.17.0-owner-authority-frozen
- Logical version name (Stage 18): v0.18.0-owner-control-ux-frozen
- Logical version name (Stage 19): v0.19.0-owner-op-throttle-frozen
- Logical version name (Stage 20): v0.20.0-relay-hardening-frozen
- Logical version name (Stage 21): v0.21.0-nonce-domains-frozen
- Logical version name (Stage 22): v0.22.0-flow-control-frozen
- Logical version name (Stage 23): v0.23.0-download-mode-frozen
- Logical version name (Stage 24): v0.24.0-session-recovery-frozen
- Logical version name (Stage 25): v0.25.0-connection-binding-frozen
- Logical version name (Stage 26): v0.26.0-resume-frozen
- Logical version name (Stage 27): v0.27.0-batch-progress-frozen
- Logical version name (Stage 28): v0.28.0-first-screen-frozen
- Logical version name (Stage 29): v0.29.0-front-door-frozen
- Logical version name (Stage 30): v0.30.0-found-on-the-web-frozen
- Logical version name (Stage 31): v0.31.0-installable-frozen
- Logical version name (Stage 32): v0.32.0-nearby-frozen
- Logical version name (Stage 33): v0.33.0-offers-and-codes-frozen
- Logical version name (Stage 34): v0.34.0-several-devices-frozen
- Logical version name (Stage 35): v0.35.0-location-alerts-live-check-frozen
- Logical version name (Stage 36): v0.36.0-without-internet-frozen
- Logical version name (Stage 37): v0.37.0-quantum-safe-frozen
- Logical version name (Stage 38): v0.38.0-nothing-in-between-frozen
- Logical version name (Stage 39): v0.39.0-front-page-caught-up-frozen
- Logical version name (Stage 40): v0.40.0-make-hide-leave-frozen
- Logical version name (Stage 41): v0.41.0-pause-limit-zip-frozen
- Logical version name (Stage 42): v0.42.0-hindi-frozen
- Logical version name (Stage 43): v0.43.0-own-relay-frozen
- This is a conceptual freeze marker, not a git tag yet
- Git tagging will occur only when the full app is production-ready
