#!/usr/bin/env node
'use strict';

// Stage 42. Does every text the page showed read in each language? Takes what the suites saw
// (e2e/text-probe.cjs, run with E2E_TEXT_PROBE=<file>), translates each text as client/i18n.js
// would, and lists every one that still has English words in it. Names of products, formats
// and the like are the same in every language and are allowed.
//
//   node scripts/lang-check.cjs <probe.json> [language]      exit 1 when anything is left

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const CLIENT = path.join(__dirname, '..', 'client');

// Said the same way in every language the page has.
const SAME_EVERYWHERE = [
  'Ephera', 'ephera.pages.dev', 'files.zip', 'AES-256-GCM', 'X25519', 'ML-KEM-768', 'SHA-256', 'CPace',
  'WebRTC', 'STUN', 'TURN', 'ICE', 'DTLS', 'JSON', 'QR', 'PDFs', 'PDF', 'JPEG', 'PNG', 'GIF', 'WebP', 'HEIC', 'EXIF', 'ZIP',
  'MB/s', 'KB/s', 'GB', 'MB', 'KB', 'B/s', 'ms', 'Wi-Fi', 'VPNs', 'VPN', 'Chrome', 'Edge', 'Firefox', 'Safari', 'Opera', 'Tor Browser', 'Tor',
  'Samsung Internet', 'Android', 'iPhone', 'iPad', 'iOS', 'Windows', 'macOS', 'Mac', 'Linux', 'Chromebook', 'PC',
  'LocalSend', 'PairDrop', 'Wormhole', 'WeTransfer', 'AirDrop', 'Quick Share', 'Google', 'Apple', 'Word', 'Excel',
  'PowerPoint', 'OpenDocument', 'Office', 'Esc', 'Ctrl', 'Enter', 'Shift', 'ID', 'URL', 'UTF-8', 'EFF', 'Start', 'Dock',
  'Share', 'Add to Home Screen', 'Add to Home screen', 'Add to Dock', 'File', 'Install app', 'Install Ephera', 'RTCIceServer',
  'IP', 'CRC', 'UTC', 'R Priyadarshi', 'Cloudflare', 'Render',
];
const ALLOWED = new RegExp(
  `(?<![A-Za-z])(?:${SAME_EVERYWHERE.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/-/g, '[-\u2011]')).join('|')})(?![A-Za-z])`,
  'g',
);
const ENGLISH = /[A-Za-z]{2,}/;
// A text that was translated may still hold what filled its places: a file's name, a state
// such as "checking". English words such as these are left only where a sentence was not.
const SENTENCE_WORDS = /\b(?:the|a|an|of|to|is|are|was|were|be|been|will|can|could|has|have|had|not|no|and|or|but|for|with|from|in|on|at|by|this|that|these|those|it|its|your|you|their|they|them|what|which|when|where|who|how|all|any|some|more|than|there|here|into|out|only|also|still|yet|now|did|does|do|nothing|every|each)\b/;

async function main() {
  const [file, language = 'hi'] = process.argv.slice(2);
  if (!file) throw new Error('usage: node scripts/lang-check.cjs <probe.json> [language]');
  const { texts: seen, data = [] } = JSON.parse(fs.readFileSync(file, 'utf8'));
  // What the page kept as it is (translate="no"), such as a file's name, may also be part of
  // a longer text; there it is not English to be translated either.
  const names = data.filter((name) => name.length > 2).sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const NAMES = names.length ? new RegExp(`(?<![A-Za-z])(?:${names.join('|')})(?![A-Za-z])`, 'g') : null;
  const { translator } = await import(pathToFileURL(path.join(CLIENT, 'i18n.js')).href);
  const catalogue = await import(pathToFileURL(path.join(CLIENT, 'lang', `${language}.js`)).href);
  const translate = translator(catalogue.default, catalogue.place, catalogue.parts);
  const left = [];
  for (const [text, where] of Object.entries(seen)) {
    const out = translate(text);
    let rest = out.replace(ALLOWED, ' ');
    if (NAMES) rest = rest.replace(NAMES, ' ');
    if (out === text ? ENGLISH.test(rest) : SENTENCE_WORDS.test(rest)) left.push({ text, out: out === text ? '' : out, where });
  }
  for (const { text, out, where } of left) {
    console.log(`${JSON.stringify(text)}\n    at ${where}${out ? `\n    -> ${JSON.stringify(out)}` : ''}`);
  }
  console.log(`${Object.keys(seen).length} texts seen, ${left.length} not in ${language}`);
  process.exitCode = left.length ? 1 : 0;
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
