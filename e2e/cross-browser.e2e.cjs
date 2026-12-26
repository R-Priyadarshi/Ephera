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
 * Then each pairing shows a screen both ways (Stage 45): the description that asks for the
 * picture goes over the connection itself, and two engines have to agree on it. The browser's
 * own screen picker cannot be answered in a test, so the screen is a moving canvas, whose
 * picture has to move on the other side, and Chromium's has a sound, another in each ear, as
 * only Chrome and Edge take it (Stage 49). WebKit's test build sends no frames of a canvas over
 * a direct connection, so where it shows its screen the check ends at the picture being sent.
 *
 * Then each pairing talks live both ways (Stage 46): one rings, the other answers, each hears
 * the other, whose microphone is a tone of its own, and sees its camera, a canvas; both are off
 * once the call ends. Every packet of its sound is of one size (Stage 49). Then each shows its
 * screen once more: a second picture on a connection can stay blank where the first did not
 * (Stage 48), and a screen after a call must not take the call's place on it (Stage 49).
 *
 * Then each engine connects once more as the host with its address hidden, so through
 * Ephera's relay (Stage 43), to the next engine: the same files, screens and calls both ways,
 * packed, sealed and played by the page itself (Stage 49), and WebKit's pictures among them.
 *
 * Then a Firefox set up as Tor Browser is at its Safer level (WebRTC, the camera and the
 * microphone off; fingerprinting resisted, which gives pages blank pictures; no JIT) connects
 * to each engine through Ephera's relay, as the host and as the device that joins, and the
 * same files go both ways (Stage 46). It watches the other's screen, and hears it (Stage 49).
 *
 * Then each engine hosts a call of three (Stage 49), with one device connected directly and one
 * that hides its address: each hears the other two and not itself, and sees them.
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
  hears,
  launchEngines,
  letWorkletsRun,
  parseList,
  press,
  sendAndVerify,
  sha256,
  snapshot,
  speaksEvenly,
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
        steps: 3,
        guideOpen: false,
        qrLibraries: 'undefined/undefined',
      }, `${label}: landing page`);
      assert.deepStrictEqual(requests.landing(), ['/landing-react/landing-react.js'], `${label}: the landing page is fetched once`);
      assert.deepStrictEqual(
        [...new Set(requests.fonts())].sort(),
        ['/fonts/ibm-plex-mono-latin-400-normal.woff2', '/fonts/sora-latin-wght-normal.woff2'],
        `${label}: fonts a first visit fetched`,
      );
      assert.deepStrictEqual(requests.vendor(), [], `${label}: QR libraries in the page load`);
      assert.deepStrictEqual(requests.outside(), [], `${label}: requests that left the site`);

      // The second device's way in: straight to the box for the code, which stays in view.
      await press(page.locator('#hero').getByRole('button', { name: 'Join with a code' }));
      await page.locator('.app-shell-dashboard').waitFor({ state: 'visible', timeout: 5_000 });
      await page.waitForTimeout(900);
      const box = await page.evaluate(() => {
        const { top, bottom } = document.querySelector('#join-code-input').getBoundingClientRect();
        return { typing: document.activeElement.id, inView: top > document.querySelector('.topbar').getBoundingClientRect().bottom && bottom < window.innerHeight };
      });
      assert.deepStrictEqual(box, { typing: 'join-code-input', inView: true }, `${label}: Join with a code`);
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
      await press(page.locator('#hero').getByRole('button', { name: 'Start a private room' }));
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

  // 5. The Hindi file is lost on its way: the page asks for it once more by itself, and again
  //    each time Hindi is chosen.
  {
    const context = await engine.browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    try {
      let lost = (url) => !url.includes('?attempt=');
      await page.route('**/lang/hi.js*', (route) => (lost(route.request().url()) ? route.abort() : route.continue()));
      const reads = (code) => page.waitForFunction((lang) => {
        const root = document.documentElement;
        return root.lang === lang && !root.classList.contains('translating')
          && /[\u0900-\u097F]/.test(document.querySelector('#launchpad-host').textContent) === (lang === 'hi');
      }, code, { timeout: 5_000 }).catch(() => { throw new Error(`${label}: the Hindi file lost: the page is not in "${code}"`); });
      await page.goto(`${baseUrl}/?dashboard=1&lang=hi`, { waitUntil: 'load' });
      await reads('hi');
      lost = () => true;
      await page.reload({ waitUntil: 'load' });
      await reads('en');
      lost = () => false;
      await press(page.locator('#language-switch'));
      await reads('hi');
    } finally {
      await context.close();
    }
  }

  // 6. A part of the app that does not arrive: none of it runs, and the page says so and works
  //    once loaded again.
  {
    const context = await engine.browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    try {
      let missing = true;
      await page.route('**/live-relay.js*', (route) => (missing ? route.abort() : route.continue()));
      await page.goto(`${baseUrl}/?dashboard=1`, { waitUntil: 'load' });
      const notice = page.locator('.no-app');
      await notice.waitFor({ state: 'visible', timeout: 5_000 });
      assert.match(await notice.innerText(), /did not load completely/, `${label}: a part of the app missing`);
      missing = false;
      await press(notice.getByRole('button'));
      await page.locator('.app-shell-dashboard').waitFor({ state: 'visible', timeout: 10_000 });
      assert.strictEqual(await notice.count(), 0, `${label}: the message is still there after loading again`);
    } finally {
      await context.close();
    }
  }

  console.log(`PASS ${label}: intro opens by itself, landing page and QR code are fetched when needed, Hindi on request and after its file was lost, a missing part is said`);
}

