/* eslint-disable no-console */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');

const ROOT = path.join(__dirname, '..');
const VIEWPORTS = [320, 360, 390, 430, 768];
// Tablet and laptop widths: the landing page only. Between 900 and 1279px it once squeezed
// its cards until text overlapped, and nothing here looked at those widths.
const LANDING_WIDE_VIEWPORTS = [900, 1024, 1180, 1280, 1440];
const SCREENSHOTS = /^(1|true)$/i.test(process.env.E2E_MOBILE_SCREENSHOTS || '');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function waitForReady(url, timeoutMs = 10_000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const request = http.get(url, (response) => {
        response.resume();
        if (response.statusCode === 200) {
          resolve();
          return;
        }
        retry();
      });
      request.on('error', retry);
    };
    const retry = () => {
      if (Date.now() - startedAt >= timeoutMs) {
        reject(new Error(`Timed out waiting for ${url}`));
        return;
      }
      setTimeout(attempt, 100);
    };
    attempt();
  });
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  const chromePath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!chromePath) throw new Error('Chrome/Chromium not found. Set CHROME_PATH.');
  return chromePath;
}

async function readLayout(page, mode) {
  return page.evaluate((pageMode) => {
    const tolerance = 1;
    const visible = (element) => {
      if (element.closest('details:not([open]) > :not(summary)')) return false;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && Number(style.opacity) !== 0
        && rect.width > 0
        && rect.height > 0;
    };
    const describe = (element) => {
      const label = element.getAttribute('aria-label')
        || element.id
        || String(element.className || '').trim()
        || element.tagName.toLowerCase();
      return label.replace(/\s+/g, ' ').slice(0, 100);
    };
    const viewportWidth = window.innerWidth;
    const outOfBounds = [...document.querySelectorAll('body *')]
      .filter(visible)
      .filter((element) => !element.closest('[aria-hidden="true"]'))
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.left < -tolerance || rect.right > viewportWidth + tolerance;
      })
      .map(describe);
    const shortTargets = [...document.querySelectorAll('button, a[href], details > summary')]
      .filter(visible)
      .filter((element) => element.getBoundingClientRect().height < 43.5)
      .map((element) => `${describe(element)} (${element.getBoundingClientRect().height.toFixed(1)}px)`);

    const overlapPairs = [];
    const checkSiblingOverlaps = (selector) => {
      const parent = document.querySelector(selector);
      if (!parent || !visible(parent)) return;
      const children = [...parent.children].filter(visible);
      for (let first = 0; first < children.length; first += 1) {
        for (let second = first + 1; second < children.length; second += 1) {
          const a = children[first].getBoundingClientRect();
          const b = children[second].getBoundingClientRect();
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapX > tolerance && overlapY > tolerance) {
            overlapPairs.push(`${describe(children[first])} <> ${describe(children[second])}`);
          }
        }
      }
    };

    if (pageMode === 'landing') {
      checkSiblingOverlaps('#landing-react-root main');
    } else {
      for (const selector of [
        '.topbar',
        '.shell',
        '.stepper',
        '.stage-connect',
        '.invite-grid',
        '.transfer-grid',
        '#transfers',
        '.advanced-body',
      ]) {
        checkSiblingOverlaps(selector);
      }
      for (const row of document.querySelectorAll('#transfers .transfer, .card .actions, .card .field-row')) {
        if (!visible(row)) continue;
        const children = [...row.children].filter(visible);
        for (let first = 0; first < children.length; first += 1) {
          for (let second = first + 1; second < children.length; second += 1) {
            const a = children[first].getBoundingClientRect();
            const b = children[second].getBoundingClientRect();
            const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (overlapX > tolerance && overlapY > tolerance) {
              overlapPairs.push(`${describe(children[first])} <> ${describe(children[second])}`);
            }
          }
        }
      }
    }

    const clipped = [];
    if (pageMode === 'dashboard') {
      for (const selector of [
        '.topbar',
        '.shell',
        '.stepper',
        '#host-card',
        '#join-card',
        '#invite-card',
        '#security-card',
        '#receive-card',
        '#send-card',
        '#transfers-card',
        '.advanced',
      ]) {
        const element = document.querySelector(selector);
        if (element && visible(element) && element.scrollWidth > element.clientWidth + tolerance) {
          clipped.push(`${selector} (${element.clientWidth}/${element.scrollWidth})`);
        }
      }
      // The overall line clips what does not fit beside its label: nothing may be cut off.
      for (const element of document.querySelectorAll('.overall-text')) {
        if (visible(element) && element.scrollWidth > element.clientWidth + tolerance) {
          clipped.push(`overall line cut off (${element.clientWidth}/${element.scrollWidth}): ${(element.textContent || '').trim().slice(0, 40)}`);
        }
      }
      // Text squeezed into a sliver reads one letter per line: that is a
      // layout failure even though nothing technically overflows.
      for (const element of document.querySelectorAll(
        '.guide-title, .card-title, .card-copy, .transfer-title, .transfer-status, .choice strong, .conn-label, .overall-line'
      )) {
        if (!visible(element)) continue;
        const text = (element.textContent || '').trim();
        if (text.length < 8) continue;
        const rect = element.getBoundingClientRect();
        const lineHeight = parseFloat(getComputedStyle(element).lineHeight) || 20;
        const lines = rect.height / lineHeight;
        if (rect.width < 120 && lines > 3.2) {
          clipped.push(`squeezed text (${Math.round(rect.width)}px wide, ${Math.round(lines)} lines): ${text.slice(0, 40)}`);
        }
      }
    }

    return {
      viewportWidth,
      documentWidth: document.documentElement.scrollWidth,
      outOfBounds: [...new Set(outOfBounds)],
      shortTargets: [...new Set(shortTargets)],
      overlapPairs: [...new Set(overlapPairs)],
      clipped,
    };
  }, mode);
}

