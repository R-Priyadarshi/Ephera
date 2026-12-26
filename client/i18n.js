/**
 * EPHERA — Languages (Stage 42)
 *
 * The page is written in English. In another language, what it shows is translated where it
 * meets the screen: each text, label and title as it is put in the page, from one catalogue
 * for that language (client/lang/), fetched only by those who read it. File names, messages,
 * device names, codes and fingerprints are marked translate="no" and never touched.
 *
 * A catalogue maps the English to the translation. An entry may hold numbered places, as in
 * "Paused by {0}", for the parts that change; what fills a place is translated too when it is
 * itself a known text, and kept as it is otherwise. A catalogue may also export `place(value,
 * after)`, for a language in which a word changes with what follows it.
 *
 * Nothing is kept. preloader-boot.js picks the language before the page is drawn, from the
 * address (?lang=hi) or else from the device, writes it on <html lang>, and keeps the page out
 * of sight until the first pass here is done. A choice made on the page lasts as long as the
 * page.
 */

const LANGUAGES = Object.freeze({ en: 'English', hi: 'हिन्दी' });
const CATALOGUES = { hi: (attempt) => import(`./lang/hi.js${attempt}`) };
const ATTRIBUTES = ['title', 'aria-label', 'placeholder', 'alt', 'aria-description'];
const SKIP = '[translate="no"], script, style, noscript';
const LANDING = 'landing-react-root';

