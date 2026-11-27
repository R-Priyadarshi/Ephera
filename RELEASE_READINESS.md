# Ephera Release Readiness

Date: 2026-11-27  
Scope: the whole application (transfer engine, signaling and app server, dashboard)  
Previous checkpoint: 2026-03-09 (backend only)

## Summary

Status: **LIVE.** Deployed to `https://ephera.onrender.com` on 2026-11-27.

Everything below describes the code in this repository, which is what the public site now
serves. The version it replaced could be stopped by a single malformed request or WebSocket
frame (see the first two items below). After the deploy, the smoke test passed against the live
site and the GitHub `CI` workflow passed on the deployed code.

What changed since the last checkpoint (details in `CHANGELOG.md`, 2026-11-27):

- Two ways to stop the server from outside are closed: a request with a NUL byte in its path, and
  a malformed frame on a WebSocket the server had refused.
- Passphrase mode now holds against somebody inside the channel: keys are bound to the connection
  and the direction, so an echoed or replayed frame does not open; a file cut short is not kept;
  a receipt or a file's metadata cannot be forged in plaintext (Stage 25).
- Other defects that could lose a session or a file: a nonce reused inside a transfer, a slow
  receiver aborting transfers, file type and size relayed through signaling, files without a
  passphrase saved under a placeholder name, a long name overwriting an existing file, several
  dropped files staged as one, a second press on Join that prevented the connection.
- Receiving works in browsers without folder access (download mode).
- The dashboard was rebuilt as a guided flow; a session that ends or fails explains itself and can
  be retried without a reload; a host keeps its room and invite through drop-outs.
- Freeze notes exist through Stage 25.

## Review

Two independent reviews (transfer engine; session lifecycle and server) were run against Stages
21 to 24. Every finding they confirmed is fixed and has a regression test. The browser scenarios
among those tests were each also run against a copy of the client with the one fix removed, and
fail there, so they test what they claim to. Two fixes for things the reviews suspected but could
not confirm have no automated test: several files dropped at once (see "Not Verified") and relay
settings moving into the link's fragment (checked by hand in Chrome). What the reviews raised and
is **not** changed is listed under "Known Limits".

## Gates Run On 2026-11-27

Linux, Chrome 149. Node 22.22 unless noted. All on the final code.

| Gate | Command | Result |
|---|---|---|
| Zero-memory scan | `npm run scan` | pass (Node 22 and Node 20) |
| Engine + server tests | `npm test` | pass (Node 22 and Node 20) |
| Fast E2E | `npm run e2e:fast` | pass (Node 22 and Node 20) |
| Full E2E | `npm run e2e` | pass, 48 scenario checks, 97 s |
| Layout gate, 5 widths | `npm run e2e:mobile` | pass |
| Performance, 100 MB | `npm run e2e:perf` | pass: peak heap growth about 2 MB, back to baseline after GC, peak `bufferedAmount` 2.9 MB |
| Soak | `npm run e2e:soak` | pass: 60 s idle session then a 10 MB transfer; 20 connect/disconnect cycles with every session collectible |
| Cross-browser | `npm run e2e:cross-browser` | pass: Chromium 149, Firefox 141, WebKit 26.0 in all 6 pairings, both directions, SHA-256 verified |
| TURN relay | `npm run e2e:relay:required` against a local coturn 4.6.2 container | pass: full suite plus a relay-only session using server-issued TURN credentials |
| Deployed-site smoke test, against a local `npm start` | `STAGING_BASE_URL=http://127.0.0.1:<port> npm run e2e:staging-smoke` | pass (3 checks) |
| Deployed-site smoke test, against the live site after the deploy | `STAGING_BASE_URL='https://ephera.onrender.com' npm run e2e:staging-smoke` | pass (3 checks: create and join, small transfer, receiver cancel) |
| GitHub `CI` on the deployed code | `fast-checks`, `full-e2e`, `relay-required`, `required-checks` | pass |

Also checked, outside the gates:

- Accessibility pass over nine dashboard states at 1280 px and 390 px (before Stage 25, which did
  not change the layout): every control has an accessible name and a visible focus ring, no text
  below WCAG AA contrast, touch targets of at least 24 px. A scripted check, not a formal audit.
- The landing page and the intro are visually unchanged, and the checked-in landing bundle is
  byte-identical to a fresh build of its source.
