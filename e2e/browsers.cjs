/* eslint-disable no-console */
/**
 * What the browser suites share: the app server, the three engines, sending
 * files between two pages the way a person does, checked byte for byte, and
 * listening to what a page plays.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const APP_SERVER_ENTRY = path.join(ROOT, 'server', 'serve.js');
const TRANSFER_TIMEOUT_MS = 120_000;

function parseList(raw, fallback) {
  const list = String(raw || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return list.length > 0 ? list : fallback;
}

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
 * reach each other without depending on multicast DNS. `hideAddresses` keeps
 * each engine's own default instead, as a phone's browser has it.
 */
async function launchEngine(playwright, name, { hideAddresses = false } = {}) {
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
          ...(hideAddresses ? [] : ['--disable-features=WebRtcHideLocalIpsWithMdns']),
        ],
      });
      return { browser };
    }

    if (name === 'firefox') {
      const browser = await playwright.firefox.launch({
        headless: true,
        firefoxUserPrefs: hideAddresses ? {} : {
          'media.peerconnection.ice.obfuscate_host_addresses': false,
        },
      });
      return { browser };
    }

    if (name === 'webkit') {
      // On a computer with an NVIDIA chip its Linux build leaves VP8 to the decoder GStreamer has
      // for it, which draws at whole frames only and now and then stands still at the first one
      // (1.24.2). The build's own decoder, which it uses anywhere else, does neither.
      const env = { ...process.env, GST_PLUGIN_FEATURE_RANK: 'vp8dec:MAX' };
      const browser = await playwright.webkit.launch({ headless: true, env });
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

// Playwright holds back every helper a page of Chromium starts, to attach to it, and never lets go
// of one for sound (an AudioWorklet), so its script would never load. This does, for one page.
async function letWorkletsRun(page) {
  if (page.context().browser().browserType().name() !== 'chromium') return;
  const cdp = await page.context().newCDPSession(page);
  let id = 0;
  cdp.on('Target.attachedToTarget', ({ sessionId, waitingForDebugger }) => {
    if (!waitingForDebugger) return;
    const message = JSON.stringify({ id: (id += 1), method: 'Runtime.runIfWaitingForDebugger' });
    cdp.send('Target.sendMessageToTarget', { sessionId, message }).catch(() => {});
  });
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false });
}

// WebKit logs a data-channel send that failed underneath, as one does once the other device is
// gone, as a console error, which Playwright passes on as a page error: send() itself returned,
// so no script can catch it. Anything that lost would still fail the transfer it was part of.
const WEBKIT_SEND_FAILED = 'Error sending binary data through RTCDataChannel.';

function watchErrors(page, sink) {
  const browser = page.context().browser();
  const webkit = !!browser && browser.browserType().name() === 'webkit';
  page.on('pageerror', (error) => {
    const message = error && error.message ? error.message : String(error);
    if (webkit && message === WEBKIT_SEND_FAILED) return;
    sink.push(`pageerror: ${message}`);
  });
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
        // Stage 45: the screen button, and the picture being watched: its size, whether it
        // has a frame yet, and whether anything is arriving for it.
        screen: (() => {
          const button = document.querySelector('#show-screen');
          const view = document.querySelector('#screen-view');
          const video = document.querySelector('#screen-view .screen-video:not([hidden])');
          const watching = view && !view.hidden && video;
          if (!button || (button.hidden && !watching)) return null;
          return {
            button: button.hidden ? null : `${button.textContent}${button.disabled ? ` (disabled: ${button.title})` : ''}`,
            watching: watching
              ? `${video.videoWidth ?? video.width}x${video.videoHeight ?? video.height}, ${video.localName}, readyState ${video.readyState}, ${video.srcObject ? video.srcObject.getTracks().map((t) => `${t.readyState}${t.muted ? ' muted' : ''}`).join(' ') : 'no stream'}`
              : null,
          };
        })(),
        call: (() => {
          const view = document.querySelector('#call-view');
          if (!view || view.hidden) return null;
          return [text('#call-title'), text('#call-state'), ...Array.from(document.querySelectorAll('.call-person')).map((el) => el.textContent),
            ...Array.from(document.querySelectorAll('.call-remote')).map((el) => `${el.localName} ${el.videoWidth ?? el.width}x${el.videoHeight ?? el.height}${el.hidden ? ' hidden' : ''}`)].join(' | ');
        })(),
        log: Array.from(document.querySelectorAll('#activity-timeline .activity-item'))
          .slice(-14)
          .map((row) => String(row.textContent || '').replace(/\s+/g, ' ').trim()),
      };
    });
  } catch (err) {
    return { unavailable: String(err && err.message ? err.message : err) };
  }
}

