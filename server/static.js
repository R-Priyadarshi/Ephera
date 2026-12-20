/**
 * EPHERA — Static Client Files (shared by the app server and the dev runners)
 *
 * One resolver for every entry point, so a path-handling fix lands everywhere.
 *
 * GUARANTEES:
 * - Never throws: every malformed request becomes a 400/404/405 response.
 * - Read-only: no disk writes, no request logging.
 * - Serves only the shipped browser app. Tests, build sources, dotfiles and
 *   unknown file types under client/ are not reachable.
 * - Needs nothing but Node itself: scripts/verify-live.cjs loads this file as it was in
 *   earlier commits, on its own.
 */

const fs = require('fs');
const path = require('path');

const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
  ['.wasm', 'application/wasm'],
]);

// Source and test material that lives next to the app but is not part of it.
const PRIVATE_TOP_LEVEL = new Set(['test', 'premium-dashboard', 'node_modules']);

// Files for search engines, served by these names at the top and nowhere else. Other text and
// XML files under client/ (licences, notes) stay unreachable.
const SEARCH_FILES = new Map([
  ['robots.txt', 'text/plain; charset=utf-8'],
  ['sitemap.xml', 'application/xml; charset=utf-8'],
  // The IndexNow key: proves to search engines that a "this page changed" notice for this
  // site comes from it. Public by design.
  ['indexnow-key.txt', 'text/plain; charset=utf-8'],
]);

// The web app manifest, which lets a browser install Ephera as an app. Served by this name at
// the top and nowhere else, like the files for search engines.
const APP_FILES = new Map([
  ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
]);

// The Privacy and Terms pages (Stage 44), at /privacy and /terms exactly, the addresses
// Cloudflare Pages gives privacy.html and terms.html.
const PAGES = new Map([
  ['/privacy', 'privacy.html'],
  ['/terms', 'terms.html'],
]);

const MAX_PATH_LENGTH = 1024;

function contentType(filePath) {
  return CONTENT_TYPES.get(path.extname(filePath).toLowerCase()) || 'application/octet-stream';
}

/**
 * Map a request URL to a file inside `rootDir`.
 *
 * @returns {{ status: 200, filePath: string, contentType: string } | { status: 400 | 404 }}
 */
function resolveStaticFile(rootDir, rawUrl) {
  if (typeof rootDir !== 'string' || !rootDir) return { status: 404 };

  let raw = typeof rawUrl === 'string' && rawUrl ? rawUrl : '/';
  const cut = raw.search(/[?#]/);
  if (cut >= 0) raw = raw.slice(0, cut);
  if (!raw) raw = '/';
  if (raw.length > MAX_PATH_LENGTH) return { status: 400 };

  let pathname;
  try {
    pathname = decodeURIComponent(raw);
  } catch {
    return { status: 400 };
  }

  // Control characters (NUL included) are never part of a legitimate asset
  // path, and NUL makes fs calls throw synchronously.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(pathname)) return { status: 400 };
  if (pathname.includes('\\')) return { status: 400 };
  if (!pathname.startsWith('/')) return { status: 400 };

  const segments = pathname.split('/').filter((s) => s && s !== '.');
  for (const segment of segments) {
    if (segment === '..') return { status: 400 };
    if (segment.startsWith('.')) return { status: 404 };
  }

  if (segments.length === 0) segments.push('index.html');
  if (PRIVATE_TOP_LEVEL.has(segments[0])) return { status: 404 };

  const root = path.resolve(rootDir);
  if (PAGES.has(pathname)) {
    return { status: 200, filePath: path.join(root, PAGES.get(pathname)), contentType: CONTENT_TYPES.get('.html') };
  }
  if (segments.length === 1 && SEARCH_FILES.has(segments[0])) {
    return { status: 200, filePath: path.join(root, segments[0]), contentType: SEARCH_FILES.get(segments[0]) };
  }
  if (segments.length === 1 && APP_FILES.has(segments[0])) {
    return { status: 200, filePath: path.join(root, segments[0]), contentType: APP_FILES.get(segments[0]) };
  }

  const ext = path.extname(segments[segments.length - 1]).toLowerCase();
  if (!CONTENT_TYPES.has(ext)) return { status: 404 };

  const filePath = path.join(root, ...segments);
  if (filePath !== root && !filePath.startsWith(root + path.sep)) return { status: 404 };

  return { status: 200, filePath, contentType: CONTENT_TYPES.get(ext) };
}

/**
 * Serve one static request. `setHeaders(res)` is applied to every response
 * (success and failure) so security headers cannot be forgotten on an error path.
 */
function serveStatic(rootDir, req, res, { setHeaders = null } = {}) {
  const applyHeaders = () => {
    if (typeof setHeaders !== 'function') return;
    try { setHeaders(res); } catch {}
  };
  const fail = (statusCode, text) => {
    try {
      if (res.headersSent) {
        res.end();
        return;
      }
      applyHeaders();
      res.statusCode = statusCode;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(text);
    } catch {
      try { res.end(); } catch {}
    }
  };

  try {
    const method = req && typeof req.method === 'string' ? req.method : 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      try { res.setHeader('Allow', 'GET, HEAD'); } catch {}
      fail(405, 'Method Not Allowed');
      return;
    }

    const resolved = resolveStaticFile(rootDir, req && req.url);
    if (resolved.status === 400) {
      fail(400, 'Bad Request');
      return;
    }
    if (resolved.status !== 200) {
      fail(404, 'Not Found');
      return;
    }

    fs.readFile(resolved.filePath, (err, data) => {
      if (err) {
        fail(404, 'Not Found');
        return;
      }
      try {
        applyHeaders();
        res.statusCode = 200;
        res.setHeader('Content-Type', resolved.contentType);
        res.setHeader('Content-Length', data.length);
        if (method === 'HEAD') res.end();
        else res.end(data);
      } catch {
        try { res.end(); } catch {}
      }
    });
  } catch {
    fail(400, 'Bad Request');
  }
}

/**
 * Every file the app serves from `rootDir`: '/'-separated paths relative to it, sorted. A
 * file is listed when a request for its own path is answered with it, by the same rules as
 * every request (resolveStaticFile), so the Cloudflare copy and the live check
 * (scripts/build-cloudflare.cjs, scripts/verify-live.cjs) cannot disagree with this server.
 */
function listStaticFiles(rootDir) {
  const root = path.resolve(rootDir);
  const files = [];
  const walk = (dir, top) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      // Hidden and private folders are never served; their contents need no look.
      if (entry.name.startsWith('.') || (top && PRIVATE_TOP_LEVEL.has(entry.name))) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, false);
      } else if (entry.isFile()) {
        const rel = path.relative(root, full).split(path.sep).join('/');
        const url = `/${rel.split('/').map(encodeURIComponent).join('/')}`;
        const resolved = resolveStaticFile(root, url);
        if (resolved.status === 200 && resolved.filePath === full) files.push(rel);
      }
    }
  };
  walk(root, true);
  return files.sort();
}

module.exports = {
  CONTENT_TYPES,
  SEARCH_FILES,
  APP_FILES,
  contentType,
  resolveStaticFile,
  listStaticFiles,
  serveStatic,
};
