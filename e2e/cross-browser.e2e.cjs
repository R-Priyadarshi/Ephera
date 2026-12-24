/* eslint-disable no-console */
/**
 * Cross-browser transfer gate.
 *
 * Every other E2E suite drives Chrome on both ends. This one puts a different
 * engine on each side (Chromium, Firefox, WebKit) and drives the real UI the
 * way a person does: create a room, open the invite link on the other device
 * (or, in every other pairing, type the join code it shows), wait until both
 * sides say "Verified", pick "Download when finished", send
 * files in both directions, and compare the SHA-256 of what the browser
 * downloaded with what was sent.
 *
 * It exists because "works in every browser" is only true if the passphrase
 * proof, flow control, receipts and download mode interoperate between
 * engines, not just between two copies of the same one.
 *
 * Then each pairing shows a screen both ways, twice each (Stage 45): the description that asks
 * for the picture goes over the connection itself, and two engines have to agree on it. The
 * browser's own screen picker cannot be answered in a test, so the screen is a moving canvas,
 * whose picture has to move on the other side. WebKit's test build makes no frames from a
 * canvas, so where it shows its screen the check ends at the picture being sent. Where it
 * watches, the second picture comes only once it has asked for a whole frame (Stage 48).
 *
 * Then each pairing talks live both ways (Stage 46): one rings, the other answers, each hears
 * the other, by the browser's own count of the sound that arrives, and sees its camera. The
 * microphone is a tone and the camera a canvas, and both are off once the call ends.
 *
 * Then each engine connects once more as the host with its address hidden, so through
 * Ephera's relay (Stage 43), to the next engine, and the same files go both ways. Neither a
 * screen nor a call is offered there: the relay carries data only.
 *
 * Then a Firefox set up as Tor Browser is at its Safer level (WebRTC, the camera and the
 * microphone off; fingerprinting resisted, which gives pages blank pictures; no JIT) connects
 * to each engine through Ephera's relay, as the host and as the device that joins, and the
 * same files go both ways (Stage 46).
 *
 * And a note sealed in each engine, the Tor-like Firefox among them, opens in every other.
 *
 * Before the pairings, each engine walks through the front door on its own:
 * the landing page behind the intro that opens by itself, the landing page
 * fetched only when a visit needs it, and the QR code drawn by a library that
 * is fetched on first use. Those depend on how an engine loads scripts and
 * fonts, which is exactly where engines differ.
 *
 * Needs the Firefox and WebKit builds that match the installed `playwright`
 * package:   npx playwright install firefox webkit
 * An engine that is not installed, or that has no WebRTC in its Playwright
 * build on this platform, is reported as SKIPPED rather than failed.
 *
 * Env:
 * - CROSS_BROWSER_ENGINES   comma list, default "chromium,firefox,webkit"
 * - CROSS_BROWSER_REQUIRE   comma list of engines that must not be skipped
 * - CROSS_BROWSER_LARGE_MB  size of the larger payload, default 8
 * - CHROME_PATH             Chrome/Chromium executable for the chromium engine
 */

const assert = require('assert');
const crypto = require('crypto');
const {
  launchEngines,
  parseList,
  press,
  sendAndVerify,
  snapshot,
  startAppServer,
  stopProcess,
  watchErrors,
  watchRequests,
} = require('./browsers.cjs');

const ENGINES = parseList(process.env.CROSS_BROWSER_ENGINES, ['chromium', 'firefox', 'webkit']);
const REQUIRED = new Set(parseList(process.env.CROSS_BROWSER_REQUIRE, []));
const LARGE_BYTES = (() => {
  const mb = Number(process.env.CROSS_BROWSER_LARGE_MB || 8);
  const safe = Number.isFinite(mb) && mb > 0 ? Math.min(40, mb) : 8;
  return Math.floor(safe * 1024 * 1024);
})();

const CONNECT_TIMEOUT_MS = 45_000;

const LANDING_SCRIPT = '**/landing-react/landing-react.js*';

// The landing page's HTML is in index.html from the start; it works once its script has taken
// it over and marked the root. The browsers here stay automated, as a search engine's are, and
// are shown what a person is shown.
const LANDING_READY = '#landing-react-root[data-ready]';

// Keeps the landing page's first element as the HTML brings it, to tell later whether the
// script took it over (as it should) or threw it away and drew a new one (a mismatch).
function keepLandingFromHtml() {
  const keep = () => {
    const first = document.querySelector('#landing-react-root > *');
    if (first && !window.__landingFromHtml) window.__landingFromHtml = first;
  };
  new MutationObserver(keep).observe(document, { childList: true, subtree: true });
}

