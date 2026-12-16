// Hidden details in office documents, removed before they are sent.
//
// Word, Excel and PowerPoint files (.docx, .xlsx, .pptx and their kin) and OpenDocument files
// (.odt, .ods, .odp) are ZIP archives of XML parts. Besides what the document shows, they
// record who wrote and last edited it, their company and manager, when it was made, saved and
// printed, how long it was edited and how often, an id for each editing session, who wrote
// each comment and tracked change and when, the template's path, and the photos' own details.
// cleanOffice() rewrites only the parts that hold these, by careful edits of their text that
// keep each part valid, and copies every other part's compressed bytes as they are.
//
// A detail the document shows through a field (a title page with the author's name) is kept,
// as removing it would change what the reader sees. The older binary formats, password-
// protected and signed files cannot be cleaned this way: they are recognised and reported,
// and left as they are.

const MAX_SIZE = 512 * 1024 * 1024;
// The XML parts edited are small in real files; one declared larger is left unread.
const MAX_PART = 64 * 1024 * 1024;
const ORDER = ['location', 'device', 'people', 'time', 'history'];
const NEUTRAL_DATE = '1980-01-01T00:00:00';
// 1980-01-01 as a ZIP entry's DOS date; with a time of 0, midnight.
const DOS_1980 = (1 << 5) | 1;

const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const NS_W_STRICT = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
const NS_OFFICE = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0';
const NS_TEXT = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';
const NS_META = 'urn:oasis:names:tc:opendocument:xmlns:meta:1.0';
const NS_DC = 'http://purl.org/dc/elements/1.1/';
const ODF_MIME = 'application/vnd.oasis.opendocument';
const SIGNED = /^(?:_xmlsignatures\/sig\d*\.xml|META-INF\/[\w-]*signatures\.xml)$/i;

const latin1 = new TextDecoder('latin1');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

class Damaged extends Error {}

async function read(file, at, length) {
  if (!(at >= 0 && length >= 0 && at + length <= file.size)) throw new Damaged('outside the file');
  return new Uint8Array(await file.slice(at, at + length).arrayBuffer());
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Memory grows only with the data that arrives, never to the size the archive claims, and
// reading stops as soon as it passes that size.
async function inflate(blob, size) {
  const chunks = [];
  let length = 0;
  try {
    const reader = blob.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > size) {
        reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } catch {
    throw new Damaged('compressed data');
  }
  if (length !== size) throw new Damaged('size');
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/* ---------- ZIP ---------- */

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const names = new TextDecoder();

// The central directory. An archive whose entries are encrypted, patched, ZIP64 or of an
// unknown compression is marked unsafe: it is only read far enough to tell what it is.
async function readZip(file) {
  const tailLength = Math.min(file.size, 22 + 0xffff);
  const tailAt = file.size - tailLength;
  const tail = await read(file, tailAt, tailLength);
  const t = view(tail);
  let end = -1;
  for (let i = tail.length - 22; i >= 0 && end < 0; i -= 1) {
    if (t.getUint32(i, true) === END && i + 22 + t.getUint16(i + 20, true) === tail.length) end = i;
  }
  if (end < 0) throw new Damaged('no end record');
  const count = t.getUint16(end + 10, true);
  const size = t.getUint32(end + 12, true);
  const offset = t.getUint32(end + 16, true);
  // In a ZIP64 archive, one split over disks or one with data before it, the directory is
  // not right before the end record.
  if (t.getUint32(end + 4, true) !== 0 || t.getUint16(end + 8, true) !== count || offset + size !== tailAt + end) {
    throw new Damaged('directory');
  }
  const cd = await read(file, offset, size);
  const d = view(cd);
  const zip = { entries: [], directoryAt: offset, unsafe: false, extras: t.getUint16(end + 20, true) > 0 };
  const seen = new Set();
  let at = 0;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > cd.length || d.getUint32(at, true) !== CENTRAL) throw new Damaged('directory entry');
    const nameLength = d.getUint16(at + 28, true);
    const more = d.getUint16(at + 30, true) + d.getUint16(at + 32, true);
    if (at + 46 + nameLength + more > cd.length) throw new Damaged('directory entry');
    const raw = cd.slice(at + 46, at + 46 + nameLength);
    const u16 = (field) => d.getUint16(at + field, true);
    const u32 = (field) => d.getUint32(at + field, true);
    const e = {
      raw, name: names.decode(raw), made: u16(4), needs: u16(6), flags: u16(8), method: u16(10), time: u16(12), date: u16(14),
      crc: u32(16), csize: u32(20), usize: u32(24), internal: u16(36), external: u32(38), offset: u32(42),
    };
    if (e.flags & 0x2061 || (e.method !== 0 && e.method !== 8) || u16(34) !== 0 || seen.has(e.name)
      || [e.csize, e.usize, e.offset].includes(0xffffffff)) zip.unsafe = true;
    if (more) zip.extras = true;
    seen.add(e.name);
    zip.entries.push(e);
    at += 46 + nameLength + more;
  }
  if (at !== cd.length) throw new Damaged('directory size');
  return zip;
}

