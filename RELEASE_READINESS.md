# Ephera Release Readiness

Date: 2026-11-28  
Scope: the whole application (transfer engine, signaling and app server, dashboard)  
Previous checkpoint: 2026-03-09 (backend only)

## Summary

Status: **LIVE.** Deployed to `https://ephera.onrender.com` on 2026-11-27; Stage 26 (resume
and the screen wake lock) followed on 2026-11-28, then two corrections the same day: the
landing page's labels and hero, and a fix for a resume defect together with the landing page
between 900 and 1279 px. Stage 27 (one line for a whole batch of files) was that day's fourth
deploy, and Stages 28 and 29 (what the page says while files move; the front door) its fifth.
A sixth followed within the hour: a corrected comment in the code, which came with a fix to a
test (see the `CI` row under "Gates"). Stage 30 (what search engines can read) came that
evening; every gate below was run on it before it was pushed. Stage 31 (Ephera can be
installed as an app) came after it; the rows under "Gates" that name Stage 31 were run on it
before it was pushed. Stage 32 (nearby devices, messages, thumbnails, the security code, and
the speed and time left) followed on 2026-12-16, with the same rule for the rows that name it,
and Stage 33 (accept or decline each batch, join codes, and a lost device noticed in seconds)
the same day, with the same rule again, and Stage 34 (several devices at once) after it, with
the same rule. Stage 35 (where a photo or video was taken, removed before it is sent; alerts
when something arrives; the site moved to Cloudflare; and a public check that it serves this
repository) came next, with the same rule. Since Stage 35 the public site is
`https://ephera.pages.dev`, and the old address sends every request there.

Everything below describes the code in this repository, and the public site serves it: after
each of the six deploys of 2026-11-28 the client files it serves were compared with this
repository byte for byte (33 of 33 after the last), and the smoke test passed against it. The
version replaced on 2026-11-27 could be stopped by a single malformed request or WebSocket
frame (see the first two items below).

Since Stage 35 anyone can check that: `node scripts/verify-live.cjs https://ephera.pages.dev`
fetches every file the site serves and compares it, and the page's security headers, with the
newest commits here, and the `Live check` workflow on GitHub does the same every hour. After
the Stage 35 deploy (`1bdf984`) it passed against the site on Cloudflare: all 48 files and the
headers the same. In the first minute after the deploy two of the files answered 404; checked
again, they matched. After the move to `https://ephera.pages.dev` (`2a8c47f`) it passed there:
all 48 files and the headers the same, on this machine and in the workflow on GitHub. After
the second Search Console tag (`093cc1a`) it passed again, as did the smoke test and every job
of `CI`. So did `19c0d62`, whose second block of structured data, saying Ephera is a free web
app, is gone again: Google expects user ratings or reviews with it, and Ephera collects neither.
After `53dc84d`, which took that block out, it passed again (all 48 files and the headers), as
did the smoke test and every job of `CI`.

Stage 36 (connecting without internet: two devices on one network swap QR codes in place of
the server) follows, with the same rule for the rows that name it. It went first to a test
address, `https://offline.ephera.pages.dev`, which Cloudflare keeps out of search results
(`X-Robots-Tag: noindex`). There the live check passed (all 49 files and the headers), as did
the smoke test, and in Chromium, Firefox and WebKit all 9 pairings connected by codes alone,
sent a file each way (SHA-256 verified), and made no request and opened no socket once a code
was shown. Then it went to the public site as `305955f`. Only the files were deployed: the
Worker has not changed since Stage 35, and deploying it again would have ended open rooms. In
the first minute some files were still the old ones; checked again, all 49 files and the
headers matched, and the smoke test passed. In `CI`, `full-e2e`, `relay-required` and
`cloudflare` passed, and `fast-checks` failed in the layout gate, in a check Stage 36 added:
that Create a room ends on the first screen at 320 px wide. With DejaVu Sans, the default font
of GitHub's runner, it ends at 978 px of 900, and it did before Stage 36 too (measured on both,
in the same place). The check now asks what it was there for: that connecting without
internet comes after both choices. With that fixed (`dab85d2`), every job of `CI` passed.

Stage 37 (quantum-safe keys, a fingerprint for every file, hiding this device's address and
taking the hidden details out of files) followed on 2026-12-17, with the same rule for the rows
that name it. After its deploy (`d64a622`) the live check passed: all 57 files and the headers
the same. The smoke test passed against it, and every job of `CI` passed on it (`fast-checks`,
`full-e2e`, `relay-required` and `cloudflare`).

Stage 38 (invite links a server cannot fake, checking the connection by camera, photos and
messages to see once, a page that clears itself, and files that are not what their names say)
followed the same day, with the same rule for the rows that name it. On the test address and
then after its deploy (`22eeb64`), the live check passed (all 58 files and the headers the
same) and so did the smoke test. In `CI`, `full-e2e` and `cloudflare` passed, and
`fast-checks` and `relay-required` failed in `invite-link`, at the same check: the test
refused a device that cannot check the link and expected the passphrase to be still
unconfirmed, where on GitHub's runners it was confirmed first. The app was right, as sending
stayed blocked; the test now waits for the passphrase to be confirmed and then checks that
nothing can be sent (`661ccd3`, five runs in a row here), and every job of `CI` passed.

Stage 39 (the landing page brought up to date with the app and compared with the real
alternatives, a calmer look for it with cards, motion and the four steps of a file's journey,
and a tidier first screen on the dashboard) follows on 2026-12-18. Nothing about how files travel changes;
its gates are under "Gates". It went live on 2026-12-19 (`f8fcad4`): the live check passed
(all 58 files and the headers the same) and so did the smoke test. In `CI`, `fast-checks`
failed at one check of the layout gate: at 390 px, on the runner's wider fonts, the example
of two screens sat mostly below the first screen, so it rightly stayed still while the test
waited for it to move. The test now brings it into view first (`d47b031`), and every job of
`CI` passed.