async function runFrontDoor({ baseUrl, engine }) {
  const label = `front door ${engine.name}`;

  // 1. A first visit: the intro, which opens by itself onto the landing page.
  {
    const context = await engine.browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript(keepLandingFromHtml);
    const page = await context.newPage();
    const errors = [];
    watchErrors(page, errors);
    const requests = watchRequests(page, baseUrl);
    try {
      await page.goto(`${baseUrl}/`, { waitUntil: 'commit' });
      await page.locator('#ephera-preloader').waitFor({ state: 'visible', timeout: 10_000 });
      await page.locator('#ephera-preloader').waitFor({ state: 'hidden', timeout: 20_000 });
      await page.locator(LANDING_READY).waitFor({ state: 'attached', timeout: 5_000 });
      await page.locator('#hero h1').waitFor({ state: 'visible', timeout: 5_000 });
      await page.evaluate(() => document.fonts.ready);
      const state = await page.evaluate(() => ({
        automated: navigator.webdriver === true,
        kept: document.querySelector('#landing-react-root > *') === window.__landingFromHtml,
        inert: document.querySelector('main.app').inert,
        headline: getComputedStyle(document.querySelector('#hero h1')).fontFamily.split(',')[0].replace(/["']/g, ''),
        sora: document.fonts.check('700 32px "Sora"'),
        mono: document.fonts.check('400 12px "IBM Plex Mono"') && document.fonts.check('600 12px "IBM Plex Mono"'),
        steps: document.querySelectorAll('.how-steps-three .how-step-card').length,
        guideOpen: document.querySelector('#how-full-guide').open,
        qrLibraries: `${typeof window.qrcode}/${typeof window.jsQR}`,
      }));
      assert.deepStrictEqual(state, {
        automated: true,
        kept: true,
        inert: false,
        headline: 'Sora',
        sora: true,
        mono: true,
        steps: 3,
        guideOpen: false,
        qrLibraries: 'undefined/undefined',
      }, `${label}: landing page`);
      assert.deepStrictEqual(requests.landing(), ['/landing-react/landing-react.js'], `${label}: the landing page is fetched once`);
      assert.deepStrictEqual(requests.vendor(), [], `${label}: QR libraries in the page load`);
      assert.deepStrictEqual(requests.outside(), [], `${label}: requests that left the site`);

      await press(page.locator('#hero').getByRole('button', { name: 'Start a transfer' }));
      await page.locator('.app-shell-dashboard').waitFor({ state: 'visible', timeout: 5_000 });
      assert.deepStrictEqual(errors, [], `${label}: errors on a first visit`);
    } finally {
      await context.close();
    }
  }

  // 2. A dashboard link, which is what a join link is: the landing page is not fetched until
  //    "About Ephera" asks for it. Its first fetch fails here; pressing again fetches again.
  {
    const context = await engine.browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    watchErrors(page, errors);
    const requests = watchRequests(page, baseUrl);
    try {
      let blocked = true;
      await page.route(LANDING_SCRIPT, (route) => (blocked ? route.abort() : route.continue()));
      await page.goto(`${baseUrl}/?dashboard=1`, { waitUntil: 'load' });
      assert.strictEqual(await page.locator('#ephera-preloader').isVisible(), false, `${label}: a dashboard link showed the intro`);
      await page.locator('.app-shell-dashboard').waitFor({ state: 'visible', timeout: 5_000 });
      assert.deepStrictEqual(requests.landing(), [], `${label}: a dashboard link fetched the landing page`);

      await press(page.locator('#return-landing'));
      await page.waitForFunction(() => /Could not open the About page/.test(document.querySelector('#status').textContent || ''), null, { timeout: 10_000 });
      assert.strictEqual(await page.locator('.app-shell-dashboard').count(), 1, `${label}: the dashboard was left for a page that did not load`);

      blocked = false;
      await press(page.locator('#return-landing'));
      await page.locator('.app-shell-landing').waitFor({ state: 'visible', timeout: 15_000 });
      await page.locator(LANDING_READY).waitFor({ state: 'attached', timeout: 5_000 });
      await page.locator('#hero h1').waitFor({ state: 'visible', timeout: 5_000 });
      assert.deepStrictEqual(
        requests.landing(),
        ['/landing-react/landing-react.js', '/landing-react/landing-react.js?attempt=1'],
        `${label}: fetches of the landing page`,
      );

      // 3. Back on the dashboard. What draws and reads QR codes is fetched once the connect
      //    screen is up, since connecting without internet (Stage 36) has no way to fetch it
      //    later, and once only; the invite's code is drawn with it.
      await press(page.locator('#hero').getByRole('button', { name: 'Start a transfer' }));
      await page.locator('.app-shell-dashboard').waitFor({ state: 'visible', timeout: 5_000 });
      const detector = await page.evaluate(() => typeof BarcodeDetector === 'function');
      await page.waitForFunction((d) => typeof window.qrcode === 'function' && (d || typeof window.jsQR === 'function'), detector, { timeout: 10_000 });
      await press(page.locator('#launchpad-host'));
      await page.locator('#invite-card').waitFor({ state: 'visible', timeout: 15_000 });
      await press(page.locator('#show-invite-qr'));
      await page.locator('#invite-qr-canvas').waitFor({ state: 'visible', timeout: 10_000 });
      const drawn = await page.evaluate(() => {
        const canvas = document.querySelector('#invite-qr-canvas');
        const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        let dark = 0;
        for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 128) dark += 1;
        return { side: canvas.width, dark: dark / (pixels.length / 4) };
      });
      assert(drawn.side >= 200 && drawn.dark > 0.15 && drawn.dark < 0.7, `${label}: the invite QR code is not a code: ${JSON.stringify(drawn)}`);
      assert.deepStrictEqual(
        requests.vendor().sort(),
        detector ? ['/vendor/qrcode-generator.js'] : ['/vendor/jsQR.js', '/vendor/qrcode-generator.js'],
        `${label}: what the dashboard fetched for QR codes`,
      );
      await press(page.locator('#disconnect'));
      assert.deepStrictEqual(requests.outside(), [], `${label}: requests that left the site`);
      // The fetch that was made to fail is reported by the browser itself; nothing else is.
      const unexpected = errors.filter((entry) => !/landing-react\.js|Failed to load resource|ERR_FAILED|NS_ERROR|Load failed|Importing a module script failed/i.test(entry));
      assert.deepStrictEqual(unexpected, [], `${label}: errors on a dashboard link`);
    } finally {
      await context.close();
    }
  }

  // 4. Hindi, asked for in the address: fetched as a module of its own, translated before the
  //    dashboard is shown, and back to English with the switch.
  {
    const context = await engine.browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    watchErrors(page, errors);
    const requests = watchRequests(page, baseUrl);
    try {
      await page.goto(`${baseUrl}/?dashboard=1&lang=hi`, { waitUntil: 'load' });
      await page.locator('.app-shell-dashboard').waitFor({ state: 'visible', timeout: 5_000 });
      await page.waitForFunction(() => !document.documentElement.classList.contains('translating'), null, { timeout: 5_000 });
      const read = () => page.evaluate(() => ({
        lang: document.documentElement.lang,
        start: document.querySelector('#launchpad-host').textContent.trim(),
        title: document.title,
      }));
      const hindi = await read();
      assert(hindi.lang === 'hi' && /[\u0900-\u097F]/.test(hindi.start) && /[\u0900-\u097F]/.test(hindi.title), `${label}: not in Hindi: ${JSON.stringify(hindi)}`);
      await press(page.locator('#language-switch'));
      await page.waitForFunction(() => document.documentElement.lang === 'en', null, { timeout: 5_000 });
      const english = await read();
      assert(!/[\u0900-\u097F]/.test(english.start + english.title), `${label}: not back in English: ${JSON.stringify(english)}`);
      assert.deepStrictEqual(requests.outside(), [], `${label}: requests that left the site`);
      assert.deepStrictEqual(errors, [], `${label}: errors in Hindi`);
    } finally {
      await context.close();
    }
  }

  console.log(`PASS ${label}: intro opens by itself, landing page and QR code are fetched when needed, Hindi on request`);
}

// In place of the screen picker, the camera and the microphone: canvases that keep changing
// colour, 640 by 360 for a screen and 640 by 480 for a camera, and a steady tone. What a call
// takes is kept, to see that it is let go when the call ends. They go on the prototype: WebKit
// forgets a property set on navigator.mediaDevices itself once it cleans up memory, and the
// page then asks for the real screen or microphone, which a test browser refuses.
function fakeDevices() {
  if (!navigator.mediaDevices || window.__callTracks) return;
  window.__callTracks = [];
  const moving = (width, height) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    let n = 0;
    const draw = () => {
      ctx.fillStyle = `hsl(${(n += 9) % 360} 70% 45%)`;
      ctx.fillRect(0, 0, width, height);
    };
    draw();
    const stream = canvas.captureStream(15);
    const [track] = stream.getVideoTracks();
    const timer = setInterval(() => {
      if (track.readyState === 'ended') clearInterval(timer);
      else draw();
    }, 66);
    return stream;
  };
  const sounding = () => {
    const ctx = new AudioContext();
    const tone = ctx.createOscillator();
    const sink = ctx.createMediaStreamDestination();
    tone.connect(sink);
    tone.start();
    return sink.stream;
  };
  const devices = Object.getPrototypeOf(navigator.mediaDevices);
  devices.getDisplayMedia = async () => moving(640, 360);
  devices.getUserMedia = async (constraints) => {
    const stream = constraints.video ? moving(640, 480) : sounding();
    window.__callTracks.push(...stream.getTracks());
    return stream;
  };
}

