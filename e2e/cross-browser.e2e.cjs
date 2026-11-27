/* eslint-disable no-console */
/**
 * Cross-browser transfer gate.
 *
 * Every other E2E suite drives Chrome on both ends. This one puts a different
 * engine on each side (Chromium, Firefox, WebKit) and drives the real UI the
 * way a person does: create a room, open the invite link on the other device,
 * wait until both sides say "Verified", pick "Download when finished", send
 * files in both directions, and compare the SHA-256 of what the browser
 * downloaded with what was sent.
 *
 * It exists because "works in every browser" is only true if the passphrase
 * proof, flow control, receipts and download mode interoperate between
 * engines, not just between two copies of the same one.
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
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const APP_SERVER_ENTRY = path.join(ROOT, 'server', 'serve.js');

function parseList(raw, fallback) {
  const list = String(raw || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return list.length > 0 ? list : fallback;
}

const ENGINES = parseList(process.env.CROSS_BROWSER_ENGINES, ['chromium', 'firefox', 'webkit']);
const REQUIRED = new Set(parseList(process.env.CROSS_BROWSER_REQUIRE, []));
const LARGE_BYTES = (() => {
  const mb = Number(process.env.CROSS_BROWSER_LARGE_MB || 8);
  const safe = Number.isFinite(mb) && mb > 0 ? Math.min(40, mb) : 8;
  return Math.floor(safe * 1024 * 1024);
})();

const CONNECT_TIMEOUT_MS = 45_000;
const TRANSFER_TIMEOUT_MS = 120_000;

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

async function startAppServer() {
  const port = await getFreePort();
  const proc = spawn(process.execPath, [APP_SERVER_ENTRY], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
    stdio: ['ignore', 'ignore', 'inherit'],
  });

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`app server exited early (code ${proc.exitCode})`);
    if (await canConnect(port)) return { port, proc };
    await new Promise((r) => setTimeout(r, 100));
  }
  try { proc.kill('SIGKILL'); } catch {}
  throw new Error('app server did not start listening');
}

function stopProcess(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) { resolve(); return; }
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 4000);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
    try { proc.kill('SIGTERM'); } catch { resolve(); }
  });
}

function resolveChromePath() {
  const requested = String(process.env.CHROME_PATH || '').trim();
  if (requested) return fs.existsSync(requested) ? requested : '';
  for (const candidate of [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

/**
 * Launch one engine, or explain why it cannot be used here.
 * Host candidates are left un-obfuscated so two browsers on one machine can
 * reach each other without depending on multicast DNS.
 */
async function launchEngine(playwright, name) {
  try {
    if (name === 'chromium') {
      const executablePath = resolveChromePath();
      const browser = await playwright.chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-features=WebRtcHideLocalIpsWithMdns',
        ],
      });
      return { browser };
    }

    if (name === 'firefox') {
      const browser = await playwright.firefox.launch({
        headless: true,
        firefoxUserPrefs: {
          'media.peerconnection.ice.obfuscate_host_addresses': false,
        },
      });
      return { browser };
    }

    if (name === 'webkit') {
      const browser = await playwright.webkit.launch({ headless: true });
      return { browser };
    }

    return { skip: `unknown engine "${name}"` };
  } catch (err) {
    const first = String(err && err.message ? err.message : err).split('\n')[0];
    return { skip: `could not launch (${first})` };
  }
}

