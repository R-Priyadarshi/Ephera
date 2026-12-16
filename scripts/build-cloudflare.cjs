#!/usr/bin/env node
/**
 * Build the Cloudflare copy of Ephera into cloudflare/dist/: exactly the files the app server
 * serves (server/static.js listStaticFiles), byte for byte, and a `_headers` file that gives
 * them the app server's headers (server/security-headers.js) and content types.
 *
 *   node scripts/build-cloudflare.cjs             the files as committed at HEAD (deploys)
 *   node scripts/build-cloudflare.cjs --worktree  the files as they are on disk (tests)
 */

'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { listStaticFiles, CONTENT_TYPES, SEARCH_FILES, APP_FILES } = require('../server/static');
const { SECURITY_HEADERS, STRICT_TRANSPORT_SECURITY } = require('../server/security-headers');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'cloudflare', 'dist');

// Cloudflare reaches the files only over HTTPS, so every one gets Strict-Transport-Security.
function headersFile(files) {
  const rules = [['/*', { ...SECURITY_HEADERS, 'Strict-Transport-Security': STRICT_TRANSPORT_SECURITY }]];
  const extensions = new Set(files.map((file) => path.extname(file).toLowerCase()));
  for (const [ext, type] of CONTENT_TYPES) {
    if (extensions.has(ext)) rules.push([`/*${ext}`, { 'Content-Type': type }]);
  }
  for (const [name, type] of [...SEARCH_FILES, ...APP_FILES]) {
    if (files.includes(name)) rules.push([`/${name}`, { 'Content-Type': type }]);
  }
  return rules
    .map(([pattern, headers]) => [pattern, ...Object.entries(headers).map(([k, v]) => `  ${k}: ${v}`)].join('\n'))
    .join('\n') + '\n';
}

function build(clientDir) {
  const files = listStaticFiles(clientDir);
  if (!files.includes('index.html')) throw new Error('No index.html to serve');
  fs.rmSync(DIST, { recursive: true, force: true });
  for (const file of files) {
    const target = path.join(DIST, ...file.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(clientDir, ...file.split('/')), target);
  }
  fs.writeFileSync(path.join(DIST, '_headers'), headersFile(files));
  return files;
}

function main() {
  if (process.argv.includes('--worktree')) {
    const files = build(path.join(ROOT, 'client'));
    console.log(`cloudflare/dist: ${files.length} files from the working tree`);
    return;
  }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephera-client-'));
  try {
    const tar = execFileSync('git', ['archive', '--format=tar', commit, 'client'], { cwd: ROOT, maxBuffer: 1 << 30 });
    execFileSync('tar', ['-x', '-C', tmp], { input: tar });
    const files = build(path.join(tmp, 'client'));
    console.log(`cloudflare/dist: ${files.length} files as committed in ${commit}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) main();

module.exports = { headersFile };