// Where an entry's data starts, from its local header, which must name the same entry.
async function locateEntry(file, zip, e) {
  const h = await read(file, e.offset, 30 + e.raw.length);
  const v = view(h);
  const sameName = v.getUint16(26, true) === e.raw.length && h.subarray(30).every((b, i) => b === e.raw[i]);
  if (v.getUint32(0, true) !== LOCAL || !sameName) throw new Damaged('local header');
  if (v.getUint16(28, true)) zip.extras = true;
  e.start = e.offset + 30 + e.raw.length + v.getUint16(28, true);
}

async function locate(file, zip) {
  for (const e of zip.entries) await locateEntry(file, zip, e);
  const byOffset = [...zip.entries].sort((a, b) => a.offset - b.offset);
  byOffset.forEach((e, i) => {
    const limit = i + 1 < byOffset.length ? byOffset[i + 1].offset : zip.directoryAt;
    if (e.start + e.csize > limit) throw new Damaged('entries overlap');
  });
}

// An entry's uncompressed bytes, checked against its checksum.
async function contents(file, e, limit = MAX_SIZE) {
  if (e.usize > limit) throw new Damaged('too large to read');
  const raw = file.slice(e.start, e.start + e.csize);
  const bytes = e.method === 8 ? await inflate(raw, e.usize) : new Uint8Array(await raw.arrayBuffer());
  if (bytes.length !== e.usize || crc32(bytes) !== e.crc) throw new Damaged('checksum');
  return bytes;
}

// New contents for an entry, compressed as it was.
async function replace(e, bytes) {
  e.data = e.method === 8 ? await deflate(bytes) : bytes;
  e.crc = crc32(bytes);
  e.usize = bytes.length;
  e.csize = e.data.length;
}

// The archive again: each local header made from its directory entry, with no extra fields,
// comments or data descriptors, and unchanged entries' data copied as it was.
function writeZip(file, entries, keepTimes) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const e of entries) {
    const local = new Uint8Array(30 + e.raw.length);
    const central = new Uint8Array(46 + e.raw.length);
    const l = view(local);
    const c = view(central);
    l.setUint32(0, LOCAL, true);
    c.setUint32(0, CENTRAL, true);
    // The two headers share these fields, two bytes further on in the central one.
    for (const [v, at] of [[l, 4], [c, 6]]) {
      v.setUint16(at, e.needs, true);
      v.setUint16(at + 2, e.flags & 0x0800, true);
      v.setUint16(at + 4, e.method, true);
      v.setUint16(at + 6, keepTimes ? e.time : 0, true);
      v.setUint16(at + 8, keepTimes ? e.date : DOS_1980, true);
      v.setUint32(at + 10, e.crc, true);
      v.setUint32(at + 14, e.csize, true);
      v.setUint32(at + 18, e.usize, true);
      v.setUint16(at + 22, e.raw.length, true);
    }
    c.setUint16(4, e.made, true);
    c.setUint16(36, e.internal, true);
    c.setUint32(38, e.external, true);
    c.setUint32(42, offset, true);
    local.set(e.raw, 30);
    central.set(e.raw, 46);
    parts.push(local, e.data || file.slice(e.start, e.start + e.csize));
    directory.push(central);
    offset += local.length + e.csize;
  }
  const end = new Uint8Array(22);
  const v = view(end);
  v.setUint32(0, END, true);
  v.setUint16(8, entries.length, true);
  v.setUint16(10, entries.length, true);
  v.setUint32(12, directory.reduce((n, b) => n + b.length, 0), true);
  v.setUint32(16, offset, true);
  return [...parts, ...directory, end];
}