- Relay settings in an invite link are read from the fragment, removed from the address bar, and
  never appear in a request (checked in Chrome).

## Not Verified

- **Real devices.** Firefox and WebKit were exercised through Playwright's builds on Linux. Safari
  on macOS and iOS, and Chrome and Firefox on Android, have not been tried by hand.
- **Two different networks.** Every automated run connects two browsers on one machine. Whether two
  particular networks can reach each other directly depends on their NATs; see "Known Limits".
- **The deployed site, beyond the smoke test.** The live site passed the three smoke checks. The
  hostile-input tests ran locally and in CI only; none of them was pointed at the live site.
- **`TRUST_PROXY=1` on Render.** Set in `render.yaml` on reasoning, not on a measurement; see
  "Behind A Reverse Proxy" in `docs/DEPLOYMENT.md` for the reasoning and how to check it. The
  variable itself is set on the live service (checked on 2026-11-27).
- **A real folder picker.** Saving into a folder is tested with a stand-in for the browser's
  folder picker, which cannot be automated. The rules a real file system applies to names
  (reserved characters, length) are handled in code but were not exercised against one.
- **A real drag and drop of several files.** The fix reads the drop the way the browser requires;
  an automated test cannot reproduce the browser emptying the drop after its event.

## Still To Do

Done on 2026-11-27: `main` pushed and deployed by Render, the `CI` workflow re-enabled and green
on the deployed code, and the smoke test run against the live site.

1. One manual session on real hardware: a phone on mobile data and a laptop on Wi-Fi, in both
   directions, including Safari on iOS in download mode, a folder sent to Chrome on Windows, and
   several files dropped at once.

## Known Limits

- **The public site's relay is small.** Since 2026-11-27 it uses Metered's free TURN plan
  (500 MB of relayed data a month), set through `ICE_SERVERS_JSON` on Render. It was checked with
  relay-only connections: they work with its credentials and fail with wrong ones. Most connections
  go direct and use none of it. Once the month's quota is used up, two devices behind strict NATs
  or firewalls cannot connect until it renews; the app says so and the room stays open.
- **A weak hand-typed passphrase can be guessed offline** by someone inside the channel who
  recorded a proof. Generated passphrases (the default) are out of reach. Closing this for typed
  ones needs a password-authenticated key exchange.
- **A host whose network changes** (Wi-Fi to mobile data) can find its own old connection still
  holding its seat in the room for up to a minute; the invite works again once the server notices.
- **Sharing an address still means sharing its connection slots.** One client cannot get others
  disconnected any more, but 64 sockets from one address is the cap for everybody behind it.
- **TURN credentials are handed to any caller of `/runtime-config`** when a relay is configured.
  Credentials made from `TURN_AUTH_SECRET` are short-lived. The fixed ones on the public site are
  not, so anyone could use up its monthly quota; the plan has no card on file, so the worst case
  is a relay that stops until the quota renews.
- **Download mode holds the whole file in the tab's memory**, within a hard budget (a quarter of
  device memory, 256 MiB to 2 GiB). Larger files need a browser with folder access. This is the one
  deliberate exception to stream-only receiving (`docs/ARCHITECTURE_FREEZE_STAGE_23.0.md`).
- **No resume.** A transfer interrupted by a dropped connection starts again from the beginning.
- **Plain mode trusts the signaling server.** Without a passphrase, a malicious server could place
  itself between the two devices. New rooms start with a passphrase for this reason.
- **Received file names are made portable.** Characters Windows refuses (`< > : " | ? *`) become
  `_` on every platform, and very long names are shortened.
- **Free-tier hosting sleeps at night.** The `keep-awake` workflow keeps the site running from
  06:00 to 02:00 India time. Outside those hours, and when a scheduled run is late, the first
  visitor waits about half a minute for the service to start.

See `THREAT_MODEL.md` for the full security picture.

## Command Reference

- Everything local in one go: `npm run gates` (`scan`, `test`, `e2e:perf`, `e2e:soak`)
- With the relay gate: `npm run gates:full`
- Quick loop while developing: `npm run scan && npm test && npm run e2e:fast`
- Deployed-site smoke: `STAGING_BASE_URL='https://<public-url>' npm run e2e:staging-smoke`
- Deployed-site full suite: `E2E_APP_BASE_URL='https://<public-url>' npm run e2e:remote`
