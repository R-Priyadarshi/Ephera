/* eslint-disable no-console */
/**
 * Connecting without internet (Stage 36).
 *
 * Two devices that cannot reach Ephera's server can still connect: each shows
 * the other a QR code holding what its browser needs to be reached, and the
 * connection is made across the network the two share. This suite loads both
 * pages and then stops the server, so everything after happens as it would
 * with no internet at all:
 *
 * - the page says the server is out of reach and puts this way to connect first;
 * - the codes are read from pictures of each other's screen (a headless browser
 *   has no camera), the second one after a pause, as a person takes;
 * - both devices arrive at the same security code, say "Connected without
 *   internet", and move files both ways, checked byte for byte;
 * - the connection is cut in the middle of a file: the devices swap codes again
 *   and the file continues from where it stopped, with one fingerprint on both;
 * - one device leaves, and the other is told rather than left reconnecting.
 *
 * Before the pairings, each engine shows "No internet" when its browser is
 * offline. Every ordered pair of engines is then run, the same engine on both
 * sides included, since each side's browser does a different job.
 *
 * Env:
 * - OFFLINE_ENGINES         comma list, default "chromium,firefox,webkit"
 * - OFFLINE_REQUIRE         comma list of engines that must not be skipped
 * - OFFLINE_HIDE_ADDRESSES  1: each engine names its address with a made-up
 *                           .local name, as a phone's browser does (needs
 *                           multicast DNS on this machine)
 * - CHROME_PATH             Chrome/Chromium executable for the chromium engine
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  launchEngines,
  parseList,
  press,
  sendAndVerify,
  sha256,
  snapshot,
  startAppServer,
  stopProcess,
  watchErrors,
  watchRequests,
} = require('./browsers.cjs');

const ENGINES = parseList(process.env.OFFLINE_ENGINES, ['chromium', 'firefox', 'webkit']);
const REQUIRED = new Set(parseList(process.env.OFFLINE_REQUIRE, []));
const HIDE_ADDRESSES = process.env.OFFLINE_HIDE_ADDRESSES === '1';

const MIB = 1024 * 1024;
const STEP_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 30_000;
// How long the first device takes to scan the second one's code.
const SCAN_PAUSE_MS = Number(process.env.OFFLINE_SCAN_PAUSE_MS) || 7_000;
// The receiving side is slowed so the connection can be cut in the middle of a file.
const PAGE_QUERY = 'dashboard=1&e2e=1&askEachBatch=1&qrScanMode=jsqr&recvDelayMs=6';

// The server being gone is reported by the browser itself; nothing else may be.
const SERVER_GONE = /WebSocket|can.t establish a connection|Could not connect to the server|connection to ws:\/\/\S+\/signal was interrupted|^failed: \S+\/signal$/i;

function text(page, selector) {
  return page.evaluate((s) => String(document.querySelector(s).textContent || '').replace(/\s+/g, ' ').trim(), selector);
}

function offlineState(page) {
  return page.evaluate(() => window.__epheraE2E.offline);
}

function waitStep(page, step) {
  return page.waitForFunction(
    (s) => !!window.__epheraE2E.offline && window.__epheraE2E.offline.step === s,
    step,
    { timeout: STEP_TIMEOUT_MS },
  );
}

function waitVerified(...pages) {
  return Promise.all(pages.map((page) => page.waitForFunction(
    () => window.__epheraE2E.transportOpen === true && window.__epheraE2E.passphraseVerified === true,
    null,
    { timeout: CONNECT_TIMEOUT_MS },
  )));
}

function waitRowText(page, direction, wanted) {
  return page.waitForFunction(
    ({ d, t }) => Array.from(document.querySelectorAll(`#transfers .transfer-${d}`)).some((r) => !r.hidden && r.textContent.includes(t)),
    { d: direction, t: wanted },
    { timeout: STEP_TIMEOUT_MS },
  );
}

// The code as the page drew it, shown large enough for a camera. (Not a screenshot: in
// WebKit, Playwright takes one with a stylesheet the page's CSP refuses.)
async function pictureOfCode(page, file) {
  const canvas = page.locator('#offline-qr-canvas');
  await canvas.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  const drawn = await canvas.evaluate((c) => {
    const box = c.getBoundingClientRect();
    return { png: c.toDataURL('image/png'), side: Math.min(box.width, box.height) };
  });
  assert.ok(drawn.side >= 200, `the code is shown ${drawn.side}px wide, too small for a camera`);
  fs.writeFileSync(file, Buffer.from(drawn.png.split(',')[1], 'base64'));
  return file;
}

// "QR from a picture", as a person picks the photo.
async function readFromPicture(page, file) {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: STEP_TIMEOUT_MS }),
    press(page.locator('#offline-pair-image')),
  ]);
  await chooser.setFiles(file);
}

/**
 * The two codes, swapped: the first device's, read by the second, which then
 * shows its own; after a pause the first device reads whichever code the second
 * shows by then. Returns the codes that were read.
 */
