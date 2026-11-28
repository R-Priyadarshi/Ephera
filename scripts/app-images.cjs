#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * EPHERA — the pictures an installed app needs, drawn from the source
 *
 * Writes into client/:
 * - icon-192.png, icon-512.png: the logo (favicon.svg) as it is, corners see-through.
 * - icon-maskable-512.png: the logo on a full square, kept inside the circle that Android may
 *   cut every app icon to.
 * - screenshot-wide.jpg, screenshot-phone.jpg: the dashboard's first screen, which the browser
 *   shows in its install dialog.
 *
 * Run it after the logo or the dashboard's first screen changes:  npm run build:app-images
 * The sizes are named in client/manifest.webmanifest, and the layout gate checks they match.
 */

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');

const ROOT = path.join(__dirname, '..');
const CLIENT = path.join(ROOT, 'client');
const TILE = '#050d17'; // the logo's own background

function freePort() {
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
        if (response.statusCode === 200) resolve();
        else retry();
      });
      request.on('error', retry);
    };
    const retry = () => {
      if (Date.now() - startedAt >= timeoutMs) reject(new Error(`Timed out waiting for ${url}`));
      else setTimeout(attempt, 100);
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
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error('Chrome/Chromium not found. Set CHROME_PATH.');
  return found;
}

// The logo without its tile, on a full square, scaled into the middle 80% circle.
function maskableSvg(logo) {
  const defs = logo.match(/<defs>[\s\S]*<\/defs>/);
  const drawing = logo.split('</defs>')[1].replace('</svg>', '').replace(/<rect\b[^>]*\/>\s*/g, '');
  if (!defs || /<rect\b/.test(drawing)) throw new Error('favicon.svg changed shape; update maskableSvg()');
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
    defs[0],
    `<rect width="64" height="64" fill="${TILE}"/>`,
    `<g transform="translate(32 32) scale(0.86) translate(-32 -32)">${drawing}</g>`,
    '</svg>',
  ].join('');
}

async function drawSvg(browser, svg, size, file) {
  const context = await browser.newContext({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
    await page.setContent(`<style>html,body{margin:0;background:transparent}img{display:block}</style><img src="${src}" width="${size}" height="${size}" alt="">`);
    await page.locator('img').evaluate((img) => img.decode());
    await page.screenshot({ path: path.join(CLIENT, file), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  } finally {
    await context.close();
  }
}

async function shootDashboard(browser, base, options, file) {
  const context = await browser.newContext(options);
  try {
    const page = await context.newPage();
    await page.goto(`${base}?dashboard=1`, { waitUntil: 'load' });
    await page.locator('#launchpad-host').waitFor({ state: 'visible' });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {})));
    });
    await page.screenshot({ path: path.join(CLIENT, file), type: 'jpeg', quality: 82 });
  } finally {
    await context.close();
  }
}

async function run() {
  const port = await freePort();
  const app = spawn(process.execPath, [path.join(ROOT, 'server', 'serve.js')], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), VERBOSE: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let browser;
  try {
    await waitForReady(`http://127.0.0.1:${port}/readyz`);
    browser = await chromium.launch({ headless: true, executablePath: findChrome() });
    const logo = fs.readFileSync(path.join(CLIENT, 'favicon.svg'), 'utf8');
    await drawSvg(browser, logo, 192, 'icon-192.png');
    await drawSvg(browser, logo, 512, 'icon-512.png');
    await drawSvg(browser, maskableSvg(logo), 512, 'icon-maskable-512.png');
    const base = `http://127.0.0.1:${port}/`;
    await shootDashboard(browser, base, { viewport: { width: 1280, height: 768 }, deviceScaleFactor: 1 }, 'screenshot-wide.jpg');
    await shootDashboard(browser, base, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, 'screenshot-phone.jpg');
    for (const file of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'screenshot-wide.jpg', 'screenshot-phone.jpg']) {
      console.log(`${file}: ${(fs.statSync(path.join(CLIENT, file)).size / 1024).toFixed(1)} KB`);
    }
  } finally {
    if (browser) await browser.close();
    app.kill('SIGTERM');
  }
}

run().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