Stage 40 (a photo, a video or a voice note made in the page, black out and crop before
sending, a quick exit, the security code as four words to say on a call, hidden file names, a
file's fingerprint checked on its own, and a light look that follows the device) follows on
2026-12-19. No message between devices changes; its gates are under "Gates". It went live on
2026-12-19 (`8a17ed7`): the live check passed (all 61 files and the headers the same), so did
the smoke test, and every job of `CI` passed.

Stage 41 (pause, a speed limit, a batch downloaded as one zip, and a picture of a file's
journey that shows any device sending to any device) follows on 2026-12-19. One message
between devices is added, a pause notice over the connection, which an older device ignores;
its gates are under "Gates". It went live on 2026-12-19 (`9b34b78`): the live check passed (all
63 files and the headers the same), and so did the smoke test. One job of `CI` failed at first:
in the full E2E's connect-and-disconnect cycles, Chromium refused its own connection setup twice
in a row, where the app tried again only once. Run again, every job passed, and Stage 42 tries
up to twice.

Stage 42 (the whole page in Hindi, chosen by the browser or the address, with a switch; a top
bar that fits from the smallest phone up; and Advanced settings and diagnostics brought up to
date) follows on 2026-12-19. No message between devices changes; its gates are under "Gates".
It went live on 2026-12-19 (`4dbc19d`): the live check passed (all 65 files and the headers the
same), and so did the smoke test. One job of `CI` failed: the layout gate found the top bar on
three rows at 320 px. GitHub's runner has no font for Hindi and drew the switch's "हिन्दी" as a
box per letter, 76 px wide where a phone's font takes 50. On this machine with only the DejaVu
fonts the gate failed the same way, and with Noto Sans Devanagari added it passed. Every phone
and computer has a font for Hindi, so the runner now installs Android's before the layout gate,
and with it every job of `CI` passed (`45c0c40`).

Stage 43 (Ephera's own relay, for two devices that cannot reach each other directly, sealed so
that it cannot read what it carries; Hide my address with no TURN server of one's own; and
Cloudflare's STUN server in place of Google's) follows on 2026-12-19. Every frame between
devices stays as it was; what is new passes between a device and the rooms (asking for the
relay, and its ticket) and between a device and the relay. Its gates are under "Gates". It went
live on 2026-12-20 (`ce27455`), and the Worker's TURN setting (`ICE_SERVERS_JSON`) was deleted:
the live check passed (all 66 files and the headers the same), and so did the smoke test. The
first runs of the relay's checks on the live site found the rooms still answering with the old
code: since 2026-10-30 Cloudflare gives a busy Durable Object up to five minutes before it takes
new code. Once those had passed, the fallback, the drop and a hidden address from either device
all went through the relay, and every job of `CI` passed.

Stage 44 (a Privacy page and Terms of use, in English and Hindi, linked from the dashboard and
the landing page) follows on 2026-12-20. Nothing that passes between devices or servers
changes; its gates are under "Gates".

Stage 45 (a sealed file, locked with seven words on the device and sent any way at all; Show
only for videos, recordings and texts as well as photos; and Show my screen, live, to a device
that presses Watch) follows on 2026-12-23. A sealed file never reaches a server. Between
devices, the new kinds to see once go only to a device that offers `view-media-v1`, and the
screen's messages only to one that offers `screen-v1`; everything else stays as it was. Its
gates are under "Gates". It went live on 2026-12-23 (`a9efc9e`). Only the files were deployed:
the Worker had not changed. The live check passed (all 70 files and the headers the same), and
so did the smoke test and every job of `CI`.

Stage 46 (Talk live, a call between two connected devices; a sealed note, locked with seven
words into a link; and Tor Browser, or any browser without WebRTC, through Ephera's relay)
follows on 2026-12-23. A call's messages go only to a device that offers `call-v1`, and a
sealed note never reaches a server. The rooms answer a visit through Tor with `nearby-off`, so
the Worker changes as well as the files. Its gates are under "Gates". It went live on
2026-12-24 (`d8c06cb`), the Worker as well as the files. The live check passed (all 72 files
and the headers the same), and so did the smoke test and every job of `CI`.

Stage 47 (Talk live and Show my screen in a card of their own, Live, which says why a button is
off) follows on 2026-12-24. Nothing that passes between devices or servers changes; its gates
are under "Gates". It went live on 2026-12-24 (`dc07fc5`). Only the files were deployed: the
Worker had not changed. The live check passed (all 72 files and the headers the same), and so
did the smoke test and every job of `CI`.

Stage 48 (the Live card waiting, greyed out, before a device is connected; messages moved into
it; where a browser cannot show its screen live, a recording of it sent to be seen once; motion
across the app; a warmer light mode; a section on Live on the landing page; the landing page's
bar keeping its words whole on a phone; and a screen or a camera that WebKit left blank now
drawn) follows on 2026-12-24. A recording goes as any video to see once does; the request for a
whole frame is all that is new between devices, and nothing changes between devices and
servers. Its gates are under "Gates". It went live on 2026-12-24 (`20477b5`). Only the files
were deployed: the Worker had not changed. The live check passed (all 72 files and the headers
the same), and so did the smoke test and every job of `CI`.

Stage 49 (calls and screens through Ephera's relay; a screen's sound, in Chrome and Edge; calls
of several devices; and the sound of a call in packets of one size, with no loudness beside
them) follows on 2026-12-25. What is new passes between the devices, inside the connection they
have, and goes only to a device that offers `live-relay-v1` or `group-call-v1`; nothing changes
between devices and servers. Its gates are under "Gates". It went live on 2026-12-25 (`e9d66fc`).
Only the files were deployed: the Worker had not changed. The live check passed (all 77 files and
the headers the same), and so did the smoke test, a call through the relay between Chromium and
Firefox, and every job of `CI`.

Stage 50 (the landing page and the intro drawn afresh: the page opens with its promise, "Nobody in
between.", and two devices beside it show files, messages, a call and a shared screen in turn; a
comparison of eleven questions and a list of everything Ephera does; the full guide set out again;
the dashboard's cards on one grid, level in every state; a button that goes to what has arrived out
of view; plain words in what the dashboard says; bars that need no blur; a message where a part of
the app did not arrive; and Hindi hints in the fields) follows on 2026-12-26. Nothing that passes
between devices or servers changes, so only the files are deployed. Its gates are under "Gates".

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
- That line is on the first screen, under the title, and there for a single file too. The
  sending bar keeps moving until a file is confirmed. Rows use plain words. The encryption
  card folds once it is verified (Stage 28).
- Two things the page said that were not true are fixed (Stage 28): "Connected directly" for a
  session that goes through the relay, and a title such as "Done" while a file that had been
  handed over was still on its way. With the second, the screen wake lock was let go early.
- The landing page says what the app is and does, in about a quarter of its former length, and
  no longer says that an interrupted file has to be sent again or that there is no relay. The
  intro opens by itself once the page is there. A join link downloads 145 KB instead of 278 KB;
  the landing page and the QR libraries are fetched by the visits that use them. The site
  serves its own two fonts, has a proper title, icons and a card for shared links, and says
  so when JavaScript is off (Stage 29).
- Search engines can read the landing page without running it: it is part of the page's HTML,
  which the landing page's script takes over in the browser. They are shown the landing page,
  as a person is, where automated browsers used to be sent to the dashboard. The site has
  `robots.txt`, `sitemap.xml`, its name as structured data, and an IndexNow key; join links ask
  not to be kept in an index. On a join link the dashboard now shows at once, where an empty
  area a screen tall used to stand above it until the app's script had run. One box on the
  landing page says what it means: "Limits". A second deploy that evening added a table that
  compares Ephera with Bluetooth, AirDrop and Quick Share, and upload links (Stage 30).
- Ephera can be installed as an app: Chrome and Edge on a computer and Chrome on Android
  install it, Safari adds it to the Home Screen or the Dock. It opens in a window of its own,
  on the dashboard, and is otherwise the website: no service worker, nothing kept. "Install
  app" appears while the browser offers it, except on phones and while a room is open
  (Stage 31).
- Nearby devices on the same network find each other and connect when one accepts, with a
  security code on both screens; text and links go as messages; pictures show thumbnails;
  the line at the top gives the speed and the time left (Stage 32).
- The receiving device sees each batch first, with names, sizes and pictures, and accepts or
  declines it; a device that joins can type a short code instead of opening a link, checked
  between the two devices with CPace, so the server never sees the part that matters; a
  device that vanishes is noticed in about 4 seconds instead of 17 (Stage 33).
- The device that made a room connects to up to eight others at once and sends to the ones
  it ticks; each can send back, and they never connect to each other (Stage 34).
- Where a photo or video was taken is removed before it is sent, in place, without touching
  the picture, unless a box is unticked. The receiving device chimes, vibrates on Android,
  counts what arrived in its tab's title and, if allowed, shows a pop-up that names nothing.
  The site runs on Cloudflare's free plan, which does not sleep, and anyone can check that it
  serves this repository byte for byte (Stage 35).
- Freeze notes exist through Stage 35.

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

After the release of Stages 28 and 29, `full-e2e` failed twice on a commit that changed only
this file, once in each of two attempts, in two different places.

- `signaling-restart` did not connect. The printout showed what the earlier failure could not:
  the joining page logged "Could not apply the other device's connection description" 38 ms
  after it joined, and ended the attempt. The browser's own error was not kept. It is not
  explained, and 120 connections made three at a time on two CPUs did not reproduce it. The
  suite now keeps the browser's error for every failed connection step and prints it with the
  page state, so the next occurrence names it.
- `resume-slow-receiver` found that no continuation had waited for a first attempt, the check
  that the run tested what it is for. Every other check in it passed: each file confirmed once
  and saved once. Reproduced here with three runs at once on two CPUs, in 2 of 9 runs: the
  page that drops the link was busy and acted on it two to three seconds late, and the run
  became an ordinary resume: the receiver continued each file from what it had, instead of
  waiting for a first attempt. Stage 27 misses it the same way under that load, less often: 1
  of 19 runs, against 5 of 13 for Stage 28; why Stage 28 makes it likelier was not
  established. The scenario now runs again when that happens, up to three times, and every run
  must pass every check. Under the same load it passed 9 of 9, one of them on its second run,
  and with the Stage 26 fix it guards removed it still fails.

Stage 27 was not reviewed independently either. Nine parts of it were removed one at a time
in a copy of the client. Seven removals make a test fail. Two do not: the "Paused" label for
a connection that is being restored while some file is not itself paused, and forgetting a
transfer that was cut off before it started. Both are tested as logic in `tally.test.js`;
nothing tests that the app calls them. The browser scenario was repeated nine times, three at
a time on two CPUs, without a failure, and the line was looked at on a phone-sized and a
desktop-sized screen. Looking at it is how the first version was found to be wrong: the
sender counted what it had handed to the connection and read 96% while the receiver had 13%.

Stage 28 was not reviewed independently either. Thirteen parts of it were removed one at a
time in a copy of the client, and each removal makes a test fail. One did not at first: the
counting of ACKs that arrive after a transfer's last chunk. The test compared against a
figure the page had not repainted yet; it now waits for the repaint, and the removal fails
it. For the route, the relay gate ran against a coturn container on this machine: the page
said "Connected through a relay" in the relay-only scenario and "Connected directly" in the
others. Two of the defects fixed in this stage were found by looking, not by a test: the
stale title, while photographing a single file being sent, and the unconditional "Connected
directly", by reading the code that paints it. The landing page still described the app as it
was before Stage 26 in a few sentences (no resume, no relay); Stage 29 rewrote it.

Stage 29 was not reviewed independently either. Twenty-three parts of it were removed one at a
time in a copy of the client, from the retry after a failed fetch to the semi-bold font file
and the message shown without JavaScript, and each removal makes a test fail. One seemed not
to at first; it had been run while another experiment was changing the same copy, and run
again on its own it fails as it should. They were run in Chrome 149. Two of them, the
automatic second attempt and the new address for each attempt, matter only in a browser that
keeps a failed module as failed for the life of the page; Chrome 158 fetches it again by
itself, so there those two removals would go unnoticed. Looking found two defects the tests
had not: the small labels of the intro were drawn in a bold the browser faked, because only
the regular weight of their font was there, and a web address in the folded guide ran 7 px out
of its card on a 320 px screen. Both are fixed and both are now tested. The landing page was
compared with the proposal shown before it was built, every computed style of every element at
390 and 1440 px: the differences are the ones made since, and nothing else.

Tests, reading and screenshots found these defects before release, all fixed: the sending device
did not request the wake lock; a signaling socket that closed during a reconnect ended the
session; paused transfers were hidden while reconnecting; a paused transfer would have continued
to a different device that joined the room; a paused row showed bytes sent instead of bytes
confirmed. Two more were fixed from reading alone and have no test of their own: a paused
transfer could be lost if the link dropped again in the instant it restarted, and a file cut off
before its first byte left an "aborted" row behind.

## Gates Run On 2026-11-28 and 2026-12-16

Linux, Chrome 149. Node 22.22 unless noted. Every row was run on Stage 30 (what search engines
can read), except the rows that say otherwise. On Stage 31 (installable as an app) these were
run again and passed, on Node 22: the zero-memory scan, `npm test`, the fast E2E (32
scenarios), the full E2E (58 scenarios and the GC check), the layout gate with its new install
checks, and the cross-browser gate (the front door in each engine and all 6 pairings). Three
of Stage 31's safeguards were removed in turn (the button hidden while a room is open, hidden
on phones, and an icon of the size the manifest names), and each removal was caught.
On 2026-12-16, on Stage 32 (nearby devices, messages, speed and time left, thumbnails and the
security code), these were run again and passed, on Node 22: the zero-memory scan, `npm test`
with the new nearby tests of the page and the server, the fast E2E (36 scenarios), the full
E2E (62 scenarios and the GC check), the layout gate, the cross-browser gate, the relay gate
(62 scenario checks) and the 100 MB run (peak heap growth about 1.4 MB, within 0.3 MB of the
start after GC, peak `bufferedAmount` 2.9 MB). Five of Stage 32's safeguards were removed in
turn (the message marker in the sender's metadata, the receiver's two 64 KB limits on a
message, the line a received message shows, and the visitor's address behind Cloudflare), and
each removal was caught. The address fix, which followed the first deploy, was checked with
`npm test`, the scan and the fast E2E.
Later that day, on Stage 33 (accept or decline each batch, join codes, and a lost device
noticed in seconds), these were run again and passed, on Node 22: the zero-memory scan,
`npm test` with the new tests of the page and the server (CPace against the draft's test
vectors, join codes, offers, a connection that goes quiet, and a refused connection made
again), the fast E2E (43 scenarios), the full E2E (69 scenarios and the GC check), the layout
gate, the cross-browser gate (three of its six pairings now join by code), the relay gate (69
scenario checks) and the 100 MB run (peak heap growth about 1.3 MB, within 0.3 MB of the
start after GC, peak `bufferedAmount` 2.8 MB). In scratch copies, 68 changes were made to
Stage 33's code in turn (in the offers, the quiet-connection check, the second try at a
connection, CPace, join codes and the server), and its tests caught 67. The 68th, reading bit
253 of a Legendre symbol in place of bit 254, changes nothing: the symbol is 1 or p - 1, and
both bits are set in p - 1 and clear in 1.
After that, on Stage 34 (several devices at once), these were run again and passed, on Node
22: the zero-memory scan, `npm test` with the new tests of the server (seats added and taken
back with their codes, guests that reach the owner only, removals, and a host that keeps a
room it added devices to, while a room of two still passes to its guest), the fast E2E (44
scenarios), the full E2E (70 scenarios and the GC check; the new one puts four devices in a
room), the layout gate, the cross-browser gate, the relay gate (70 scenario checks) and the
100 MB run (peak heap growth about 1.1 MB, 0.32 MB over the start after GC, peak
`bufferedAmount` 3.1 MB). In scratch copies, 32 changes were made to Stage 34's code in turn
(in the server's seats, join codes, signal routing, removals and the host's return, and in
the page's device list, signal routing, seats, removals and Send), and its tests caught 31.
The 32nd lets a join code into a room with no free seat, which cannot happen while every way
a room fills takes its code back; the tests check each of those ways.
Then, on Stage 35 (location removed before sending, alerts, Cloudflare and the live check),
these were run again and passed, on Node 22: the zero-memory scan, with a new rule against
Cloudflare's storage; `npm test` with the new tests of the page and the server (location
removed from each format, TIFF in both byte orders, and from damaged, unreadable and oversized
files; the alerts; the live check against a repository made for the test; and the old address
moving on); the full E2E (72 scenario checks and the GC check; the two new ones send a photo
with a GPS position, ticked and unticked, and count a message and a file that arrive while
nobody looks); the layout gate; the cross-browser gate; the relay gate (73 scenario checks:
the full list's 72 and `relay-runtime-config`); the 100 MB run (peak heap growth about 1.5 MB,
within 0.26 MB of the start after GC, peak `bufferedAmount` 2.9 MB); and the Cloudflare copy
(see its row). Pillow, an image library that is not Ephera's, read JPEG, PNG, WebP and TIFF
files before and after: the GPS block was gone, the camera's make was still there, the pixels
were identical, and 41 to 45 bytes had changed in each. In scratch copies, 32 changes were made
to the location and alert code in turn, and 7 to the live check and the old address's
redirect; after tests were added for the ten that the first passes missed, the tests caught
all 39.

Then the site moved from the Worker's own address to `https://ephera.pages.dev`: Cloudflare
Pages serves the files and passes the four paths of the app server to the Worker, which
refuses a signaling socket that comes without the visitor's address. These were run again and
passed: the zero-memory scan, `npm test`, the landing page's HTML check, the layout gate (the
page's head names the new address) and the Cloudflare copy, now with Pages in front (see its
row).

