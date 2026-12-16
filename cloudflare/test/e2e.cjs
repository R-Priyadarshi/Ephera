/**
 * The browser tests against the Cloudflare copy (Stage 35). Builds it from the working tree,
 * runs it in Cloudflare's runtime on this machine and runs the remote suite of
 * e2e/webrtc-app.e2e.cjs on it. The server pings every 2 s instead of every 30 s, so every
 * page answers its pings throughout or loses its room.
 *
 *   npm --prefix cloudflare run e2e              the full remote suite
 *   E2E_FAST=1 npm --prefix cloudflare run e2e   the fast one
 */

'use strict';

const { execFileSync, spawn } = require('child_process');
const path = require('path');
const { startWorker, stop } = require('./servers.cjs');

const ROOT = path.join(__dirname, '..', '..');

async function main() {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-cloudflare.cjs'), '--worktree'], { stdio: 'inherit' });
  const cf = await startWorker({ PING_INTERVAL_MS: '2000' });
  try {
    const code = await new Promise((resolve) => {
      const run = spawn(process.execPath, [path.join(ROOT, 'e2e', 'webrtc-app.e2e.cjs')], {
        cwd: ROOT,
        env: { ...process.env, E2E_REMOTE: '1', E2E_APP_BASE_URL: cf.base },
        stdio: 'inherit',
      });
      run.on('exit', (exitCode) => resolve(exitCode === null ? 1 : exitCode));
    });
    process.exitCode = code;
  } finally {
    stop(cf.proc);
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