// Where one sentence ends and the next begins, and where one part of a status line does. The
// end of the sentence is captured, not looked behind for, which Safari before 16.4 cannot read.
const SENTENCE_BREAK = /([.!?…]["”)]?)\s+(?=[A-Z“"(\d])/g;
const PART_BREAK = / · /g;
const HAS_BREAK = /[.!?…]["”)]?\s+[A-Z“"(\d]/;
const SENTENCE_END = /[.!?…]["”)]?$/;
// Two English words in a row: what a place holds when part of a sentence went untranslated.
const PHRASE = /[a-z]{2,} [a-z]{2,}/;

function shapesOf(entries) {
  const exact = new Map();
  const shapes = [];
  for (const [en, out] of entries) {
    if (!/\{\d\}/.test(en)) {
      exact.set(en, out);
      continue;
    }
    const order = [];
    const source = en.split(/(\{\d\})/).map((part) => {
      const hole = /^\{(\d)\}$/.exec(part);
      if (!hole) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      order.push(Number(hole[1]));
      return '(.*?)';
    }).join('');
    shapes.push({
      re: new RegExp(`^${source}$`, 's'),
      order,
      out,
      fixed: en.replace(/\{\d\}/g, '').length,
      open: /\{\d\}$/.test(en), // ends with a place, so cannot be a whole sentence
      dotted: en.includes(' · '), // made for a status line
    });
  }
  // The most particular first: "{0} of {1} files" before "{0} of {1}".
  shapes.sort((a, b) => b.fixed - a.fixed);
  return { exact, shapes };
}

/**
 * A function from English to the catalogue's language; a text it does not know comes back as
 * it is. `parts` are pieces the page puts together into a sentence ("2 photos", "{0} and
 * {1}"): they fill the places of an entry, and are never matched against a whole text.
 * A text that is not one entry is taken sentence by sentence, as the page often adds one
 * sentence to another.
 */
function translator(catalogue, place = (value) => value, parts = {}) {
  const whole = shapesOf(Object.entries(catalogue));
  const piece = shapesOf(Object.entries(parts));
  // Inside a place, the entries and the parts together, the most particular first, so that a
  // part made for what fills it comes before "{0}: {1}".
  const inner = [...whole.shapes, ...piece.shapes].sort((a, b) => b.fixed - a.fixed);

  // `dotted`: true for only the entries made for a status line, false for only the others.
  // An entry that leaves an English phrase in a place gives way to a less particular one that
  // leaves none: "{0}: {1}" takes "The other device: Choose what to do with incoming files"
  // whole, where "{0} files" would leave most of it. With none, the first stands, so a name or
  // a size in a place is kept as it is, or nothing does when it has to be `clean`.
  function match(text, depth, dotted, clean) {
    const known = whole.exact.get(text) ?? (depth ? piece.exact.get(text) : undefined);
    if (known !== undefined || depth > 4) return known;
    let first;
    for (const shape of depth ? inner : whole.shapes) {
      if (dotted !== undefined && shape.dotted !== dotted) continue;
      // An entry that ends with a place is a phrase ("{0} of {1}"), not a sentence; and a place
      // is filled by part of a sentence, never by a sentence and the next.
      if (shape.open && SENTENCE_END.test(text)) continue;
      const m = shape.re.exec(text);
      if (!m || m.some((value, i) => i > 0 && HAS_BREAK.test(value))) continue;
      const fill = [];
      shape.order.forEach((hole, i) => { fill[hole] = m[i + 1]; });
      let english = false;
      const out = shape.out.replace(/\{(\d)\}/g, (found, n, at, all) => {
        const value = fill[Number(n)] ?? '';
        const shown = core(value, depth + 1) ?? value;
        if (PHRASE.test(shown)) english = true;
        return place(shown, all.slice(at + found.length));
      });
      if (!english) return out;
      first ??= out;
    }
    return clean ? undefined : first;
  }

  // The sentences of a text, or the parts of a status line ("Receiving · 12% · test mode"),
  // each run of them that is an entry translated, and a sentence that is not taken part by part.
  function pieces(text, breaks, within) {
    const cut = [0];
    for (const m of text.matchAll(breaks)) cut.push(m.index + (m[1] || '').length, m.index + m[0].length);
    if (cut.length === 1) return within ? within(text) : undefined;
    cut.push(text.length);
    let out = '';
    let any = false;
    for (let i = 0; i < cut.length / 2;) {
      let j = cut.length / 2;
      let found;
      for (; j > i && found === undefined; j -= 1) found = fit(text.slice(cut[2 * i], cut[2 * j - 1]), 0);
      if (found === undefined) {
        const piece = text.slice(cut[2 * i], cut[2 * i + 1]);
        found = (within && within(piece)) ?? piece;
        j = i;
      }
      if (found !== text.slice(cut[2 * i], cut[2 * j + 1])) any = true;
      out += (i ? text.slice(cut[2 * i - 1], cut[2 * i]) : '') + found;
      i = j + 1;
    }
    return any ? out : undefined;
  }

  const byParts = (text) => pieces(text, PART_BREAK, null);

  // A status line that no entry made for one fits, but whose every part is an entry or has no
  // words to translate ("3 of 4 files · 22% · 52.1 MB"), is taken part by part. One that is not
  // stays whole, since a name can hold the same dot ("Linux PC · Chrome").
  function everyPart(text, depth) {
    if (!text.includes(' · ')) return undefined;
    const out = text.split(' · ').map((part) => {
      if (!/[A-Za-z]/.test(part)) return part;
      return match(part, depth) ?? (/[a-z]{2}/.test(part) ? undefined : part);
    });
    return out.includes(undefined) ? undefined : out.join(' · ');
  }

  // A device's name holds the dot of a status line too, so an entry that takes the whole text
  // comes before a line's entry that leaves English in a part.
  const fit = (text, depth) => match(text, depth, true, true) ?? everyPart(text, depth) ?? match(text, depth, false, true)
    ?? match(text, depth, true) ?? match(text, depth, false);

  function core(text, depth) {
    const [, lead, body, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
    if (!/[A-Za-z]/.test(body)) return undefined;
    const out = fit(body, depth) ?? (depth ? undefined : pieces(body, SENTENCE_BREAK, byParts));
    return out === undefined ? undefined : lead + out + trail;
  }

  return (text) => (typeof text === 'string' ? core(text, 0) ?? text : text);
}

let lang = 'en';
let current = null; // the translator for `lang`, or null for English
let asked = 0; // the latest call to setLanguage, which is the one that counts
const shown = new WeakMap(); // node -> { [slot]: { en, out } }, to give back the English

/** The text in the language of the page. */
function translate(text) {
  return current ? current(text) : text;
}

/** The English an element's text was given, whatever it shows. */
function englishText(el) {
  const node = el && el.firstChild;
  if (node && node.nodeType === 3 && !node.nextSibling) {
    const was = shown.get(node);
    if (was && was.text && was.text.out === node.nodeValue) return was.text.en;
  }
  return el ? el.textContent : '';
}

function untouchable(node) {
  const el = node.nodeType === 1 ? node : node.parentElement;
  if (!el || el.closest(SKIP)) return true;
  // What a text box holds is a person's own. Its hint and its name are the page's.
  if (node.nodeType === 3 && el.localName === 'textarea') return true;
  // The landing page is React's until it has taken over the HTML it came in.
  const landing = el.closest(`#${LANDING}`);
  return !!landing && !landing.hasAttribute('data-ready');
}

function remember(node, slot, en, out) {
  let slots = shown.get(node);
  if (!slots) shown.set(node, (slots = {}));
  slots[slot] = { en, out };
}

function doText(node) {
  const value = node.nodeValue;
  const was = shown.get(node);
  if ((was && was.text && was.text.out === value) || untouchable(node)) return;
  const out = current(value);
  if (out !== value) {
    remember(node, 'text', value, out);
    node.nodeValue = out;
  }
}

function doAttribute(el, name) {
  const value = el.getAttribute(name);
  if (value === null) return;
  const was = shown.get(el);
  if ((was && was[name] && was[name].out === value) || untouchable(el)) return;
  const out = current(value);
  if (out !== value) {
    remember(el, name, value, out);
    el.setAttribute(name, out);
  }
}

function doTree(root) {
  if (root.nodeType === 3) {
    doText(root);
    return;
  }
  if (root.nodeType !== 1 && root.nodeType !== 9) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.nodeType === 1 && node.matches(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let node = walker.currentNode; node; node = walker.nextNode()) {
    if (node.nodeType === 3) doText(node);
    else if (node.nodeType === 1) for (const name of ATTRIBUTES) if (node.hasAttribute(name)) doAttribute(node, name);
  }
}

// Back to the English the page was given, where nothing has replaced it since.
function undoTree(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node = walker.currentNode; node; node = walker.nextNode()) {
    const slots = shown.get(node);
    if (!slots) continue;
    for (const [slot, { en, out }] of Object.entries(slots)) {
      if (slot === 'text') {
        if (node.nodeValue === out) node.nodeValue = en;
      } else if (node.getAttribute(slot) === out) node.setAttribute(slot, en);
    }
    shown.delete(node);
  }
}

const observer = typeof MutationObserver === 'function' ? new MutationObserver((records) => {
  for (const record of records) {
    if (record.type === 'characterData') doText(record.target);
    else if (record.type === 'childList') record.addedNodes.forEach(doTree);
    else if (record.attributeName === 'data-ready') doTree(record.target);
    else doAttribute(record.target, record.attributeName);
  }
}) : null;

// A catalogue that is lost on the way (a phone that changes networks is enough) is asked for once
// more, and again whenever the language is chosen again. Each attempt has an address of its own:
// some browsers keep a script that could not be fetched as failed under the address it had.
let lost = 0;
async function fetchCatalogue(name) {
  for (let left = 2; left > 0; left -= 1) {
    try {
      return await CATALOGUES[name](lost ? `?attempt=${lost}` : '');
    } catch {
      lost += 1;
    }
  }
  return null;
}

/** Show the page in `next`, one of LANGUAGES, for as long as the page lasts. */
async function setLanguage(next) {
  const root = document.documentElement;
  const ticket = ++asked;
  if (Object.keys(LANGUAGES).includes(next) && next !== lang) {
    const catalogue = next === 'en' ? null : await fetchCatalogue(next);
    if (next !== 'en' && !catalogue) next = lang; // could not be fetched: stay as it was
    if (ticket !== asked) return;
    if (next !== lang) {
      observer.disconnect();
      if (current) undoTree(root);
      lang = next;
      current = catalogue ? translator(catalogue.default, catalogue.place, catalogue.parts) : null;
      root.lang = lang;
      if (current) {
        doTree(root);
        observer.observe(root, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: [...ATTRIBUTES, 'data-ready'],
        });
      }
      window.dispatchEvent(new CustomEvent('ephera:language', { detail: lang }));
    }
  }
  root.classList.remove('translating');
  if (root.lang !== lang) root.lang = lang;
}

// The page's own switch (#language-switch), where it has one, names the other language in
// itself. The choice lasts as long as the page, and everything else on it carries on as it was.
const other = () => (lang === 'hi' ? 'en' : 'hi');

function showSwitch() {
  const button = document.getElementById('language-switch');
  if (!button) return;
  button.lang = other();
  button.textContent = LANGUAGES[other()];
}

// Stage 44: a link to another of Ephera's pages (data-keep-language) takes the language along
// (?lang=, read by preloader-boot.js) when it is not the one that page would choose anyway.
const deviceLanguage = () => [...(navigator.languages || []), navigator.language]
  .map((tag) => String(tag || '').toLowerCase().split('-')[0])
  .find((code) => Object.keys(LANGUAGES).includes(code)) || 'en';

function keepLanguage(event) {
  const link = event.target instanceof Element ? event.target.closest('a[data-keep-language]') : null;
  if (!link) return;
  const url = new URL(link.href);
  if (lang === deviceLanguage()) url.searchParams.delete('lang');
  else url.searchParams.set('lang', lang);
  link.setAttribute('href', url.pathname + url.search + url.hash);
}

let ready = Promise.resolve();
if (typeof document !== 'undefined') {
  // The landing page, a separate bundle, asks with an event.
  window.addEventListener('ephera:set-language', (event) => { setLanguage(event.detail); });
  window.addEventListener('ephera:language', showSwitch);
  document.getElementById('language-switch')?.addEventListener('click', () => setLanguage(other()));
  // Followed, or opened in a new tab with the middle button.
  document.addEventListener('click', keepLanguage, true);
  document.addEventListener('auxclick', keepLanguage, true);
  showSwitch();
  ready = setLanguage(document.documentElement.lang);
}

const language = () => lang;

export { LANGUAGES, englishText, language, ready, setLanguage, translate, translator };