/* ---------- XML text ---------- */

const ATTRS = `(?:\\s+[^\\s=/>]+\\s*=\\s*(?:"[^"]*"|'[^']*'))*`;
// A start tag; comments, CDATA and processing instructions are matched only to be passed over.
const TAG = new RegExp(`<!--[\\s\\S]*?-->|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|<\\?[\\s\\S]*?\\?>`
  + `|<([A-Za-z_][\\w.:-]*)(${ATTRS})(\\s*/?>)`, 'g');
const ATTR = /(\s+)([^\s=]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)')/g;
const CHILD = new RegExp(`<([A-Za-z_][\\w.:-]*)(${ATTRS})\\s*(?:/>|>([\\s\\S]*?)</\\1\\s*>)`, 'g');
const NAME_ATTR = /(?:^|\s)(?:[\w.-]+:)?name\s*=\s*"([^"]*)"/;

const esc = (name) => name.replace(/\./g, '\\.');
const localName = (name) => name.slice(name.indexOf(':') + 1);

// The prefix a namespace is bound to in the part, or '' when it is not bound to one.
function prefixOf(text, ...uris) {
  for (const uri of uris) {
    const m = new RegExp(`\\sxmlns:([\\w.-]+)\\s*=\\s*["']${esc(uri)}["']`).exec(text);
    if (m) return m[1];
  }
  return '';
}

function change(ctx, category, value, to) {
  if (value === to || !value.trim()) return undefined;
  ctx.found.add(category);
  return to;
}

function drop(ctx, category, value) {
  if (value.trim()) ctx.found.add(category);
  return null;
}

// Each start tag's attributes through `edit(element, name, value, attrs)`, which returns
// undefined to keep one, null to drop it, or its new value.
function editAttributes(text, edit) {
  return text.replace(TAG, (tag, element, attrs, end) => {
    if (!element) return tag;
    const out = attrs.replace(ATTR, (a, space, name, eq, dq, sq) => {
      const value = edit(element, name, dq ?? sq, attrs);
      if (value === undefined) return a;
      return value === null ? '' : `${space}${name}${eq}"${value}"`;
    });
    return `<${element}${out}${end}`;
  });
}

// The text of each element matching `pattern` that holds text only, through `edit`, which
// returns undefined to keep it, null to drop the element, or its new text.
function editTexts(text, pattern, edit) {
  const element = new RegExp(`<(${pattern})(${ATTRS})\\s*>([^<]*)</\\1\\s*>`, 'g');
  return text.replace(element, (m, name, attrs, value) => {
    const out = edit(value);
    if (out === undefined) return m;
    return out === null ? '' : `<${name}${attrs}>${out}</${name}>`;
  });
}

function removeElements(text, pattern, test = () => true) {
  const element = new RegExp(`<(${pattern})(${ATTRS})\\s*(?:/>|>[\\s\\S]*?</\\1\\s*>)`, 'g');
  return text.replace(element, (m, name, attrs) => (test(attrs) ? '' : m));
}

/* ---------- Document properties ---------- */

const CATEGORY = new Map(Object.entries({
  people: ['creator', 'lastmodifiedby', 'initial-creator', 'printed-by', 'company', 'manager'],
  time: ['created', 'modified', 'lastprinted', 'creation-date', 'date', 'print-date'],
  history: ['revision', 'totaltime', 'template', 'editing-cycles', 'editing-duration'],
  device: ['application', 'appversion', 'generator'],
}).flatMap(([category, list]) => list.map((name) => [name, category])));

// A property someone added, by what its name and value suggest.
function customCategory(label) {
  if (/@|author|creator|editor|owner|manager|user/i.test(label)) return 'people';
  return /date|time/i.test(label) ? 'time' : 'history';
}

