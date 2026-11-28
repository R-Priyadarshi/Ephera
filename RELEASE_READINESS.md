# Ephera Release Readiness

Date: 2026-11-28  
Scope: the whole application (transfer engine, signaling and app server, dashboard)  
Previous checkpoint: 2026-03-09 (backend only)

## Summary

Status: **LIVE.** Deployed to `https://ephera.onrender.com` on 2026-11-27; Stage 26 (resume
and the screen wake lock) followed on 2026-11-28, then two corrections the same day: the
landing page's labels and hero, and a fix for a resume defect together with the landing page
between 900 and 1279 px.

Everything below describes the code in this repository. The public site serves it up to and
including the third deploy of 2026-11-28: after each of that day's deploys the client files
it serves were compared with this repository byte for byte, and the smoke test passed against
it. **Stage 27 (one line for a whole batch of files) is in the repository and not yet on the
public site**; see "Still To Do". The version replaced on 2026-11-27 could be stopped by a
single malformed request or WebSocket frame (see the first two items below).

What changed since the last checkpoint (details in `CHANGELOG.md`, 2026-11-27 and 2026-11-28):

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
- A transfer cut off by a dropped connection continues from where it stopped once the two
  devices are connected again, and the page keeps the screen on while a file is moving
  (Stage 26). Nothing is stored for it; see "Known Limits" for what that means.
- A defect in that, found the same day by a failed CI run and fixed: a file a slow receiver
  was still writing when the link dropped could be refused or saved twice (see "Review").
- The landing page no longer breaks between 900 and 1279 px wide.
- The invite QR code is a plain link that any phone camera opens.
- One line and one bar say how far a whole batch of files has got, on both devices
  (Stage 27). The sender's figure is what the receiver has confirmed.
- Freeze notes exist through Stage 27.

## Review

Two independent reviews (transfer engine; session lifecycle and server) were run against Stages
21 to 24. Every finding they confirmed is fixed and has a regression test. The browser scenarios
among those tests were each also run against a copy of the client with the one fix removed, and
fail there, so they test what they claim to. Two fixes for things the reviews suspected but could
not confirm have no automated test: several files dropped at once (see "Not Verified") and relay
settings moving into the link's fragment (checked by hand in Chrome). What the reviews raised and
is **not** changed is listed under "Known Limits".

Stage 26 was not reviewed independently. It was checked this way instead:

- Its browser scenarios were run against copies of the released client with one safeguard removed
  each. All thirteen removals make the scenario that covers them fail. With the same-device check
  removed, the passphrase check alone still kept a paused transfer from a device that could not
  prove the passphrase.
- The new scenarios were repeated to look for failures that depend on timing: none in more than
  thirty runs.
- The change was read through again after the tests passed, and the paused state was looked at on
  a phone-sized and a desktop-sized screen.

One defect got past all of that and was found after release, by CI failing on a commit that
changed only a text file. A slow receiver can still be writing a file after the sender has
handed all of it over; if the link dropped then and came back before the receiver had finished,
the continuation was refused, or saved as a second copy, while the first attempt completed the
file. The twelve-file scenario could hit this, but only when the reconnect was faster than the
receiver, which is why it had passed some fifty times. It is fixed (one receive loop per file:
a continuation waits for an earlier attempt), has a scenario that forces it
(`resume-slow-receiver`), and that scenario fails with the fix removed. The same investigation
found that a refusal arriving after the sender had handed a whole file over left it labelled
"sent"; fixed and tested in `download-mode`.

CI failed twice more after that, both times in a test. `sender-close-mid-transfer` destroyed
the sending page and allowed 20 seconds for the receiver to end the transfer. A destroyed page
may get out its goodbye and its close, only the goodbye, or nothing, and the last two take the
receiver about 16 seconds or, by design, two minutes (see "Known Limits"). All three were
reproduced on two CPUs. The test now checks the page's own way out strictly, accepts each
designed outcome of a destroyed page, and still fails with the goodbye removed.

Then `connect-disconnect-cycles` failed once: the second of five connections between the same
two pages did not open within 20 seconds. That one is not explained. More than 800 cycles on
one machine, with and without load, did not reproduce it, and the suite now prints what every
open page believed when a wait times out, so the next occurrence can be read. The app was not
changed for either.

Stage 27 was not reviewed independently either. Nine parts of it were removed one at a time
in a copy of the client. Seven removals make a test fail. Two do not: the "Paused" label for
a connection that is being restored while some file is not itself paused, and forgetting a
transfer that was cut off before it started. Both are tested as logic in `tally.test.js`;
nothing tests that the app calls them. The browser scenario was repeated nine times, three at
a time on two CPUs, without a failure, and the line was looked at on a phone-sized and a
desktop-sized screen. Looking at it is how the first version was found to be wrong: the
sender counted what it had handed to the connection and read 96% while the receiver had 13%.

Tests, reading and screenshots found these defects before release, all fixed: the sending device
did not request the wake lock; a signaling socket that closed during a reconnect ended the
session; paused transfers were hidden while reconnecting; a paused transfer would have continued
to a different device that joined the room; a paused row showed bytes sent instead of bytes
confirmed. Two more were fixed from reading alone and have no test of their own: a paused
transfer could be lost if the link dropped again in the instant it restarted, and a file cut off
before its first byte left an "aborted" row behind.

## Gates Run On 2026-11-28

Linux, Chrome 149. Node 22.22 unless noted. Every row was run on the code of the day's last
change (Stage 27, the line for a whole batch), except the rows that say otherwise.