// In place of the screen picker, the camera and the microphone: canvases that keep changing
// colour, 640 by 360 for a screen and 640 by 480 for a camera, and a steady tone. Where the
// browser takes a screen's sound, that is a tone in each ear; elsewhere asking for it is refused,
// and the picture has to be asked for alone. What is taken is kept, to see that it is let go. They
// go on the prototype: WebKit forgets a property set on navigator.mediaDevices itself once it
// cleans up memory, and the page then asks for the real screen or microphone, which a test browser
// refuses.
const EARS = [440, 880];

function fakeDevices({ tone, ears }) {
  if (!navigator.mediaDevices || window.__taken) return;
  window.__taken = [];
  const keep = (stream) => {
    window.__taken.push(...stream.getTracks());
    return stream;
  };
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
  const sounding = (left, right) => {
    const ctx = new AudioContext();
    const both = ctx.createChannelMerger(2);
    for (const [side, hz] of [left, right].entries()) {
      const source = ctx.createOscillator();
      const quieter = ctx.createGain();
      source.frequency.value = hz;
      quieter.gain.value = 0.25;
      source.connect(quieter).connect(both, 0, side);
      source.start();
    }
    const sink = ctx.createMediaStreamDestination();
    both.connect(sink);
    return sink.stream;
  };
  const devices = Object.getPrototypeOf(navigator.mediaDevices);
  devices.getDisplayMedia = async (options) => {
    if (options.audio && !ears) throw new TypeError('No sound of a screen here');
    const stream = moving(640, 360);
    if (options.audio) stream.addTrack(sounding(...ears).getAudioTracks()[0]);
    return keep(stream);
  };
  devices.getUserMedia = async (constraints) => keep(constraints.video ? moving(640, 480) : sounding(tone, tone));
}