// The element `name` emptied of its children, except those the document shows through a
// field. What the removed ones held is noted by category.
function emptyElement(text, name, ctx) {
  const open = name && new RegExp(`<${esc(name)}${ATTRS}\\s*>`).exec(text);
  const close = text.lastIndexOf(`</${name}`);
  if (!open || close < open.index) return text;
  const from = open.index + open[0].length;
  const found = new Set();
  let kept = '';
  const rest = text.slice(from, close).replace(CHILD, (child, qname, attrs, body) => {
    const local = localName(qname).toLowerCase();
    const label = (NAME_ATTR.exec(attrs) || [])[1] || '';
    const value = body === undefined ? attrs : body.replace(/<[^>]*>/g, '');
    if (ctx.keep.has(local) || ctx.keep.has(label.toLowerCase())) {
      kept += child;
    } else if (/\S/.test(value)) {
      const custom = local === 'property' || local === 'user-defined';
      const category = custom ? customCategory(`${label} ${value}`) : CATEGORY.get(local);
      if (category) found.add(category);
    }
    return '';
  });
  // Anything there but elements, and the part is left as it is.
  if (/\S/.test(rest)) return text;
  for (const category of found) ctx.found.add(category);
  return text.slice(0, from) + kept + text.slice(close);
}

function rootName(text) {
  for (const m of text.matchAll(TAG)) if (m[1]) return m[1];
  return '';
}

// Properties a Word document shows: its field codes, and its content controls bound to the
// core or extended properties. Kept by the property's lower-case name.
const WORD_FIELDS = 'AUTHOR|LASTSAVEDBY|TITLE|SUBJECT|KEYWORDS|COMMENTS|CREATEDATE|SAVEDATE|PRINTDATE|REVNUM|EDITTIME|TEMPLATE';
const WORD_FIELD = new RegExp(`\\b(${WORD_FIELDS})\\b|\\b(?:DOCPROPERTY|INFO)\\s+(?:"([^"]+)"|([^\\s"\\\\]+))`, 'gi');
const FIELD_PROPERTY = new Map([
  ['author', 'creator'], ['lastsavedby', 'lastmodifiedby'], ['comments', 'description'],
  ['createdate', 'created'], ['createtime', 'created'], ['savedate', 'modified'], ['lastsavedtime', 'modified'],
  ['printdate', 'lastprinted'], ['revnum', 'revision'], ['revisionnumber', 'revision'],
  ['edittime', 'totaltime'], ['totaleditingtime', 'totaltime'],
]);
const INSTR_TEXT = new RegExp(`<[\\w.-]+:instrText${ATTRS}\\s*>([^<]*)<`, 'g');
const FLD_SIMPLE = /\s[\w.-]+:instr\s*=\s*"([^"]*)"/g;
const DATA_BINDING = new RegExp(`<[\\w.-]+:dataBinding${ATTRS}`, 'g');
const PROPERTY_STORES = /\{(?:6C3C8BC8-F283-45AE-878A-BAB7291924A1|6668398D-A668-4E3E-A5EB-62B293D839F1)\}/i;

function noteWordFields(text, ctx) {
  let codes = '';
  for (const m of text.matchAll(INSTR_TEXT)) codes += m[1];
  for (const m of text.matchAll(FLD_SIMPLE)) codes += ` ${m[1]} `;
  for (const m of codes.replace(/&quot;/g, '"').matchAll(WORD_FIELD)) {
    const name = (m[1] || m[2] || m[3]).toLowerCase();
    ctx.keep.add(FIELD_PROPERTY.get(name) || name);
  }
  for (const [binding] of text.matchAll(DATA_BINDING)) {
    const step = /xpath\s*=\s*"[^"]*?([\w.-]+)(?:\[\d+\])?"/i.exec(binding);
    if (step && PROPERTY_STORES.test(binding)) ctx.keep.add(step[1].toLowerCase());
  }
}

// The same for OpenDocument: its fields by element, and the metadata each shows.
const ODF_FIELDS = new Map([
  ['title', 'title'], ['subject', 'subject'], ['description', 'description'], ['keywords', 'keyword'],
  ['initial-creator', 'initial-creator'], ['creation-date', 'creation-date'], ['creation-time', 'creation-date'],
  ['creator', 'creator'], ['modification-date', 'date'], ['modification-time', 'date'],
  ['printed-by', 'printed-by'], ['print-date', 'print-date'], ['print-time', 'print-date'],
  ['editing-cycles', 'editing-cycles'], ['editing-duration', 'editing-duration'], ['template-name', 'template'],
  ['user-defined', ''],
]);

