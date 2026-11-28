// Draws the landing page into client/index.html at build time, so that it can be read without
// running any script: by search engines, by link previews, by anything that only reads HTML.
// In the browser, React takes that HTML over (src/embed.jsx).
//
// `npm run build:embed` runs this right after building the bundle, so the two cannot drift
// apart. `node scripts/prerender.mjs --check` only says whether index.html is up to date.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The production build of React, which is what the bundle uses.
process.env.NODE_ENV = 'production';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const indexPath = resolve(projectRoot, '..', 'index.html');
// The landing page's root, with everything in it, on a line of its own.
const ROOT_LINE = /^([ \t]*)<div id="landing-react-root"([^>]*)>.*<\/div>[ \t]*$/m;

const { createServer } = await import('vite');
const vite = await createServer({
  root: projectRoot,
  configFile: resolve(projectRoot, 'vite.embed.config.js'),
  logLevel: 'error',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, ws: false },
});

let markup;
try {
  const { renderLanding } = await vite.ssrLoadModule('/src/prerender.jsx');
  markup = renderLanding();
} finally {
  await vite.close();
}

if (typeof markup !== 'string' || !markup.startsWith('<') || /[\r\n]/.test(markup)) {
  throw new Error('prerender: the landing page did not render to a single line of HTML');
}

const html = await readFile(indexPath, 'utf8');
const found = html.match(new RegExp(ROOT_LINE.source, 'gm')) || [];
if (found.length !== 1) {
  throw new Error(`prerender: index.html must hold the landing page's root on one line of its own, once (found ${found.length})`);
}
const next = html.replace(ROOT_LINE, (line, indent, attributes) => `${indent}<div id="landing-react-root"${attributes}>${markup}</div>`);

if (process.argv.includes('--check')) {
  if (next !== html) {
    console.error('index.html: the landing page HTML is out of date. Run npm run build:embed.');
    process.exit(1);
  }
  console.log('index.html: the landing page HTML is up to date.');
} else if (next !== html) {
  await writeFile(indexPath, next);
  console.log(`index.html: landing page HTML written (${Buffer.byteLength(markup)} bytes).`);
} else {
  console.log('index.html: the landing page HTML was already up to date.');
}