// Text that leaves the card it sits in, or is squeezed into a sliver one word wide, is a
// layout failure the checks above do not see: nothing overflows the page. Works on
// geometry alone, so sections that have not faded in yet are covered too.
async function readLandingText(page) {
  return page.evaluate(() => {
    const root = document.querySelector('#landing-react-root');
    const alpha = (color) => {
      const match = /rgba?\(([^)]+)\)/.exec(color || '');
      if (!match) return 0;
      const parts = match[1].split(/[ ,/]+/).filter(Boolean);
      return parts.length >= 4 ? parseFloat(parts[3]) : 1;
    };
    const problems = [];
    for (const element of root.querySelectorAll('*')) {
      if (element.closest('svg')) continue;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rects = [];
      for (const node of element.childNodes) {
        if (node.nodeType !== 3 || !node.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) if (rect.width > 0.5 && rect.height > 0.5) rects.push(rect);
      }
      if (rects.length === 0) continue;
      const left = Math.min(...rects.map((rect) => rect.left));
      const right = Math.max(...rects.map((rect) => rect.right));
      const text = element.textContent.trim().replace(/\s+/g, ' ').slice(0, 40);

      // The nearest ancestor that is drawn as a box: a border, a background or clipping.
      let box = element.parentElement;
      while (box && box !== root) {
        const boxStyle = getComputedStyle(box);
        const drawn = (parseFloat(boxStyle.borderTopWidth) > 0 && alpha(boxStyle.borderTopColor) > 0.02)
          || alpha(boxStyle.backgroundColor) > 0.02
          || boxStyle.backgroundImage !== 'none'
          || boxStyle.overflowX !== 'visible';
        if (drawn) break;
        box = box.parentElement;
      }
      if (box && box !== root) {
        const boxRect = box.getBoundingClientRect();
        const over = Math.max(right - boxRect.right, boxRect.left - left);
        if (over > 1.5) problems.push(`"${text}" leaves its box by ${Math.round(over)}px`);
      }

      const lines = new Set(rects.map((rect) => Math.round(rect.top))).size;
      if (text.length >= 12 && right - left < 64 && lines >= 6) {
        problems.push(`"${text}" is squeezed into ${Math.round(right - left)}px (${lines} lines)`);
      }
    }
    return [...new Set(problems)];
  });
}

