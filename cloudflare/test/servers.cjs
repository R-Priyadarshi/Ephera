/**
 * Starts what the Cloudflare tests run against, in Cloudflare's runtime on this machine
 * (`wrangler dev` and `wrangler pages dev`, which need no account): the Worker that keeps the
 * rooms and, in front of it, the site as Cloudflare Pages serves it; and, to compare with, the
 * app server.
 */

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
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

async function waitUntilUp(base, procs, log = () => '') {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const gone = procs.find((proc) => proc.exitCode !== null);
    if (gone) throw new Error(`${base}: a server exited (${gone.exitCode})\n${log()}`);
    try {
      const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(5_000) });
      if (res.ok) return;
    } catch {}
    await sleep(300);
  }
  throw new Error(`${base} did not start\n${log()}`);
}

function stop(server) {
  for (const proc of server.procs || [server.proc]) {
    try { process.kill(-proc.pid, 'SIGTERM'); } catch {}
  }
  if (server.registry) fs.rmSync(server.registry, { recursive: true, force: true });
}

// The site at a local address: Pages in front, the Worker behind it. Each start has its own
// list of running Workers (WRANGLER_REGISTRY_PATH), so the site reaches this Worker only.
async function startSite(vars) {
  const registry = fs.mkdtempSync(path.join(os.tmpdir(), 'ephera-wrangler-'));
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', WRANGLER_REGISTRY_PATH: registry };
  let log = '';
  const launch = (args, cwd) => {
    const proc = spawn(WRANGLER, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    proc.stdout.on('data', (d) => { log += d; });
    proc.stderr.on('data', (d) => { log += d; });
    return proc;
  };
  // A port on this machine only, and a port of its own for the debugger.
  const at = async (port) => ['--port', String(port), '--ip', '127.0.0.1', '--inspector-port', String(await freePort())];
  const workerPort = await freePort();
  const workerArgs = ['dev', ...(await at(workerPort))];
  for (const [key, value] of Object.entries(vars)) workerArgs.push('--var', `${key}:${value}`);
  const worker = launch(workerArgs, path.join(__dirname, '..', 'worker'));
  const site = { base: '', workerBase: `http://127.0.0.1:${workerPort}`, procs: [worker], registry };
  try {
    await waitUntilUp(site.workerBase, site.procs, () => log.slice(-2000));
    const sitePort = await freePort();
    const siteArgs = ['pages', 'dev', ...(await at(sitePort)), '--service', 'ROOMS=ephera'];
    site.procs.push(launch(siteArgs, path.join(__dirname, '..', 'pages')));
    site.base = `http://127.0.0.1:${sitePort}`;
    // Up once the Worker answers through the site.
    await waitUntilUp(site.base, site.procs, () => log.slice(-2000));
  } catch (err) {
    stop(site);
    throw err;
  }
  return site;
}

async function startNode(env) {
  const port = await freePort();
  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'serve.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ...env },
    stdio: 'ignore',
    detached: true,
  });
  const base = `http://127.0.0.1:${port}`;
  await waitUntilUp(base, [proc]);
  return { base, proc };
}

module.exports = { sleep, startSite, startNode, stop };
