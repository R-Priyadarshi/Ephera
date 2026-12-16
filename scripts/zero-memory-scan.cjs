#!/usr/bin/env node
/**
 * Ephera — Zero-Memory Compliance Scan (Automation)
 *
 * Purpose:
 * - Catch accidental introduction of persistence APIs in the browser client.
 * - Catch accidental disk write operations in the signaling/app server.
 * - Catch anything other than readiness and capabilities being relayed through
 *   the signaling server (file metadata must stay on the peer-to-peer channel).
 * - Catch the dashboard deriving a passphrase key that is not bound to the connection.
 * - Catch the Cloudflare Worker or its Durable Object using any of Cloudflare's storage.
 *
 * This is a lightweight guardrail, not a formal audit.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const TARGETS = [
  { name: 'client', dir: path.join(ROOT, 'client') },
  { name: 'server', dir: path.join(ROOT, 'server'), ignoreRelPrefixes: ['server/test/'] },
  { name: 'cloudflare', dir: path.join(ROOT, 'cloudflare'), ignoreRelPrefixes: ['cloudflare/test/'] },
];

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.ephera-dev-tls',
  '.wrangler',
]);

const TEXT_EXTS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.html',
  '.css',
  '.jsonc',
]);

function isTextPath(p) {
  const ext = path.extname(p).toLowerCase();
  return TEXT_EXTS.has(ext);
}

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (IGNORE_DIRS.has(ent.name)) continue;
      walk(full, out);
      continue;
    }

    if (!ent.isFile()) continue;
    if (!isTextPath(full)) continue;
    out.push(full);
  }
}

const RULES = [
  {
    // sendApp(type, payload) is the only way the client puts an application
    // message on the signaling socket. The server can read whatever goes
    // through it, so the allowed types are a closed list.
    id: 'signaling-app-message',
    targets: new Set(['client']),
    re: /(?<!function )\bsendApp\((?!\s*['"](?:ready|capabilities)['"]\s*,)/g,
    message: 'Only "ready" and "capabilities" may be sent through signaling; file metadata must stay peer-to-peer.',
  },
  {
    // crypto.js keeps deriveAesGcmKey (salt = transfer id only) for the engine's own
    // tests. It binds a key to nothing, so the dashboard must never call it: its keys
    // come from deriveLinkSecret + deriveTransferKey (Stage 25).
    id: 'unbound-passphrase-key',
    targets: new Set(['client']),
    only: /^client\/app\.js$/,
    re: /\bderiveAesGcmKey\b/g,
    message: 'The dashboard must derive passphrase keys from the connection (deriveLinkSecret/deriveTransferKey), not from the transfer id alone.',
  },
  {
    id: 'browser-persistence',
    targets: new Set(['client']),
    re: /\b(localStorage|sessionStorage|indexedDB|openDatabase|CacheStorage|serviceWorker|navigator\.serviceWorker|caches)\b/g,
    message: 'Browser persistence API found (violates zero-memory posture).',
  },
  {
    id: 'server-disk-write',
    targets: new Set(['server']),
    re: /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|mkdir|mkdtempSync|mkdtemp|renameSync|rename|unlinkSync|unlink|rmSync|rm|rmdirSync|rmdir)\b/g,
    message: 'Potential disk write API found in server code (should remain RAM-only).',
  },
  {
    // Each room lives in the Durable Object's memory only. Its storage, the cache and every
    // storage binding (KV, D1, R2, queues and the like) stay unused.
    id: 'cloudflare-storage',
    targets: new Set(['cloudflare']),
    re: /\.storage\b|\bcaches\b|"(?:kv_namespaces|d1_databases|r2_buckets|queues|vectorize|hyperdrive|analytics_engine_datasets|workflows|send_email)"/g,
    message: 'Cloudflare storage found (the Worker and its Durable Object must keep nothing).',
  },
  {
    id: 'server-fs-promises-write',
    targets: new Set(['server']),
    re: /\bfs\.promises\.(writeFile|appendFile|mkdir|mkdtemp|rename|unlink|rm|rmdir)\b/g,
    message: 'Potential fs.promises disk write API found in server code (should remain RAM-only).',
  },
];

function scanFile(filePath, targetName, relPath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }

  const hits = [];
  for (const rule of RULES) {
    if (!rule.targets.has(targetName)) continue;
    if (rule.only && !rule.only.test(String(relPath || '').split(path.sep).join('/'))) continue;
    rule.re.lastIndex = 0;
    const m = rule.re.exec(text);
    if (!m) continue;
    hits.push({
      ruleId: rule.id,
      message: rule.message,
      match: m[0],
    });
  }
  return hits;
}

function main() {
  const findings = [];

  for (const t of TARGETS) {
    const files = [];
    walk(t.dir, files);

    for (const filePath of files) {
      const rel = path.relative(ROOT, filePath);
      if (Array.isArray(t.ignoreRelPrefixes) && t.ignoreRelPrefixes.some((prefix) => rel.startsWith(prefix))) {
        continue;
      }
      const hits = scanFile(filePath, t.name, rel);
      for (const h of hits) {
        findings.push({ file: rel, ...h });
      }
    }
  }

  if (findings.length === 0) {
    process.stdout.write('zero-memory scan: OK\n');
    process.exit(0);
  }

  process.stderr.write('zero-memory scan: FAIL\n');
  for (const f of findings) {
    process.stderr.write(`- ${f.file}: ${f.ruleId} (${f.match}) — ${f.message}\n`);
  }
  process.exit(1);
}

main();