// Every connection a call is described on, kept to read the browser's own statistics.
function keepConnections() {
  if (window.__pcs) return;
  window.__pcs = new Set();
  const proto = RTCPeerConnection.prototype;
  for (const name of ['setLocalDescription', 'setRemoteDescription']) {
    const native = proto[name];
    proto[name] = function keep(...args) {
      window.__pcs.add(this);
      return native.apply(this, args);
    };
  }
}

function soundPacketsIn(page) {
  return page.evaluate(async () => {
    let packets = 0;
    for (const pc of window.__pcs || []) {
      if (pc.connectionState === 'closed') continue;
      (await pc.getStats()).forEach((report) => {
        if (report.type === 'inbound-rtp' && (report.kind || report.mediaType) === 'audio') packets += report.packetsReceived || 0;
      });
    }
    return packets;
  });
}

// Sound keeps arriving: at least 20 more packets, 0.4 s of it, within 7.5 s.
async function hearsTheOther(what, page) {
  const start = await soundPacketsIn(page);
  let now = start;
  for (let i = 0; i < 30 && now - start < 20; i++) {
    await page.waitForTimeout(250);
    now = await soundPacketsIn(page);
  }
  assert.ok(now - start >= 20, `${what}: ${now - start} packets of sound arrived`);
}