| Gate | Command | Result |
|---|---|---|
| Zero-memory scan | `npm run scan` | pass (Node 22 and Node 20) |
| Engine + server tests | `npm test` | pass (Node 22 and Node 20) |
| Fast E2E | `npm run e2e:fast` | pass (Node 22 and Node 20) |
| Full E2E | `npm run e2e` | pass, 58 scenario checks (9 of them Stage 26, 1 Stage 27), 225 s |
| Layout gate | `npm run e2e:mobile` | pass: 5 widths up to 768 px with a two-device session, which now includes the overall line on both devices, and the landing page alone at 900, 1024, 1180, 1280 and 1440 px |
| Performance, 100 MB | `npm run e2e:perf` | pass: peak heap growth about 2 MB, back to baseline after GC, peak `bufferedAmount` 3.0 MB |
| Soak | `npm run e2e:soak` | pass: 60 s idle session then a 10 MB transfer; 20 connect/disconnect cycles with every session collectible |
| Cross-browser | `npm run e2e:cross-browser` | pass: Chromium 149, Firefox 141, WebKit 26.0 in all 6 pairings, both directions, SHA-256 verified |
| TURN relay | `npm run e2e:relay:required` | pass in CI on the code before Stage 27 (`relay-required` job, with a coturn service). Run locally against a coturn 4.6.2 container on 2026-11-27, before Stage 26 |
| Deployed-site smoke test, against a local `npm start` | `STAGING_BASE_URL=http://127.0.0.1:<port> npm run e2e:staging-smoke` | pass on 2026-11-27, before Stage 26 (3 checks) |
| Deployed-site smoke test, against the live site | `STAGING_BASE_URL='https://ephera.onrender.com' npm run e2e:staging-smoke` | pass after each of the three deploys on 2026-11-28 (3 checks: create and join, small transfer, receiver cancel). Not yet run for Stage 27: see "Still To Do" |
| GitHub `CI` | `fast-checks`, `full-e2e`, `relay-required`, `required-checks` | pass on the first two deploys of 2026-11-28. A run on a commit that changed only this file then failed in `full-e2e`, which is how the defect described under "Review" was found. On the third deploy, which fixed it, `fast-checks` and `relay-required` passed and `full-e2e` failed in a test, `sender-close-mid-transfer`. Of the two runs after that, on commits that changed no application code, one passed and one failed in `connect-disconnect-cycles`, which is not explained (see "Review"). The commit after those, which reworked the first of those tests and added the page-state printout, passed. Not yet run on Stage 27 |

Also checked, outside the gates:

- Accessibility pass over nine dashboard states at 1280 px and 390 px (before Stage 25, which did
  not change the layout): every control has an accessible name and a visible focus ring, no text
  below WCAG AA contrast, touch targets of at least 24 px. A scripted check, not a formal audit.
- The intro is visually unchanged. The landing page changed on 2026-11-28 in two ways: two
  labels that predated the relay, and its layout between 900 and 1279 px, where cards were
  squeezed until text overlapped and left them (see `CHANGELOG.md`). Outside that range it is
  as it was: at eight widths from 360 to 1920 px the position and size of every element in the
  page flow were compared with the previous version, and none differs. The layout gate now
  covers the range. The checked-in landing bundle is byte-identical to a fresh build of its
  source.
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
- **A real network change.** Resume is tested by closing the data channel, and the signaling
  socket with it, from a test hook. A phone actually moving from Wi-Fi to mobile data, where the
  browser takes seconds to notice, has not been tried.
- **A real screen.** The wake lock is tested against a stand-in for the browser's API. That a
  phone's screen really stays on during a transfer has not been checked on a device.
- **Resume across browser engines.** The resume scenarios run in Chromium. Firefox and WebKit
  ran the ordinary transfers of the cross-browser gate on this code, not a dropped connection.
- **Why one connection did not open in CI.** `connect-disconnect-cycles` failed once on
  GitHub's runner and never on this machine; see "Review".

## Still To Do

Done on 2026-11-27 and three times on 2026-11-28 (Stage 26; the landing page's labels and
hero; the fix for a file still being written when the link dropped, with the landing page
between 900 and 1279 px): `main` pushed and deployed by Render, the files the site serves
compared with this repository, the smoke test run against the live site, and the `CI`
workflow checked on the deployed code (for the last of these, see the `CI` row under "Gates").

0. Deploy Stage 27 (the line for a whole batch), then compare the files the site serves with
   this repository, run the smoke test against the live site and check that `CI` passes on it.
1. One manual session on real hardware: a phone on mobile data and a laptop on Wi-Fi, in both
   directions, including Safari on iOS in download mode, a folder sent to Chrome on Windows, and
   several files dropped at once.
2. In the same session: send a large file and switch the phone's network off for a few seconds
   mid-transfer (both pages should say "Reconnecting…" and the file should continue), and leave
   the phone untouched during a long transfer to see that its screen stays on.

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
- **Resume needs both pages to stay open.** A transfer cut off by a dropped connection continues
  from where it stopped once the two devices are connected again (Stage 26), within two minutes
  for the connection and ten minutes per file. Reloading or closing either page loses it, because
  nothing is stored. A browser may still suspend a page it has put in the background; the screen
  wake lock only prevents the screen from locking.
- **A device that vanishes is noticed after about 16 seconds.** A page that closes normally
  closes its connection, and the other device knows at once. When it is killed, or its network
  is cut, nothing arrives: the browser reports the connection as interrupted after about 5
  seconds, and the app gives it 10 more to recover before it says the connection was lost. A
  goodbye relayed by the signaling server does not shorten this, because the server is not
  trusted to end a connection that is open between the two devices.
- **The line for a whole batch counts what is confirmed.** On the sending device a batch of
  files smaller than about 3 MiB each moves one file at a time, because each is confirmed in
  full by its receipt. There is no estimate of the time remaining.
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