Then, on Stage 36 (connecting without internet), these were run again and passed, on Node 22:
the zero-memory scan; `npm test`, with the new tests of the codes (a code read back gives the
exact description the browser is handed, and 26 kinds of bad code are refused); the fast E2E
(46 scenarios; `forged-message` now also checks that a room ignores app frames); the full E2E
(72 scenario checks and the GC check); the layout gate, whose start-page check now asks that
connecting without internet comes after both choices and the page is under 2,800 px (at 320 px
wide it is 2,460, and 2,554 with DejaVu Sans); the cross-browser gate, whose front door now expects the QR libraries to be fetched
once the connect screen is up; the Cloudflare copy's tests; the relay gate (73 scenario checks); and the 100 MB run
(peak heap growth about 1.4 MB, within 0.18 MB of the start after GC, peak `bufferedAmount`
2.8 MB). One fast E2E run failed in `resume-many-files`, where the device that made the room
never started the connection after the other joined, with no error on either page; the two
runs after it passed. The new gate, `npm run e2e:offline`, passed in all 9 pairings of
Chromium, Firefox and WebKit (both directions, SHA-256 verified, a cut-off file continued
after a second swap of codes, and Leave), and in each engine with the network switched off;
then again with every device's address hidden behind a `.local` name, as browsers do by
default, where Firefox on this machine cannot look up those names and the second device's
code was made again before it connected. In scratch copies, 24 changes were made to Stage
36's code in turn; the tests caught 16, and 21 after tests were added. Of the three left, one
is the 2,048-character limit, which no valid code comes near; one is the short wait that lets
the goodbye reach the other device, which only matters on a slow network; and one ends a
failed attempt at once in place of the 3 s the connection takes to give up by itself.

Then, on Stage 37 (quantum-safe keys, a fingerprint for every file, hiding the address,
taking the hidden details out of files, and dropping files anywhere on the page), these were
run again and passed, on Node 22: the zero-memory scan; `npm test`, with the new suites
(ML-KEM-768 against NIST's ACVP vectors, the quantum-safe link with known answers, SHA-256
against FIPS 180-4's vectors, and the photo and video, PDF and Office cleaners); the fast E2E
(51 scenarios); the full E2E (77 scenario checks and the GC check); the 100 MB run (peak heap
growth about 1.1 MB, within 0.3 MB of the start after GC, peak `bufferedAmount` 2.9 MB); the
soak; the relay gate (79 scenario checks, `hide-address` among them); the cross-browser gate,
where every pairing of Chromium, Firefox and WebKit agrees quantum-safe keys; the offline
gate, where the file that was cut off has one fingerprint on both devices; the layout gate,
also with DejaVu Sans; the Cloudflare copy's tests and its remote E2E (8 fast, 50 full); and
the landing page's HTML check.

Found on the way and fixed: WebKit on Linux exports an X25519 public key that is not the one
it derives with, so Chromium and WebKit never agreed a key (the public key is now worked out
from the private one; RFC 7748's vectors pass in all three engines); the fingerprint worker
was fetched with the first file, too late once the server was gone (it now starts with the
connect screen); and a guest that typed a wrong join code sent passphrase proofs the host
derived ahead of the code's seal, so in 2 runs of 5 the host saw it leave before it could say
the code was wrong (6 of 6 after). A file dropped beside the send box was opened by the
browser in Ephera's place, ending the session; the page now takes it. `forged-message` now
uses a sender from before Stage 37, as its tamper needs metadata in plaintext, which two
current devices no longer send. Two runs of the offline gate each failed in one pairing on a
message the browser logs by itself: WebKit's "Error sending binary data through
RTCDataChannel.", for a send that failed underneath once the other device had gone (a probe
sent 400 frames past WebKit's 16 MB queue, each `send()` in a `try`: none threw, and the same
page error appeared), and Firefox's "The connection to ws://…/signal was interrupted", its
other wording for the server the test stops. The error watcher now leaves out the first from
WebKit only, and the offline gate the second with the first. With both left out, the offline
gate passed twice in a row, all 9 pairings each time, and the cross-browser gate passed again.

In scratch copies, 10 changes were made to the key, fingerprint and hiding code in turn; the
tests caught 4, and all 10 after tests were added (known answers for the link secret, a copy
whose fingerprint differs, and a STUN server that hiding has to leave out). All 9 changes made
to the dropping code were caught. The cleaners were checked the same way as they were
written: all 20 changes to the photo and video cleaner, and all 26 to the PDF cleaner, were
caught.

Then, on Stage 38 (invite links a server cannot fake, checking the connection by camera,
photos and messages to see once, a page that clears itself, and files that are not what their
names say), these were run again and passed, on Node 22: the zero-memory scan; `npm test`, with
the new suite for the file check and new cases for the link's own run of the join-code check,
the link's secret in an invite, and metadata to see once; the fast E2E (56 scenario checks);
the full E2E (82 scenario checks and the GC check), five of them new: `invite-link`,
`scan-check`, `seen-once`, `forget` and `disguised`; the 100 MB run (peak heap growth about
1.0 MB, 0.2 to 0.3 MB above the start after GC, peak `bufferedAmount` 2.9 MB); the soak; the
relay gate (84 scenario checks); the cross-browser gate; the offline gate, all 9 pairings; the
layout gate, also with DejaVu Sans; the Cloudflare copy's tests and its remote E2E (8 fast, 55
full); and the landing page's HTML check. Then two devices on this machine were used as people
use them: the guest opened the invite link as it came, the link check passed on both devices,
and its secret never reached the server and was gone from the address bar; a photo and a
message were seen once and kept nowhere; two disguised files were held while a plain one
downloaded; and the page, left unused, warned and then cleared.

Found on the way and fixed: the link's secret was taken out of the address bar before it was
read, so the check never started (it is now read first); a message to read once lost that mark
when its metadata was written; a photo to see once could be sent before its hidden details were
taken out (it now waits, like any file); the warning before clearing went away as the pointer
moved to its button; and clearing left the page part-way down.

Then, on Stage 39 (the landing page brought up to date and compared with the real
alternatives, a calmer look for it with cards, motion and the four steps of a file's journey,
and the dashboard's first screen tidied), these were run again and passed, on Node 22: the
zero-memory scan; `npm test`; the layout gate, with its new checks (the steps beside their
heading, three groups of promises, twelve fixes, the new headings in the HTML, the
comparison's seven columns and eight rows and its fold on a phone, and choosing a step of a
file's journey), and again with DejaVu Sans; the fast E2E (56 scenario checks); the full E2E (82 scenario checks and the GC
check); the cross-browser gate; the offline gate, all 9 pairings, with Connect without
internet now under Start a room on a wide screen; the Cloudflare copy's tests; and the
landing page's HTML check. Every statement on the page was checked against the app's labels
and code, and every answer in the comparison against each service's own site, help pages or
code, on 18 December 2026. Found on the way: "ML-KEM-768" broke at its hyphen at 1440 px; it
now cannot. The cards' stagger, first written as style attributes, was refused by the page's
security policy; it is in the style sheet. And the Play button of a file's journey took the
full width under 560 px, as the page's buttons do there, and squeezed its heading at 320 px;
the layout gate caught it.

Then, on Stage 40 (camera and voice, black out and crop, a quick exit, the security code as
four words, hidden file names, a file's fingerprint checked on its own, and a light look that
follows the device), these were run again and passed, on Node 22: the zero-memory scan; `npm
test`, with the word list's own test; the layout gate, with its new checks (the camera
window, the black-out window and the fingerprint panel at every width, and three promises
more), and again with DejaVu Sans; the fast E2E (57 scenario checks) and the full E2E (83
scenario checks and the GC check), each with the new `capture-and-tools`; the cross-browser
gate; the offline gate, all 9 pairings; the Cloudflare copy's tests; and the landing page's
HTML check. Found on the way: in the light look the headings kept the near-white the
landing page's style sheet gives the page, and were white on white; the dashboard now sets
its own. The camera window waited for the camera's first picture before its shutter worked,
so a camera that never sends one would have held it; it no longer waits. At 320 px in DejaVu
Sans the top bar took three rows with Quick exit in it and pushed the start screen past its
limit; below 430 px the mark now stands for the name. The fingerprint check first showed the
worker's answer as if it were text; the new scenario caught it. And the two new windows were
first overlays that Tab could leave; they are modal dialogs.

Then, on Stage 41 (pause, a speed limit, a batch downloaded as one zip, and a file's journey
from any device to any device), these were run again and passed, on Node 22: the zero-memory
scan; `npm test`, with the new tests of the pause, the speed limit and the zip (every entry
read back and its CRC checked); the layout gate, with its new step (a paused transfer under a
speed limit on both devices at every width, the pause button and the overall line inside the
screen), and again with DejaVu Sans; the fast E2E (58 scenario checks) and the full E2E (84
scenario checks and the GC check), each with the new `pause-speed-zip`; the cross-browser
gate; the offline gate, all 9 pairings; the Cloudflare copy's tests and its remote E2E (8
fast, 57 full); the 100 MB performance check (peak heap growth about 1.3 MB on the sending
page and 0.9 MB on the receiving one, back near the baseline after GC, peak `bufferedAmount`
2.9 MB); the soak; and the relay gate against a coturn container (86 scenario checks). The
scan, `npm test`, the fast E2E and the layout gate passed on Node 20 too. A check written for
this stage ran all 9 pairings of Chromium 149, Firefox 141 and WebKit 26.0: a limit set on the
receiving device alone, a limit on the sending one, a pause from each side with nothing coming
in, and a batch as one zip with names in three scripts, each file and CRC checked. A zip made
by `client/zip.js` with folders, an empty file and names in three scripts was also read by
Python's `zipfile` and Info-ZIP's `unzip -t`, every file the same. Found on the way: a paused
row first showed the share of this run, not of the file, for a file that had been continued;
it shows the file's. The receiving side's pause notice could still write over a row after the
file had arrived; it stops with the file. A session that ended while a batch waited for its
zip first gave back the batch's memory before the zip was made, and would have zipped a lone
file; a lone file is now handed over as it is, a zip being made is finished and handed over,
and a quick exit drops both. The speed limit lost the time by which each timer woke late, so
a limit on the receiving device came out well under what was chosen; a late wake is now made
up. A pause on the receiving device that outlasted the sender's two minutes for a receipt,
with the whole file already sent, made the sender say the other device did not confirm; the
wait starts again when the pause ends, and the new step of `pause-speed-zip` fails without
that. And the picture of a file's journey still showed only a laptop and a phone when it
stood still; a line under its title now says any device to any device. On the test address,
the same check found Firefox reporting a failed connection when a room was made while the
search for nearby devices was still connecting; the search is now let finish connecting and
then closed, and `nearby.test.js` checks it.