// One side sees the other's picture move. The shape of the canvas, at whatever size the sender
// chose to start with: Firefox starts a canvas small, as it would a camera, where a real screen
// keeps its size. Then a corner's colour as drawn here, which changes as the picture moves: a
// browser can give the size of a picture that stays black.
async function seesItMove(what, page, id, shape) {
  try {
    await page.waitForFunction(([video, wanted]) => {
      const el = document.getElementById(video);
      return !el.closest('[hidden]') && el.videoHeight > 0 && Math.abs(el.videoWidth / el.videoHeight - wanted) < 0.02;
    }, [id, shape], { timeout: 20_000 });
  } catch (err) {
    throw new Error(`${what}: no picture (${String(err && err.message ? err.message : err).split('\n')[0]})`);
  }
  const corner = () => page.evaluate((video) => {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(document.getElementById(video), 0, 0, 8, 8);
    return Array.from(ctx.getImageData(2, 2, 1, 1).data.slice(0, 3)).join(',');
  }, id);
  const seen = new Set([await corner()]);
  for (let i = 0; i < 10 && seen.size < 3; i++) {
    await page.waitForTimeout(300);
    seen.add(await corner());
  }
  assert.ok(seen.size >= 3, `${what}: the picture does not move (${[...seen].join(' | ')})`);
}

// One side calls and the other answers, each hears the other and sees its camera; then the one
// called hangs up, and nothing is left on. Then the other way, on what the first call made, and
// the one calling hangs up.
async function callBothWays(label, a, b) {
  for (const [caller, callee, ender] of [[a, b, b], [b, a, b]]) {
    const what = `${label}: ${caller.engine.name} calls ${callee.engine.name}`;
    for (const side of [caller, callee]) await side.page.evaluate(keepConnections);
    await caller.page.waitForFunction(() => {
      const button = document.getElementById('talk-live');
      return !button.hidden && !button.disabled && button.textContent === 'Talk live';
    }, null, { timeout: 10_000 });
    await press(caller.page.locator('#talk-live'));
    await callee.page.locator('#call-answer').waitFor({ state: 'visible', timeout: 10_000 });
    await press(callee.page.locator('#call-answer'));
    for (const side of [caller, callee]) {
      await side.page.waitForFunction(() => !document.getElementById('call-clock').hidden, null, { timeout: 20_000 })
        .catch((err) => { throw new Error(`${what}: not live on ${side.engine.name} (${String(err && err.message ? err.message : err).split('\n')[0]})`); });
    }
    await hearsTheOther(`${what}, heard by ${callee.engine.name}`, callee.page);
    await hearsTheOther(`${what}, heard by ${caller.engine.name}`, caller.page);
    for (const [side, other] of [[caller, callee], [callee, caller]]) {
      // WebKit's test build has no camera.
      if (side.engine.name === 'webkit') continue;
      await press(side.page.locator('#call-camera'));
      await seesItMove(`${what}, the camera of the ${side === caller ? 'caller' : 'one called'} seen by ${other.engine.name}`, other.page, 'call-remote', 4 / 3);
    }
    await press(ender.page.locator('#call-end'));
    for (const side of [caller, callee]) {
      await side.page.waitForFunction(() => document.getElementById('call-view').hidden, null, { timeout: 10_000 });
      const left = await side.page.evaluate(() => window.__callTracks.filter((track) => track.readyState !== 'ended').map((track) => track.kind).join());
      assert.strictEqual(left, '', `${what}: left on in ${side.engine.name} after the call`);
    }
  }
}

