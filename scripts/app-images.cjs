#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * EPHERA — the pictures an installed app and a shared link need, drawn from the source
 *
 * Writes into client/:
 * - icon-192.png, icon-512.png: the logo (favicon.svg) as it is, corners see-through.
 * - icon-maskable-512.png: the logo on a full square, kept inside the circle that Android may
 *   cut every app icon to.
 * - screenshot-wide.jpg, screenshot-phone.jpg: the dashboard's first screen, which the browser
 *   shows in its install dialog.
 * - social.jpg: what chat apps and social sites show with the link: the top of the landing page,
 *   with a call on its two devices and the name in place of the buttons.
 *
 * Run it after the logo, the dashboard's first screen, or the top of the landing page changes:
 *   npm run build:app-images
 * The sizes are named in client/manifest.webmanifest and in the head of client/index.html, and
 * the layout gate checks they match.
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

// In the dark, as the app's own colours in the manifest and the page its install button is on.
async function shootDashboard(browser, base, options, file) {
  const context = await browser.newContext({ ...options, colorScheme: 'dark' });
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

const SOCIAL = { width: 1200, height: 630 };
const SOCIAL_CSS = `
  .landing-nav-shell, .landing-root main > :not(#hero), .hero-lead:not(.hero-vow), .hero-actions, .scene-picks, .hero-promises { display: none; }
  #hero { position: fixed; inset: 0; padding: 18px 26px; }
  #hero .landing-container { width: 100%; height: 100%; }
  #hero .hero { --device: 300px; --between: 26px; height: 100%; }
  #hero .hero-promise { padding-bottom: 38px; }
  #hero h1 { margin-top: 26px; }
  #hero .hero-proof { padding: 34px 0 0; }
  #hero .hero-proof p { margin: 0; font-size: 25px; line-height: 1.5; }
  #hero .hero-proof .hero-vow { margin-top: 14px; }
  .social-name { display: flex; align-items: center; justify-content: center; gap: 15px; margin: 0; color: #fff; font: 700 34px Sora; letter-spacing: -0.02em; }
  .social-name img { width: 58px; }
  .scene-way i:first-child { opacity: 1; background-position: 50% 0; }
`;

async function shootSocial(browser, base, file) {
  // With less motion asked for, the example stands still.
  const context = await browser.newContext({ viewport: SOCIAL, deviceScaleFactor: 1, reducedMotion: 'reduce', bypassCSP: true });
  try {
    const page = await context.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.locator('#ephera-preloader').waitFor({ state: 'hidden' });
    await page.locator('#hero').getByRole('button', { name: 'Talk live' }).click();
    await page.addStyleTag({ content: SOCIAL_CSS });
    await page.evaluate(async () => {
      const name = document.createElement('p');
      name.className = 'social-name';
      name.innerHTML = '<img src="/favicon.svg" alt="">Ephera';
      document.querySelector('.hero-promise').prepend(name);
      document.querySelector('.hero-proof').prepend(document.querySelector('.hero-what'));
      await document.fonts.ready;
      await Promise.all([...document.querySelectorAll('#hero img')].map((img) => img.decode()));
    });
    await page.screenshot({ path: path.join(CLIENT, file), type: 'jpeg', quality: 90 });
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
    await shootSocial(browser, base, 'social.jpg');
    for (const file of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'screenshot-wide.jpg', 'screenshot-phone.jpg', 'social.jpg']) {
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