Then, on Stage 42 (the whole page in Hindi, a top bar that fits, and Advanced brought up to
date), these were run again and passed, on Node 22: the zero-memory scan; `npm test`, with the
new tests of the translation, an invite that says "Passphrase: none", a connection setup
refused twice, and an X25519 key the browser fails to make; the layout gate, with its new
`hindi` step (the landing page with everything open, the switch both ways, the dashboard and
the invite in Hindi at 320, 390 and 1280 px) and the top bar checked at every width in both
languages, and again with DejaVu Sans; the fast E2E (60 scenario checks) and the full E2E (86
scenario checks and the GC check), each with the new `advanced-panel` and `hindi`; every text
those two showed in Hindi (9,100 and 12,142), checked for English left in it, and none was but
names, numbers and what people typed; the cross-browser gate; the offline gate, all 9 pairings;
the Cloudflare copy's tests and its remote E2E (10 fast, 59 full); the 100 MB performance check
(peak heap growth about 1.1 MB on the sending page and 0.8 MB on the receiving one, back near
the baseline after GC, peak `bufferedAmount` 2.9 MB); the soak; and the relay gate against a
coturn container (88 scenario checks). The scan, `npm test`, the fast E2E and the layout gate
passed on Node 20 too. A check written for this stage ran all 9 pairings of Chromium 149,
Firefox 141 and WebKit 26.0: one page in Hindi by its address and the other by its browser's
language, no English sentence left on either, a file and a message called "Send" kept as they
were, an offer accepted in Hindi, and English and back in the middle of the session; Stage 41's
check passed again in all 9. Found on the way: with the switch in it, the top bar took a third
row at 320 px in DejaVu Sans, and from 561 to 700 px the connection's state was cut off; the
bar now has two rows up to 860 px and shorter words below 700 px. Connection details and the
live statistics had fallen behind the app: they spoke for one device of several, called a
connection without a passphrase "plain" and one not yet connected "mismatch", wrote the network
line four ways and left it blank after leaving, could come back a moment after being switched
off, and were in English only; the device lines also missed the route once found and a pause on
the other device. The browser check said "discard only" where files arrive as downloads, the
invite-link tick box warned of web server logs, which never see the part after the #, and the
copied invite said "plain mode". With several devices, one line came out half in English: a
template for "{0} files" matched it before the one for "{0}: {1}". An entry that leaves an
English phrase in a place now gives way to one that leaves none, and of the 17,088 texts the
E2E showed, that line is the only one that reads differently. A device's random id could hold
the word "a" and look like English to the language check; ids are now marked as names. And the
offline gate found WebKit on Linux failing to make an X25519 key about once in 230 tries (13 in
3,000, where Chromium and Firefox failed none), which left two such devices at "Not matching
yet" after a reconnect, though their passphrases matched. Every X25519 key is now made through
one function that tries again on that failure; in WebKit, 3,000 keys and 300 quantum-safe
exchanges then all succeeded, 8 refusals made good.

Then, on Stage 43 (Ephera's own relay), these were run again and passed, on Node 22: the
zero-memory scan; `npm test`, with the new tests of the relay's channel (its exchange, the
commitment, a record changed, dropped, repeated or reordered, and two sessions joined by a relay
in the middle, where nothing opens), of the desk and the relay on the server (tickets, the
waiting cap, the day's allowance, text refused, a message too large), and of `/relay` and
`/runtime-config` with and without `RELAY`; the layout gate, and again with DejaVu Sans; the
fast E2E (63 scenario checks) and the full E2E (90 scenario checks and the GC check), each with
the new `relay-fallback` (no direct route: the relay after the wait, and an 8 MiB file cut off
partway, finished on the relay with a new security code and the same fingerprint) and
`hide-address-ephera-relay` from either device (the device that hides sends no offer, answer or
candidate), and the full one with `relay-limit` (the day's allowance spent: the next two devices
are both told at once, and the host keeps its room); every text those two showed in Hindi
(9,239 and 12,331), checked for English left in it; the cross-browser gate, 9 pairings, 3 of
them with the address hidden and through Ephera's relay; the offline gate, all 9 pairings; the
Cloudflare copy's tests, with the relay pipe's own, and its remote E2E (11 fast, 62 full); the
100 MB performance check (peak heap growth about 1.4 MB on the sending page and 0.9 MB on the
receiving one, back near the baseline after GC, peak `bufferedAmount` 3.1 MB); the soak; and the
relay gate against a coturn container (92 scenario checks). The scan, `npm test`, the fast E2E
and the layout gate passed on Node 20 too, and the checks of Stages 41 and 42 again in all 9
pairings of Chromium, Firefox and WebKit. On a preview of its own, the site's `stage43` branch
with a Worker of its own (`ephera-preview`), the smoke test passed, and the fallback, the drop
and a hidden address from either device went through the relay on Cloudflare. Found on the
way: the relay's count for the day lived in the pipe's memory, and Cloudflare may put a quiet
pipe to sleep, which lost it; the count now goes with each socket, and a test that lets the pipe
fall asleep shows the allowance still ends. A device whose relay was refused waited out its own
deadline after the other had given up; both now stop at once. The footer and the landing page
still said that Ephera's server never receives a file; they now say what it does. With the
relay's sentence always shown, the start page at 320 px in DejaVu Sans was 2,872 px tall (as the
live site, with its TURN server, already was); the footer now says it all in two paragraphs, at
2,786 px. A test that needed a device that never connects asked only for a relay; Ephera's relay
now connects it, and on Node 20 did so before the test let go, so that test runs on a server
without the relay. Run locally, workerd ends a connection its Durable Object closed about ten
seconds later; Cloudflare itself does in about 50 ms, and Chromium reports the close after
about 2 s, once the connection has ended.

Then, on Stage 44 (the Privacy and Terms pages), these were run again and passed, on Node 22:
the zero-memory scan; `npm test`, with `/privacy` and `/terms` on the app server and nothing
near them; the layout gate, and again with DejaVu Sans, with the new pages' own checks (each at
320 and 1280 px, their own five files and nothing from another site, every tap target full
size, all of it in Hindi from the device or the switch, the tab's title too, links that keep the
language, light and dark, and the app's footer opening the Terms in a new tab in Hindi); the
fast E2E (63 scenario checks) and the full E2E (90 and the GC check); every text those two
showed in Hindi (9,099 and 12,242), checked for English left in it; the cross-browser gate and
the offline gate, all 9 pairings each; the checks of Stages 41 and 42 in all 9 pairings; the
Cloudflare copy's tests, now comparing `/privacy` and `/terms` with the app server, and its
remote E2E (11 fast, 62 full); the 100 MB performance check (peak heap growth about 1.1 MB on
each page, peak `bufferedAmount` 2.9 MB); and the soak. The scan, `npm test`, the fast E2E and
the layout gate passed on Node 20 too. The relay gate was not run again: nothing it covers
changed. On the site's `stage44` branch both pages were served byte for byte with the site's
headers, Cloudflare sent `/privacy.html` and `/privacy/` on to `/privacy`, and the smoke test
passed. Found on the way: in Hindi the Terms page's tab read "use · Ephera में से Terms", the
catalogue's "{0} of {1}" taking the title apart; the title has its own entry now, and the
check of English left reads the title too. A link that took the language along was written
back as a full address; it keeps the site's own path now. With the links a full tap tall, the
start page at 320 px is about 48 px taller, and the layout gate's limit moved from 2,800 px to
2,850 px.

Then, on Stage 45 (sealed files, Show only for more than photos, and Show my screen), these were
run again and passed, on Node 22: the zero-memory scan; `npm test`, with the sealed file's own
tests (an empty file, a small one, whole pieces and a few pieces and a bit, each sealed to the
expected size and opened byte for byte; two sealings of one file sharing nothing; the wrong
words, a changed byte, pieces dropped, repeated or swapped, a file cut short or made longer,
rounds out of range and a newer version each refused, the last two before any work; 200 sets
of words all different, read back however they are typed, and the misspelled ones named); the
layout gate, and again with DejaVu Sans, with the sealed file's sheet at every width (a file
chosen, and words typed to open one) and in Hindi, and a screen watched at every width; the
fast E2E (66 scenario checks) and the full E2E (93 and the GC check), among them a video, a
recording and a text seen once with nothing of them kept, a screen asked for first, watched
live and stopped from either side, and a file sealed and opened, in memory and to a file, with
every refusal said; every text those two showed in Hindi (9,426 and 12,337), checked for
English left in it; the cross-browser gate, all 9 pairings, each now also showing a screen
both ways (where WebKit shows its own, up to the picture going: its test build makes no frames
from a canvas) and through Ephera's relay not offering one; the offline gate, all 9 pairings;
the checks of Stages 41 and 42 in all 9 pairings, and a new one for Stage 45 in the 6 pairings
of two different engines: a file sealed in one and opened in the other byte for byte, and a
video, a recording and a text seen once; the Cloudflare copy's tests and its remote E2E (11
fast, 65 full); the 100 MB performance check (peak heap growth about 1.3 MB on the sending page
and 1.0 MB on the receiving one, back near the baseline after GC, peak `bufferedAmount` 2.95
MB); and the soak. The scan, `npm test`, the fast E2E and the layout gate passed on Node 20 too.
The relay gate was not run again: nothing it covers changed. Found on the way: a device being
offered a screen could offer its own on the same connection, which left the other's view open
with nothing in it; a connection now carries one screen at a time, and the button says why. A
second press while the browser's screen picker was open, or the other device leaving while it
was, could start a share with nobody to show it to; the second press now waits, and who is
left is checked after the pick. A sealed file chosen again, or the sheet closed, while the
first was still being read could be kept; it is let go now. In Hindi, "Seen once" for a video
took a photo's form; a video now says "Watched once". Under Playwright, WebKit skips a page's
init scripts when the page was opened by a link that ends in a fragment, so the test puts its
stand-in for the screen picker on the page itself; and Firefox starts a canvas at 320 by 180,
as it would a camera, so the test checks the picture's shape rather than its size. With the
sealed file's card, the start page at 320 px is 3,203 px tall in the system font and 3,276 px
in DejaVu Sans, and the layout gate's limit moved from 2,850 px to 3,350 px. In the run of
every gate, one pairing of the cross-browser gate failed (WebKit making the room, Chromium
joining): WebKit's press of Show my screen left no trace on either page. In about 450 pairings
run since, with logging and without, it failed once more, the other way round (Chromium's
picture not shown by WebKit within 20 s), and never again; the cause was not found in Ephera.
A failed check now also prints each page's screen button and the picture it is showing. Run
again, the gate passed in all 9 pairings.

Then, on Stage 46 (Talk live, sealed notes, and Tor Browser), these were run again and passed,
on Node 22: the zero-memory scan; `npm test`, with the sealed note's own tests (round trips at
every size, in Hindi and with emoji, each at the smallest size and with a new salt; the longest
link; and every refusal, a newer version and rounds out of range before any work), the rooms'
(a device marked as coming through Tor gets `nearby-off` and is shown to nobody; the mark
claimed from outside Cloudflare is ignored) and the Cloudflare copy's (a visitor's own
`Ephera-Tor` dropped; Cloudflare's own mark making `nearby-off`); the layout gate, and again
with DejaVu Sans, with the sealed note's window sealed and opened at every width and in Hindi,
and a call ringing and then live with both cameras on at every width, in English and Hindi,
never over the end of the page; the fast E2E (74 scenario checks) and the full E2E (101 and the
GC check), among them a call (asked first, with nothing sent; voice both ways; mute; the camera
on, switched and off; a screen during it; declined, unanswered and missed; both pressing at
once; a hang-up racing the answer; a dropped connection; an older device), Ephera in a browser
without WebRTC (joining, making a room, both at once, files each way through Ephera's relay
with the same security code), a sealed note (sealed, opened from its link with the fragment
gone from the address bar, the wrong words refused, nothing sent anywhere, closing clearing
it), nearby devices off through Tor, and a page given blank pictures; every text those two
showed in Hindi (9,845 and 13,109), checked for English left in it; the cross-browser gate, 15
pairings: the 6 direct ones each now also making a call both ways, each side hearing the other
by the browser's own count of sound packets, the 3 through Ephera's relay offering neither a
call nor a screen, and 6 with a Firefox set up as Tor Browser 16 is at its Safer level (WebRTC,
camera and microphone off, fingerprinting resisted, no JIT, WebAssembly or downloaded fonts),
which made a room by link for each engine and joined each one's room by code, through the
relay, with files both ways; and a note sealed in each of the four opened in every other; the
offline gate, all 9 pairings; the checks of Stages 41, 42 and 45 across engines (9, 9 and 6
pairings); the Cloudflare copy's tests and its remote E2E (17 fast, 73 full); the 100 MB
performance check (peak heap growth about 1.6 MB on the sending page and 1.0 MB on the
receiving one, back near the baseline after GC, peak `bufferedAmount` 2.94 MB); and the soak.
The scan, `npm test`, the fast E2E and the layout gate passed on Node 20 too. The relay gate
ran again too, against a coturn 4.6.2 container on this machine with a secret made for the run:
the full E2E with `relay-runtime-config` and Hide my address through the relay, 103 scenario
checks. Found on the way: closing the sealed note's window cleared what it held, but the page
went on showing the note, the link and the words, out of sight, until it was opened again; the
page is cleared as it closes now. In a browser without WebRTC, the browser check was drawn
before the page knew that Ephera's relay was there, and stayed at "Blocked: WebRTC
unavailable"; it is drawn again once the page knows. Show my screen was offered in a browser
without WebRTC, where it cannot work; it is not now. Stopping a screen at the moment the other
device pressed Watch could leave the next screen unable to show; a request that carries an
offer now gets exactly one reply (`docs/ARCHITECTURE_FREEZE_STAGE_46.0.md`). In the tests: the
layout gate measured the call's place while the page was still scrolling smoothly to its end,
and now scrolls there at once; its check for English left in the Privacy page in Hindi now
knows Tor Browser and Tor as names; and the sealed file's test read the page before the page
had read a file's first bytes, which a busy machine showed once, in the run of every gate; it
now waits for the page's answer. With the button to seal a note, the start page at 320 px is
3,310 px tall in the system font and 3,383 px in DejaVu Sans, and the layout gate's limit moved
from 3,350 px to 3,450 px. Run again with both changes, the fast E2E and the layout gate in
DejaVu Sans passed.