// One side shows its screen and the other watches it move, then stops, and once more on the
// same connection; then the other way.
async function screenBothWays(label, a, b) {
  for (const [sharer, viewer] of [[a, b], [b, a]]) {
    for (const turn of ['', ', again']) {
      const what = `${label}: ${sharer.engine.name} shows its screen to ${viewer.engine.name}${turn}`;
      await sharer.page.waitForFunction(() => {
        const button = document.getElementById('show-screen');
        return !button.hidden && !button.disabled && button.textContent === 'Show my screen';
      }, null, { timeout: 10_000 });
      await press(sharer.page.locator('#show-screen'));
      const watch = viewer.page.locator('#transfers .transfer-action', { hasText: /^Watch$/ }).last();
      await watch.waitFor({ state: 'visible', timeout: 10_000 });
      await press(watch);
      if (sharer.engine.name === 'webkit') {
        // WebKit's test build has no camera and makes no frames from a canvas, so it has no
        // picture to send. As the sharer it is checked up to the picture going: it answered,
        // and the other side took the answer and is waiting for the picture.
        await sharer.page.waitForFunction(() => document.getElementById('transfers').textContent.includes('They see your screen now'), null, { timeout: 10_000 });
        await viewer.page.waitForTimeout(1500);
        assert.ok(await viewer.page.evaluate(() => !document.getElementById('screen-view').hidden), `${what}: the answer was refused`);
      } else await seesItMove(what, viewer.page, 'screen-video', 16 / 9);
      await press(viewer.page.locator('#screen-stop-watching'));
      await viewer.page.waitForFunction(() => document.getElementById('screen-view').hidden, null, { timeout: 5_000 });
      await sharer.page.waitForFunction(() => document.getElementById('show-screen').textContent === 'Show my screen', null, { timeout: 10_000 });
    }
  }
}