async function swapCodes({ first, second, dir, round }) {
  const offer = (await offlineState(first)).code;
  assert.match(offer, /^EPHERA1 O /, `round ${round}: the first device's code`);
  await readFromPicture(second, await pictureOfCode(first, path.join(dir, `offer-${round}.png`)));
  await waitStep(second, 'code');
  const firstAnswer = (await offlineState(second)).code;
  assert.match(firstAnswer, /^EPHERA1 A /, `round ${round}: the second device's code`);

  await press(first.locator('#offline-pair-scan'));
  await waitStep(first, 'scan');
  await first.waitForTimeout(SCAN_PAUSE_MS);
  await waitStep(second, 'code');
  const answer = (await offlineState(second)).code;
  await readFromPicture(first, await pictureOfCode(second, path.join(dir, `answer-${round}.png`)));
  return { offer, answer, remade: answer !== firstAnswer };
}

// A browser that is offline says so, and offers connecting without the server.
async function runNoInternet({ baseUrl, engine }) {
  const label = `no internet ${engine.name}`;
  const context = await engine.browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  watchErrors(page, errors);
  try {
    await page.goto(`${baseUrl}/?${PAGE_QUERY}`, { waitUntil: 'load' });
    await page.locator('#offline-card').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    assert.strictEqual(await page.locator('#room-controls').getAttribute('data-no-server'), 'false', `${label}: online, the server was reported out of reach`);

    await context.setOffline(true);
    // Firefox under Playwright turns navigator.onLine false without the event a real change
    // of network fires.
    if (engine.name === 'firefox') await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await page.waitForFunction(() => document.querySelector('#product-signal-label').textContent === 'No internet', null, { timeout: STEP_TIMEOUT_MS });
    const shown = await page.evaluate(() => ({
      meta: document.querySelector('#product-signal-meta').textContent,
      pill: document.querySelector('#conn-pill').dataset.state,
      guide: document.querySelector('#guide-title').textContent,
      noServer: document.querySelector('#room-controls').dataset.noServer,
      firstCard: getComputedStyle(document.querySelector('#offline-card')).order,
    }));
    assert.deepStrictEqual(shown, {
      meta: 'Connect without internet below',
      pill: 'trouble',
      guide: 'No internet. You can still connect.',
      noServer: 'true',
      firstCard: '-1',
    }, `${label}: what an offline browser shows`);

    await context.setOffline(false);
    if (engine.name === 'firefox') await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(() => document.querySelector('#product-signal-label').textContent !== 'No internet', null, { timeout: STEP_TIMEOUT_MS });
    const unexpected = errors.filter((entry) => !SERVER_GONE.test(entry));
    assert.deepStrictEqual(unexpected, [], `${label}: errors`);
    console.log(`PASS ${label}`);
  } finally {
    await context.close().catch(() => {});
  }
}

