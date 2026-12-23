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
 * picture goes over the connection itself, and two engines have to agree on it. The
 * browser's own screen picker cannot be answered in a test, so the screen is a moving canvas,
 * whose picture has to move on the other side. WebKit's test build makes no frames from a
 * canvas, so where it shows its screen the check ends at the picture being sent.
 *
 * Then each engine connects once more as the host with its address hidden, so through
 * Ephera's relay (Stage 43), to the next engine, and the same files go both ways. A screen
 * is not offered there: the relay carries data only.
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

      await page.locator('#hero').getByRole('button', { name: 'Start a transfer' }).click();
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

      await page.locator('#return-landing').click();
      await page.waitForFunction(() => /Could not open the About page/.test(document.querySelector('#status').textContent || ''), null, { timeout: 10_000 });
      assert.strictEqual(await page.locator('.app-shell-dashboard').count(), 1, `${label}: the dashboard was left for a page that did not load`);

      blocked = false;
      await page.locator('#return-landing').click();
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
      await page.locator('#hero').getByRole('button', { name: 'Start a transfer' }).click();
      await page.locator('.app-shell-dashboard').waitFor({ state: 'visible', timeout: 5_000 });
      const detector = await page.evaluate(() => typeof BarcodeDetector === 'function');
      await page.waitForFunction((d) => typeof window.qrcode === 'function' && (d || typeof window.jsQR === 'function'), detector, { timeout: 10_000 });
      await page.locator('#launchpad-host').click();
      await page.locator('#invite-card').waitFor({ state: 'visible', timeout: 15_000 });
      await page.locator('#show-invite-qr').click();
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
      await page.locator('#disconnect').click();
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
      await page.locator('#language-switch').click();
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

// In place of the screen picker: a canvas that keeps changing, 640 by 360.
function fakeScreen() {
  if (!navigator.mediaDevices) return;
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const ctx = canvas.getContext('2d');
    let n = 0;
    const draw = () => {
      ctx.fillStyle = `hsl(${(n += 9) % 360} 70% 45%)`;
      ctx.fillRect(0, 0, 640, 360);
    };
    draw();
    const stream = canvas.captureStream(15);
    const timer = setInterval(draw, 66);
    stream.getVideoTracks()[0].addEventListener('ended', () => clearInterval(timer));
    return stream;
  };
}

