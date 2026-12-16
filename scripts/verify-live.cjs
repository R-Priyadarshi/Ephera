#!/usr/bin/env node
/**
 * EPHERA — Does the live site run the code in this repository?
 *
 *   node scripts/verify-live.cjs https://ephera.example.com [--commits 20]
 *
 * Downloads every file the app is made of from the live site, as any visitor's browser
 * would, and compares each byte for byte (SHA-256) with the same file in the newest commits
 * here, newest first. Which files a commit serves, and the security headers it sends, are
 * read from that commit's own code (server/static.js, server/security-headers.js). It passes
 * when one commit matches every file and the headers of the page, names that commit, and
 * lists each file's SHA-256 so that anyone can compare.
 *
 * A file the site serves beyond these cannot run unless one of them loads it, so matching
 * these files means matching the code a browser runs. What runs on the server itself cannot
 * be seen from outside; files and messages never pass through it.
 *
 * Exit status: 0 the site matches a commit, 1 it matches none, 2 it could not be checked.
 */

'use strict';

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_COMMITS = 20;
const TRIES = 3;
const RETRY_MS = 5_000;
const TIMEOUT_MS = 30_000;

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

function readArgs(argv) {
  let base = null;
  let commits = DEFAULT_COMMITS;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--commits') {
      commits = Number(argv[i += 1]);
    } else if (!base) {
      base = argv[i];
    } else {
      return null;
    }
  }
  let url;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || !Number.isInteger(commits) || commits < 1) return null;
  return { base: url, commits };
}

// The files a commit serves (path to SHA-256) and the headers its pages carry, or null for a
// commit older than this check.
function readCommit(commit, scratch) {
  const dir = fs.mkdtempSync(path.join(scratch, 'commit-'));
  let archive;
  try {
    archive = execFileSync('git', ['archive', commit, 'client', 'server/static.js', 'server/security-headers.js'], {
      cwd: ROOT,
      maxBuffer: 1024 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
  execFileSync('tar', ['-x', '-C', dir], { input: archive });
  const { listStaticFiles } = require(path.join(dir, 'server', 'static.js'));
  const { SECURITY_HEADERS } = require(path.join(dir, 'server', 'security-headers.js'));
  if (typeof listStaticFiles !== 'function' || !SECURITY_HEADERS) return null;
  const files = new Map();
  for (const rel of listStaticFiles(path.join(dir, 'client'))) {
    files.set(rel, sha256(fs.readFileSync(path.join(dir, 'client', ...rel.split('/')))));
  }
  return { files, headers: SECURITY_HEADERS };
}

// A file as the live site serves it: the page itself at '/', as a visitor opens it.
async function fetchLive(base, rel) {
  const url = new URL(rel === 'index.html' ? '/' : `/${rel.split('/').map(encodeURIComponent).join('/')}`, base);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS) });
      const bytes = Buffer.from(await res.arrayBuffer());
      return { status: res.status, hash: res.status === 200 ? sha256(bytes) : null, headers: res.headers };
    } catch (err) {
      if (attempt >= TRIES) throw new Error(`${url.href} did not answer: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS * attempt));
    }
  }
}

function compare(served, live) {
  const files = [];
  for (const [rel, hash] of served.files) {
    const got = live.get(rel);
    if (got.status !== 200) files.push(`${rel} (the site answers ${got.status})`);
    else if (got.hash !== hash) files.push(`${rel} (different bytes)`);
  }
  const page = live.get('index.html');
  const headers = page
    ? Object.entries(served.headers).filter(([name, value]) => page.headers.get(name) !== value).map(([name]) => name)
    : [];
  return { files, headers };
}

async function main() {
  const args = readArgs(process.argv.slice(2));
  if (!args) {
    console.error('Usage: node scripts/verify-live.cjs <https://live-site> [--commits N]');
    return 2;
  }
  const commits = git('rev-list', `--max-count=${args.commits}`, 'HEAD').split('\n').filter(Boolean);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ephera-live-'));
  const live = new Map();
  let newest = null;
  try {
    for (const [behind, commit] of commits.entries()) {
      const served = readCommit(commit, scratch);
      if (!served) break;
      for (const rel of served.files.keys()) {
        if (!live.has(rel)) live.set(rel, await fetchLive(args.base, rel));
      }
      const differences = compare(served, live);
      if (!newest) newest = { commit, differences };
      if (differences.files.length || differences.headers.length) continue;

      console.log(`${args.base.origin} serves commit ${git('log', '-1', '--format=%h (%cs) %s', commit)}`);
      console.log(behind === 0
        ? 'That is the newest commit.'
        : `That is ${behind} commit${behind === 1 ? '' : 's'} behind the newest, ${git('log', '-1', '--format=%h', commits[0])}.`);
      console.log(`All ${served.files.size} files are the same byte for byte, and so are the page's security headers (${Object.keys(served.headers).join(', ')}).`);
      console.log('\nSHA-256 of each file:');
      for (const [rel, hash] of served.files) console.log(`${hash}  ${rel}`);
      return 0;
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  if (!newest) {
    console.error('No commit within reach has the files this check reads.');
    return 2;
  }
  console.error(`${args.base.origin} matches none of the newest ${commits.length} commits.`);
  console.error(`Against the newest, ${git('log', '-1', '--format=%h', newest.commit)}:`);
  for (const line of newest.differences.files) console.error(`  ${line}`);
  for (const name of newest.differences.headers) console.error(`  header ${name} differs`);
  return 1;
}

main().then((code) => {
  process.exitCode = code;
}, (err) => {
  console.error(err.message || err);
  process.exitCode = 2;
});
