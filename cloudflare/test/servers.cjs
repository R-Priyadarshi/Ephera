/**
 * Starts what the Cloudflare tests run against: the Worker in Cloudflare's runtime on this
 * machine (`wrangler dev`, which needs no account) and, to compare with, the app server.
 */

'use strict';

const { spawn } = require('child_process');
const net = require('net');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const WRANGLER = path.join(__dirname, '..', 'node_modules', '.bin', 'wrangler');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitUntilUp(base, proc) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`${base} exited (${proc.exitCode})`);
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return;
    } catch {}
    await sleep(300);
  }
  throw new Error(`${base} did not start`);
}

async function startWorker(vars) {
  const port = await freePort();
  const args = ['dev', '--port', String(port), '--ip', '127.0.0.1', '--inspector-port', String(await freePort())];
  for (const [key, value] of Object.entries(vars)) args.push('--var', `${key}:${value}`);
  const proc = spawn(WRANGLER, args, {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitUntilUp(base, proc);
  } catch (err) {
    stop(proc);
    throw new Error(`${err.message}\n${log.slice(-2000)}`);
  }
  return { base, proc };
}

async function startNode(env) {
  const port = await freePort();
  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'serve.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ...env },
    stdio: 'ignore',
    detached: true,
  });
  const base = `http://127.0.0.1:${port}`;
  await waitUntilUp(base, proc);
  return { base, proc };
}

function stop(proc) {
  try { process.kill(-proc.pid, 'SIGTERM'); } catch {}
}

module.exports = { sleep, startWorker, startNode, stop };