async function runPair({ baseUrl, host, joiner, byCode, hideAddress = false }) {
  const label = `${host.name} -> ${joiner.name} ${byCode ? 'by code' : 'by link'}${hideAddress ? ', address hidden, through Ephera’s relay' : ''}`;
  const hostContext = await host.browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
  const joinContext = await joiner.browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
  const hostErrors = [];
  const joinErrors = [];
  const hostPage = await hostContext.newPage();
  const joinPage = await joinContext.newPage();
  watchErrors(hostPage, hostErrors);
  watchErrors(joinPage, joinErrors);

  try {
    // 1. Host creates a room, with its address hidden when asked: with no TURN server that
    //    goes through Ephera's relay (Stage 43), whose sealing two engines have to agree on.
    await hostPage.goto(`${baseUrl}/?dashboard=1`, { waitUntil: 'domcontentloaded' });
    if (hideAddress) {
      await hostPage.evaluate(() => {
        const box = document.getElementById('hide-address');
        box.checked = true;
        box.dispatchEvent(new Event('change'));
      });
    }
    await press(hostPage.locator('#launchpad-host'));
    await hostPage.locator('#invite-card').waitFor({ state: 'visible', timeout: 15_000 });

    if (byCode) {
      // 2. The other device types the join code: two engines' X25519 and connection
      //    certificates have to agree, and the passphrase comes across with the code.
      await hostPage.waitForFunction(() => /^[0-9]{3} [0-9]{3} [0-9]{3}$/.test(document.querySelector('#join-code-value').textContent), null, { timeout: 10_000 });
      const code = await hostPage.locator('#join-code-value').textContent();
      await joinPage.goto(`${baseUrl}/?dashboard=1`, { waitUntil: 'domcontentloaded' });
      await joinPage.locator('#join-code-input').fill(code);
      await press(joinPage.locator('#join-with-code'));
    } else {
      // 2. The link alone is enough: the other device opens it and types nothing.
      await hostPage.locator('#include-passphrase-link').check();
      await hostPage.waitForFunction(() => /passphrase=/.test(document.querySelector('#join-link').value), null, { timeout: 10_000 });
      await joinPage.goto(await hostPage.locator('#join-link').inputValue(), { waitUntil: 'domcontentloaded' });
    }
    try {
      await Promise.all([
        hostPage.waitForFunction(() => document.querySelector('#security-chip').textContent.includes('Verified'), null, { timeout: CONNECT_TIMEOUT_MS }),
        joinPage.waitForFunction(() => document.querySelector('#security-chip').textContent.includes('Verified'), null, { timeout: CONNECT_TIMEOUT_MS }),
      ]);
    } catch (err) {
      const [hostView, joinView] = await Promise.all([snapshot(hostPage), snapshot(joinPage)]);
      throw new Error([
        `${label}: the two browsers never reached "Verified" (${String(err && err.message ? err.message : err).split('\n')[0]})`,
        `host (${host.name}): ${JSON.stringify(hostView)}`,
        `joiner (${joiner.name}): ${JSON.stringify(joinView)}`,
      ].join('\n'));
    }

    // Through Ephera's relay, each says so: a device that hides its address, or has no WebRTC,
    // that its address is hidden, and the other that it goes through a relay.
    const relayed = hideAddress || !host.caps.webrtc || !joiner.caps.webrtc;
    if (relayed) {
      for (const [page, engine] of [[hostPage, host], [joinPage, joiner]]) {
        const own = (engine === host && hideAddress) || !engine.caps.webrtc;
        await page.waitForFunction(
          (text) => document.getElementById('product-signal-label').textContent === text,
          own ? 'Connected, your address hidden' : 'Connected through a relay',
          { timeout: 15_000 },
        );
      }
    }

    // The folder choice must only be offered where the browser can honour it.
    for (const side of [{ page: hostPage, engine: host }, { page: joinPage, engine: joiner }]) {
      const folderOffered = await side.page.locator('#pick-receive-folder').isVisible();
      assert.strictEqual(
        folderOffered,
        side.engine.caps.folderPicker,
        `${label}: "Save to a folder" visible=${folderOffered} on ${side.engine.name}, whose folder picker support is ${side.engine.caps.folderPicker}`,
      );
      assert.strictEqual(await side.page.locator('#ready-download').isVisible(), true, `${label}: download mode is not offered on ${side.engine.name}`);
    }

    // 3. Host -> joiner: a larger random file (exercises flow control and
    //    per-chunk encryption) plus a small one with a non-ASCII name.
    const forwardFiles = [
      { name: `cross-${host.name}-to-${joiner.name}.bin`, mimeType: 'application/octet-stream', buffer: crypto.randomBytes(LARGE_BYTES) },
      { name: 'résumé – 測試 file.txt', mimeType: 'text/plain', buffer: Buffer.from('Ephera cross-browser check.\n'.repeat(257), 'utf8') },
    ];
    let forward;
    let backward;
    try {
      forward = await sendAndVerify({ label: `${label} (host sends)`, from: hostPage, to: joinPage, files: forwardFiles });

      // 4. Joiner -> host on the same session.
      const backwardFiles = [
        { name: `cross-${joiner.name}-to-${host.name}.bin`, mimeType: 'application/octet-stream', buffer: crypto.randomBytes(Math.max(1024 * 1024, Math.floor(LARGE_BYTES / 2))) },
      ];
      backward = await sendAndVerify({ label: `${label} (joiner sends)`, from: joinPage, to: hostPage, files: backwardFiles });

      // 5. A screen and a call, both ways; never through Ephera's relay, and not even offered
      //    where there is no WebRTC.
      if (relayed) {
        for (const [page, engine] of [[hostPage, host], [joinPage, joiner]]) {
          // The Live card says why, or, with no WebRTC to show a screen live, offers a recording.
          await page.waitForFunction((webrtc) => {
            const relayOnly = 'Not through Ephera’s relay: it carries files and messages only';
            const recordingHow = 'This browser cannot show its screen live: record it with the device’s own screen recorder, then send the recording. They see it once and get no copy.';
            const why = document.getElementById('live-why');
            return !why.hidden && why.textContent === (webrtc ? relayOnly : recordingHow)
              && document.getElementById('send-recording').hidden === webrtc
              && ['show-screen', 'talk-live'].every((id) => {
                const button = document.getElementById(id);
                return webrtc ? !button.hidden && button.disabled && button.title === relayOnly : button.hidden;
              });
          }, engine.caps.webrtc, { timeout: 10_000 });
        }
      } else {
        // Put in place on the pages themselves: WebKit under Playwright skips init scripts on a
        // page opened by a link that ends in a fragment.
        for (const page of [hostPage, joinPage]) await page.evaluate(fakeDevices);
        await screenBothWays(label, { page: hostPage, engine: host }, { page: joinPage, engine: joiner });
        await callBothWays(label, { page: hostPage, engine: host }, { page: joinPage, engine: joiner });
      }
    } catch (err) {
      const [hostView, joinView] = await Promise.all([snapshot(hostPage), snapshot(joinPage)]);
      throw new Error([
        String(err && err.message ? err.message : err),
        `host (${host.name}): ${JSON.stringify(hostView)}`,
        `joiner (${joiner.name}): ${JSON.stringify(joinView)}`,
      ].join('\n'));
    }

    // 6. Leaving is explained on the other side.
    await press(hostPage.locator('#disconnect'));
    await hostPage.locator('#room-controls').waitFor({ state: 'visible', timeout: 10_000 });
    await joinPage.locator('#notice').waitFor({ state: 'visible', timeout: 20_000 });

    assert.deepStrictEqual(hostErrors, [], `${label}: errors in the ${host.name} console`);
    assert.deepStrictEqual(joinErrors, [], `${label}: errors in the ${joiner.name} console`);

    const rate = (r) => `${(r.bytes / (1024 * 1024)).toFixed(1)} MiB in ${(r.ms / 1000).toFixed(1)}s`;
    console.log(`PASS ${label}: host sent ${rate(forward)}, joiner sent ${rate(backward)}, all hashes match${relayed ? ', no screen or call through the relay' : ', a screen shown and a call made both ways'}`);
  } finally {
    await hostContext.close().catch(() => {});
    await joinContext.close().catch(() => {});
  }
}

