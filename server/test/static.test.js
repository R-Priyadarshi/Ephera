const assert = require('assert');
const path = require('path');

const { resolveStaticFile, contentType } = require('../static');

const ROOT = path.join(__dirname, '..', '..', 'client');

function status(url) {
  return resolveStaticFile(ROOT, url).status;
}

function testServesShippedAssets() {
  const index = resolveStaticFile(ROOT, '/');
  assert.strictEqual(index.status, 200);
  assert.strictEqual(index.filePath, path.join(ROOT, 'index.html'));
  assert.strictEqual(index.contentType, 'text/html; charset=utf-8');

  const withQuery = resolveStaticFile(ROOT, '/index.html?roomId=abc&autojoin=1#roomJoinKey=secret');
  assert.strictEqual(withQuery.status, 200);
  assert.strictEqual(withQuery.filePath, path.join(ROOT, 'index.html'));

  for (const asset of [
    '/app.js',
    '/session/SessionManager.js',
    '/vendor/jsQR.js',
    '/landing-react/landing-react.css',
    '/favicon.svg',
    '/./app.js',
    '//app.js',
  ]) {
    assert.strictEqual(status(asset), 200, `${asset} should resolve`);
  }

  assert.strictEqual(contentType('/x/y.JS'), 'text/javascript; charset=utf-8');
  assert.strictEqual(contentType('/x/y.unknown'), 'application/octet-stream');
}

function testRejectsMalformedPathsWithoutThrowing() {
  for (const bad of [
    '/%00',
    '/app.js%00.png',
    '/%E0%A4%A',
    '/%',
    '/..%2f..%2fpackage.json',
    '/%2e%2e/%2e%2e/etc/passwd',
    '/..%5c..%5cserver%5cserve.js',
    '/a/../../server/serve.js',
    '/app.js\r\nX-Injected: 1',
    `/${'a'.repeat(2000)}.js`,
  ]) {
    assert.doesNotThrow(() => resolveStaticFile(ROOT, bad), `resolver threw for ${JSON.stringify(bad)}`);
    assert.strictEqual(status(bad), 400, `${JSON.stringify(bad)} should be a bad request`);
  }

  // Non-string input must not throw either.
  for (const odd of [undefined, null, 42, {}, []]) {
    assert.doesNotThrow(() => resolveStaticFile(ROOT, odd));
  }
  assert.strictEqual(resolveStaticFile('', '/').status, 404);
}

function testHidesEverythingThatIsNotTheApp() {
  for (const hidden of [
    '/test/run-all.js',
    '/test/memory.test.js',
    '/premium-dashboard/src/App.jsx',
    '/premium-dashboard/package.json',
    '/premium-dashboard/node_modules/react/index.js',
    '/package.json',
    '/.env',
    '/.git/config',
    '/vendor/.hidden.js',
    '/app.js.map',
    '/notes.txt',
    '/session',
  ]) {
    assert.strictEqual(status(hidden), 404, `${hidden} must not be served`);
  }
}

function testNeverEscapesRoot() {
  const probes = [
    '/', '/app.js', '/vendor/jsQR.js', '/..', '/../', '/%2e%2e', '/a/%2e%2e/%2e%2e/b.js',
    '/....//....//package.json', '/app.js/', '/vendor//jsQR.js',
  ];
  const root = path.resolve(ROOT);
  for (const probe of probes) {
    const out = resolveStaticFile(ROOT, probe);
    if (out.status !== 200) continue;
    assert.ok(
      out.filePath === root || out.filePath.startsWith(root + path.sep),
      `${probe} resolved outside the client root: ${out.filePath}`
    );
  }
}

// robots.txt, sitemap.xml and the IndexNow key are served by name, at the top, as what they
// are. Being there does not make other text or XML files reachable.
function testServesSearchFilesByNameOnly() {
  const expected = [
    ['/robots.txt', 'robots.txt', 'text/plain; charset=utf-8'],
    ['/sitemap.xml', 'sitemap.xml', 'application/xml; charset=utf-8'],
    ['/indexnow-key.txt', 'indexnow-key.txt', 'text/plain; charset=utf-8'],
    ['/robots.txt?x=1', 'robots.txt', 'text/plain; charset=utf-8'],
  ];
  for (const [url, file, type] of expected) {
    const out = resolveStaticFile(ROOT, url);
    assert.strictEqual(out.status, 200, `${url} should resolve`);
    assert.strictEqual(out.filePath, path.join(ROOT, file));
    assert.strictEqual(out.contentType, type);
  }
  for (const hidden of [
    '/ROBOTS.TXT',
    '/vendor/robots.txt',
    '/fonts/sitemap.xml',
    '/notes.txt',
    '/feed.xml',
    '/premium-dashboard/robots.txt',
    '/.robots.txt',
  ]) {
    assert.strictEqual(status(hidden), 404, `${hidden} should not be served`);
  }
}

function testServesTheAppManifestByNameOnly() {
  for (const url of ['/manifest.webmanifest', '/manifest.webmanifest?v=2']) {
    const out = resolveStaticFile(ROOT, url);
    assert.strictEqual(out.status, 200, `${url} should resolve`);
    assert.strictEqual(out.filePath, path.join(ROOT, 'manifest.webmanifest'));
    assert.strictEqual(out.contentType, 'application/manifest+json; charset=utf-8');
  }
  for (const hidden of [
    '/MANIFEST.WEBMANIFEST',
    '/vendor/manifest.webmanifest',
    '/landing-react/manifest.webmanifest',
    '/other.webmanifest',
    '/manifest.json',
    '/package.json',
    '/premium-dashboard/manifest.webmanifest',
    '/.manifest.webmanifest',
  ]) {
    assert.strictEqual(status(hidden), 404, `${hidden} should not be served`);
  }
}

// Stage 44: the Privacy and Terms pages at the addresses Cloudflare Pages gives them, and at
// no other short name.
function testServesThePrivacyAndTermsPages() {
  for (const [url, file] of [
    ['/privacy', 'privacy.html'],
    ['/terms', 'terms.html'],
    ['/privacy?lang=hi', 'privacy.html'],
    ['/terms#contact', 'terms.html'],
    ['/privacy.html', 'privacy.html'],
  ]) {
    const out = resolveStaticFile(ROOT, url);
    assert.strictEqual(out.status, 200, `${url} should resolve`);
    assert.strictEqual(out.filePath, path.join(ROOT, file));
    assert.strictEqual(out.contentType, 'text/html; charset=utf-8');
  }
  for (const hidden of ['/privacy/', '/Privacy', '/vendor/privacy', '/terms/x', '/legal', '/index']) {
    assert.strictEqual(status(hidden), 404, `${hidden} should not be served`);
  }
}

function runStaticTestSuite() {
  testServesShippedAssets();
  testRejectsMalformedPathsWithoutThrowing();
  testHidesEverythingThatIsNotTheApp();
  testNeverEscapesRoot();
  testServesSearchFilesByNameOnly();
  testServesTheAppManifestByNameOnly();
  testServesThePrivacyAndTermsPages();
}

module.exports = {
  runStaticTestSuite,
};