async function runLandingOnly(browser, baseUrl, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => false });
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(error.message));

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await assertPreloader(page, width);
    await page.waitForLoadState('networkidle');
    await page.locator('#hero h1').waitFor({ state: 'visible' });
    await page.evaluate(() => document.fonts.ready);
    await assertVisible(page, [
      '#hero',
      '#pipeline',
      '#how-to-use',
      '#architecture',
      '#preview',
      '#principles',
      '#trust',
      '.landing-footer',
    ], `landing ${width}px`);

    // Not a touch layout: everything above applies except the 44px touch targets.
    const report = await readLayout(page, 'landing');
    assert.strictEqual(report.documentWidth, report.viewportWidth, `landing ${width}px: document is ${report.documentWidth}px wide`);
    assert.deepStrictEqual(report.outOfBounds, [], `landing ${width}px: elements outside viewport`);
    assert.deepStrictEqual(report.overlapPairs, [], `landing ${width}px: sibling collisions`);
    assert.deepStrictEqual(await readLandingText(page), [], `landing ${width}px: text outside its card or squeezed`);
    assert.deepStrictEqual(consoleErrors, [], `landing ${width}px: console errors`);
    console.log(`PASS landing layout ${width}px`);
  } finally {
    await context.close();
  }
}

function assertLayout(report, label) {
  assert.strictEqual(
    report.documentWidth,
    report.viewportWidth,
    `${label}: document is ${report.documentWidth}px wide in a ${report.viewportWidth}px viewport`,
  );
  assert.deepStrictEqual(report.outOfBounds, [], `${label}: elements outside viewport`);
  assert.deepStrictEqual(report.overlapPairs, [], `${label}: sibling collisions`);
  assert.deepStrictEqual(report.clipped, [], `${label}: clipped critical containers`);
  assert.deepStrictEqual(report.shortTargets, [], `${label}: touch targets below 44px`);
}

async function assertVisible(page, selectors, label) {
  for (const selector of selectors) {
    const element = page.locator(selector).first();
    assert(await element.isVisible(), `${label}: ${selector} is missing or hidden`);
  }
}

async function assertPreloader(page, width) {
  const preloader = page.locator('#ephera-preloader');
  await preloader.waitFor({ state: 'visible', timeout: 2_000 });
  await assertVisible(page, [
    '#ephera-preloader-title',
    '.ephera-preloader-logo-shell img',
    '#ephera-preloader-enter',
    '.ephera-preloader-sequence',
    '.ephera-preloader-progress',
    '#ephera-preloader-status',
    '#ephera-preloader-skip',
  ], `preloader ${width}px`);

  const report = await page.evaluate(() => {
    const tolerance = 1;
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const selectors = [
      '#ephera-preloader',
      '.ephera-preloader-frame',
      '.ephera-preloader-emblem',
      '#ephera-preloader-title',
      '.ephera-preloader-sequence',
      '.ephera-preloader-progress',
      '#ephera-preloader-status',
      '#ephera-preloader-skip',
    ];
    const outsideViewport = selectors.filter((selector) => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return rect.left < -tolerance
        || rect.top < -tolerance
        || rect.right > viewport.width + tolerance
        || rect.bottom > viewport.height + tolerance;
    });
    const rootStyle = getComputedStyle(document.documentElement);
    const bodyStyle = getComputedStyle(document.body);
    return {
      viewport,
      documentWidth: document.documentElement.scrollWidth,
      outsideViewport,
      rootLocked: rootStyle.overflow === 'hidden',
      bodyLocked: bodyStyle.overflow === 'hidden',
      appInert: document.querySelector('main.app').inert,
      appHiddenFromAssistiveTech: document.querySelector('main.app').getAttribute('aria-hidden') === 'true',
    };
  });

  assert.strictEqual(report.documentWidth, report.viewport.width, `preloader ${width}px: horizontal overflow`);
  assert.deepStrictEqual(report.outsideViewport, [], `preloader ${width}px: critical content outside viewport`);
  assert(report.rootLocked && report.bodyLocked, `preloader ${width}px: page scroll is not locked`);
  assert(report.appInert, `preloader ${width}px: application is interactive behind the intro`);
  assert(report.appHiddenFromAssistiveTech, `preloader ${width}px: application is exposed behind the intro`);

  if (width === VIEWPORTS[0]) {
    await page.waitForTimeout(2_700);
    assert.strictEqual(await preloader.isVisible(), true, `preloader ${width}px dismissed without a click`);
    assert.strictEqual(
      await page.locator('#ephera-preloader-status').textContent(),
      'Click the logo to enter',
      `preloader ${width}px did not present the entry instruction`,
    );
    await page.locator('#ephera-preloader-enter').click();
    await preloader.waitFor({ state: 'hidden', timeout: 8_000 });
  } else if (width === VIEWPORTS[1]) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    assert.strictEqual(await preloader.isVisible(), true, `preloader ${width}px dismissed from Escape`);
    await page.locator('#ephera-preloader-enter').click();
    await preloader.waitFor({ state: 'hidden', timeout: 6_000 });
  } else {
    await page.locator('#ephera-preloader-skip').click();
    await preloader.waitFor({ state: 'hidden', timeout: 6_000 });
  }

  const released = await page.evaluate(() => ({
    enabledClass: document.documentElement.classList.contains('ephera-preloader-enabled'),
    revealingClass: document.documentElement.classList.contains('ephera-preloader-revealing'),
    appInert: document.querySelector('main.app').inert,
    appAriaHidden: document.querySelector('main.app').hasAttribute('aria-hidden'),
  }));
  assert.deepStrictEqual(released, {
    enabledClass: false,
    revealingClass: false,
    appInert: false,
    appAriaHidden: false,
  }, `preloader ${width}px: page was not fully released`);
}