Then, on Stage 47 (Talk live and Show my screen in a card of their own, Live), these were run
again and passed, on Node 22: the zero-memory scan; `npm test`; the landing page's prerendered
HTML, with the guide's Under Live; the layout gate, and again with DejaVu Sans, with the Live
card holding Talk live and Show my screen 20 px after Send at every width from 320 to 768 px,
and clipped at none; the fast E2E (74 scenario checks) and the full E2E (101 and the GC check),
among them the call, where at 1280 px the card sits under Receive (the same left edge, 20 px
under it) and beside Send, holds both buttons and says nothing while both can be pressed, and
Ephera through its relay with one or both browsers lacking WebRTC, where a browser that has it
sees the card say why both buttons are off and one without sees no card; every text those two
showed in Hindi (9,780 and 12,990), checked for English left in it; the cross-browser gate, 15
pairings, where every pairing through Ephera's relay also finds the card saying why, and the
Firefox set up as Tor Browser finds no card; the offline gate, all 9 pairings; the checks of
Stages 41, 42 and 45 across engines (9, 9 and 6 pairings); the Cloudflare copy's tests and its
remote E2E (17 fast, 73 full); the 100 MB performance check (peak heap growth about 1.2 MB on
the sending page and 0.9 MB on the receiving one, back near the baseline after GC, peak
`bufferedAmount` 2.94 MB); and the soak. The scan, `npm test`, the fast E2E and the layout
gate passed on Node 20 too. The relay gate ran again, against a coturn 4.6.2 container on this
machine with a secret made for the run: 103 scenario checks. On the test address,
`stage47.ephera.pages.dev`, with rooms of its own, the files served were the ones built, the
smoke test passed, and a computer-sized page and a phone-sized one joined by code both showed
the card, the phone's with Talk live alone, as a phone's browser cannot show its screen.

Then, on Stage 48 (the Live card waiting, greyed out, before a device is connected, the messages
moved into it, a recording of the screen where a browser cannot show it live, motion across the
app, a warmer light mode, a section on Live on the landing page, the landing page's bar keeping
its words whole on a phone, and a picture that is not drawn asked for whole), these were run
again and passed, on Node 22, after the last change to the app: the zero-memory scan; `npm test`,
with the new test of both themes' contrast (every text colour at least 5.29:1 in the dark and
4.61:1 in the light); the landing page's prerendered HTML, with its section on Live and the
guide's messages under Live and a phone's screen recording; the layout gate, and again with
DejaVu Sans, with the waiting card after the sealed file's and its buttons greyed out at every
width from 320 to 768 px, gone once a device is connected, the messages then in the Live card,
the landing page's bar one row with no word broken at every width and in Hindi, and clipped at
none; the fast E2E (75 scenario checks) and the full E2E (102 and the GC check), among them the
new screen recording, where a page without `getDisplayMedia`, as a phone's browser has none,
finds the waiting card offering Send a message, Talk live and Send a screen recording, all greyed
out, and once connected sends a recording that the other device sees once, with nothing to
download, while the file chosen under Send stays chosen; there the transfer screen's cards rise
in one after another, the connect dot rings, what arrived has its tick, none of it moves with
less motion asked for, and the recording dissolves when closed with its button; the call, where
at 1280 px the card runs under Receive and Send (the same edges, 20 px under the taller); and
Ephera through its relay with one or both browsers lacking WebRTC, where a browser that has it
sees the card say why both buttons are off and one without is offered a recording; every text
those two showed in Hindi (9,988 and 13,515), checked for English left in it; the cross-browser
gate, in three parts of two engines each that between them hold its 15 pairings, each screen
shown twice and the cameras on in both calls, where every pairing through Ephera's relay finds
the card saying why its buttons are off, and the Firefox set up as Tor Browser is offered a
recording instead; the offline gate, all 9 pairings; the checks of Stages 41, 42 and 45 across
engines (9, 9 and 6 pairings); the Cloudflare copy's tests and its remote E2E (17 fast, 74 full);
the 100 MB performance check (peak heap growth about 1.1 MB on the sending page and 1.0 MB on the
receiving one, back near the baseline after GC, peak `bufferedAmount` 2.99 MB); and the soak. The
scan, `npm test`, the fast E2E and the layout gate passed on Node 20 too. The relay gate ran
again, against a coturn 4.6.2 container on this machine with a secret made for the run: 104
scenario checks. The fast E2E and the Stage 42 set each stopped once, at the same moment, while
four groups of checks and a build shared this machine and a page had not started within its time;
both passed when run again.

The checks across engines first failed, once in the Stage 42 set (Firefox sending to WebKit)
and once in the Stage 41 set (Firefox to Firefox), and again when those pairings ran on their
own: the receiving page never took the file. It was the tests, not the app. A row now rises in
as it arrives, and Playwright, pressing Accept while the row still moved, scrolled to it again,
smoothly, since the page scrolls smoothly; WebKit then focused the button and scrolled back by
about 420 px between the press and the release, which landed on the row instead, and a Firefox
page lost its press in the same place. The same pairings on Stage 47's code passed 11 times in
11. Firefox to WebKit passed 4 times in 4 with the page's smooth scrolling turned off, and 5 in
5 once Accept was pressed after its row had arrived. The offline gate then lost a press of
Download when finished once, Chromium to Firefox, made while the transfer screen's cards rose
in; in later runs the cross-browser gate lost its first press of a sealed note, made as the
first screen's cards rose in, and the offline gate once lost a press of Send in WebKit with
nothing moving (no offer was made, and the app's own checks for sending had passed). Every
press in the tests across engines now brings its button into view at once, so Playwright need
not scroll to it as smoothly as this page scrolls, and waits for the page to come to rest, as a
person scrolls to a button and presses it (`press` in `e2e/browsers.cjs`). A press lost this way
takes a scroll made by a script just before it; Safari does not focus a button that is clicked
or tapped. In one early run of the Stage 41 set a Firefox page showed no join code within 15 s;
the cause was not found, and it has not come back in five full runs of that set since.

Two failures were older than this stage. In a run of the cross-browser gate, a call from
Chromium to WebKit never went live: WebKit answered, was refused the microphone, and said so.
The test puts a steady tone in place of the microphone by setting `getUserMedia` on
`navigator.mediaDevices`, and WebKit forgets a property set on that object once it cleans up
memory (Firefox and Chromium keep it), so the page had asked for the real microphone, which a
test browser refuses. In rounds of eight calls between WebKit and Chromium, 3, 4 and 5 rounds
in 6 failed on this stage's code and 1 in 6 on Stage 47's; with the tone set on the prototype,
which WebKit keeps, 6 in 6 passed. The stand-in screen is set the same way. In the next run,
the Firefox set up as Tor Browser read back the red it had drawn, which its settings blank.
Firefox lets about one such read in a hundred through (2 in 212 here, the first after a launch
no likelier), so the gate reads up to three pages and takes one blank picture as the protection
on; and that browser is now closed when a check of it fails, which had kept the run from ending
until its time ran out.

One failure was the app's, and older than this stage. In two runs, one before this stage, a
screen shown to WebKit stayed blank: the sharing side said it was being watched, and the other
had its window open on nothing. Shown again and again in one room, the first screen of eight was
seen and none of the other seven, in 6 rooms of 6, while WebKit received and decoded every frame.
The camera went the same way: on Stage 47's code, the second to fourth calls on one connection
stayed blank from Chromium, and from Firefox took 7.0 s, 7.8 s and more than the 8 s allowed.
Without Ephera, a WebKit video attached after its picture had begun drew nothing, and nor did 16
of 16 pages that started their first at the same moment, for 9 s, with about 220 frames decoded
in each. What brought the picture, there and in all 16, was a whole frame from the sender.
Switching the track off and on, tried first, only seemed to: the video then has a size, but stays
black. So the page now asks the sender for a whole frame when frames come and none is drawn. In
the app, 34 of 34 screens shown to WebKit in the same rooms (24 from Chromium, 10 from Firefox)
and 4 of 4 cameras then moved, in colour, a repeated screen after 1.3 s (median); 4 of 4 screens
in Firefox did without its ever asking. The cross-browser gate had shown each screen once and no
camera: it now shows each twice, turns the cameras on in both calls, and reads the colours drawn.
Reading that code turned up one more fault, rarer: a screen could go out on a line left by a
request that was taken back, and never be seen. Both checks in the screen scenario, and the limit
on how often an encoder starts anew, fail with their part of the fix taken out. Safari itself has
not been tried.

On the test address, `stage48.ephera.pages.dev`, with rooms of its own, the files served were
the ones built, the smoke test passed, and a computer-sized page and a phone-sized one without
`getDisplayMedia` showed the waiting card, the computer's also while the other device came;
joined by code, the computer's card ran under Receive and Send with Talk live and Show my
screen, and the phone's offered Talk live and Send a screen recording, with the line saying how.
On a device set to light the page there was `#faf9f6` under white cards, the browser's bar the
same colour on the app and `#050b14` on the landing page, and a card's line 1 px on an ordinary
screen and, in WebKit, half a pixel at 2x and one device pixel at 3x; a file sent across showed
its tick on Received.

Then, on Stage 49 (calls and screens through Ephera's relay, a screen's sound in Chrome and Edge,
calls of several devices, and the sound of a call in packets of one size), these were run again
and passed, on Node 22, after the last change to the app: the zero-memory scan; `npm test`, with
the new tests of the live engine, on a line played in played time, and of the packets of one
size; the landing page's prerendered HTML; the layout gate, and again with DejaVu Sans, with a
call of three and its list of people at every width from 320 to 768 px, in English and in Hindi;
the fast E2E (77 scenario checks) and the full E2E (104 and the GC check, in three parts side by
side), among them a screen with its sound, a tone in each ear; the call, whose packets of sound
are all of one size each way with no loudness beside them, also after the connection is made
again during it; a call, a camera, a screen with its sound and a file at once through Ephera's
relay, there also after a dropped connection, with a browser that has none of the encoders, and
with a device from before this stage, which is left out and told so; and a room of four, one of
them from before this stage, where each of the others hears and sees all but itself while one
declines, is brought in, is taken out, calls meanwhile, and drops; every text those showed in
Hindi (17,784 and 10,729), checked for English left in it; the cross-browser gate, in three parts
of two engines each that between them hold its 15 pairings, now calling and showing a screen both
ways through Ephera's relay as well as directly, before and after a call, each device told apart
by its tone, with a call of three around each engine, and the Firefox set up as Tor Browser
watching a screen; the offline gate, all 9 pairings; the checks of Stages 41, 42 and 45 across
engines (9, 9 and 6 pairings); the Cloudflare copy's tests and its remote E2E (19 fast, 76 full);
the 100 MB performance check (peak heap growth about 1.1 MB on the sending page and 0.9 MB on the
receiving one, back near the baseline after GC, peak `bufferedAmount` 2.94 MB); and the soak. The
scan, `npm test`, the fast E2E and the layout gate passed on Node 20 too. The relay gate ran
again, against a coturn 4.6.2 container on this machine with a secret made for the run: 106
scenario checks.

Before that the gates had found one fault of the app's. In the cross-browser gate a screen shown
through the relay after a call stayed blank: while pictures go, the sending device asks how late
they come, and sends no more until it hears. A call that ended while that answer was owed took it
along, and a screen without sound shown next waited for it for good, after 21 of 60 moments of
hanging up tried in the engine's test. The answer now goes by itself when nothing else is being
sent, and one that is lost is asked for again; both tests fail on the code before. The full E2E
also met a line of activity with no Hindi. A new test reads every such line written in the app,
not only those a suite happens to see, and found three more; all four have their Hindi now.

Two failures were the tests' own. The check of the one size read it from the app's test hooks,
which the pages of the cross-browser gate, opened as a visitor's are, do not have; it now counts
the packets from outside, and fails when the relay's encoder is let vary them. And a camera stood
still at its first frame in WebKit, in a second call over one connection: 27 times in 342 calls,
and three times in three at one place of the gate, though the sending browser's coded frames,
drawn by that browser itself, moved. GStreamer's own log named the reason: on this computer
WebKit's Linux build hands VP8 to GStreamer's decoder for the NVIDIA chip (`nvvp8dec`, 1.24.2).
With the build's own decoder that place passed four times in four, and in six calls in a row the
camera was drawn after 0.1 s (0.3 s the first time). The blank picture described under Stage 48
was that decoder's too, and not WebKit's, as said there: without Ephera, the third and fourth
cameras on one connection were blank in 10 of 10 with it, and drawn in 10 of 10 without. The
gates now start WebKit with its own decoder; the app still asks for a whole frame when a picture
comes and is not drawn, which the full E2E checks.

Once, in the part with Firefox and WebKit, WebKit's page crashed in a call of three: the system log
shows a null pointer in the drawing thread of its Linux build, the same one five times in 30 hours,
also before the last changes. That part then passed twice in a row, alone. A call of five, from
Chromium to two Firefoxes, a Chromium and a WebKit, was held beside the gates: each heard all but
itself and saw the cameras that WebKit's build sends on, one was taken out, asked and came back,
and one left while the others went on.

On the test address on 2026-12-25, over the internet's real rooms and relay: the smoke test;
Chromium and Firefox directly, and Chromium and WebKit through the relay, each with files both
ways, a call with cameras from either side, and a screen from either side with and without its
sound; and a call of three through the relay, Firefox with Chromium and WebKit, one of them taken
out, asking and brought back. All passed, and nothing was left on afterwards.

These first had to wait. On 2026-12-24, until 2026-12-25 between 00:04 and 00:10 UTC, no room could
be opened on the live site or the test address: Cloudflare's free plan had stopped the account's
Durable Objects for the day ("Exceeded allowed duration"). It allows 13,000 GB-seconds a day, and
rooms awake all day take about 11,060. The live rooms alone stay below it; that day the test
address's rooms were awake nearly all day beside them. The test address's rooms now close at a set
time, before they are woken. The relay's objects take next to none of it (0.3 s awake for 482
messages).