async function runPair({ first: firstEngine, second: secondEngine }) {
  const label = `${firstEngine.name} -> ${secondEngine.name}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ephera-offline-'));
  const app = await startAppServer();
  const baseUrl = `http://127.0.0.1:${app.port}`;
  const contexts = [];
  const errors = { first: [], second: [] };
  let first;
  let second;

  try {
    for (const [role, engine] of [['first', firstEngine], ['second', secondEngine]]) {
      const context = await engine.browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
      contexts.push(context);
      const page = await context.newPage();
      watchErrors(page, errors[role]);
      page.on('requestfailed', (request) => errors[role].push(`failed: ${request.url()}`));
      if (role === 'first') first = page;
      else second = page;
    }
    const requests = [watchRequests(first, baseUrl), watchRequests(second, baseUrl)];

    // 1. Both pages load while the server is there, and fetch what draws and reads the codes.
    for (const page of [first, second]) {
      await page.goto(`${baseUrl}/?${PAGE_QUERY}`, { waitUntil: 'load' });
      await page.locator('#offline-card').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    }
    await Promise.all([first, second].map((page) => page.waitForFunction(
      () => typeof window.qrcode === 'function' && typeof window.jsQR === 'function',
      null,
      { timeout: STEP_TIMEOUT_MS },
    )));
    for (const watched of requests) {
      assert.deepStrictEqual(watched.vendor().sort(), ['/vendor/jsQR.js', '/vendor/qrcode-generator.js'], `${label}: what was fetched for the codes`);
    }
    // And the worker that fingerprints files, so without the server it still does.
    await Promise.all([first, second].map((page) => page.waitForFunction(
      () => window.__epheraE2E.fingerprintWorker === 'ready',
      null,
      { timeout: STEP_TIMEOUT_MS },
    )));

    // 2. The server goes away. Each page notices, and puts connecting without it first.
    await stopProcess(app.proc);
    for (const page of [first, second]) {
      await page.waitForFunction(() => document.querySelector('#product-signal-label').textContent === 'Server unreachable', null, { timeout: STEP_TIMEOUT_MS });
      assert.strictEqual(await text(page, '#guide-title'), 'Ephera’s server cannot be reached. You can still connect.', `${label}: the guide without the server`);
      assert.strictEqual(await page.evaluate(() => getComputedStyle(document.querySelector('#offline-card')).order), '-1', `${label}: connecting without internet is not first`);
    }

    // 3. The first device shows its code; the second reads it and shows its own; the first
    //    reads that. The passphrase travels in the first code.
    await press(first.locator('#offline-show'));
    await waitStep(first, 'code');
    const passphrase = await first.inputValue('#passphrase');
    assert.ok(passphrase.length >= 12, `${label}: the first device made no passphrase`);
    assert.strictEqual(await text(first, '#offline-pair-title'), 'Your code', `${label}: the first device's card`);
    await press(second.locator('#offline-scan'));
    await waitStep(second, 'scan');
    const round1 = await swapCodes({ first, second, dir, round: 1 });
    assert.strictEqual(await second.inputValue('#passphrase'), passphrase, `${label}: the passphrase did not arrive with the code`);
    await waitVerified(first, second);

    // 4. Connected, encrypted, and both devices agree on the security code.
    const views = await Promise.all([first, second].map((page) => page.evaluate(() => ({
      pill: document.querySelector('#product-signal-label').textContent,
      code: window.__epheraE2E.securityCode,
      card: document.querySelector('#offline-pair-card').hidden,
      connect: document.querySelector('#room-controls').hidden,
      security: document.querySelector('#security-card').hidden,
    }))));
    for (const view of views) {
      assert.strictEqual(view.pill, 'Connected without internet', `${label}: the pill`);
      assert.ok(view.card && view.connect && !view.security, `${label}: the cards on screen ${JSON.stringify(view)}`);
    }
    assert.ok(views[0].code && views[0].code === views[1].code, `${label}: security codes ${views[0].code} / ${views[1].code}`);

    // 5. Files both ways.
    const forward = await sendAndVerify({
      label: `${label} (first sends)`,
      from: first,
      to: second,
      files: [
        { name: `offline-${firstEngine.name}.bin`, mimeType: 'application/octet-stream', buffer: crypto.randomBytes(4 * MIB) },
        { name: 'résumé – 測試 file.txt', mimeType: 'text/plain', buffer: Buffer.from('Ephera without internet.\n'.repeat(257), 'utf8') },
      ],
    });
    const backward = await sendAndVerify({
      label: `${label} (second sends)`,
      from: second,
      to: first,
      files: [{ name: `offline-${secondEngine.name}.bin`, mimeType: 'application/octet-stream', buffer: crypto.randomBytes(2 * MIB) }],
    });

    // 6. The connection is cut in the middle of a file. The codes are swapped again and the
    //    file continues from where it stopped.
    const cutName = 'cut-off.bin';
    const cutBody = crypto.randomBytes(16 * MIB);
    const downloads = [];
    second.on('download', (download) => downloads.push(download));
    await first.locator('#file-input').setInputFiles([{ name: cutName, mimeType: 'application/octet-stream', buffer: cutBody }]);
    await first.waitForFunction(() => !document.querySelector('#send-file').disabled, null, { timeout: STEP_TIMEOUT_MS });
    await press(first.locator('#send-file'));
    const accept = second.locator('#transfers').getByRole('button', { name: 'Accept', exact: true });
    await accept.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await press(accept, { timeout: STEP_TIMEOUT_MS });
    await second.waitForFunction((n) => Array.from(document.querySelectorAll('#transfers .transfer-in')).some((r) => {
      const at = r.textContent.includes(n) && /Receiving · (\d+)%/.exec(r.textContent);
      return !!at && Number(at[1]) >= 20;
    }), cutName, { timeout: STEP_TIMEOUT_MS });
    await first.evaluate(() => window.__epheraE2E.dropLink());
    await Promise.all([waitRowText(first, 'out', 'Paused at'), waitRowText(second, 'in', 'Paused at')]);
    await Promise.all([waitStep(first, 'code'), waitStep(second, 'scan')]);
    assert.strictEqual(await text(first, '#guide-title'), 'Connection lost. Swap codes again', `${label}: the guide after the cut`);
    assert.strictEqual(await text(second, '#offline-pair-title'), 'Scan the first device’s new code', `${label}: the second device after the cut`);
    const round2 = await swapCodes({ first, second, dir, round: 2 });
    assert.notStrictEqual(round2.offer, round1.offer, `${label}: a code was shown twice`);
    await waitVerified(first, second);
    await first.waitForFunction(() => (window.__epheraE2E.resumedOutboundCount || 0) === 1, null, { timeout: STEP_TIMEOUT_MS });
    await second.waitForFunction(() => (window.__epheraE2E.resumedInboundCount || 0) === 1, null, { timeout: STEP_TIMEOUT_MS });
    const resumedAt = await second.evaluate(() => window.__epheraE2E.lastResumeOffset || 0);
    assert.ok(resumedAt >= 2 * MIB && resumedAt < cutBody.length, `${label}: resumed at ${resumedAt}`);
    await first.waitForFunction(
      (n) => Array.from(document.querySelectorAll('#transfers .transfer-out')).some((r) => r.textContent.includes(n) && r.textContent.includes('offered it as a download')),
      cutName,
      { timeout: 60_000 },
    );
    const deadline = Date.now() + 20_000;
    while (downloads.length === 0 && Date.now() < deadline) await second.waitForTimeout(100);
    assert.strictEqual(downloads.length, 1, `${label}: downloads of the file that was cut off`);
    assert.strictEqual(downloads[0].suggestedFilename(), cutName, `${label}: the download's name`);
    const received = fs.readFileSync(await downloads[0].path());
    assert.strictEqual(sha256(received), sha256(cutBody), `${label}: the file that was cut off arrived different`);
    // Both devices show it with one fingerprint, worked out without the server.
    await Promise.all([first, second].map((page) => page.waitForFunction(
      (hex) => Object.values(window.__epheraE2E.fingerprints || {}).some((f) => f.own === hex && f.peer === hex && f.state === 'match'),
      sha256(cutBody),
      { timeout: STEP_TIMEOUT_MS },
    )));

    // 7. The second device leaves; the first is told, not left waiting for codes.
    await press(second.locator('#disconnect'));
    await Promise.all([first, second].map((page) => page.waitForFunction(
      () => window.__epheraE2E.offline === null && !document.querySelector('#room-controls').hidden,
      null,
      { timeout: STEP_TIMEOUT_MS },
    )));
    assert.strictEqual(await text(first, '#notice-title'), 'The connection to the other device ended', `${label}: what the first device says`);

    for (const watched of requests) assert.deepStrictEqual(watched.outside(), [], `${label}: requests that left the site`);
    for (const [role, sink] of Object.entries(errors)) {
      assert.deepStrictEqual(sink.filter((entry) => !SERVER_GONE.test(entry)), [], `${label}: errors on the ${role} device`);
    }
    const rate = (r) => `${(r.bytes / MIB).toFixed(1)} MiB in ${(r.ms / 1000).toFixed(1)}s`;
    console.log(`PASS ${label}: first sent ${rate(forward)}, second sent ${rate(backward)}, a cut-off file continued at ${(resumedAt / MIB).toFixed(1)} MiB${round1.remade ? '; the second code was made again while it waited' : ''}`);
  } catch (err) {
    const pages = [['first', first], ['second', second]].filter(([, page]) => page);
    const seen = await Promise.all(pages.map(async ([role, page]) => `${role}: ${JSON.stringify({ ...(await snapshot(page)), offline: await offlineState(page).catch(() => 'unavailable') })}`));
    throw new Error([`${label}: ${err && err.message ? err.message : err}`, ...seen, ...Object.entries(errors).map(([role, sink]) => `${role} errors: ${JSON.stringify(sink)}`)].join('\n'));
  } finally {
    for (const context of contexts) await context.close().catch(() => {});
    await stopProcess(app.proc);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  let playwright;
  try {
    playwright = require('playwright');
  } catch (err) {
    throw new Error(`The "playwright" package is not installed (${err && err.message ? err.message : err}). Run npm install.`);
  }

  const app = await startAppServer();
  const baseUrl = `http://127.0.0.1:${app.port}`;
  let engines = [];
  let skipped = [];
  try {
    ({ engines, skipped } = await launchEngines(playwright, { names: ENGINES, required: REQUIRED, baseUrl, hideAddresses: HIDE_ADDRESSES }));
    if (engines.length === 0) throw new Error('No usable engine. Run: npx playwright install firefox webkit');
    for (const engine of engines) await runNoInternet({ baseUrl, engine });
    await stopProcess(app.proc);

    // Every pairing runs; what failed is reported together at the end.
    let ran = 0;
    const failed = [];
    for (const first of engines) {
      for (const second of engines) {
        try {
          await runPair({ first, second });
        } catch (err) {
          failed.push(`${first.name} -> ${second.name}`);
          console.error(`FAIL ${err && err.message ? err.message : err}`);
        }
        ran += 1;
      }
    }
    if (failed.length) throw new Error(`${failed.length} of ${ran} pairing(s) failed: ${failed.join(', ')}`);
    console.log(`PASS connecting without internet: ${ran} pairing(s) across ${engines.map((e) => e.name).join(', ')}${HIDE_ADDRESSES ? ', addresses hidden' : ''}${skipped.length ? `; skipped ${skipped.map((s) => s.name).join(', ')}` : ''}`);
  } finally {
    for (const engine of engines) await engine.browser.close().catch(() => {});
    await stopProcess(app.proc);
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