// One side shows its screen and the other watches it move, then stops; then the other way.
async function screenBothWays(label, a, b) {
  for (const [sharer, viewer] of [[a, b], [b, a]]) {
    const what = `${label}: ${sharer.engine.name} shows its screen to ${viewer.engine.name}`;
    await sharer.page.waitForFunction(() => {
      const button = document.getElementById('show-screen');
      return !button.hidden && !button.disabled && button.textContent === 'Show my screen';
    }, null, { timeout: 10_000 });
    // Put in place on the page itself: WebKit under Playwright skips init scripts on a page
    // opened by a link that ends in a fragment.
    await sharer.page.evaluate(fakeScreen);
    await sharer.page.locator('#show-screen').click();
    const watch = viewer.page.locator('#transfers .transfer-action', { hasText: /^Watch$/ }).last();
    await watch.waitFor({ state: 'visible', timeout: 10_000 });
    await watch.click();
    if (sharer.engine.name === 'webkit') {
      // WebKit's test build has no camera and makes no frames from a canvas, so it has no
      // picture to send. As the sharer it is checked up to the picture going: it answered,
      // and the other side took the answer and is waiting for the picture.
      await sharer.page.waitForFunction(() => document.getElementById('transfers').textContent.includes('They see your screen now'), null, { timeout: 10_000 });
      await viewer.page.waitForTimeout(1500);
      assert.ok(await viewer.page.evaluate(() => !document.getElementById('screen-view').hidden), `${what}: the answer was refused`);
    } else {
      try {
        // The shape of the canvas, at whatever size the sender chose to start with: Firefox
        // starts a canvas small, as it would a camera, where a real screen keeps its size.
        await viewer.page.waitForFunction(() => {
          const video = document.getElementById('screen-video');
          return !document.getElementById('screen-view').hidden && video.videoHeight > 0
            && Math.abs(video.videoWidth / video.videoHeight - 16 / 9) < 0.02;
        }, null, { timeout: 20_000 });
      } catch (err) {
        throw new Error(`${what}: no picture (${String(err && err.message ? err.message : err).split('\n')[0]})`);
      }
      // What the other side drew, as decoded here: a corner's colour, which changes as it moves.
      const corner = () => viewer.page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 8;
        canvas.height = 8;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(document.getElementById('screen-video'), 0, 0, 8, 8);
        return Array.from(ctx.getImageData(2, 2, 1, 1).data.slice(0, 3)).join(',');
      });
      const seen = new Set([await corner()]);
      for (let i = 0; i < 6 && seen.size < 3; i++) {
        await viewer.page.waitForTimeout(300);
        seen.add(await corner());
      }
      assert.ok(seen.size >= 3, `${what}: the picture does not move (${[...seen].join(' | ')})`);
    }
    await viewer.page.locator('#screen-stop-watching').click();
    await viewer.page.waitForFunction(() => document.getElementById('screen-view').hidden, null, { timeout: 5_000 });
    await sharer.page.waitForFunction(() => document.getElementById('show-screen').textContent === 'Show my screen', null, { timeout: 10_000 });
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
    await hostPage.locator('#launchpad-host').click();
    await hostPage.locator('#invite-card').waitFor({ state: 'visible', timeout: 15_000 });

    if (byCode) {
      // 2. The other device types the join code: two engines' X25519 and connection
      //    certificates have to agree, and the passphrase comes across with the code.
      await hostPage.waitForFunction(() => /^[0-9]{3} [0-9]{3} [0-9]{3}$/.test(document.querySelector('#join-code-value').textContent), null, { timeout: 10_000 });
      const code = await hostPage.locator('#join-code-value').textContent();
      await joinPage.goto(`${baseUrl}/?dashboard=1`, { waitUntil: 'domcontentloaded' });
      await joinPage.locator('#join-code-input').fill(code);
      await joinPage.locator('#join-with-code').click();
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

    if (hideAddress) {
      await hostPage.waitForFunction(
        () => document.getElementById('product-signal-label').textContent === 'Connected, your address hidden',
        null,
        { timeout: 15_000 },
      );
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

      // 5. A screen, both ways; never through Ephera's relay.
      if (hideAddress) {
        for (const page of [hostPage, joinPage]) {
          await page.waitForFunction(() => {
            const button = document.getElementById('show-screen');
            return !button.hidden && button.disabled && button.title === 'Not through Ephera’s relay: it carries files and messages only';
          }, null, { timeout: 10_000 });
        }
      } else {
        await screenBothWays(label, { page: hostPage, engine: host }, { page: joinPage, engine: joiner });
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
    await hostPage.locator('#disconnect').click();
    await hostPage.locator('#room-controls').waitFor({ state: 'visible', timeout: 10_000 });
    await joinPage.locator('#notice').waitFor({ state: 'visible', timeout: 20_000 });

    assert.deepStrictEqual(hostErrors, [], `${label}: errors in the ${host.name} console`);
    assert.deepStrictEqual(joinErrors, [], `${label}: errors in the ${joiner.name} console`);

    const rate = (r) => `${(r.bytes / (1024 * 1024)).toFixed(1)} MiB in ${(r.ms / 1000).toFixed(1)}s`;
    console.log(`PASS ${label}: host sent ${rate(forward)}, joiner sent ${rate(backward)}, all hashes match${hideAddress ? ', no screen through the relay' : ', a screen shown both ways'}`);
  } finally {
    await hostContext.close().catch(() => {});
    await joinContext.close().catch(() => {});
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

  try {
    ({ engines, skipped } = await launchEngines(playwright, { names: ENGINES, required: REQUIRED, baseUrl }));
    if (engines.length < 2) {
      throw new Error(`Need at least two usable engines, have ${engines.length} (${engines.map((e) => e.name).join(', ') || 'none'}). Run: npx playwright install firefox webkit`);
    }

    for (const engine of engines) {
      await runFrontDoor({ baseUrl, engine });
    }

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

    console.log(`PASS cross-browser gate: ${ran} pairing(s) across ${engines.map((e) => e.name).join(', ')}${skipped.length ? `; skipped ${skipped.map((s) => s.name).join(', ')}` : ''}`);
  } finally {
    for (const engine of engines) await engine.browser.close().catch(() => {});
    await stopProcess(app.proc);
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