// Cards and rows rise in as they arrive (Stage 48), and a person presses a button once it has
// come to rest. Pressed while it still moves, Playwright scrolls to it again, smoothly on this
// page, and WebKit and Firefox can then lose the press.
function settled(page) {
  return page.evaluate(() => Promise.race([
    Promise.all(document.getAnimations()
      .filter((a) => a.effect && a.effect.getComputedTiming().iterations !== Infinity)
      .map((a) => a.finished.catch(() => {}))),
    new Promise((resolve) => { setTimeout(resolve, 3000); }),
  ]));
}

// Brought into view at once first, as a person scrolls to a button before pressing it: when
// Playwright has to scroll to it, it scrolls as the page does, smoothly.
async function press(locator, options) {
  await locator.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await settled(locator.page());
  await locator.click(options);
}

/**
 * Waits until the sound a page plays, of a call or a screen, has each of `tones` (Hz) in it and
 * none of `without`; with null for `tones`, until there is any. It is read off what the page's
 * players are given, so one that is stopped or silenced counts for nothing. `channel`: 0 for one
 * channel or the left of two, 1 for the right.
 */
async function hears(what, page, tones, { without = [], channel = 0 } = {}) {
  const heard = await page.evaluate(async ([wanted, unwanted, side]) => {
    const ctx = window.__ears || (window.__ears = new AudioContext());
    await ctx.resume();
    const sink = ctx.createMediaStreamDestination();
    const taps = new Map(); // stream → the nodes that listen to it
    const listen = (stream) => {
      const source = ctx.createMediaStreamSource(stream);
      const sides = ctx.createChannelSplitter(2);
      const ear = ctx.createAnalyser();
      ear.fftSize = 8192;
      ear.smoothingTimeConstant = 0;
      source.connect(sides);
      sides.connect(ear, side).connect(sink);
      taps.set(stream, { source, sides, ear });
    };
    let playing = [];
    const loud = (hz) => playing.some((stream) => {
      const { ear } = taps.get(stream);
      const levels = new Float32Array(ear.frequencyBinCount);
      ear.getFloatFrequencyData(levels);
      const at = Math.round((hz * ear.fftSize) / ctx.sampleRate);
      return Math.max(...(hz ? levels.subarray(at - 1, at + 2) : levels)) > -50;
    });
    let now = [];
    let right = 0;
    // Three looks in a row, so that a click or the end of another sound does not decide.
    for (let i = 0; i < 100 && right < 3; i++) {
      // Somebody may join, or leave, while this listens.
      playing = Array.from(document.querySelectorAll('audio')).filter((el) => el.srcObject && !el.muted && !el.paused).map((el) => el.srcObject);
      for (const stream of playing) if (!taps.has(stream)) listen(stream);
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      now = [...wanted, ...unwanted].filter(loud);
      right = now.join() === wanted.join() ? right + 1 : 0;
    }
    for (const nodes of taps.values()) for (const node of Object.values(nodes)) node.disconnect();
    return right === 3 ? null : `${now.join(', ') || 'nothing'} on ${playing.length} player(s)`;
  }, [tones || [0], without, channel]);
  const wanted = tones ? tones.join(' and ') || 'silence' : 'any sound';
  assert.strictEqual(heard, null, `${what}: wanted ${wanted}${without.length ? ` without ${without.join(', ')}` : ''}, heard ${heard}`);
}