// Counts the sound a page sends in a call, from outside, for speaksEvenly: over a direct connection
// by the browser's own statistics, and through the relay by the size of each sealed message, which
// is what the relay sees. While only a voice goes, a message is 25 bytes (its kind, its time, the
// heading of the piece in it and the seal) and 89 for every 20 ms of the voice: 80, and 9 that say
// when. It is 25 more where it tells the other device how late that one's messages come. One of any
// other size counts as a byte, which no whole number of packets is.
function countSound() {
  if (window.__soundSent) return;
  const connections = new Set();
  let relayed = 0;
  if (typeof RTCPeerConnection === 'function') {
    for (const name of ['setLocalDescription', 'setRemoteDescription']) {
      const native = RTCPeerConnection.prototype[name];
      RTCPeerConnection.prototype[name] = function keep(...args) {
        connections.add(this);
        return native.apply(this, args);
      };
    }
  }
  const { send } = WebSocket.prototype;
  WebSocket.prototype.send = function count(data) {
    const blocks = [25, 50].map((rest) => (data.byteLength - rest) / 89).find(Number.isInteger);
    if (typeof data !== 'string') relayed += blocks ? blocks * 80 : 1;
    return send.call(this, data);
  };
  window.__soundSent = async () => {
    const out = { audioOut: relayed, soundPackets: 0, loudness: false };
    for (const pc of connections) {
      if (pc.connectionState === 'closed') continue;
      (await pc.getStats()).forEach((stat) => {
        if (stat.type !== 'outbound-rtp' || stat.kind !== 'audio') return;
        out.audioOut += stat.bytesSent;
        out.soundPackets += stat.packetsSent;
      });
      out.loudness ||= pc.remoteDescription.sdp.includes('audio-level');
    }
    return out;
  };
}

// What a device takes stops once nothing wants it.
async function letGoOf(what, { page, engine }) {
  const left = await page.evaluate(() => (window.__taken || []).filter((track) => track.readyState !== 'ended').map((track) => track.kind).join());
  assert.strictEqual(left, '', `${what}: left on in ${engine.name}`);
}

// One side sees the other's picture move. The shape of the canvas, at whatever size the sender
// chose to start with: Firefox starts a canvas small, as it would a camera, where a real screen
// keeps its size. Then its colours as drawn here, left and right, as two may be side by side, which
// change as the picture moves: a browser can give the size of a picture that stays black. A browser
// that gives pages blank pictures is asked for what is on its screen instead.
async function seesItMove(what, { page, engine }, selector, shape) {
  try {
    await page.waitForFunction(([picture, wanted]) => {
      const el = document.querySelector(picture);
      if (!el || el.closest('[hidden]')) return false;
      const [width, height] = [el.videoWidth ?? el.width, el.videoHeight ?? el.height];
      return height > 0 && Math.abs(width / height - wanted) < 0.02;
    }, [selector, shape], { timeout: 20_000 });
  } catch (err) {
    throw new Error(`${what}: no picture (${String(err && err.message ? err.message : err).split('\n')[0]})`);
  }
  // In eighths of its width; as high as a picture beside another is.
  const places = [2, 5];
  const look = async () => {
    if (engine.caps.red !== false) {
      return page.evaluate(([picture, across]) => {
        const canvas = document.createElement('canvas');
        canvas.width = 8;
        canvas.height = 8;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(document.querySelector(picture), 0, 0, 8, 8);
        return across.map((x) => ctx.getImageData(x, 2, 1, 1).data.slice(0, 3).join());
      }, [selector, places]);
    }
    const box = await page.locator(selector).boundingBox();
    const shots = [];
    for (const x of places) {
      const clip = { x: box.x + (box.width * (x + 0.5)) / 8, y: box.y + (box.height * 2.5) / 8, width: 2, height: 2 };
      shots.push(sha256(await page.screenshot({ clip })));
    }
    return shots;
  };
  const seen = places.map(() => new Set());
  for (let i = 0; i < 12 && seen.some((colours) => colours.size < 3); i++) {
    if (i) await page.waitForTimeout(300);
    (await look()).forEach((colour, place) => seen[place].add(colour));
  }
  assert.ok(seen.every((colours) => colours.size >= 3), `${what}: the picture does not move (${seen.map((colours) => [...colours].join(' | ')).join(' and ')})`);
}

const CAMERA = '#call-faces .call-remote:not([hidden])';
const SCREEN = '#screen-view .screen-video:not([hidden])';