Then, on Stage 50 (the landing page and the intro drawn afresh, the dashboard's cards on one grid,
and a message where a part of the app did not arrive), these were run again and passed, on Node 22,
after the last change to the app: the zero-memory scan; `npm test`; the landing page's prerendered
HTML; the layout gate, and again with DejaVu Sans, now with every chapter of the guide open, each
scene of the example chosen at every width, its two devices level, of one size and with one code,
the distance between the lines of Hindi headings, a part of the app kept from arriving, and the
dashboard at 861, 1024 and 1440 px, where cards beside each other have to start and end level; the
fast E2E (78 scenario checks) and the full E2E (105 and the GC check, in four parts side by side),
now with the clock of a call through the relay lost on its way to one device, and with what arrives
out of view; every text the full one showed, checked for English left in it in Hindi (20,024 in its
four parts); the cross-browser gate in its three parts (15 pairings), whose front door now opens the
app with "Join with a code" and loses the Hindi file and a part of the app in each engine; the
offline gate, all 9 pairings; the checks of Stages 41, 42 and 45 across engines (9, 9 and 6
pairings); the Cloudflare copy's tests and its remote E2E (19 fast, 78 full); the 100 MB performance
check (peak heap growth about 1.2 MB on the sending page and 1.3 MB on the receiving one, near the
baseline again after GC, peak `bufferedAmount` 3.08 MB, within the 3 MiB flow window); and the soak. The scan, `npm test`, the fast
E2E and the layout gate passed on Node 20 too. The relay gate ran again, against a coturn 4.6.2
container on this machine with a secret made for the run: 107 scenario checks.

The page's first screen was drawn twice in this stage. On the second, the layout gate found the
Hindi headline on two lines too close to each other: Chrome 149, in which the gate runs, breaks it
where the Chromium 140 it had been looked at in does not. It is held to two lines now, with room
between them. The landing page named the system's font by itself, so that setting DejaVu Sans in the
app's own did not reach it. It follows the app's now, and the run with that font found the name of a
file cut off in the example on a 320 px phone. It also counted two lines in a button that has one,
which was the check's own mistake. Looking at the page in that font found the light beside
"Connected directly" squeezed away at 1120 px, and in Firefox on Linux, names inside a Hindi text
drawn too thin. All are put right.

On 2026-12-26 the machine had been restarted, and its sound server hung: no player on it could get
to the end of one second of silence. A browser's sound waits for that device, so the tests that
listen heard nothing. The suites then ran with a sound server of their own (`docs/GATES.md`). Two
parts of the Cloudflare copy's E2E failed once more with it, one while a file went beside a call and
one waiting to hear a call of several, with another project's build taking up the processor; the
same code passed both when they were run again.

The dashboard's cards had not been measured before. Checks of its states, and of its buttons at 21
widths, found Start a room taller than Join without internet, a passphrase card with too little room
at its end when several devices were connected, buttons whose words broke in two on a phone, and the
windows for a sealed file and a sealed note at 880 px in place of 560 since Stage 45. What arrives
was two screens below what a person sees on a computer, and three and a half on a phone. All are put
right, and the layout gate and the E2E ask for it; with the focus put on the offer's first button in
place of its row, the new scenario fails, as it should.

Before that, one page of the Cloudflare copy's E2E had opened without its app, and one of the full
E2E had shown the new message while its scenario passed. The first began to wait at 12:56:35, and
at 12:56:35 the system log has a container of another project taking its network interface away:
Chromium ends every request still waiting when that happens, as it does on a phone that changes
networks. Looking for what else a lost request leaves behind found two faults that had been there
before: Chromium does not ask twice for a module that failed, so a page whose Hindi file was lost
stayed in English however often Hindi was chosen; and a call through the relay whose clock was
lost stayed silent. Both are asked for again now, and the new tests of both fail on the code
before. The browser suites then ran in a network of their own (`docs/GATES.md`). One failure was
the test's own: that no QR library is part of the page load was read after another page had loaded
too, by when the page had fetched them on purpose.