// A Firefox set up as Tor Browser 16 is at its Safer level, from Tor Browser's own settings:
// WebRTC, the camera and the microphone off, and fingerprinting resisted, which among much else
// gives pages a blank picture for what they draw (000-tor-browser.js); and no JIT, MathML,
// Graphite or SVG fonts (SecurityLevel.sys.mjs), nor, as NoScript does, WebAssembly or fonts
// from the site. Safer is Standard and more, so what works here works at Standard too.
const TOR_BROWSER_SAFER = {
  'media.peerconnection.enabled': false,
  'media.navigator.enabled': false,
  'privacy.resistFingerprinting': true,
  'javascript.options.ion': false,
  'javascript.options.baselinejit': false,
  'javascript.options.native_regexp': false,
  'javascript.options.asmjs': false,
  'javascript.options.wasm': false,
  'mathml.disabled': true,
  'gfx.font_rendering.graphite.enabled': false,
  'gfx.font_rendering.opentype_svg.enabled': false,
  'gfx.downloadable_fonts.enabled': false,
};

// What a page in this browser is offered, read in a page of its own.
async function readCaps(browser, baseUrl) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/healthz`, { waitUntil: 'domcontentloaded' });
    return await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return {
        webrtc: typeof RTCPeerConnection === 'function',
        media: !!navigator.mediaDevices,
        wasm: typeof WebAssembly === 'object',
        folderPicker: typeof window.showDirectoryPicker === 'function',
        subtle: !!(window.crypto && window.crypto.subtle),
        red: r > 200 && g < 60 && b < 60,
      };
    });
  } finally {
    await context.close();
  }
}

async function launchTorLike(playwright, baseUrl) {
  const browser = await playwright.firefox.launch({ headless: true, firefoxUserPrefs: TOR_BROWSER_SAFER });
  try {
    // Now and then Firefox lets a page read back what it drew all the same, about one read in
    // a hundred here, so up to three pages are read: one blank picture shows the protection on.
    let caps = await readCaps(browser, baseUrl);
    for (let tries = 1; caps.red && tries < 3; tries++) caps = await readCaps(browser, baseUrl);
    assert.strictEqual(caps.webrtc, false, 'WebRTC is still on in the Firefox set up as Tor Browser');
    assert.strictEqual(caps.media, false, 'The camera and microphone are still offered in the Firefox set up as Tor Browser');
    assert.strictEqual(caps.wasm, false, 'WebAssembly is still on in the Firefox set up as Tor Browser');
    assert.strictEqual(caps.red, false, 'The Firefox set up as Tor Browser reads back what it draws');
    console.log('engine tor-safer: Firefox as Tor Browser at Safer: WebRTC, camera and microphone off, blank pictures, no JIT');
    return { name: 'tor-safer', browser, caps };
  } catch (err) {
    // Not handed back, so closed here: left open, it would keep the run from ending.
    await browser.close().catch(() => {});
    throw err;
  }
}

// A note sealed in one engine opens in every other: the same words, the same bytes.
async function sealedNotesAcross(baseUrl, engines) {
  const NOTE = 'Account 0123 4567 8901, IFSC SBIN0000001\nखाता — 🔐 and a second line';
  const pages = new Map();
  try {
    for (const engine of engines) {
      const context = await engine.browser.newContext({ viewport: { width: 1280, height: 900 } });
      pages.set(engine, { context, errors: [] });
    }
    for (const sealer of engines) {
      const page = await pages.get(sealer).context.newPage();
      watchErrors(page, pages.get(sealer).errors);
      await page.goto(`${baseUrl}/?dashboard=1`, { waitUntil: 'domcontentloaded' });
      await press(page.locator('#note-start'));
      await page.locator('#note-text').fill(NOTE);
      await press(page.locator('#note-go'));
      await page.locator('#note-made').waitFor({ state: 'visible', timeout: 20_000 });
      const link = await page.locator('#note-link').textContent();
      const words = await page.locator('#note-words').textContent();
      await page.close();
      for (const opener of engines) {
        if (opener === sealer) continue;
        const what = `a note sealed in ${sealer.name}, opened in ${opener.name}`;
        const reader = await pages.get(opener).context.newPage();
        watchErrors(reader, pages.get(opener).errors);
        await reader.goto(link, { waitUntil: 'domcontentloaded' });
        await reader.locator('#note-open-words').waitFor({ state: 'visible', timeout: 15_000 });
        assert.ok(!/note=/.test(await reader.evaluate(() => location.href)), `${what}: the note stayed in the address bar`);
        await reader.locator('#note-open-words').fill(words);
        await press(reader.locator('#note-open-go'));
        await reader.locator('#note-shown-box').waitFor({ state: 'visible', timeout: 20_000 })
          .catch(async () => { throw new Error(`${what}: not opened (${await reader.locator('#note-state').textContent()})`); });
        assert.strictEqual(await reader.locator('#note-shown').textContent(), NOTE, `${what}: the note changed`);
        await reader.close();
      }
    }
    for (const [engine, { errors }] of pages) assert.deepStrictEqual(errors, [], `sealed notes: errors in the ${engine.name} console`);
    console.log(`PASS sealed notes: each sealed in ${engines.map((e) => e.name).join(', ')} and opened in every other`);
  } finally {
    for (const { context } of pages.values()) await context.close().catch(() => {});
  }
}

async function main() {
  let playwright;
  try {
    // The full `playwright` package: its Firefox and WebKit drivers are the
    // ones `npx playwright install` fetches builds for.
    playwright = require('playwright');
  } catch (err) {
    throw new Error(`The "playwright" package is not installed (${err && err.message ? err.message : err}). Run npm install.`);
  }

  const app = await startAppServer();
  const baseUrl = `http://127.0.0.1:${app.port}`;
  let engines = [];
  let skipped = [];
  let torBrowser = null;

  try {
    ({ engines, skipped } = await launchEngines(playwright, { names: ENGINES, required: REQUIRED, baseUrl }));
    if (engines.length < 2) {
      throw new Error(`Need at least two usable engines, have ${engines.length} (${engines.map((e) => e.name).join(', ') || 'none'}). Run: npx playwright install firefox webkit`);
    }

    for (const engine of engines) {
      await runFrontDoor({ baseUrl, engine });
    }

    const torLike = engines.some((e) => e.name === 'firefox') ? await launchTorLike(playwright, baseUrl) : null;
    if (torLike) torBrowser = torLike.browser;
    await sealedNotesAcross(baseUrl, torLike ? [...engines, torLike] : engines);

    // Every ordered pair of different engines, so each one is exercised both
    // as the device that creates the room and as the one that joins it.
    // The second pairing of two engines joins by code, so each engine does both.
    let ran = 0;
    for (const [hostIndex, host] of engines.entries()) {
      for (const [joinerIndex, joiner] of engines.entries()) {
        if (host === joiner) continue;
        await runPair({ baseUrl, host, joiner, byCode: hostIndex > joinerIndex });
        ran += 1;
      }
    }
    // Through Ephera's relay, each engine once as the host and once as the other device.
    for (const [index, host] of engines.entries()) {
      const joiner = engines[(index + 1) % engines.length];
      if (joiner === host) continue;
      await runPair({ baseUrl, host, joiner, byCode: false, hideAddress: true });
      ran += 1;
    }
    // Without WebRTC, as in Tor Browser: as the host by link, and joining by code.
    if (torLike) {
      for (const other of engines) {
        await runPair({ baseUrl, host: torLike, joiner: other, byCode: false });
        await runPair({ baseUrl, host: other, joiner: torLike, byCode: true });
        ran += 2;
      }
    }

    console.log(`PASS cross-browser gate: ${ran} pairing(s) across ${engines.map((e) => e.name).join(', ')}${skipped.length ? `; skipped ${skipped.map((s) => s.name).join(', ')}` : ''}`);
  } finally {
    for (const engine of engines) await engine.browser.close().catch(() => {});
    if (torBrowser) await torBrowser.close().catch(() => {});
    await stopProcess(app.proc);
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