// Over a direct connection WebKit's test build sends no frames of a canvas, and a tone broken up
// into noise: there only that some sound comes is checked. Through the relay the page sends both.
const sendsWell = ({ engine }, relayed) => relayed || engine.name !== 'webkit';
// A stream that a page makes itself, as it does of what comes through the relay, the same build
// passes on with noise of its own: there no tone is said to be missing.
const without = ({ engine }, relayed, tones) => (relayed && engine.name === 'webkit' ? {} : { without: tones });

function ring({ page }) {
  return page.waitForFunction(() => {
    const button = document.getElementById('talk-live');
    return !button.hidden && !button.disabled && button.textContent === 'Talk live';
  }, null, { timeout: 10_000 }).then(() => press(page.locator('#talk-live')));
}

async function answer(what, { page, engine }) {
  await page.locator('#call-answer').waitFor({ state: 'visible', timeout: 10_000 });
  await press(page.locator('#call-answer'));
  await page.waitForFunction(() => !document.getElementById('call-clock').hidden, null, { timeout: 20_000 })
    .catch((err) => { throw new Error(`${what}: not live on ${engine.name} (${String(err && err.message ? err.message : err).split('\n')[0]})`); });
}

// One side calls and the other answers, each hears the other, never itself, and sees its camera;
// then the one called hangs up, and nothing is left on. Then the other way, on what the first call
// made, and the one calling hangs up.
async function callBothWays(label, a, b, relayed) {
  for (const [caller, callee, ender] of [[a, b, b], [b, a, b]]) {
    const what = `${label}: ${caller.engine.name} calls ${callee.engine.name}`;
    await ring(caller);
    await answer(what, callee);
    for (const [side, other] of [[callee, caller], [caller, callee]]) {
      const heard = `${what}, heard by ${side.engine.name}`;
      if (sendsWell(other, relayed)) await hears(heard, side.page, [other.tone], without(side, relayed, [side.tone]));
      else await hears(heard, side.page, null);
      await speaksEvenly(`${what}, said by ${side.engine.name}`, side.page);
    }
    for (const [side, other] of [[caller, callee], [callee, caller]]) {
      if (!sendsWell(side, relayed)) continue;
      await press(side.page.locator('#call-camera'));
      await seesItMove(`${what}, the camera of the ${side === caller ? 'caller' : 'one called'} seen by ${other.engine.name}`, other, CAMERA, 4 / 3);
    }
    await press(ender.page.locator('#call-end'));
    for (const side of [caller, callee]) {
      await side.page.waitForFunction(() => document.getElementById('call-view').hidden, null, { timeout: 10_000 });
      await letGoOf(`${what}, after the call`, side);
    }
  }
}

// One side shows its screen and the other watches it move, and hears it where the browser takes
// its sound, then stops. Then the other way, from a side that can show one.
async function screenBothWays(label, a, b, relayed) {
  for (const [sharer, viewer] of [[a, b], [b, a]]) {
    if (sharer.engine.caps.media === false) continue;
    const what = `${label}: ${sharer.engine.name} shows its screen to ${viewer.engine.name}`;
    await sharer.page.waitForFunction(() => {
      const button = document.getElementById('show-screen');
      return !button.hidden && !button.disabled && button.textContent === 'Show my screen';
    }, null, { timeout: 10_000 });
    await press(sharer.page.locator('#show-screen'));
    const watch = viewer.page.locator('#transfers .transfer-action', { hasText: /^Watch$/ }).last();
    await watch.waitFor({ state: 'visible', timeout: 10_000 });
    await press(watch);
    if (sendsWell(sharer, relayed)) await seesItMove(what, viewer, SCREEN, 16 / 9);
    else {
      // Checked up to the picture going: it answered, and the other side took the answer and is
      // waiting for the picture.
      await sharer.page.waitForFunction(() => document.getElementById('transfers').textContent.includes('They see your screen now'), null, { timeout: 10_000 });
      await viewer.page.waitForTimeout(1500);
      assert.ok(await viewer.page.evaluate(() => !document.getElementById('screen-view').hidden), `${what}: the answer was refused`);
    }
    if (sharer.ears) {
      for (const [channel, hz] of EARS.entries()) {
        await hears(`${what}, ear ${channel}`, viewer.page, [hz], { ...without(viewer, relayed, [EARS[1 - channel]]), channel });
      }
    }
    assert.strictEqual(await viewer.page.locator('#screen-sound').isVisible(), !!sharer.ears, `${what}: the button for its sound`);
    await press(viewer.page.locator('#screen-stop-watching'));
    await viewer.page.waitForFunction(() => document.getElementById('screen-view').hidden, null, { timeout: 5_000 });
    await sharer.page.waitForFunction(() => document.getElementById('show-screen').textContent === 'Show my screen', null, { timeout: 10_000 });
    await letGoOf(`${what}, after it`, sharer);
  }
}