| Gate | Command | Result |
|---|---|---|
| Zero-memory scan | `npm run scan` | pass (Node 22 and Node 20) |
| Engine + server tests | `npm test` | pass (Node 22 and Node 20) |
| Fast E2E | `npm run e2e:fast` | pass (Node 22 and Node 20) |
| Full E2E | `npm run e2e` | pass, 59 scenario checks (9 of them Stage 26, 1 Stage 27 and 28, 1 Stage 29), 213 s. Every scenario that connects also checks the route the page reports. Test pages ask for the dashboard with `?e2e=1` or `?dashboard=1` since Stage 30 |
| Layout gate | `npm run e2e:mobile` | pass (Node 22 and Node 20): 5 widths up to 768 px with a two-device session, which includes the folded encryption card, the overall line under the title on both devices, a long line that has to wrap without being cut off, the send hint and the footer; the landing page alone at 900, 1024, 1180, 1280 and 1440 px, with its guide folded and open; and the Stage 29 checks: the intro in every way it opens or fails to, a dashboard link, "About Ephera", fonts, the page without JavaScript and the page head; and the Stage 30 checks: what a search engine reads in the HTML alone, what it is shown when it runs the page in an automated browser dated five years on (the landing page, its HTML taken over and not drawn again, no errors), join and dashboard links before `app.js` has run, `robots.txt`, `sitemap.xml`, the IndexNow key and the structured data, and the comparison's seven columns and eight rows, folded to three on a phone until asked. Also passed with every system font of the page replaced by DejaVu Sans, the wide default font of a bare Linux machine such as a CI runner |
| Performance, 100 MB | `npm run e2e:perf` | pass: peak heap growth about 1.2 MB, back to baseline after GC, peak `bufferedAmount` 3.0 MB, within the 3 MiB flow window. A page's heap before a transfer is about 3 MB smaller than with Stage 28, because a dashboard visit no longer loads the landing page or the QR libraries |
| Soak | `npm run e2e:soak` | pass: 60 s idle session then a 10 MB transfer; 20 connect/disconnect cycles with every session collectible |
| Cross-browser | `npm run e2e:cross-browser` | pass: Chromium 149, Firefox 141, WebKit 26.0: the front door in each (the intro, the landing page and the invite QR code fetched when needed, a failed fetch tried again, and since Stage 30 the landing page's HTML taken over, not drawn again, by an automated browser), then all 6 pairings, both directions, SHA-256 verified. Since Stage 37 each pairing also agrees quantum-safe keys, since Stage 45 shows a screen both ways (twice each since Stage 48), and since Stage 46 makes a call both ways (with the cameras on since Stage 48). Since Stage 46, too, a Firefox set up as Tor Browser is at its Safer level connects with each engine through Ephera's relay, and a note sealed in any of the four opens in every other. Since Stage 48 the browser without WebRTC is offered a recording of its screen. Since Stage 49 the calls and the screens go both ways through Ephera's relay too, each device told apart by its tone; every packet of a call's sound is of one size; each engine is the middle of a call of three; and the browser without WebRTC watches a screen and hears it |
| Without internet | `npm run e2e:offline` | pass on Stage 36: Chromium 149, Firefox 141 and WebKit 26.0, all 9 pairings with the server stopped: the page says the server cannot be reached, the two devices swap QR codes read from pictures, check the same security code, send files both ways (SHA-256 verified), continue a 16 MiB file cut off at 20 % or more after swapping new codes, and leave; each engine with the network switched off shows the way to connect without it. Again with addresses hidden behind `.local` names (`OFFLINE_HIDE_ADDRESSES=1`, `OFFLINE_SCAN_PAUSE_MS=20000`). In CI with Chromium, in `fast-checks`. Again on Stage 37, all 9 pairings, the file that was cut off with one fingerprint on both devices, and on Stage 38 |
| TURN relay | `npm run e2e:relay:required` | pass on Stage 30, and again on Stages 32, 33, 34, 35, 36, 37, 38, 46, 47, 48, 49 and 50, against a coturn 4.6.2 container on this machine, with a secret made for each run (59, 62, 69, 70, 73, 73, 79, 84, 103, 103, 104, 106 and 107 scenario checks; `relay-runtime-config` requires the page to say "Connected through a relay"). In CI: see the `CI` row |
| Cloudflare copy | `npm --prefix cloudflare test`, then `npm --prefix cloudflare run e2e`, with and without `E2E_FAST=1` | pass on Stage 35, in `workerd`, Cloudflare's runtime, run by Wrangler on this machine: the same 48 files, bytes and headers as the app server, the same answers to the health checks and `/runtime-config`, and the same rooms, refusals, pings and nearby devices; then the remote E2E against it, with its server pinging every 2 s (8 scenario checks fast, 46 full). Again with Cloudflare Pages in front of the Worker (`wrangler pages dev`), for the move to `ephera.pages.dev`: the same files and headers (Pages' own `Access-Control-Allow-Origin: *` taken off), nearby devices grouped by the address Pages passes on and kept apart from another, the Worker's own address sending visitors on to the same path of the site, and the remote E2E (8 fast, 46 full). Again on Stage 37 (8 fast, 50 full) and Stage 38 (8 fast, 55 full) |
| Live check | `npm run verify:live -- <site>` | pass on Stage 35, in `npm test` (a repository made for the test: its newest commit, an older one, too few commits, a changed file, a missing file, a weaker header and bad usage), and against the app server serving this stage, committed in a scratch clone: all 48 files and the four security headers the same. On GitHub, the `Live check` workflow runs it against the public site every hour; it passed after the Stage 35 deploy (`1bdf984`), all 48 files the same. On Stage 36, against the test address and then the public site (`305955f`), all 49 files the same |
| Deployed-site smoke test, against a local `npm start` | `STAGING_BASE_URL=http://127.0.0.1:<port> npm run e2e:staging-smoke` | pass on Stage 30 (3 checks); the remote fast list, `npm run e2e:remote:fast`, passed against the same server (8 scenarios) |
| Deployed-site smoke test, against the live site | `STAGING_BASE_URL='https://ephera.onrender.com' npm run e2e:staging-smoke` | pass after each of the six deploys on 2026-11-28, the last two of them Stages 28 and 29 (3 checks: create and join, small transfer, receiver cancel), and after the Stage 32 deploy (`ce904d5`) on 2026-12-16, when all 43 files the site serves were identical to the repository, and after the Stage 33 deploy (`f9fe99f`) the same day, when all 46 were, and after the Stage 34 deploy (`1ce4130`), when all 46 were again, and against the site on Cloudflare after the Stage 35 deploy (`1bdf984`), when all 48 were, and against `https://ephera.pages.dev` after the move (`2a8c47f`), once before the Worker was changed and once after, and after Stage 36 (`305955f`), against the test address and then the public site |
| GitHub `CI` | `fast-checks`, `full-e2e`, `relay-required`, `required-checks`, and since Stage 35 `cloudflare` | pass on the first two deploys of 2026-11-28. A run on a commit that changed only this file then failed in `full-e2e`, which is how the defect described under "Review" was found. On the third deploy, which fixed it, `fast-checks` and `relay-required` passed and `full-e2e` failed in a test, `sender-close-mid-transfer`. Of the two runs after that, on commits that changed no application code, one passed and one failed in `connect-disconnect-cycles`, which is not explained (see "Review"). The commit after those, which reworked the first of those tests and added the page-state printout, passed. On the fourth deploy, Stage 27, all four passed. On the fifth, Stages 28 and 29 (`39ba53e`), `full-e2e` and `relay-required` passed and `fast-checks` failed in one new test of the layout gate: GitHub's runner had Chrome 158, which fetches a module script again after a failed fetch, where Chrome 149 on this machine keeps it failed. The app handled both (the landing page arrived and the intro waited for it); the test had assumed the second. With the test fixed, all four passed on the sixth (`6eaa1ee`), and the log shows Chrome 158 taking the other path. On Stage 32 (`ce904d5`), `fast-checks` and `full-e2e` passed and `relay-required` failed once: Chrome 159 on the runner refused to apply the joining page's own answer ("Fingerprint provided but no identity available") in `folder-input-fallback`, in code Stage 32 did not change. Run again, all four passed. On Stage 33 (`f9fe99f`), all four passed, and on Stage 34 (`1ce4130`); on Stage 35 (`1bdf984`), all five did, and again on the move to `ephera.pages.dev` (`2a8c47f`). On Stage 36 (`305955f`), `full-e2e`, `relay-required` and `cloudflare` passed and `fast-checks` failed in a layout check that was wrong on a wide font (see the summary); with it fixed (`dab85d2`), all five passed |

Also checked, outside the gates:

- Accessibility pass over nine dashboard states at 1280 px and 390 px (before Stage 25, which did
  not change the layout): every control has an accessible name and a visible focus ring, no text
  below WCAG AA contrast, touch targets of at least 24 px. A scripted check, not a formal audit.
- The landing page and the intro were rewritten in Stage 29. An accessibility pass over the
  landing page at 390 and 1440 px, with its guide folded and open: every control has a name
  and a visible focus ring, one `h1`, no skipped heading level, no text below WCAG AA
  contrast in 315 text elements, every target at least 44 px tall, and with motion switched
  off nothing moves. A scripted check, not a formal audit.
- What each visit downloads, compressed as a compressing server sends it: a first visit
  247 KB (278 KB before), a join link 145 KB (278 KB before). Script to run: 604 KB and
  429 KB (1,027 KB before, for both).
- A first visit on a simulated slow phone (Chrome with its CPU slowed four times, median of
  five loads): the largest part of the page painted at 1.9 s (2.7 s before), the page
  blocked for 26 ms (329 ms before), layout shift 0.025 (0.026 before). The landing page is
  in view after 2.5 s without a click; before, it waited for one.
- The checked-in landing bundle is the build of its source in this repository, and the
  landing page's HTML in `index.html` is what that source draws (`npm run check:prerender`);
  built twice, both are the same byte for byte.
- Stage 30 on the same simulated slow phone, with the network slowed too (1.6 Mbit/s, 150 ms
  round trips) and text compressed as the host sends it, median of nine loads: a first visit
  downloads 257 KB (247 KB before), its intro appears at 0.91 s (0.81 s) and is gone at
  3.17 s (3.39 s); on a join link the largest paint, the dashboard's first paragraph, comes at
  0.66 s (1.64 s). Measured before the comparison was added, which adds about 1 KB
  compressed.
- Each Stage 30 safeguard was removed in a scratch copy, one at a time, 17 in all (sending
  automated browsers to the dashboard again, showing the landing page's HTML on a join link,
  a join link without `noindex` or with its canonical address, drawing the landing page anew
  instead of taking it over, a bundle built from changed words without the HTML, the intro or
  "About Ephera" waiting for the HTML instead of `data-ready`, a style attribute in the HTML,
  the search files not served, no structured data, a `robots.txt` that shuts everything out,
  a wrong sitemap address, no `data-ready` mark, a year read from the clock, the guide drawn
  only in the browser, and the motion setting read in the first drawing): a gate failed each
  time, for that reason.
- Relay settings in an invite link are read from the fragment, removed from the address bar, and
  never appear in a request (checked in Chrome).
- Tor Browser 16.0.4 for Linux (Firefox 153), its signature checked with the Tor Browser
  Developers' key, driven through Marionette with its own Tor client, against the test address
  at its Standard and Safer levels (Stage 46). Tor's own check saw the visit come through Tor,
  and Cloudflare showed no challenge. The page found no WebRTC and no camera or microphone,
  said "Ready through Ephera's relay (WebRTC is off here)", showed nearby devices as off
  through Tor (Cloudflare's mark, seen for real), and offered no call, screen, camera or
  connecting without internet; at Safer, MathML was off, as that level turns it off. A note
  sealed there opened in Chromium. A room made there by link and joined from Chromium connected
  through Ephera's relay, each page naming the route in its own words; messages went both ways,
  3 MiB arrived in Tor Browser with the same fingerprint on both devices, and 1 MiB came back
  byte for byte. In one earlier run the page had not shown nearby devices as off within 60 s,
  and what it showed instead was not recorded; in the five runs since, which record it on a
  failure, it showed them as off every time.

## Not Verified

- **Real devices.** Firefox and WebKit were exercised through Playwright's builds on Linux. Safari
  on macOS and iOS, and Chrome and Firefox on Android, have not been tried by hand.
- **Two different networks.** Every automated run connects two browsers on one machine. Whether two
  particular networks can reach each other directly depends on their NATs; see "Known Limits".
- **The deployed site, beyond the smoke test.** The live site passed the three smoke checks. The
  hostile-input tests ran locally and in CI only; none of them was pointed at the live site.
  The smoke test does not look at the line that says how far a transfer has got, so that
  line has not been checked on the live site itself; the files the site serves are the ones
  tested.
- **Connecting without internet on real devices** (Stage 36). Every automated run puts both
  browsers on one machine and reads each code from a picture of the other's canvas. Phone
  cameras reading a code off another screen, a phone's hotspot, and a Wi-Fi network with no
  internet have not been tried by hand.
- **Stage 37 on real devices.** Quantum-safe keys were agreed between Chromium, Firefox and
  WebKit on Linux, where WebKit exports an X25519 public key that is not the one it derives
  with (Ephera works the key out itself). Safari on macOS and iOS has not been tried. Hide my
  address was tested against a coturn container, not the public site's relay, and cleaned
  Word, Excel and PowerPoint files were checked by their structure, not opened in Office.
- **A relayed session on the public site.** "Connected through a relay" was tested with a
  coturn container on one machine. Whether a phone on mobile data shows it with the public
  site's relay has not been seen.
- **The visitor's address on Cloudflare.** Since Stage 35 the Worker groups nearby devices by
  `CF-Connecting-IP`, which Cloudflare's network sets on every request and Pages passes on
  with it (two addresses were kept apart through Pages in `workerd`); a socket that comes
  without it is refused. On the live site Cloudflare itself refuses a request that brings its
  own `CF-Connecting-IP` (403, "error code: 1000"), and two pages on one machine see each other
  under Nearby devices. Whether that keeps two
  networks apart on the live site needs two networks to see: a phone on mobile data must not
  see a computer on Wi-Fi under Nearby devices.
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
- **The card for a shared link in real chat apps.** The tags and the picture were checked;
  how WhatsApp, Telegram or Slack draw them was not seen.
- **An outside audit of the page.** No third-party tool such as Lighthouse was run. The load
  figures come from the browser's own counters, on this machine.
- **Nearby devices on real networks.** Checked with two browsers on one computer, which reach
  the server from one address. A home Wi-Fi with a phone and a laptop, a network that mixes
  IPv4 and IPv6, and a carrier that puts many people behind one address have not been tried.
- **Installing on a real device.** Chrome's own check says the site can be installed (in an
  ordinary profile on this machine), and the "Install app" buttons were tested with a stand-in
  for the browser's offer. The install dialogs themselves, an installed window on Windows, the
  icon on an Android home screen and Safari's Add to Home Screen have not been seen.
- **Search engines' own view.** What a search engine reads and is shown was checked from here,
  with the HTML alone and with an automated browser. Google's and Bing's own tools (URL
  inspection, the rich results test) need the owner's account and were not used, and whether
  the site is in their indexes is up to them.
- **Alerts on real devices** (Stage 35). The chime, the count in the title and the pop-ups
  were tested in Chrome on Linux, and the vibration with a stand-in.
  Whether a phone really vibrates, whether Safari plays the chime after the first tap, and
  how Windows, macOS and Linux draw the pop-up have not been seen.
