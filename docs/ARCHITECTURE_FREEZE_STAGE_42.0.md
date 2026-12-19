# ARCHITECTURE FREEZE: STAGE 42.0

Stage 42.0 is declared frozen.

## What Stage 42 Changes

The page can be read in Hindi, and a second language needs no change to how the page is
written. Nothing between devices changes, and nothing new is stored anywhere.

### Where translation happens (`client/i18n.js`)

The page stays written in English, in `index.html`, `app.js` and the landing page's source.
In another language, each text is translated where it meets the screen:

- **Text and labels.** A `MutationObserver` on `<html>` sees every text node and every
  `title`, `aria-label`, `placeholder`, `alt` and `aria-description` as it is put in the page
  or changed, and replaces it with the catalogue's translation. A `WeakMap` keeps the English
  it replaced, so switching back gives the page its English again, and `englishText()` lets
  the few places in `app.js` that compare a text with what they would write compare English.
- **Never touched.** Anything inside `translate="no"`: file names, device names, messages,
  the security code and its four words, fingerprints, the join code and the live statistics.
  Also `script`, `style`, `textarea` and `noscript`. The landing page is left
  alone until React has taken over the HTML it came in (`data-ready`), so hydration sees the
  HTML it rendered.
- **Outside the page.** The tab's title count, the text of a notification and what the share
  sheet is given go through `translate()`. The invite text, the activity export and the
  diagnostics stay English: they are read by programs, or by whoever is asked to help.

### The catalogue (`client/lang/hi.js`)

English to Hindi, 1,732 entries, of which 260 have numbered places ("Paused by {0}"), and 46
`parts`: pieces the page joins into a sentence ("2 photos", "{0} and {1}"), which fill places
and are never a whole text. `place(value, after)` gives a name its oblique form before a
postposition ("दूसरा डिवाइस" + "ने" reads "दूसरे डिवाइस ने"). All of it is NFC.

How a text is looked up:

1. The whole text, exactly.
2. An entry with places made for a status line, one with the dot in it ("{0} · step {1} of 2").
3. A status line part by part, when every part is an entry or has no words to translate
   ("3 of 4 files · 22% · 52.1 MB"). One that is not stays whole, since a device's name holds
   the same dot ("Linux PC · Chrome").