function noteOdfFields(text, ctx) {
  const t = prefixOf(text, NS_TEXT);
  if (!t) return;
  const field = new RegExp(`<${esc(t)}:(${[...ODF_FIELDS.keys()].join('|')})(${ATTRS})\\s*/?>`, 'g');
  for (const [, name, attrs] of text.matchAll(field)) {
    ctx.keep.add(ODF_FIELDS.get(name) || ((NAME_ATTR.exec(attrs) || [])[1] || '').toLowerCase());
  }
}

/* ---------- The parts cleaned ---------- */

// People and dates kept in attributes: Word's session ids, comments and tracked changes, the
// people lists of Word, Excel and PowerPoint, and when their comments were written.
function cleanAttributes(text, ctx) {
  const w = prefixOf(text, NS_W, NS_W_STRICT);
  const ofWord = (name, local) => !!w && name === `${w}:${local}`;
  return editAttributes(text, (element, name, value) => {
    const e = localName(element);
    const a = localName(name);
    const author = e === 'cmAuthor' || e === 'author';
    if (w && name.startsWith(`${w}:rsid`)) return drop(ctx, 'history', value);
    if (ofWord(name, 'date') || a === 'dateUtc' || (e === 'cm' && a === 'dt')) return drop(ctx, 'time', value);
    if ((e === 'threadedComment' && a === 'dT') || ((e === 'cm' || e === 'reply') && a === 'created')) {
      return change(ctx, 'time', value, NEUTRAL_DATE);
    }
    if (ofWord(name, 'author') || a === 'userId' || (e === 'person' && (a === 'author' || a === 'displayName'))
      || (author && a === 'name')) return change(ctx, 'people', value, 'Author');
    if (ofWord(name, 'initials') || (author && a === 'initials')) return change(ctx, 'people', value, 'A');
    if (a === 'providerId') return change(ctx, 'people', value, 'None');
    if (e === 'fileSharing' && a === 'userName') return drop(ctx, 'people', value);
    return undefined;
  });
}

const ABS_PATH = '[\\w.-]+:absPath';
// Excel keeps the folder a workbook was saved in, wrapped for older versions to pass over.
const ABS_PATH_BLOCK = new RegExp(`<([\\w.-]+:)?AlternateContent${ATTRS}\\s*>\\s*<\\1Choice${ATTRS}\\s*>`
  + `\\s*<${ABS_PATH}${ATTRS}\\s*/>\\s*</\\1Choice\\s*>\\s*</\\1AlternateContent\\s*>`, 'g');

function cleanOoxmlPart(text, ctx, name) {
  noteWordFields(text, ctx);
  let out = cleanAttributes(text, ctx);
  const before = out;
  const w = prefixOf(text, NS_W, NS_W_STRICT);
  if (w) out = removeElements(removeElements(out, esc(`${w}:rsids`)), esc(`${w}:rsid`));
  out = removeElements(out.replace(ABS_PATH_BLOCK, ''), ABS_PATH);
  if (out !== before) ctx.found.add('history');
  // An author 'tc={id}' is no one: it ties a note to its threaded comment.
  if (/^xl\/comments[^/]*\.xml$/.test(name)) {
    out = editTexts(out, '(?:[\\w.-]+:)?author', (value) => (
      value.startsWith('tc=') ? undefined : change(ctx, 'people', value, 'Author')));
  }
  return out;
}