async function runViewport(browser, baseUrl, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, acceptDownloads: true });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => false });
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(error.message));

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await assertPreloader(page, width);
    await page.waitForLoadState('networkidle');
    await page.locator('#hero h1').waitFor({ state: 'visible' });
    await page.evaluate(() => document.fonts.ready);
    await assertVisible(page, [
      '#hero',
      '#pipeline',
      '#how-to-use',
      '#architecture',
      '#preview',
      '#preview [aria-label="Dashboard preview sections"]',
      '#principles',
      '#trust',
      '.landing-footer',
    ], `landing ${width}px`);
    assertLayout(await readLayout(page, 'landing'), `landing ${width}px`);
    assert.deepStrictEqual(await readLandingText(page), [], `landing ${width}px: text outside its card or squeezed`);

    if (SCREENSHOTS) {
      await page.screenshot({ path: path.join(ROOT, 'output', 'playwright', `landing-${width}.png`), fullPage: true });
    }

    await page.locator('#hero').getByRole('button', { name: 'Launch Dashboard' }).click();
    await page.locator('.app-shell-dashboard').waitFor({ state: 'visible' });

    // 1. Start: one screen, two choices, nothing else competing for attention.
    await assertVisible(page, [
      '.topbar',
      '#conn-pill',
      '#guide',
      '#stepper',
      '#host-card',
      '#launchpad-host',
      '#join-card',
      '#invite-package-input',
      '#apply-join-invite-package',
      '#advanced-panel',
      '.footer',
    ], `dashboard start ${width}px`);
    await assertHidden(page, ['#invite-card', '#security-card', '#transfer-controls', '#disconnect'], `dashboard start ${width}px`);
    assertLayout(await readLayout(page, 'dashboard'), `dashboard start ${width}px`);
    const startHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    assert(startHeight < 2200, `dashboard start ${width}px: page is ${startHeight}px tall; the first action must not be buried`);
    if (SCREENSHOTS) await page.screenshot({ path: path.join(ROOT, 'output', 'playwright', `dashboard-start-${width}.png`), fullPage: true });

    // 2. Host: invite + passphrase.
    await page.locator('#launchpad-host').click();
    await page.locator('#invite-card').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('#join-link').value.length > 20);
    for (const selector of ['#room-id', '#room-join-key', '#join-link', '#passphrase']) {
      assert((await page.locator(selector).inputValue()).length > 20, `${selector} was not generated`);
    }
    await page.locator('#show-invite-qr').click();
    await page.locator('#invite-qr-canvas').waitFor({ state: 'visible' });
    await assertVisible(page, ['#invite-card', '#copy-join-link', '#security-card', '#passphrase', '#disconnect', '#clear-invite-qr'], `dashboard invite ${width}px`);
    await assertHidden(page, ['#room-controls', '#transfer-controls', '#show-invite-qr'], `dashboard invite ${width}px`);
    assertLayout(await readLayout(page, 'dashboard'), `dashboard invite ${width}px`);
    if (SCREENSHOTS) await page.screenshot({ path: path.join(ROOT, 'output', 'playwright', `dashboard-invite-${width}.png`), fullPage: true });

    // 3. A second device at the same width joins from the link and is asked for the passphrase.
    const joinLink = await page.locator('#join-link').inputValue();
    const passphrase = await page.locator('#passphrase').inputValue();
    const peerContext = await page.context().browser().newContext({ viewport: { width, height: 900 }, acceptDownloads: true });
    await peerContext.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => false });
    });
    const peer = await peerContext.newPage();
    const peerErrors = [];
    peer.on('console', (message) => {
      if (message.type() === 'error') peerErrors.push(message.text());
    });
    peer.on('pageerror', (error) => peerErrors.push(error.message));

    try {
      await peer.goto(joinLink, { waitUntil: 'domcontentloaded' });
      assert.strictEqual(await peer.locator('#ephera-preloader').isVisible(), false, `join link ${width}px showed the intro`);
      await peer.locator('#transfer-controls').waitFor({ state: 'visible', timeout: 20_000 });
      await peer.waitForFunction(() => document.querySelector('#security-chip').textContent.includes('Passphrase needed'), null, { timeout: 10_000 });
      await assertVisible(peer, ['#security-card', '#passphrase', '#receive-card', '#send-card', '#transfers-card'], `peer needs passphrase ${width}px`);
      assertLayout(await readLayout(peer, 'dashboard'), `peer needs passphrase ${width}px`);

      // Typed, not pasted: this is the path a person actually takes.
      await peer.locator('#passphrase').pressSequentially(passphrase, { delay: 8 });
      await Promise.all([
        peer.waitForFunction(() => document.querySelector('#security-chip').textContent.includes('Verified'), null, { timeout: 20_000 }),
        page.waitForFunction(() => document.querySelector('#security-chip').textContent.includes('Verified'), null, { timeout: 20_000 }),
      ]);

      // Verified: nothing is left to do in the encryption card, so it folds to one line on
      // both devices, and opens again when asked.
      for (const [who, device] of [['host', page], ['peer', peer]]) {
        await device.waitForFunction(() => document.querySelector('#security-card').dataset.compact === 'true', null, { timeout: 10_000 });
        await assertVisible(device, ['#security-card', '#security-chip', '#security-toggle'], `${who} verified ${width}px`);
        await assertHidden(device, ['#passphrase', '#security-copy', '#security-more'], `${who} verified ${width}px`);
        assert.strictEqual(await device.locator('#security-toggle').textContent(), 'Details', `${who} verified ${width}px: fold button`);
        assert.strictEqual(await device.locator('#security-toggle').getAttribute('aria-expanded'), 'false', `${who} verified ${width}px: fold state`);
      }
      await peer.locator('#security-toggle').click();
      await assertVisible(peer, ['#passphrase', '#copy-passphrase', '#security-copy'], `peer opened the encryption card ${width}px`);
      assert.strictEqual(await peer.locator('#security-toggle').textContent(), 'Hide', `peer opened the encryption card ${width}px: button`);
      assert.strictEqual(await peer.locator('#security-toggle').getAttribute('aria-expanded'), 'true', `peer opened the encryption card ${width}px: state`);
      assertLayout(await readLayout(peer, 'dashboard'), `peer encryption card open ${width}px`);
      await peer.locator('#security-toggle').click();
      await assertHidden(peer, ['#passphrase'], `peer closed the encryption card ${width}px`);

      // 4. Receive as a browser download (the mode every browser has), send two files.
      await peer.locator('#ready-download').click();
      await page.locator('#file-input').setInputFiles([
        { name: 'a-file-with-a-fairly-long-descriptive-name-2026.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(300 * 1024, 5) },
        { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('ephera\n'.repeat(400)) },
      ]);
      await page.waitForFunction(() => !document.querySelector('#send-file').disabled, null, { timeout: 15_000 });
      assertLayout(await readLayout(page, 'dashboard'), `host ready to send ${width}px`);

      const downloads = [];
      peer.on('download', (download) => downloads.push(download.suggestedFilename()));
      await page.locator('#send-file').click();
      await page.waitForFunction(
        () => (document.querySelector('#transfers').textContent.match(/offered it as a download/g) || []).length === 2,
        null,
        { timeout: 30_000 },
      );
      await peer.waitForFunction(() => document.querySelectorAll('#transfers .transfer-action').length === 4, null, { timeout: 10_000 });
      await peer.waitForTimeout(300);
      assert.deepStrictEqual(
        downloads.slice().sort(),
        ['a-file-with-a-fairly-long-descriptive-name-2026.pdf', 'notes.txt'],
        `download mode ${width}px did not hand both files to the browser`,
      );

      // Two files make a batch: the line that speaks for all of it is on both screens,
      // and the checks below cover it at this width.
      const lineText = async (device, id) => (await device.locator(id).textContent()).replace(/\s+/g, ' ').trim();
      assert.match(await lineText(page, '#overall-out'), /^Sent 2 of 2 files · [\d.]+ KB$/, `host overall line ${width}px`);
      await peer.waitForFunction(() => document.querySelector('#overall-in-label').textContent === 'Received', null, { timeout: 10_000 });
      assert.match(await lineText(peer, '#overall-in'), /^Received 2 of 2 files · [\d.]+ KB$/, `peer overall line ${width}px`);
      await assertVisible(page, ['#transfers-overall', '#overall-out-bar'], `host overall line ${width}px`);
      await assertVisible(peer, ['#transfers-overall', '#overall-in-bar'], `peer overall line ${width}px`);

      // The line is what the first screen is for: under the title, above every card.
      for (const [who, device] of [['host', page], ['peer', peer]]) {
        const where = await device.evaluate(() => {
          const top = (el) => Math.round(el.getBoundingClientRect().top + window.scrollY);
          const box = document.querySelector('#transfers-overall');
          return {
            inGuide: !!box.closest('#guide'),
            bottom: Math.round(box.getBoundingClientRect().bottom + window.scrollY),
            title: top(document.querySelector('#guide-title')),
            firstCard: top(document.querySelector('#security-card')),
            screen: window.innerHeight,
          };
        });
        assert(where.inGuide && where.bottom <= where.screen && where.title < where.bottom && where.bottom <= where.firstCard,
          `${who} ${width}px: the overall line is not on the first screen under the title: ${JSON.stringify(where)}`);
      }

      // The longest line the app writes, at this width: it may wrap, it may not be cut
      // off, and no line may begin with the dot that separates two figures.
      const longLine = await peer.evaluate(() => {
        const text = document.querySelector('#overall-in-text');
        const list = text.querySelector('.overall-parts');
        const kept = Array.from(list.childNodes);
        list.textContent = '';
        ['999 of 999 files', '100%', '999.9 MB of 999.9 MB', '99 not received'].forEach((figure, i) => {
          const part = document.createElement('span');
          part.className = 'overall-part';
          if (i > 0) {
            const dot = document.createElement('span');
            dot.className = 'overall-sep';
            dot.textContent = ' · ';
            part.appendChild(dot);
          }
          part.appendChild(document.createTextNode(figure));
          list.appendChild(part);
        });
        const box = text.getBoundingClientRect();
        const parts = Array.from(list.children);
        const lines = new Set(parts.map((part) => Math.round(part.getBoundingClientRect().top))).size;
        // A dot is clipped when its figure starts a line; one that is seen follows a figure
        // on the same line.
        const strayDots = parts.filter((part, i) => {
          if (i === 0) return false;
          const dot = part.firstElementChild.getBoundingClientRect();
          const before = parts[i - 1].getBoundingClientRect();
          const seen = dot.right > box.left + 0.5;
          return seen && Math.round(before.top) !== Math.round(part.getBoundingClientRect().top);
        }).length;
        const out = { cutOff: text.scrollWidth > text.clientWidth + 1, strayDots, lines };
        list.textContent = '';
        kept.forEach((node) => list.appendChild(node));
        return out;
      });
      assert(!longLine.cutOff && longLine.strayDots === 0, `peer ${width}px: a long overall line is cut off or begins a line with a dot: ${JSON.stringify(longLine)}`);
      if (width <= 430) assert(longLine.lines >= 2, `peer ${width}px: a long overall line was expected to wrap: ${JSON.stringify(longLine)}`);

      // Nothing is wrong when no file is chosen, so that line is not in the warning colour.
      // A reason that does block sending keeps it.
      const hint = (device) => device.evaluate(() => {
        const el = document.querySelector('#send-gate-reason');
        return { text: el.textContent, warn: el.classList.contains('send-gate-reason-warn') };
      });
      assert.deepStrictEqual(await hint(page), { text: 'Choose at least one file to send', warn: false }, `host send hint ${width}px`);
      const blocked = await hint(peer);
      assert(blocked.warn && /Waiting for the other device/.test(blocked.text), `peer send hint ${width}px: ${JSON.stringify(blocked)}`);

      // The footer says what resume does, not what was true before it.
      const footer = (await page.locator('.footer').textContent()).replace(/\s+/g, ' ');
      assert(/continues from where it stopped/.test(footer) && !/if a transfer is interrupted, send the file again/.test(footer),
        `footer ${width}px still predates resume: ${footer}`);
      assertLayout(await readLayout(page, 'dashboard'), `host after delivery ${width}px`);
      assertLayout(await readLayout(peer, 'dashboard'), `peer after download ${width}px`);
      if (SCREENSHOTS) {
        await page.screenshot({ path: path.join(ROOT, 'output', 'playwright', `dashboard-delivered-${width}.png`), fullPage: true });
        await peer.screenshot({ path: path.join(ROOT, 'output', 'playwright', `dashboard-received-${width}.png`), fullPage: true });
      }

      // 5. Everything under "Advanced" must hold up at this width too.
      await page.evaluate(() => {
        document.querySelector('#advanced-panel').open = true;
        for (const panel of document.querySelectorAll('#advanced-panel details')) panel.open = true;
        document.querySelector('#security-more').open = true;
      });
      await assertVisible(page, [
        '#operator-console',
        '#room-id',
        '#transfer-advanced',
        '#network-panel',
        '#preflight-panel',
        '#connection-panel',
        '#ledger-panel',
        '#transfer-ledger-list .ledger-entry',
        '#activity-panel',
        '#activity-timeline',
      ], `dashboard advanced ${width}px`);
      assertLayout(await readLayout(page, 'dashboard'), `dashboard advanced ${width}px`);
      if (SCREENSHOTS) await page.screenshot({ path: path.join(ROOT, 'output', 'playwright', `dashboard-advanced-${width}.png`), fullPage: true });

      // 6. Leaving returns both devices to a clean start, with an explanation on the other side.
      await page.locator('#disconnect').click();
      await page.locator('#room-controls').waitFor({ state: 'visible' });
      await peer.locator('#notice').waitFor({ state: 'visible', timeout: 15_000 });
      await peer.locator('#room-controls').waitFor({ state: 'visible' });
      assertLayout(await readLayout(peer, 'dashboard'), `peer after host left ${width}px`);
      assert.deepStrictEqual(peerErrors, [], `${width}px peer browser console errors`);
    } finally {
      await peerContext.close();
    }

    assert.deepStrictEqual(consoleErrors, [], `${width}px browser console errors`);
    console.log(`PASS mobile layout ${width}px`);
  } finally {
    await context.close();
  }
}