4. Any other entry with places, the most particular first. An entry that ends with a place is
   a phrase, and never matches a whole sentence; a place never holds the end of one sentence
   and the start of the next. An entry that would leave two English words in a row in a place
   gives way to a less particular one that leaves none ("{0}: {1}" takes "The other device:
   Waiting for …incoming files" whole, where "{0} files" would leave most of it); with none, the
   first stands, so a name or a size in a place is kept as it is.
5. Sentence by sentence, the longest known run of sentences at a time, and a sentence that is
   not known part by part, since the page often adds one sentence to another.

What fills a place goes through 1 to 4 in turn (to four levels), with the `parts` as well,
and is kept as it is when none fits. A text that none of these fits is shown as it is. A
lookup takes well under a tenth of a millisecond, so a line that changes several times a
second costs nothing to notice.

### Choosing the language (`client/preloader-boot.js`)

Before the page is drawn: `?lang=` in the address, else the first of the browser's languages
that the page has, else English. A language other than English is written on `<html lang>`,
its catalogue is preloaded (`<link rel="modulepreload">`), and the class `translating` keeps
the dashboard and the intro's words out of sight until the first pass is done, for three
seconds at most. Nothing is stored and the address is not rewritten.

The switch (`#language-switch` in the dashboard's top bar, `LanguageSwitch.jsx` in the
landing page's bar) names the other language in that language, and calls `setLanguage()`;
the landing page's bundle asks with an `ephera:set-language` event and hears back by
`ephera:language`. The choice lasts as long as the page.

### Fonts and layout

No web font is added: phones and computers draw Devanagari with their own. Letter spacing is
taken off in Hindi (`:lang(hi)`), where it would break up joined letters, except inside
`translate="no"`. Every layout check of the landing page and the dashboard is made again in
Hindi at 320, 390 and 1280 px.

The switch is one more button in the dashboard's bar. Up to 860 px the brand and every button
share its first row and the connection pill has the second to itself, so that what the pill
says is never cut off, in either language; wider, the bar is one row as before. Where the
bar is narrower than 700 px, the mark stands for the name and two buttons say it shorter
(About, Leave), which leaves room for Install app where the browser offers it. Each label is a
whole phrase, because Hindi puts the words of "About Ephera" the other way round (Ephera का
परिचय).

### Plain words in English too

Messages that named buttons removed long ago, or read like a log, were rewritten, and the
"Latest:" before the newest step moved from the style sheet into the page. A line of the
activity list longer than 220 characters has its long names shortened in the middle (28
characters each side of "…") before anything is cut from its end. A connection whose
setup the browser refuses is tried again up to twice (after 250 ms, then 1 s); before, once.

### Advanced settings and diagnostics

Connection details speak for every connected device: a line each in `#peer-state` and
`#crypto-state`, opened by the device's name when there are several (inside `translate="no"`),
or by "Device 2" while its name is not known; "Not connected", or "Reconnecting…" while a
dropped connection is being restored, when none is open. A line is parts joined by " · ", so
that each part translates on its own. The encryption chip and line come from
`getSecurityState()`: the passphrase on each side, the quantum-safe keys (ML-KEM-768 with
X25519) and the state of the check, a join code or invite link still being checked included;
with several devices the chip shows the least protected. The chips count devices ("p2p: 2 of 3
connected"). The lines are drawn again when the route is found and when the other device
pauses, as well as everywhere they were before.

The live statistics are `v: 2`: the page (protocol, the server connection or "not used"
without internet, passphrase, the number of ICE servers and whether one is a TURN relay, relay
only, hidden address, pause and speed limits) and each connected device in the order of the
device list (open, ready, route, security state, quantum-safe, protocol, paused on its side,
then the browser's own numbers as before, with no address, port or server URL). Switched off,
they are not drawn again by a reading still under way.

The room owner line keeps each device's id inside `translate="no"`, as a name is kept.

`renderIceState()` is the one place the network line is written: invalid JSON, relay only (or
a hidden address) with no TURN server, or the number of servers, where they came from (custom,
the invite link, the server or the built-in default), whether a TURN relay is among them,
relay only and address hidden.

The browser check's summary for a browser that cannot save into a folder is "Ready (files
arrive as downloads)", in place of "Transfer ok (discard only)". The copied invite writes
"Passphrase: none", which older pages also read as none, and the invite reader still accepts
the old "(not set - plain mode)".

### X25519 keys

WebKit on Linux fails to make an X25519 key about once in 230 tries (OperationError), for no
reason a page can see. `newX25519Key()` in `client/crypto.js` now makes every one (the
quantum-safe exchange, a join code's run, and the check for join codes) and tries again on
that failure, up to four times. Any other failure stands at once, such as NotSupportedError
in a browser without X25519. The keys and the exchange are as they were.

## What Stays

Every frame, the encryption, offers, resuming, receipts and every element id the app and its
tests use. English pages are the same page they were: `i18n.js` is small and fetches nothing.
`#status` is now a `span` inside the same `p.status-line`, with the same text.

## Tests

- `client/test/i18n.test.js`: the lookup order on a small catalogue (places in another order,
  the more particular entry first, a name kept as it is, an entry that leaves an English
  phrase in a place giving way to one that leaves none, parts only inside places, sentences
  and status lines piece by piece, a phrase never a whole sentence); the Hindi catalogue's
  places, script and NFC, and `place()`; and the same languages in `preloader-boot.js` and
  `i18n.js`, each with a catalogue.
- `client/test/transport.start-over.test.js`: a setup refused twice is made a third time and
  connects; refused three times, it gives up after three connections.
- `client/test/invite-package.test.js`: an invite with "Passphrase: none" reads as no
  passphrase.
- `client/test/pq-link.test.js`: a key refused three times is made on the fourth try and both
  sides agree; four refusals end the exchange, and NotSupportedError ends it at the first.
- WebRTC `advanced-panel`: every control under Advanced on real pages. Connection details for
  one device on both sides and for two devices on the host, each line and chip, named lines
  kept untranslated, and "Not connected" on a page with no session and after leaving; the room
  owner line on both sides, its ids kept as they are; the live statistics for one device and
  for two, with no address in them, copied and read back from the clipboard, and empty once
  switched off; a file sent at priority 7 arriving whole; the activity list searched, filtered
  by kind, copied (one line and none), saved as text and as JSON and read back, and cleared;
  the network line for custom servers, relay only without and with a TURN server, invalid
  JSON, and the setup put in the invite link's fragment and taken out again, with the session
  still up; on a fresh page, Generate, Check and join asking for what is missing, and Fill
  from pasted invite with the host's copied invite, after which that page joins as a second
  device; a fingerprint copied whole; the browser check against what the browser has; and the
  readouts in Hindi and back.
- WebRTC `hindi`: one device in Hindi by its address, the other by its browser's language; no
  visible English sentence on either; a file and a message named "Send" arrive as "Send", the
  offer's buttons in Hindi; English and back in the middle of the session, with messages
  still going both ways; no errors on either page.
- The layout gate's `hindi` runs at 320, 390 and 1280 px: the landing page with everything
  open, the switch both ways, the dashboard's first screen and the invite, every layout check,
  no visible English sentence, and `?lang=en` in a Hindi browser.
- The layout gate at every width it checks, in English and in Hindi, and again in DejaVu Sans:
  the dashboard's bar on two rows up to 860 px (the brand and every button, then the pill) and
  on one row wider, with nothing in the pill cut off.
- `scripts/lang-check.cjs` with `e2e/text-probe.cjs`: every text the WebRTC suite showed,
  translated as the page would, with nothing left in English but names that are the same in
  every language.