// Stage 49: the sound a page sends in its call with one device tells nothing on the way: every
// packet is of one size, a whole number of the 80 bytes a voice takes, and its loudness goes
// nowhere beside it. Through the relay the same holds for each piece. The app counts what it sends
// where tests drive it; a page opened as anybody opens it is counted from outside (`__soundSent`).
async function speaksEvenly(what, page) {
  const { sizes, last } = await page.evaluate(async () => {
    const stats = () => (window.__epheraE2E ? window.__epheraE2E.callStats() : window.__soundSent());
    let before = await stats();
    let alike = [];
    for (let i = 0; i < 100 && alike.length < 8; i++) {
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      const now = await stats();
      if (now.audioOut === before.audioOut) continue;
      const size = (now.audioOut - before.audioOut) / (now.soundPackets - before.soundPackets || 1);
      // The relay counts no packets: what went of it in all.
      const same = now.soundPackets ? alike[0] === size : size % 80 === 0;
      alike = same ? [...alike, size] : [size];
      before = now;
    }
    return { sizes: alike, last: before };
  });
  assert.ok(sizes.length === 8 && sizes.every((size) => size % 80 === 0), `${what}: its sound goes in packets of ${sizes.join(', ')} bytes`);
  assert.strictEqual(last.loudness, false, `${what}: the loudness goes beside its sound`);
}

async function countDelivered(page) {
  return page.evaluate(() => (document.querySelector('#transfers').textContent.match(/offered it as a download/g) || []).length);
}

/**
 * Send `files` from `from` to `to` and verify what the receiving browser
 * actually downloaded, byte for byte.
 */
async function sendAndVerify({ label, from, to, files }) {
  const deliveredBefore = await countDelivered(from);

  await press(to.locator('#ready-download'));
  await from.locator('#file-input').setInputFiles(files);
  await from.waitForFunction(() => !document.querySelector('#send-file').disabled, null, { timeout: 30_000 });

  const downloads = [];
  const onDownload = (download) => downloads.push(download);
  to.on('download', onDownload);

  const startedAt = Date.now();
  try {
    await press(from.locator('#send-file'));
    // The receiving device asks before each batch. It lists what is coming, names intact,
    // and a click takes it, in every engine.
    const accept = to.locator('#transfers').getByRole('button', { name: 'Accept', exact: true });
    await accept.waitFor({ state: 'visible', timeout: 30_000 });
    const listed = await to.locator('#transfers .transfer-in .offer-name').allTextContents();
    assert.deepStrictEqual(listed.slice().sort(), files.map((file) => file.name).sort(), `${label}: the offer listed ${JSON.stringify(listed)}`);
    await press(accept);
    await from.waitForFunction(
      (expected) => (document.querySelector('#transfers').textContent.match(/offered it as a download/g) || []).length >= expected,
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


/**
 * Launch the engines asked for. One that cannot be used here is skipped with
 * the reason, unless it is required.
 */
async function launchEngines(playwright, { names, required, baseUrl, hideAddresses = false }) {
  const engines = [];
  const skipped = [];
  for (const name of names) {
    const launched = await launchEngine(playwright, name, { hideAddresses });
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
    if (required.has(item.name)) {
      for (const engine of engines) await engine.browser.close().catch(() => {});
      throw new Error(`Required engine ${item.name} is unavailable: ${item.reason}`);
    }
  }
  return { engines, skipped };
}

function watchRequests(page, baseUrl) {
  const seen = [];
  page.on('request', (request) => seen.push(request.url()));
  return {
    landing: () => seen.filter((url) => url.startsWith(`${baseUrl}/landing-react/landing-react.js`)).map((url) => url.slice(baseUrl.length)),
    vendor: () => seen.filter((url) => url.startsWith(`${baseUrl}/vendor/`)).map((url) => url.slice(baseUrl.length)),
    outside: () => seen.filter((url) => !url.startsWith(baseUrl) && !/^(data|blob):/.test(url)),
  };
}


module.exports = {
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
};