async function probeEngine(browser, baseUrl) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/healthz`, { waitUntil: 'domcontentloaded' });
    return await page.evaluate(() => ({
      webrtc: typeof RTCPeerConnection === 'function',
      folderPicker: typeof window.showDirectoryPicker === 'function',
      subtle: !!(window.crypto && window.crypto.subtle),
      userAgent: navigator.userAgent,
    }));
  } finally {
    await context.close();
  }
}

function watchErrors(page, sink) {
  page.on('pageerror', (error) => sink.push(`pageerror: ${error && error.message ? error.message : error}`));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    // A STUN lookup failing on an offline machine is not an application error.
    if (/stun|ICE failed, add a TURN server/i.test(text)) return;
    sink.push(`console: ${text}`);
  });
}

async function snapshot(page) {
  try {
    return await page.evaluate(() => {
      const text = (selector) => {
        const el = document.querySelector(selector);
        return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : null;
      };
      return {
        pill: text('#conn-pill'),
        guide: text('#guide-title'),
        detail: text('#guide-detail'),
        status: text('#status'),
        security: text('#security-chip'),
        gate: text('#send-gate-reason'),
        notice: (() => {
          const n = document.querySelector('#notice');
          return n && !n.hidden ? String(n.textContent || '').replace(/\s+/g, ' ').trim() : null;
        })(),
        transfers: text('#transfers'),
        log: Array.from(document.querySelectorAll('#activity-timeline .activity-item'))
          .slice(-14)
          .map((row) => String(row.textContent || '').replace(/\s+/g, ' ').trim()),
      };
    });
  } catch (err) {
    return { unavailable: String(err && err.message ? err.message : err) };
  }
}

async function countDelivered(page) {
  return page.evaluate(() => (document.querySelector('#transfers').textContent.match(/delivered \(downloaded\)/g) || []).length);
}

/**
 * Send `files` from `from` to `to` and verify what the receiving browser
 * actually downloaded, byte for byte.
 */
async function sendAndVerify({ label, from, to, files }) {
  const deliveredBefore = await countDelivered(from);

  await to.locator('#ready-download').click();
  await from.locator('#file-input').setInputFiles(files);
  await from.waitForFunction(() => !document.querySelector('#send-file').disabled, null, { timeout: 30_000 });

  const downloads = [];
  const onDownload = (download) => downloads.push(download);
  to.on('download', onDownload);

  const startedAt = Date.now();
  try {
    await from.locator('#send-file').click();
    await from.waitForFunction(
      (expected) => (document.querySelector('#transfers').textContent.match(/delivered \(downloaded\)/g) || []).length >= expected,
      deliveredBefore + files.length,
      { timeout: TRANSFER_TIMEOUT_MS },
    );

    const deadline = Date.now() + 20_000;
    while (downloads.length < files.length && Date.now() < deadline) {
      await to.waitForTimeout(100);
    }
    assert.strictEqual(downloads.length, files.length, `${label}: the receiving browser was handed ${downloads.length} of ${files.length} downloads`);

    const byName = new Map(files.map((file) => [file.name, file]));
    for (const download of downloads) {
      const name = download.suggestedFilename();
      const source = byName.get(name);
      assert.ok(source, `${label}: unexpected download name ${JSON.stringify(name)} (sent ${JSON.stringify(Array.from(byName.keys()))})`);
      const savedPath = await download.path();
      assert.ok(savedPath, `${label}: download ${JSON.stringify(name)} failed (${await download.failure()})`);
      const received = fs.readFileSync(savedPath);
      assert.strictEqual(received.length, source.buffer.length, `${label}: ${name} is ${received.length} bytes, expected ${source.buffer.length}`);
      assert.strictEqual(sha256(received), sha256(source.buffer), `${label}: ${name} does not match what was sent`);
      byName.delete(name);
    }
    assert.strictEqual(byName.size, 0, `${label}: never downloaded ${JSON.stringify(Array.from(byName.keys()))}`);
  } finally {
    to.off('download', onDownload);
  }

  const bytes = files.reduce((sum, file) => sum + file.buffer.length, 0);
  return { bytes, ms: Date.now() - startedAt };
}

async function runPair({ baseUrl, host, joiner }) {
  const label = `${host.name} -> ${joiner.name}`;
  const hostContext = await host.browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
  const joinContext = await joiner.browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
  const hostErrors = [];
  const joinErrors = [];
  const hostPage = await hostContext.newPage();
  const joinPage = await joinContext.newPage();
  watchErrors(hostPage, hostErrors);
  watchErrors(joinPage, joinErrors);

  try {
    // 1. Host creates a room and makes the link sufficient on its own.
    await hostPage.goto(`${baseUrl}/?dashboard=1`, { waitUntil: 'domcontentloaded' });
    await hostPage.locator('#launchpad-host').click();
    await hostPage.locator('#invite-card').waitFor({ state: 'visible', timeout: 15_000 });
    await hostPage.locator('#include-passphrase-link').check();
    await hostPage.waitForFunction(() => /passphrase=/.test(document.querySelector('#join-link').value), null, { timeout: 10_000 });
    const joinLink = await hostPage.locator('#join-link').inputValue();

    // 2. The other device opens the link. Nothing else is typed anywhere.
    await joinPage.goto(joinLink, { waitUntil: 'domcontentloaded' });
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
    } catch (err) {
      const [hostView, joinView] = await Promise.all([snapshot(hostPage), snapshot(joinPage)]);
      throw new Error([
        String(err && err.message ? err.message : err),
        `host (${host.name}): ${JSON.stringify(hostView)}`,
        `joiner (${joiner.name}): ${JSON.stringify(joinView)}`,
      ].join('\n'));
    }

    // 5. Leaving is explained on the other side.
    await hostPage.locator('#disconnect').click();
    await hostPage.locator('#room-controls').waitFor({ state: 'visible', timeout: 10_000 });
    await joinPage.locator('#notice').waitFor({ state: 'visible', timeout: 20_000 });

    assert.deepStrictEqual(hostErrors, [], `${label}: errors in the ${host.name} console`);
    assert.deepStrictEqual(joinErrors, [], `${label}: errors in the ${joiner.name} console`);

    const rate = (r) => `${(r.bytes / (1024 * 1024)).toFixed(1)} MiB in ${(r.ms / 1000).toFixed(1)}s`;
    console.log(`PASS ${label}: host sent ${rate(forward)}, joiner sent ${rate(backward)}, all hashes match`);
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
  const engines = [];
  const skipped = [];

  try {
    for (const name of ENGINES) {
      const launched = await launchEngine(playwright, name);
      if (launched.skip) {
        skipped.push({ name, reason: launched.skip });
        continue;
      }
      const caps = await probeEngine(launched.browser, baseUrl);
      if (!caps.webrtc || !caps.subtle) {
        await launched.browser.close().catch(() => {});
        skipped.push({ name, reason: !caps.webrtc ? 'this build has no RTCPeerConnection' : 'this build has no WebCrypto' });
        continue;
      }
      engines.push({ name, browser: launched.browser, caps });
      console.log(`engine ${name}: ${caps.userAgent} (folder picker: ${caps.folderPicker ? 'yes' : 'no'})`);
    }

    for (const item of skipped) console.log(`SKIPPED ${item.name}: ${item.reason}`);
    for (const item of skipped) {
      if (REQUIRED.has(item.name)) throw new Error(`Required engine ${item.name} is unavailable: ${item.reason}`);
    }
    if (engines.length < 2) {
      throw new Error(`Need at least two usable engines, have ${engines.length} (${engines.map((e) => e.name).join(', ') || 'none'}). Run: npx playwright install firefox webkit`);
    }

    // Every ordered pair of different engines, so each one is exercised both
    // as the device that creates the room and as the one that joins it.
    let ran = 0;
    for (const host of engines) {
      for (const joiner of engines) {
        if (host === joiner) continue;
        await runPair({ baseUrl, host, joiner });
        ran += 1;
      }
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