- **Location in files straight from phones** (Stage 35). Tested with files the tests build
  in each format, with Pillow's JPEG, PNG, WebP and TIFF files, and with a real JPEG sent
  between two browsers. Photos and videos straight from an iPhone, a Pixel or a Samsung phone
  have not been tried.
- **Hindi on real phones, and read by people who speak it** (Stage 42). Every text the test
  suites showed was checked against the Hindi by machine; the layout was checked at three
  widths in Chromium, and a session in Hindi ran between Chromium, Firefox and WebKit, all on
  Linux with this machine's Devanagari fonts. How Android, iOS and Windows draw it with their
  own fonts, and whether the wording reads naturally to everyone who uses it, have not been
  seen.
- **Talk live on real devices** (Stage 46). Calls ran between Chromium, Firefox and WebKit on
  Linux, with a drawn picture and a tone in place of a camera and a microphone, and each side
  heard the other by the browser's own count of sound packets. A call between two phones, on
  two networks, echo from a loudspeaker, Switch camera on a phone with two cameras, and a call
  while a phone locks its screen have not been tried.
- **Tor Browser elsewhere** (Stage 46). Tor Browser 16.0.4 for Linux was run against the test
  address at Standard and Safer. Tor Browser on Android, Windows and macOS has not been tried.
  Cloudflare showed it no challenge; whether it ever shows one to a Tor visitor is up to
  Cloudflare.

## Still To Do

Done on 2026-11-27 and six times on 2026-11-28 (Stage 26; the landing page's labels and hero;
the fix for a file still being written when the link dropped, with the landing page between
900 and 1279 px; Stage 27, the line for a whole batch; Stages 28 and 29, the first screen and
the front door, twice): `main` pushed and deployed by Render, the files the site serves
compared with this repository, the smoke test run against the live site, and the `CI` workflow
checked on the deployed code (for the third of these, see the `CI` row under "Gates").

1. One manual session on real hardware: a phone on mobile data and a laptop on Wi-Fi, in both
   directions, including Safari on iOS in download mode, a folder sent to Chrome on Windows, and
   several files dropped at once. Install Ephera as an app on both devices and send once from
   the installed app (Stage 31). Send a photo taken with the phone's location on and check
   the received copy (Stage 35), and leave the receiving page in the background to hear the
   chime, feel the vibration and see the count in its title.
2. In the same session: send a large file and switch the phone's network off for a few seconds
   mid-transfer (both pages should say "Reconnecting…" and the file should continue), and leave
   the phone untouched during a long transfer to see that its screen stays on.
3. Finish telling Google about the site, which only its owner can do. On 2026-11-28 the owner
   added a "URL prefix" property for `https://ephera.onrender.com/` in Google Search Console,
   verified it with the tag (`google-site-verification`) in the head of `client/index.html`,
   and submitted `sitemap.xml`, which Google read at once. On 2026-12-16, after the move, the
   owner added `https://ephera.pages.dev/` the same way; Google gave it a tag of its own, which
   sits beside the first. Google verified it, took `sitemap.xml` (listed at first as "Couldn't
   fetch") and showed the home page as indexed, all that day. The repository's website link on
   GitHub names the new address. Left: Bing Webmaster Tools can import the site from Search
   Console, which covers Bing and the engines that use its index; if `sitemap.xml` still reads
   "Couldn't fetch" after a few days, submit it again.
4. Connecting without internet (Stage 36) on real devices, at the test address: two phones,
   or a phone and a laptop, with mobile data and Wi-Fi off and one device on the other's
   hotspot. Each reads the other's code with its camera, a file goes each way, and Leave is
   seen on the other device. Stage 36 is on the public site already; this is still to do.
5. Stage 37 on real devices: an iPhone with Safari and an Android phone with Chrome both show
   "Quantum-safe" and "Same on both devices" for a file; one of them on mobile data with Hide
   my address ticked shows "Connected through a relay"; and a photo taken with the phone and
   a Word file, sent cleaned, open as before on the other device.

## Known Limits

- **Location is removed where it is written** (Stage 35): in JPEG (with the further images
  in one and a motion photo's video), HEIC, HEIF, AVIF, PNG, WebP, TIFF and the raw formats
  built on it, and MP4, MOV and 3GP. Other files go as they are. Since Stage 37 the camera,
  names, dates and edit history go too, unless **Remove other hidden details** is unticked;
  a caption stays, and so does a place a person typed into it or into a file's name. A file
  that needs more than 256 MB of reading to check, or that is damaged, is named on the send
  card as not fully checked.
- **Hidden details in documents** (Stage 37) are removed from PDFs and from Word, Excel,
  PowerPoint and OpenDocument files. A PDF/A file loses its PDF/A label, which is kept in
  what is removed; attachments inside a PDF, files inside an archive, old binary Office
  files, and signed or encrypted files are sent as they are.
- **Hide my address** (Stage 37) needs the relay, whose free allowance is a limited amount
  each month; once it is used up, a connection with the address hidden does not come up,
  and none is made without it. The relay's operator still sees both addresses.
- **Quantum-safe keys** (Stage 37) need X25519 in the browser (from about 2024). The
  capabilities pass through the server, so a malicious server can leave them out; the
  passphrase still protects the files then, and the security card does not say
  "Quantum-safe".
- **Pop-ups only on computers** (Stage 35): a phone's browser shows them only through a
  service worker, which Ephera does not have. The chime plays after the first tap or key
  press on the page, and vibration only where the browser offers it, as Chrome on Android
  does, while the page is in view.
- **The rooms' time awake is limited too.** Cloudflare's free plan allows the account 13,000
  GB-seconds of Durable Objects a day; the live rooms, awake all day, take about 11,060. A second
  set of rooms on the account, such as a test address's, must not run all day beside them: past
  the limit no room opens until a few minutes after 00:00 UTC. It happened on 2026-12-24.
- **Cloudflare's free plan** (Stage 35) takes 100,000 requests a day that run code, of which a
  visit makes about three (files are free; whether Pages passing one on to the Worker counts
  twice, Cloudflare does not say), and 100,000 Durable Object requests, of which its billing
  counts an incoming WebSocket message as one twentieth (whether the free plan's limit does,
  it does not say). Past either, connecting fails until midnight UTC; the page still loads.
  Files pass through it only on Ephera's relay, sealed (Stage 43).

- **The host's upload is shared** (Stage 34): it sends each device its own copy, so the
  devices it sends to divide its upload speed between them.
- **A guest reaches the host only** (Stage 34), never another guest, and when the host
  leaves, every connection ends.
- **At most eight devices besides the host** (Stage 34). A device's name comes from its user
  agent, which a browser can change: the security code on its line is what identifies it.

- **A join code's secret is five digits** (Stage 33): one guess in a hundred thousand, and
  each wrong guess is seen on both screens and spends the code. Somebody who guesses a waiting
  room's three-digit number first can spend that code without learning anything; the host
  then gets a new one. A code works only while its room waits, for at most ten minutes, and
  after a mismatch the host creates a room again for a new code.
- **Offers show at most 12 pictures**, and a device answers at most 4 offers at a time
  (Stage 33).
- **A vanished device is noticed in seconds only where the browser counts bytes per
  candidate pair** (Stage 33). Elsewhere the browser's own timeout, about 17 seconds in
  Chrome, still applies.

- **Nearby devices need one network address** (Stage 32). Devices see each other only when
  both reach the server from the same address, so a phone on mobile data and a laptop on
  Wi-Fi do not. Where many people share an address, strangers see each other's made-up names
  and can ask; nothing connects unless accepted. Nearby sessions have no passphrase: people
  check the security code, the app cannot.
- **A message is at most 64 KB** and is kept nowhere: it is not continued after a drop and is
  gone when the tab is closed (Stage 32).
- **The installed app is the website in a window of its own** (Stage 31). It needs the
  internet, sleeps when the site does, and belongs to the address `ephera.onrender.com`:
  moving the site would mean installing it again. On iPhone and iPad it is added by hand from
  Safari's Share menu. The page offers "Install app" only where the browser offers it, and not
  on phones or, on the landing page, between 768 and 1023 px.
- **Ephera's relay has a daily allowance.** Since Stage 43 the public site carries a connection
  that finds no direct route through its own relay, up to 50,000 messages a UTC day shared by
  everyone, about 2.7 GB of files, so that on Cloudflare's free plan the rooms keep their share
  of requests even if every WebSocket message counts whole. Most connections go direct and use
  none of it. Once the day's allowance is used up, two devices with no direct route cannot
  connect until 00:00 UTC; both say so and the room stays open. A session that uses it says
  "Connected through a relay" (Stage 28). The count lives in the rooms' memory, so a deploy
  starts it again.
- **Someone could spend the relay's day on purpose**, by relaying junk between two pages of
  their own. Tickets go only to two devices in one room and rooms are limited per address, but
  a determined client can still use up the allowance. The worst case is a relay that stops until
  00:00 UTC; the rooms are not affected.
- **A weak hand-typed passphrase can be guessed offline** by someone inside the channel who
  recorded a proof. Generated passphrases (the default) are out of reach. Closing this for typed
  ones needs a password-authenticated key exchange.
- **A host whose network changes** (Wi-Fi to mobile data) can find its own old connection still
  holding its seat in the room for up to a minute; the invite works again once the server notices.
- **Sharing an address still means sharing its connection slots.** One client cannot get others
  disconnected any more, but 64 sockets from one address is the cap for everybody behind it.
- **TURN credentials are handed to any caller of `/runtime-config`** when a TURN server is
  configured. Credentials made from `TURN_AUTH_SECRET` are short-lived; fixed ones are not. The
  public site has had none since Stage 43.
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
- **The sending line counts what is confirmed.** It trails the receiving device by what is in
  flight, and a file smaller than about 512 KiB is confirmed in one step, by its receipt.
  The speed and the time left (Stage 32) are averaged over the last five seconds, so they
  follow a change of speed a few seconds late, and the time left assumes the speed holds.
- **The route shown is what the browser reports.** The page says "Connected" without a route
  when the statistics do not name the pair in use or one end is peer-reflexive, and a route
  that changes shows up to 15 seconds later. The other device's candidate type is the one
  announced during setup (`THREAT_MODEL.md`, 1.3).
- **Plain mode trusts the signaling server.** Without a passphrase, a malicious server could place
  itself between the two devices. New rooms start with a passphrase for this reason.
- **Received file names are made portable.** Characters Windows refuses (`< > : " | ? *`) become
  `_` on every platform, and very long names are shortened.
- **The old address sleeps at night.** Since Stage 35 the site runs on Cloudflare and answers at
  once. `https://ephera.onrender.com` only sends visitors on to it; the `keep-awake` workflow
  keeps it running from 06:00 to 02:00 India time, and outside those hours, or when a run is
  late, a visitor who uses it waits about half a minute before being sent on.
- **Connecting without internet** (Stage 36) needs both devices to have opened Ephera while
  online, since the page keeps nothing for later; a camera on each, or a photo of the other
  code; and a network that lets the two reach each other, which guest and public Wi-Fi often
  does not. It connects two devices only. See "Known Limits Left Open" in
  `docs/ARCHITECTURE_FREEZE_STAGE_36.0.md`.
- **Being found is up to search engines.** The page gives them everything they read (Stage
  30), but whether and where it appears is their decision, and the address is a subdomain of
  the host's. Google hears of the site only through links to it until it is added to Search
  Console ("Still To Do").

See `THREAT_MODEL.md` for the full security picture.

## Command Reference

- Everything local in one go: `npm run gates` (`scan`, `test`, `e2e:perf`, `e2e:soak`)
- With the relay gate: `npm run gates:full`
- Quick loop while developing: `npm run scan && npm test && npm run e2e:fast`
- Deployed-site smoke: `STAGING_BASE_URL='https://<public-url>' npm run e2e:staging-smoke`
- Deployed-site full suite: `E2E_APP_BASE_URL='https://<public-url>' npm run e2e:remote`