async function assertHidden(page, selectors, label) {
  for (const selector of selectors) {
    const element = page.locator(selector).first();
    assert.strictEqual(await element.isVisible(), false, `${label}: ${selector} should not be on screen`);
  }
}

async function run() {
  const port = await getFreePort();
  const app = spawn(process.execPath, [path.join(ROOT, 'server', 'serve.js')], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), VERBOSE: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let appErrors = '';
  app.stderr.on('data', (chunk) => { appErrors += String(chunk); });
  let browser;

  try {
    await waitForReady(`http://127.0.0.1:${port}/readyz`);
    browser = await chromium.launch({ headless: true, executablePath: findChrome() });
    for (const width of VIEWPORTS) {
      // Keep each viewport isolated so generated session credentials cannot leak between cases.
      // eslint-disable-next-line no-await-in-loop
      await runViewport(browser, `http://127.0.0.1:${port}/`, width);
    }
    for (const width of LANDING_WIDE_VIEWPORTS) {
      // eslint-disable-next-line no-await-in-loop
      await runLandingOnly(browser, `http://127.0.0.1:${port}/`, width);
    }

    const desktopIntroContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await desktopIntroContext.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => false });
    });
    const desktopIntroPage = await desktopIntroContext.newPage();
    const desktopErrors = [];
    desktopIntroPage.on('console', (message) => {
      if (message.type() === 'error') desktopErrors.push(message.text());
    });
    desktopIntroPage.on('pageerror', (error) => desktopErrors.push(error.message));
    await desktopIntroPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    await assertPreloader(desktopIntroPage, 1440);
    await desktopIntroPage.locator('#hero h1').waitFor({ state: 'visible' });
    assert.deepStrictEqual(desktopErrors, [], 'desktop preloader browser console errors');
    await desktopIntroContext.close();

    const compactIntroContext = await browser.newContext({ viewport: { width: 320, height: 568 } });
    await compactIntroContext.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => false });
    });
    const compactIntroPage = await compactIntroContext.newPage();
    await compactIntroPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    await assertPreloader(compactIntroPage, 320);
    await compactIntroContext.close();

    const reducedMotionContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      reducedMotion: 'reduce',
    });
    await reducedMotionContext.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => false });
    });
    const reducedMotionPage = await reducedMotionContext.newPage();
    await reducedMotionPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    await reducedMotionPage.locator('#ephera-preloader').waitFor({ state: 'visible', timeout: 2_000 });
    await reducedMotionPage.waitForTimeout(400);
    assert.strictEqual(
      await reducedMotionPage.locator('#ephera-preloader').isVisible(),
      true,
      'reduced-motion intro dismissed without a click',
    );
    await reducedMotionPage.locator('#ephera-preloader-enter').click();
    await reducedMotionPage.locator('#ephera-preloader').waitFor({ state: 'hidden', timeout: 4_000 });
    assert.strictEqual(
      await reducedMotionPage.evaluate(() => document.querySelector('main.app').inert),
      false,
      'reduced-motion intro did not release the application',
    );
    await reducedMotionContext.close();

    const dashboardContext = await browser.newContext({ viewport: { width: 320, height: 900 } });
    const dashboardPage = await dashboardContext.newPage();
    await dashboardPage.goto(`http://127.0.0.1:${port}/?dashboard=1`, { waitUntil: 'domcontentloaded' });
    assert.strictEqual(await dashboardPage.locator('#ephera-preloader').isVisible(), false, 'dashboard deep link showed intro');
    await dashboardPage.locator('.app-shell-dashboard').waitFor({ state: 'visible' });
    await dashboardContext.close();
    console.log('PASS all mobile landing and dashboard layout gates');
  } finally {
    if (browser) await browser.close();
    app.kill('SIGTERM');
  }

  if (appErrors.trim()) console.error(appErrors.trim());
}

run().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