// A browser with no camera, microphone or screen to give is offered neither, and offers a
// recording in place of a screen; one that calls it is told so.
async function cannotTalk(label, { page, engine }, other) {
  const offered = await page.evaluate(() => ({
    shown: ['talk-live', 'show-screen', 'send-recording'].filter((id) => !document.getElementById(id).hidden).join(),
    why: document.getElementById('live-why').textContent,
  }));
  assert.deepStrictEqual(offered, {
    shown: 'send-recording',
    why: 'This browser cannot show its screen live: record it with the device’s own screen recorder, then send the recording. They see it once and get no copy.',
  }, `${label}: what ${engine.name} is offered`);
  await ring(other);
  await other.page.waitForFunction(() => document.getElementById('transfers').textContent.includes('The other device cannot talk live from the browser it uses. Nothing was sent.'), null, { timeout: 10_000 });
  await letGoOf(`${label}, a call it cannot take`, other);
}

async function openSide(engine, tone, errors) {
  const context = await engine.browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  watchErrors(page, errors);
  await letWorkletsRun(page);
  return { context, page, engine, tone, ears: engine.name === 'chromium' ? EARS : null };
}

async function makeRoom(baseUrl, { page }, hideAddress) {
  await page.goto(`${baseUrl}/?dashboard=1`, { waitUntil: 'domcontentloaded' });
  if (hideAddress) await hideItsAddress(page);
  await press(page.locator('#launchpad-host'));
  await page.locator('#invite-card').waitFor({ state: 'visible', timeout: 15_000 });
}

function hideItsAddress(page) {
  return page.evaluate(() => {
    const box = document.getElementById('hide-address');
    box.checked = true;
    box.dispatchEvent(new Event('change'));
  });
}

// The other device types the join code: two engines' X25519 and connection certificates have to
// agree, and the passphrase comes across with the code.
async function joinByCode(baseUrl, host, { page }, hideAddress) {
  await host.page.waitForFunction(() => /^[0-9]{3} [0-9]{3} [0-9]{3}$/.test(document.querySelector('#join-code-value').textContent), null, { timeout: 10_000 });
  const code = await host.page.locator('#join-code-value').textContent();
  await page.goto(`${baseUrl}/?dashboard=1`, { waitUntil: 'domcontentloaded' });
  if (hideAddress) await hideItsAddress(page);
  await page.locator('#join-code-input').fill(code);
  await press(page.locator('#join-with-code'));
}

function untilVerified({ page }) {
  return page.waitForFunction(() => document.querySelector('#security-chip').textContent.includes('Verified'), null, { timeout: CONNECT_TIMEOUT_MS });
}

async function explained(err, sides) {
  const views = await Promise.all(sides.map(({ page }) => snapshot(page)));
  return new Error([
    String(err && err.message ? err.message : err),
    ...sides.map(({ engine }, i) => `${i ? 'joiner' : 'host'} (${engine.name}): ${JSON.stringify(views[i])}`),
  ].join('\n'));
}