// The attached template's full path, which holds the user's folders, cut to its file name.
function cleanTemplatePath(text, ctx) {
  return editAttributes(text, (element, name, value, attrs) => {
    if (name !== 'Target' || !/attachedTemplate["']/.test(attrs)) return undefined;
    return change(ctx, 'history', value, value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1));
  });
}

// A shared workbook's change history: unlinked here, its parts and their types then removed.
function unlinkRevisions(text, ctx) {
  const out = removeElements(text, '(?:[\\w.-]+:)?Relationship', (attrs) => /\sTarget\s*=\s*"(?:\/xl\/)?revisions\//.test(attrs));
  if (out !== text) ctx.revisionsUnlinked = true;
  return out;
}

function removeRevisionTypes(text, ctx) {
  if (!ctx.revisionsUnlinked) return text;
  return removeElements(text, '(?:[\\w.-]+:)?Override', (attrs) => /\sPartName\s*=\s*"\/xl\/revisions\//i.test(attrs));
}

function cleanProperties(text, ctx) {
  return emptyElement(text, rootName(text), ctx);
}

function cleanOdfMeta(text, ctx) {
  const office = prefixOf(text, NS_OFFICE);
  return office ? emptyElement(text, `${office}:meta`, ctx) : text;
}

// Comments and tracked changes in OpenDocument: their authors become 'Author' and 'A'. A
// tracked change must keep a date, so its date becomes a fixed one; a comment's is removed.
function cleanOdfPart(text, ctx) {
  noteOdfFields(text, ctx);
  const office = prefixOf(text, NS_OFFICE);
  const dc = prefixOf(text, NS_DC);
  if (!office || !dc) return text;
  let out = editTexts(text, esc(`${dc}:creator`), (value) => change(ctx, 'people', value, 'Author'));
  const meta = prefixOf(text, NS_META);
  if (meta) out = editTexts(out, esc(`${meta}:creator-initials`), (value) => change(ctx, 'people', value, 'A'));
  const date = esc(`${dc}:date`);
  const info = esc(`${office}:change-info`);
  out = out.replace(new RegExp(`<${info}${ATTRS}\\s*>[\\s\\S]*?</${info}\\s*>`, 'g'), (block) => (
    editTexts(block, date, (value) => change(ctx, 'time', value, NEUTRAL_DATE))));
  return editTexts(out, date, (value) => (value === NEUTRAL_DATE ? undefined : drop(ctx, 'time', value)));
}

// The parts of Word, Excel and PowerPoint that name people or keep dates, ids and paths.
const OOXML_PARTS = [
  /^word\/.+\.xml$/,
  /^xl\/(?:comments[^/]*|persons\/[^/]+|threadedComments\/[^/]+|workbook)\.xml$/,
  /^ppt\/(?:commentAuthors|authors|comments\/[^/]+)\.xml$/,
];

function transformOf(name, kind) {
  if (kind === 'odf') {
    if (name === 'meta.xml') return cleanOdfMeta;
    return name === 'content.xml' || name === 'styles.xml' ? cleanOdfPart : null;
  }
  if (/^docProps\/(?:core|app|custom)\.xml$/.test(name)) return cleanProperties;
  if (OOXML_PARTS.some((part) => part.test(name))) return cleanOoxmlPart;
  if (name === 'word/_rels/settings.xml.rels') return cleanTemplatePath;
  if (name === 'xl/_rels/workbook.xml.rels') return unlinkRevisions;
  return name === '[Content_Types].xml' ? removeRevisionTypes : null;
}

// Parts done last: what the others show decides what of the properties stays, and the
// change history's types go only once it is unlinked.
const LATE = /^(?:docProps\/|meta\.xml$|\[Content_Types\]\.xml$)/;

/* ---------- One document ---------- */

async function cleanMediaEntry(file, e, want, cleanEmbedded, ctx) {
  try {
    const raw = file.slice(e.start, e.start + e.csize);
    const media = new File([e.method === 0 ? raw : await contents(file, e)], e.name.slice(e.name.lastIndexOf('/') + 1));
    const result = await cleanEmbedded(media, want);
    for (const category of result.removed || []) ctx.found.add(category);
    if (result.failed) ctx.failed = true;
    if (result.file !== media) await replace(e, new Uint8Array(await result.file.arrayBuffer()));
  } catch {
    ctx.failed = true;
  }
}

// The cleaned document, or the note saying why it cannot be.
async function clean(file, zip, kind, want, cleanEmbedded) {
  await locate(file, zip);
  const { entries } = zip;
  if (kind === 'odf') {
    const manifest = entries.find((e) => e.name === 'META-INF/manifest.xml');
    if (/encryption-data/.test(latin1.decode(await contents(file, manifest, MAX_PART)))) return 'encrypted';
  }
  const ctx = { found: new Set(), keep: new Set(), failed: false, revisionsUnlinked: false };
  const media = kind === 'odf' ? /^Pictures\/[^/]+$/ : /^(?:word|xl|ppt)\/media\/[^/]+$/;
  for (const e of [...entries.filter((x) => !LATE.test(x.name)), ...entries.filter((x) => LATE.test(x.name))]) {
    if (media.test(e.name)) {
      if (cleanEmbedded && (want.location || want.details)) await cleanMediaEntry(file, e, want, cleanEmbedded, ctx);
      continue;
    }
    const transform = want.details && transformOf(e.name, kind);
    if (!transform) continue;
    const bytes = e.usize <= MAX_PART ? await contents(file, e, MAX_PART) : null;
    let text = null;
    try {
      text = bytes && utf8.decode(bytes);
    } catch {
      text = null;
    }
    if (text === null) {
      ctx.failed = true;
      continue;
    }
    const out = transform(text, ctx, e.name);
    if (out !== text) await replace(e, encoder.encode(out));
  }
  if (ctx.revisionsUnlinked) ctx.found.add('history');
  const kept = entries.filter((e) => !(ctx.revisionsUnlinked && e.name.startsWith('xl/revisions/')));
  // An OpenDocument file is told by its first entry, the type stored as it is.
  if (kind === 'odf') kept.sort((a, b) => (b.name === 'mimetype') - (a.name === 'mimetype'));
  const dated = entries.some((e) => e.time !== 0 || e.date !== DOS_1980);
  const changed = kept.length < entries.length || entries.some((e) => e.data);
  const result = { file, kind: 'document', removed: [], failed: ctx.failed, note: '' };
  if (!changed && !(want.details && (dated || zip.extras))) {
    result.removed = ORDER.filter((c) => ctx.found.has(c));
    return result;
  }
  if (want.details && dated) ctx.found.add('time');
  const parts = writeZip(file, kept, !want.details);
  result.file = typeof file.name === 'string'
    ? new File(parts, file.name, { type: file.type, lastModified: file.lastModified })
    : new Blob(parts, { type: file.type });
  result.removed = ORDER.filter((c) => ctx.found.has(c));
  return result;
}

async function documentKind(file, zip) {
  const list = zip.entries.map((e) => e.name);
  if (list.includes('[Content_Types].xml') && list.some((n) => /^(?:word|xl|ppt|docProps)\//.test(n))) return 'ooxml';
  const mimetype = zip.entries.find((e) => e.name === 'mimetype');
  if (!mimetype || !list.includes('META-INF/manifest.xml') || mimetype.usize > 256) return '';
  if (zip.unsafe) return 'odf';
  try {
    await locateEntry(file, zip, mimetype);
    return latin1.decode(await contents(file, mimetype)).startsWith(ODF_MIME) ? 'odf' : '';
  } catch (err) {
    if (!(err instanceof Damaged)) throw err;
    return 'odf';
  }
}

// A ZIP too damaged to read through its directory is still known by its first entry.
async function looksLikeDocument(file) {
  try {
    const h = await read(file, 0, Math.min(file.size, 256));
    const nameEnd = 30 + view(h).getUint16(26, true);
    const name = latin1.decode(h.subarray(30, nameEnd));
    if (name !== 'mimetype') return /^(?:\[Content_Types\]\.xml$|_rels\/|docProps\/|word\/|xl\/|ppt\/)/.test(name);
    const data = nameEnd + view(h).getUint16(28, true);
    return latin1.decode(h.subarray(data, data + ODF_MIME.length)) === ODF_MIME;
  } catch {
    return false;
  }
}

/* ---------- Compound files: the older formats, and password-protected documents ---------- */

const CFB = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const OLD_FORMATS = new Set(['WordDocument', 'Workbook', 'Book', 'PowerPoint Document']);
// Sector numbers from here up mark free sectors and the ends of chains.
const NO_SECTOR = 0xfffffffa;
const utf16 = new TextDecoder('utf-16le');

// The names of the streams at the top of a compound file, through its sector table and its
// directory, a chain of sectors of 128-byte entries.
async function compoundStreams(file) {
  const h = view(await read(file, 0, 512));
  const shift = h.getUint16(30, true);
  if (h.getUint16(28, true) !== 0xfffe || (shift !== 9 && shift !== 12)) throw new Damaged('header');
  const size = 2 ** shift;
  const perSector = size / 4;
  const sector = (n) => read(file, (n + 1) * size, size);
  // The sector table's own sectors: 109 listed in the header, any more in a chain.
  const table = [];
  for (let i = 0; i < 109; i += 1) table.push(h.getUint32(76 + i * 4, true));
  for (let n = h.getUint32(68, true), i = 0; n < NO_SECTOR; i += 1) {
    if (i >= h.getUint32(72, true)) throw new Damaged('sector table');
    const s = view(await sector(n));
    for (let j = 0; j < perSector - 1; j += 1) table.push(s.getUint32(j * 4, true));
    n = s.getUint32(size - 4, true);
  }
  const next = async (n) => {
    const at = table[Math.floor(n / perSector)];
    if (at === undefined || at >= NO_SECTOR) throw new Damaged('sector table');
    return view(await read(file, (at + 1) * size + (n % perSector) * 4, 4)).getUint32(0, true);
  };
  const entries = [];
  const seen = new Set();
  for (let n = h.getUint32(48, true); n < NO_SECTOR; n = await next(n)) {
    if (seen.has(n) || seen.size >= 4096) throw new Damaged('directory');
    seen.add(n);
    const s = await sector(n);
    for (let at = 0; at < size; at += 128) entries.push(s.subarray(at, at + 128));
  }
  if (!entries.length || entries[0][66] !== 5) throw new Damaged('no root');
  // The root's children form a tree through each entry's left and right siblings.
  const streams = [];
  const visited = new Set();
  const stack = [view(entries[0]).getUint32(76, true)];
  while (stack.length) {
    const id = stack.pop();
    if (id >= NO_SECTOR) continue;
    if (id >= entries.length || visited.has(id)) throw new Damaged('directory');
    visited.add(id);
    const e = view(entries[id]);
    const length = e.getUint16(64, true);
    if (entries[id][66] === 2 && length >= 2 && length <= 64) {
      streams.push(utf16.decode(entries[id].subarray(0, length - 2)));
    }
    stack.push(e.getUint32(68, true), e.getUint32(72, true));
  }
  return streams;
}

/**
 * The document without its hidden details.
 *
 * @param {Blob} file
 * @param {{ location: boolean, details: boolean }} want
 * @param {{ cleanEmbedded?: (media: Blob, want: object) => Promise<{ file: Blob, removed: string[] }> }} options
 *   `cleanEmbedded` cleans each photo and video inside the document.
 * @returns {Promise<{ file: Blob, kind: string, removed: string[], failed: boolean, note: string }>}
 *   `kind` is 'document' for an office document and '' for anything else, left as it is.
 *   `file` is the same object when nothing was removed. `removed` lists what was, from
 *   'location', 'device', 'people', 'time' and 'history'. `failed`: details may be left in
 *   it; `note` says why when it could not be cleaned at all: 'encrypted', 'old-format',
 *   'signed', 'damaged' or 'too-big'.
 */
export async function cleanOffice(file, want, { cleanEmbedded } = {}) {
  const none = { file, kind: '', removed: [], failed: false, note: '' };
  const refuse = (note) => ({ file, kind: 'document', removed: [], failed: true, note });
  if (file.size < 30) return none;
  const head = await read(file, 0, 8);
  if (CFB.every((b, i) => head[i] === b)) {
    let streams = [];
    try {
      streams = await compoundStreams(file);
    } catch (err) {
      if (!(err instanceof Damaged)) throw err;
    }
    if (streams.includes('EncryptedPackage')) return refuse('encrypted');
    return streams.some((s) => OLD_FORMATS.has(s)) ? refuse('old-format') : none;
  }
  if (view(head).getUint32(0, true) !== LOCAL) return none;
  let kind = '';
  try {
    const zip = await readZip(file);
    kind = await documentKind(file, zip);
    if (!kind) return none;
    if (zip.unsafe) return refuse('damaged');
    if (file.size > MAX_SIZE) return refuse('too-big');
    if (zip.entries.some((e) => SIGNED.test(e.name))) return refuse('signed');
    const result = await clean(file, zip, kind, want, cleanEmbedded);
    return typeof result === 'string' ? refuse(result) : result;
  } catch (err) {
    if (!(err instanceof Damaged)) throw err;
    if (!kind && !(await looksLikeDocument(file))) return none;
    return refuse(file.size > MAX_SIZE ? 'too-big' : 'damaged');
  }
}
