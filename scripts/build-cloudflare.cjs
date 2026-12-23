#!/usr/bin/env node
/**
 * Build the Cloudflare copy of Ephera into cloudflare/pages/dist/, which Cloudflare Pages serves:
 * exactly the files the app server serves (server/static.js listStaticFiles), byte for byte;
 * a `_headers` file that gives them the app server's headers (server/security-headers.js) and
 * content types; and the three files Pages reads itself: `_routes.json` and `_worker.js`,
 * which pass the app server's other paths to the Worker that keeps the rooms
 * (cloudflare/worker/worker.js), and `404.html`, the app server's "Not Found".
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
const DIST = path.join(ROOT, 'cloudflare', 'pages', 'dist');

// Cloudflare reaches the files only over HTTPS, so every one gets Strict-Transport-Security.
// Pages would also send `Access-Control-Allow-Origin: *`, which the app server never does: a
// header given as null is taken off.
function headersFile(files) {
  const rules = [['/*', {
    ...SECURITY_HEADERS,
    'Strict-Transport-Security': STRICT_TRANSPORT_SECURITY,
    'Access-Control-Allow-Origin': null,
  }]];
  const extensions = new Set(files.map((file) => path.extname(file).toLowerCase()));
  for (const [ext, type] of CONTENT_TYPES) {
    if (extensions.has(ext)) rules.push([`/*${ext}`, { 'Content-Type': type }]);
  }
  for (const [name, type] of [...SEARCH_FILES, ...APP_FILES]) {
    if (files.includes(name)) rules.push([`/${name}`, { 'Content-Type': type }]);
  }
  const line = ([name, value]) => (value === null ? `  ! ${name}` : `  ${name}: ${value}`);
  return rules
    .map(([pattern, headers]) => [pattern, ...Object.entries(headers).map(line)].join('\n'))
    .join('\n') + '\n';
}

// The paths the app server answers itself. Pages runs _worker.js for these only.
const WORKER_PATHS = ['/signal', '/relay', '/healthz', '/readyz', '/runtime-config'];
const PAGES_WORKER = `// Pages runs this only for ${WORKER_PATHS.join(', ')} (_routes.json), and
// passes each to the Worker that keeps the rooms. Everything else is a file.
// A visitor through Tor, which Cloudflare marks with the country code T1, is said to be one in
// Ephera-Tor, and no other visitor can say so (Stage 46).
export default {
  fetch(request, env) {
    const headers = new Headers(request.headers);
    if (request.cf && request.cf.country === 'T1') headers.set('Ephera-Tor', '1');
    else headers.delete('Ephera-Tor');
    return env.ROOMS.fetch(new Request(request, { headers }));
  },
};
`;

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
  fs.writeFileSync(path.join(DIST, '_routes.json'), `${JSON.stringify({ version: 1, include: WORKER_PATHS, exclude: [] })}\n`);
  fs.writeFileSync(path.join(DIST, '_worker.js'), PAGES_WORKER);
  fs.writeFileSync(path.join(DIST, '404.html'), 'Not Found');
  return files;
}

function main() {
  if (process.argv.includes('--worktree')) {
    const files = build(path.join(ROOT, 'client'));
    console.log(`cloudflare/pages/dist: ${files.length} files from the working tree`);
    return;
  }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephera-client-'));
  try {
    const tar = execFileSync('git', ['archive', '--format=tar', commit, 'client'], { cwd: ROOT, maxBuffer: 1 << 30 });
    execFileSync('tar', ['-x', '-C', tmp], { input: tar });
    const files = build(path.join(tmp, 'client'));
    console.log(`cloudflare/pages/dist: ${files.length} files as committed in ${commit}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) main();

module.exports = { headersFile };
