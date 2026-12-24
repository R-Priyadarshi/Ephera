/**
 * EPHERA — Colours Test (Stage 48)
 *
 * GOAL:
 * Every colour the app writes text in can be read on every surface it is written on, in the
 * dark theme and in the light one: at least 4.5:1, what WCAG asks of ordinary text.
 *
 * - text, its softer and dimmer kinds, the accent and the colours of a state, on the page, a
 *   card, an inset, a card under the pointer and every tinted panel;
 * - the ink of a filled button, on its colour and on the colour it turns under a pointer.
 *
 * The colours are read from app.css itself, so the test follows any change made to them.
 */

import fs from 'node:fs';

const CSS = fs.readFileSync(new URL('../app.css', import.meta.url), 'utf8');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// The custom properties of the first `:root { ... }` at or after `from`.
function rootAfter(from) {
  const at = CSS.indexOf(from);
  assert(at >= 0, `app.css has no ${from}`);
  const open = CSS.indexOf('{', CSS.indexOf(':root', at));
  const body = CSS.slice(open + 1, CSS.indexOf('}', open));
  const props = {};
  for (const [, name, value] of body.matchAll(/--([a-z-]+):\s*([^;]+);/g)) props[name] = value.trim();
  return props;
}

function colour(value) {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)).concat(1);
  const rgba = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(value);
  assert(rgba, `Not a colour this test reads: ${value}`);
  return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4])];
}

// A see-through colour as it shows over an opaque one.
function over([r, g, b, a], [R, G, B]) {
  return [r * a + R * (1 - a), g * a + G * (1 - a), b * a + B * (1 - a), 1];
}

function luminance([r, g, b]) {
  const lin = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const TEXTS = ['text', 'text-soft', 'text-dim', 'accent', 'accent-bright', 'mint', 'ok', 'warn', 'danger'];
const INKS = [['accent-ink', 'accent'], ['accent-ink', 'accent-bright'], ['ok-ink', 'ok']];

function testTheme(name, props) {
  const get = (key) => {
    assert(props[key], `${name}: no --${key}`);
    return colour(props[key]);
  };
  const card = get('surface');
  assert(card[3] === 1, `${name}: a card must be opaque`);
  const surfaces = {
    page: get('bg'),
    card,
    'card top': get('surface-top'),
    inset: get('inset'),
    'card under the pointer': over(get('hover'), card),
  };
  for (const wash of ['ok-wash', 'warn-wash', 'danger-wash', 'accent-wash']) surfaces[wash] = over(get(wash), card);
  let lowest = Infinity;
  for (const text of TEXTS) {
    for (const [where, surface] of Object.entries(surfaces)) {
      const r = ratio(get(text), surface);
      lowest = Math.min(lowest, r);
      assert(r >= 4.5, `${name}: --${text} on the ${where} is ${r.toFixed(2)}:1`);
    }
  }
  for (const [ink, fill] of INKS) {
    const r = ratio(get(ink), get(fill));
    assert(r >= 4.5, `${name}: --${ink} on --${fill} is ${r.toFixed(2)}:1`);
  }
  console.log(`   ${name}: every text colour at least ${lowest.toFixed(2)}:1`);
}

export async function runColoursTest() {
  console.log('--- STARTING COLOURS TEST (STAGE 48) ---');

  const dark = rootAfter(':root {');
  testTheme('dark', dark);
  testTheme('light', { ...dark, ...rootAfter('@media (prefers-color-scheme: light) {') });
  // The light page is the warm alabaster under pure white cards.
  const light = rootAfter('@media (prefers-color-scheme: light) {');
  assert(light.bg === '#faf9f6' && light.surface === '#ffffff', `light: page ${light.bg}, cards ${light.surface}`);

  console.log('--- COLOURS TEST (STAGE 48) PASSED ---');
}