async function runPair({ baseUrl, host, joiner, byCode, hideAddress = false }) {
  const label = `${host.name} -> ${joiner.name} ${byCode ? 'by code' : 'by link'}${hideAddress ? ', address hidden, through Ephera’s relay' : ''}`;
  const hostErrors = [];
  const joinErrors = [];
  const hostSide = await openSide(host, 500, hostErrors);
  const joinSide = await openSide(joiner, 700, joinErrors);
  const { page: hostPage } = hostSide;
  const { page: joinPage } = joinSide;

  try {
    // 1. Host creates a room, with its address hidden when asked: with no TURN server that
    //    goes through Ephera's relay (Stage 43), whose sealing two engines have to agree on.
    await makeRoom(baseUrl, hostSide, hideAddress);

    if (byCode) await joinByCode(baseUrl, hostSide, joinSide);
    else {
      // 2. The link alone is enough: the other device opens it and types nothing.
      await hostPage.locator('#include-passphrase-link').check();
      await hostPage.waitForFunction(() => /passphrase=/.test(document.querySelector('#join-link').value), null, { timeout: 10_000 });
      await joinPage.goto(await hostPage.locator('#join-link').inputValue(), { waitUntil: 'domcontentloaded' });
    }
    await Promise.all([untilVerified(hostSide), untilVerified(joinSide)]).catch(async (err) => {
      throw await explained(`${label}: the two browsers never reached "Verified" (${String(err && err.message ? err.message : err).split('\n')[0]})`, [hostSide, joinSide]);
    });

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
    for (const side of [hostSide, joinSide]) {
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
    let live;
    try {
      forward = await sendAndVerify({ label: `${label} (host sends)`, from: hostPage, to: joinPage, files: forwardFiles });

      // 4. Joiner -> host on the same session.
      const backwardFiles = [
        { name: `cross-${joiner.name}-to-${host.name}.bin`, mimeType: 'application/octet-stream', buffer: crypto.randomBytes(Math.max(1024 * 1024, Math.floor(LARGE_BYTES / 2))) },
      ];
      backward = await sendAndVerify({ label: `${label} (joiner sends)`, from: joinPage, to: hostPage, files: backwardFiles });

      // 5. A screen and a call, both ways, and a screen once more. The stand-ins are put in place
      //    on the pages themselves: WebKit under Playwright skips init scripts on a page opened by
      //    a link that ends in a fragment.
      const sides = [hostSide, joinSide];
      for (const { page, tone, ears } of sides) {
        await page.evaluate(fakeDevices, { tone, ears });
        await page.evaluate(countSound);
      }
      const unable = sides.find((side) => side.engine.caps.media === false);
      await screenBothWays(label, ...sides, relayed);
      if (unable) await cannotTalk(label, unable, sides.find((side) => side !== unable));
      else await callBothWays(label, ...sides, relayed);
      await screenBothWays(`${label}, after a call`, ...sides, relayed);
      live = unable ? `its screen watched in ${unable.engine.name}` : 'screens and calls both ways';
    } catch (err) {
      throw await explained(err, [hostSide, joinSide]);
    }

    // 6. Leaving is explained on the other side.
    await press(hostPage.locator('#disconnect'));
    await hostPage.locator('#room-controls').waitFor({ state: 'visible', timeout: 10_000 });
    await joinPage.locator('#notice').waitFor({ state: 'visible', timeout: 20_000 });

    assert.deepStrictEqual(hostErrors, [], `${label}: errors in the ${host.name} console`);
    assert.deepStrictEqual(joinErrors, [], `${label}: errors in the ${joiner.name} console`);

    const rate = (r) => `${(r.bytes / (1024 * 1024)).toFixed(1)} MiB in ${(r.ms / 1000).toFixed(1)}s`;
    console.log(`PASS ${label}: host sent ${rate(forward)}, joiner sent ${rate(backward)}, all hashes match, ${live}`);
  } finally {
    await hostSide.context.close().catch(() => {});
    await joinSide.context.close().catch(() => {});
  }
}

// A call of three: the device that made the room rings both, one connected directly and one that
// hides its address and so comes through Ephera's relay. Each is told before it answers that one
// more will hear it. Each hears the other two, never itself, and sees their cameras: the one in the
// middle each apart, the others in one picture. Taken out by one press, a device leaves the other
// two talking; ended by the one that made the room, the call is over for all.
async function runGroup({ baseUrl, host, direct, relayed }) {
  const label = `a call of three: ${host.name} with ${direct.name}, and ${relayed.name} through Ephera’s relay`;
  const errors = [[], [], []];
  const sides = [];
  try {
    for (const [i, engine] of [host, direct, relayed].entries()) sides.push(await openSide(engine, [500, 700, 1100][i], errors[i]));
    const [middle, ...others] = sides;
    await makeRoom(baseUrl, middle, false);
    for (const [i, side] of others.entries()) {
      if (i) {
        await press(middle.page.locator('#add-device'));
        await middle.page.locator('#invite-card').waitFor({ state: 'visible', timeout: 10_000 });
      }
      await joinByCode(baseUrl, middle, side, i === 1);
      await untilVerified(side);
      await middle.page.waitForFunction((n) => document.querySelectorAll('#device-list .device').length === n && document.getElementById('invite-card').hidden, i + 1, { timeout: 15_000 });
    }
    for (const { page, tone, ears } of sides) await page.evaluate(fakeDevices, { tone, ears });
    await ring(middle);
    for (const side of others) {
      await side.page.waitForFunction(() => document.getElementById('call-state').textContent.startsWith('With 1 more device, which will hear you too. '), null, { timeout: 10_000 });
    }
    for (const side of others) await answer(label, side);
    // The voice of the first is noise to all where its browser sends it so, and to the first all
    // that the one in the middle sends.
    const [first, second] = others;
    const clear = sendsWell(first, false);
    for (const side of sides) {
      const heard = `${label}, heard by ${side.engine.name}`;
      const tones = sides.filter((one) => one !== side && (clear || one !== first)).map(({ tone }) => tone);
      if (side === first && !sendsWell(middle, false)) await hears(heard, side.page, null);
      else await hears(heard, side.page, tones, clear || side === first ? without(side, side !== first, [side.tone]) : {});
    }
    for (const side of sides) await press(side.page.locator('#call-camera'));
    if (clear) await seesItMove(`${label}, the first seen in the middle`, middle, 'video.call-remote:not([hidden])', 4 / 3);
    await seesItMove(`${label}, the second seen in the middle`, middle, 'canvas.call-remote:not([hidden])', 4 / 3);
    if (sendsWell(middle, false)) await seesItMove(`${label}, the two others seen by the first`, first, CAMERA, 4 / 3);
    await seesItMove(`${label}, the two others seen by the second`, second, CAMERA, 4 / 3);
    // One is taken out, and the two left hear each other alone.
    await press(middle.page.locator('.call-person button').first());
    await first.page.waitForFunction(() => document.getElementById('call-view').hidden, null, { timeout: 10_000 });
    await letGoOf(`${label}, taken out`, first);
    for (const [side, other] of [[middle, second], [second, middle]]) {
      await hears(`${label}, once one was taken out, heard by ${side.engine.name}`, side.page, [other.tone], without(side, true, [first.tone, side.tone]));
    }
    await press(middle.page.locator('#call-end'));
    for (const side of [middle, second]) {
      await side.page.waitForFunction(() => document.getElementById('call-view').hidden, null, { timeout: 10_000 });
      await letGoOf(`${label}, after the call`, side);
    }
    for (const [i, side] of sides.entries()) assert.deepStrictEqual(errors[i], [], `${label}: errors in the ${side.engine.name} console`);
    console.log(`PASS ${label}`);
  } catch (err) {
    throw await explained(err, sides);
  } finally {
    for (const { context } of sides) await context.close().catch(() => {});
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
    // Each engine in the middle of a call of three.
    for (const [index, host] of engines.entries()) {
      const others = [1, 2].map((step) => engines[(index + step) % engines.length]);
      await runGroup({ baseUrl, host, direct: others[0], relayed: others[1] });
    }

    console.log(`PASS cross-browser gate: ${ran} pairing(s) and ${engines.length} calls of three across ${engines.map((e) => e.name).join(', ')}${skipped.length ? `; skipped ${skipped.map((s) => s.name).join(', ')}` : ''}`);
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
