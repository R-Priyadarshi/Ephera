// A PDF's hidden details, removed before it is sent.
//
// A PDF records who made it, with what and when: its document properties, XMP metadata, the
// names and times on comments, and data an editor keeps for itself. Saving changes usually
// appends them to the file instead of writing it afresh, so earlier versions, with text since
// deleted, stay inside.
//
// cleanPdf() reads the file's own structure and writes it again holding only what the current
// document uses: the objects reachable from its catalog, under their own numbers, with those
// details taken out. Page content, fonts and images are copied byte for byte, except photos
// (JPEGs) given to the photo cleaner, which keeps their size. A file it cannot read with
// certainty is left as it is and said to be: encrypted, signed (any change would break the
// signature) or damaged. Nothing is guessed or repaired.

const MAX_SIZE = 256 * 1024 * 1024;
const MAX_DEPTH = 100;
// The most objects a PDF may number, by the format's own limits.
const MAX_OBJECTS = 8388607;
const CATEGORIES = ['location', 'device', 'people', 'time', 'history'];
const INFO_KEYS = new Map([['Author', 'people'], ['Creator', 'device'], ['Producer', 'device'], ['CreationDate', 'time'], ['ModDate', 'time']]);

const latin1 = new TextDecoder('latin1');

class Refused extends Error {}
const damaged = () => new Refused('damaged');

class Ref {
  constructor(num, gen) {
    this.num = num;
    this.gen = gen;
  }
}

class Str {
  constructor(bytes) {
    this.bytes = bytes;
  }
}

// A number with a fraction, kept as written so it is copied exactly.
class Real {
  constructor(text) {
    this.text = text;
  }
}

class Stream {
  constructor(dict, bytes) {
    this.dict = dict;
    this.bytes = bytes;
  }
}

const EMPTY = new Str(new Uint8Array(0));

/* ---------- Bytes ---------- */

// 1 for white space, 2 for delimiters, 0 for every other character.
const CHAR = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) CHAR[c] = 1;
for (const c of '()<>[]{}/%') CHAR[c.charCodeAt(0)] = 2;

const ESCAPES = new Map([['n', 10], ['r', 13], ['t', 9], ['b', 8], ['f', 12], ['(', 40], [')', 41], ['\\', 92]]
  .map(([c, byte]) => [c.charCodeAt(0), byte]));
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const DIGITS = /^\d{1,15}$/;

function hexValue(c) {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  const lower = c | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
}

function indexOf(bytes, text, from = 0) {
  const first = text.charCodeAt(0);
  for (let at = bytes.indexOf(first, from); at >= 0 && at + text.length <= bytes.length; at = bytes.indexOf(first, at + 1)) {
    let i = 1;
    while (i < text.length && bytes[at + i] === text.charCodeAt(i)) i += 1;
    if (i === text.length) return at;
  }
  return -1;
}

// Where `word` ends if it comes next after white space, as a whole word; otherwise -1.
function keywordAt(bytes, at, word) {
  while (CHAR[bytes[at]] === 1) at += 1;
  for (let i = 0; i < word.length; i += 1) if (bytes[at + i] !== word.charCodeAt(i)) return -1;
  const end = at + word.length;
  return end >= bytes.length || CHAR[bytes[end]] !== 0 ? end : -1;
}

/* ---------- Reading objects ---------- */

class Lexer {
  constructor(bytes, pos = 0) {
    this.bytes = bytes;
    this.pos = pos;
  }

  // Past white space and comments.
  skip() {
    const b = this.bytes;
    while (this.pos < b.length) {
      if (CHAR[b[this.pos]] === 1) {
        this.pos += 1;
      } else if (b[this.pos] === 0x25) {
        while (this.pos < b.length && b[this.pos] !== 10 && b[this.pos] !== 13) this.pos += 1;
      } else {
        break;
      }
    }
  }

  // The next run of ordinary characters: a number or a keyword; '' at a delimiter.
  word() {
    this.skip();
    const start = this.pos;
    while (this.pos < this.bytes.length && CHAR[this.bytes[this.pos]] === 0) this.pos += 1;
    if (this.pos - start > 255) throw damaged();
    return String.fromCharCode(...this.bytes.subarray(start, this.pos));
  }

  int() {
    const word = this.word();
    if (!DIGITS.test(word)) throw damaged();
    return Number(word);
  }

  expect(keyword) {
    if (this.word() !== keyword) throw damaged();
  }

  value(depth = 0) {
    if (depth > MAX_DEPTH) throw damaged();
    this.skip();
    const b = this.bytes;
    const c = b[this.pos];
    if (c === 0x2f) return this.name();
    if (c === 0x28) return this.literal();
    if (c === 0x3c) return b[this.pos + 1] === 0x3c ? this.dict(depth) : this.hex();
    if (c === 0x5b) {
      this.pos += 1;
      const list = [];
      for (;;) {
        this.skip();
        if (b[this.pos] === 0x5d) {
          this.pos += 1;
          return list;
        }
        list.push(this.value(depth + 1));
      }
    }
    const word = this.word();
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    if (!NUMBER.test(word)) throw damaged();
    if (DIGITS.test(word)) {
      // Two whole numbers and R make a reference to an object.
      const at = this.pos;
      const gen = this.word();
      if (DIGITS.test(gen) && this.word() === 'R') return new Ref(Number(word), Number(gen));
      this.pos = at;
    }
    const n = Number(word);
    return word.includes('.') || !Number.isSafeInteger(n) ? new Real(word) : n;
  }

  name() {
    const b = this.bytes;
    let name = '';
    this.pos += 1;
    while (this.pos < b.length && CHAR[b[this.pos]] === 0) {
      const high = b[this.pos] === 0x23 ? hexValue(b[this.pos + 1]) : -1;
      const low = high >= 0 ? hexValue(b[this.pos + 2]) : -1;
      if (low >= 0) {
        name += String.fromCharCode(high * 16 + low);
        this.pos += 3;
      } else {
        name += String.fromCharCode(b[this.pos]);
        this.pos += 1;
      }
    }
    return name;
  }

  literal() {
    const b = this.bytes;
    const out = [];
    let depth = 1;
    this.pos += 1;
    while (this.pos < b.length) {
      let c = b[this.pos++];
      if (c === 0x5c) {
        c = b[this.pos++];
        if (ESCAPES.has(c)) {
          out.push(ESCAPES.get(c));
        } else if (c >= 0x30 && c <= 0x37) {
          let v = c - 0x30;
          for (let i = 0; i < 2 && b[this.pos] >= 0x30 && b[this.pos] <= 0x37; i += 1) v = v * 8 + b[this.pos++] - 0x30;
          out.push(v & 0xff);
        } else if (c === 13) {
          // A backslash at the end of a line joins it to the next.
          if (b[this.pos] === 10) this.pos += 1;
        } else if (c !== 10 && c !== undefined) {
          out.push(c);
        }
        continue;
      }
      if (c === 0x28) {
        depth += 1;
      } else if (c === 0x29) {
        depth -= 1;
        if (depth === 0) return new Str(Uint8Array.from(out));
      } else if (c === 13) {
        // Any end of line inside a string reads as a single line feed.
        c = 10;
        if (b[this.pos] === 10) this.pos += 1;
      }
      out.push(c);
    }
    throw damaged();
  }

  hex() {
    const b = this.bytes;
    const out = [];
    let high = -1;
    this.pos += 1;
    for (;;) {
      if (this.pos >= b.length) throw damaged();
      const c = b[this.pos++];
      if (c === 0x3e) break;
      if (CHAR[c] === 1) continue;
      const v = hexValue(c);
      if (v < 0) throw damaged();
      if (high < 0) {
        high = v;
      } else {
        out.push(high * 16 + v);
        high = -1;
      }
    }
    if (high >= 0) out.push(high * 16);
    return new Str(Uint8Array.from(out));
  }

  dict(depth) {
    const map = new Map();
    this.pos += 2;
    for (;;) {
      this.skip();
      const c = this.bytes[this.pos];
      if (c === 0x3e && this.bytes[this.pos + 1] === 0x3e) {
        this.pos += 2;
        return map;
      }
      if (c !== 0x2f) throw damaged();
      const key = this.name();
      // Readers differ on which of two entries counts, so neither can be chosen safely.
      if (map.has(key)) throw damaged();
      map.set(key, this.value(depth + 1));
    }
  }
}

/* ---------- Streams ---------- */

async function inflate(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const chunks = [];
  let size = 0;
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.length;
      if (size > MAX_SIZE) throw damaged();
      chunks.push(part.value);
    }
  } catch {
    reader.cancel().catch(() => {});
    throw damaged();
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

// Undoes the PNG row filters that cross-reference and object streams are often stored with.
function unpredict(data, parms) {
  const predictor = parms.get('Predictor') ?? 1;
  if (predictor === 1) return data;
  const colors = parms.get('Colors') ?? 1;
  const bits = parms.get('BitsPerComponent') ?? 8;
  const columns = parms.get('Columns') ?? 1;
  if (!(Number.isInteger(predictor) && predictor >= 10 && predictor <= 15)) throw damaged();
  if (![1, 2, 4, 8, 16].includes(bits) || !(Number.isInteger(colors) && colors >= 1 && colors <= 32)) throw damaged();
  if (!(Number.isInteger(columns) && columns >= 1 && columns <= 1 << 20)) throw damaged();
  const pixel = Math.max(1, Math.ceil((colors * bits) / 8));
  const row = Math.ceil((colors * bits * columns) / 8);
  if (data.length % (row + 1)) throw damaged();
  const rows = data.length / (row + 1);
  const out = new Uint8Array(rows * row);
  for (let r = 0; r < rows; r += 1) {
    const type = data[r * (row + 1)];
    const src = r * (row + 1) + 1;
    const dst = r * row;
    for (let i = 0; i < row; i += 1) {
      const left = i >= pixel ? out[dst + i - pixel] : 0;
      const up = r ? out[dst - row + i] : 0;
      const upLeft = r && i >= pixel ? out[dst - row + i - pixel] : 0;
      const p = left + up - upLeft;
      const pa = Math.abs(p - left);
      const pb = Math.abs(p - up);
      const pc = Math.abs(p - upLeft);
      const add = [0, left, up, (left + up) >> 1, pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft][type];
      if (add === undefined) throw damaged();
      out[dst + i] = (data[src + i] + add) & 0xff;
    }
  }
  return out;
}

// A stream's data decoded. Only what cross-reference and object streams use is read.
async function decode(stream) {
  const filters = [stream.dict.get('Filter') ?? []].flat();
  const parms = [stream.dict.get('DecodeParms') ?? []].flat();
  if (!filters.length) return stream.bytes;
  if (filters.length > 1 || filters[0] !== 'FlateDecode') throw damaged();
  const data = await inflate(stream.bytes);
  return parms[0] instanceof Map ? unpredict(data, parms[0]) : data;
}

/* ---------- The file ---------- */

class Pdf {
  constructor(bytes) {
    this.bytes = bytes;
    // Object number -> { offset, gen } or { stream, index }, from the newest section listing
    // it; null where that section says it is free.
    this.entries = new Map();
    this.trailer = new Map();
    this.sections = 0;
    // Where every object and section listed in any section starts; and the objects alone,
    // earlier versions included.
    this.offsets = [];
    this.listed = new Set();
    this.xrefStreams = new Set();
    this.objects = new Map();
    this.objectStreams = new Map();
    this.loading = new Set();
  }

  async open() {
    const b = this.bytes;
    this.header = indexOf(b.subarray(0, 1024), '%PDF-');
    if (this.header < 0) throw damaged();
    const version = /^\d\.\d/.exec(String.fromCharCode(...b.subarray(this.header + 5, this.header + 8)));
    if (!version) throw damaged();
    this.version = version[0];
    const tailFrom = Math.max(0, b.length - 65536);
    const at = latin1.decode(b.subarray(tailFrom)).lastIndexOf('startxref');
    if (at < 0) throw damaged();
    let offset = new Lexer(b, tailFrom + at + 9).int();
    // Offsets count from the start of the file; with something before the header, some
    // writers count from the header instead.
    this.base = this.startsSection(offset) ? 0 : this.startsSection(offset + this.header) ? this.header : -1;
    if (this.base < 0) throw damaged();
    const seen = new Set();
    while (offset !== undefined) {
      if (seen.has(offset) || !Number.isInteger(offset)) throw damaged();
      seen.add(offset);
      offset = (await this.readSection(offset + this.base)).get('Prev');
    }
    return this;
  }

  startsSection(at) {
    try {
      const lexer = new Lexer(this.bytes, at);
      const word = lexer.word();
      return word === 'xref' || (DIGITS.test(word) && DIGITS.test(lexer.word()) && lexer.word() === 'obj');
    } catch {
      return false;
    }
  }

  // One section of the cross-reference: a table or a stream. Returns its trailer.
  async readSection(at) {
    this.sections += 1;
    this.offsets.push(at);
    const lexer = new Lexer(this.bytes, at);
    let listed;
    let trailer;
    if (lexer.word() === 'xref') {
      listed = new Map();
      for (let word = lexer.word(); word !== 'trailer'; word = lexer.word()) {
        if (!DIGITS.test(word)) throw damaged();
        const first = Number(word);
        const count = lexer.int();
        for (let i = 0; i < count; i += 1) {
          const offset = lexer.int();
          const gen = lexer.int();
          const type = lexer.word();
          if (type !== 'n' && type !== 'f') throw damaged();
          listed.set(first + i, type === 'n' && offset > 0 ? { offset: offset + this.base, gen } : null);
        }
      }
      trailer = lexer.value();
      if (!(trailer instanceof Map)) throw damaged();
      if (trailer.has('Encrypt')) throw new Refused('encrypted');
      const more = trailer.get('XRefStm');
      if (more !== undefined) {
        // A hybrid file: what is in object streams is listed again in a stream, for newer readers.
        if (!Number.isInteger(more)) throw damaged();
        for (const [num, entry] of (await this.readXrefStream(more + this.base)).entries) {
          if (!listed.get(num)) listed.set(num, entry);
        }
      }
    } else {
      ({ dict: trailer, entries: listed } = await this.readXrefStream(at));
    }
    for (const [num, entry] of listed) {
      if (entry && entry.offset) {
        this.offsets.push(entry.offset);
        this.listed.add(entry.offset);
      }
      if (!this.entries.has(num)) this.entries.set(num, entry);
    }
    for (const [key, value] of trailer) if (!this.trailer.has(key)) this.trailer.set(key, value);
    return trailer;
  }

  async readXrefStream(at) {
    const { num, value } = await this.readObjectAt(at);
    if (!(value instanceof Stream) || value.dict.get('Type') !== 'XRef') throw damaged();
    const dict = value.dict;
    if (dict.has('Encrypt')) throw new Refused('encrypted');
    this.xrefStreams.add(num);
    const data = await decode(value);
    const w = dict.get('W');
    const index = dict.get('Index') ?? [0, dict.get('Size')];
    if (!Array.isArray(w) || w.length !== 3 || !w.every((n) => Number.isInteger(n) && n >= 0 && n <= 8)) throw damaged();
    if (!Array.isArray(index) || index.length % 2 || !index.every((n) => Number.isInteger(n) && n >= 0)) throw damaged();
    const field = (from, width) => {
      let v = 0;
      for (let i = 0; i < width; i += 1) v = v * 256 + data[from + i];
      return v;
    };
    const entries = new Map();
    const step = w[0] + w[1] + w[2];
    let pos = 0;
    for (let i = 0; i < index.length; i += 2) {
      for (let k = 0; k < index[i + 1]; k += 1) {
        if (pos + step > data.length) throw damaged();
        const type = w[0] ? field(pos, w[0]) : 1;
        const a = field(pos + w[0], w[1]);
        const c = field(pos + w[0] + w[1], w[2]);
        pos += step;
        let entry = null;
        if (type === 1 && a > 0) entry = { offset: a + this.base, gen: c };
        else if (type === 2) entry = { stream: a, index: c };
        entries.set(index[i] + k, entry);
      }
    }
    return { dict, entries };
  }

  // The object at a byte offset: 'num gen obj', a value, maybe stream data, 'endobj'.
  async readObjectAt(at) {
    const lexer = new Lexer(this.bytes, at);
    const num = lexer.int();
    const gen = lexer.int();
    lexer.expect('obj');
    let value = lexer.value();
    const after = lexer.pos;
    if (value instanceof Map && lexer.word() === 'stream') value = new Stream(value, await this.streamData(lexer, value, at));
    else lexer.pos = after;
    lexer.expect('endobj');
    return { num, gen, value };
  }

  async streamData(lexer, dict, objectAt) {
    const b = this.bytes;
    let start = lexer.pos;
    if (b[start] === 13 && b[start + 1] === 10) start += 2;
    else if (b[start] === 10 || b[start] === 13) start += 1;
    else throw damaged();
    let length = dict.get('Length');
    if (length instanceof Ref) length = await this.get(length);
    if (Number.isInteger(length) && length >= 0 && start + length <= b.length) {
      const end = keywordAt(b, start + length, 'endstream');
      if (end >= 0) {
        lexer.pos = end;
        return b.subarray(start, start + length);
      }
    }
    // The length is wrong: the data runs to the next 'endstream', which 'endobj' must follow
    // before the next object listed begins.
    let limit = b.length;
    for (const offset of this.offsets) if (offset > objectAt && offset < limit) limit = offset;
    const at = indexOf(b, 'endstream', start);
    if (at < 0 || at >= limit || CHAR[b[at + 9]] === 0 || keywordAt(b, at + 9, 'endobj') < 0) throw damaged();
    let end = at;
    if (b[end - 1] === 10) end -= 1;
    if (b[end - 1] === 13) end -= 1;
    lexer.pos = at + 9;
    return b.subarray(start, Math.max(start, end));
  }

  // The object a reference points to, or undefined where there is none (a null).
  async get(ref) {
    const entry = this.entries.get(ref.num);
    if (!entry || ref.num === 0 || ref.gen !== (entry.gen ?? 0)) return undefined;
    if (this.objects.has(ref.num)) return this.objects.get(ref.num);
    if (this.loading.has(ref.num)) throw damaged();
    this.loading.add(ref.num);
    let value;
    if (entry.stream === undefined) {
      const object = await this.readObjectAt(entry.offset);
      if (object.num !== ref.num || object.gen !== ref.gen) throw damaged();
      value = object.value;
    } else {
      value = await this.fromObjectStream(ref.num, entry);
    }
    this.loading.delete(ref.num);
    this.objects.set(ref.num, value);
    return value;
  }

  async fromObjectStream(num, entry) {
    let held = this.objectStreams.get(entry.stream);
    if (!held) {
      const stream = await this.get(new Ref(entry.stream, 0));
      if (!(stream instanceof Stream) || stream.dict.get('Type') !== 'ObjStm') throw damaged();
      const count = stream.dict.get('N');
      const first = stream.dict.get('First');
      if (!Number.isInteger(count) || !Number.isInteger(first) || count < 0 || first < 0) throw damaged();
      const data = await decode(stream);
      const lexer = new Lexer(data);
      const list = [];
      for (let i = 0; i < count; i += 1) list.push([lexer.int(), lexer.int()]);
      held = { data, first, list };
      this.objectStreams.set(entry.stream, held);
    }
    const item = held.list[entry.index];
    if (!item || item[0] !== num) throw damaged();
    return new Lexer(held.data, held.first + item[1]).value();
  }
}

/** Reads a PDF's cross-reference and trailer; its objects then load through get(). */
export async function openPdf(bytes) {
  return new Pdf(bytes).open();
}

// Every object reachable from `refs`, by number, with `visit` called on each dictionary met.
async function walk(refs, get, visit = () => {}) {
  const reached = new Map();
  const queue = [...refs];
  while (queue.length) {
    const ref = queue.pop();
    if (reached.has(ref.num)) continue;
    const value = await get(ref);
    if (value === undefined) continue;
    reached.set(ref.num, value);
    const stack = [value];
    while (stack.length) {
      const v = stack.pop();
      if (v instanceof Ref) {
        queue.push(v);
      } else if (Array.isArray(v)) {
        for (const item of v) stack.push(item);
      } else if (v instanceof Map || v instanceof Stream) {
        const dict = v instanceof Stream ? v.dict : v;
        visit(dict);
        for (const item of dict.values()) stack.push(item);
      }
    }
  }
  return reached;
}

/* ---------- Cleaning ---------- */

// What XMP properties tell, by name: the app, the people, the times and the history.
function xmpCategories(text, found) {
  for (const [, prefix, name] of text.matchAll(/[<\s]([\w.-]+):([\w.-]+)[\s=>/]/g)) {
    if (name === 'CreatorTool' || name === 'Producer' || name === 'softwareAgent') found.add('device');
    else if ((prefix === 'dc' && name === 'creator') || prefix === 'xmpRights' || name === 'Author') found.add('people');
    else if (/Date|^when$/.test(name)) found.add('time');
    else if (prefix === 'xmpMM') found.add('history');
  }
}

// The objects to write, cleaned, the photos' new bytes and the categories found; 'other'
// stands for what goes without a category of its own, such as a title.
async function clean(pdf, want, cleanEmbedded) {
  const root = pdf.trailer.get('Root');
  const catalog = root instanceof Ref ? await pdf.get(root) : undefined;
  if (!(catalog instanceof Map)) throw damaged();
  let form = catalog.get('AcroForm');
  if (form instanceof Ref) form = await pdf.get(form);
  let flags = form instanceof Map ? form.get('SigFlags') : 0;
  if (flags instanceof Ref) flags = await pdf.get(flags);
  if (Number.isInteger(flags) && flags & 1) throw new Refused('signed');

  const found = new Set();
  const annotationLists = [];
  const metadata = [];
  const reached = await walk([root], (ref) => pdf.get(ref), (dict) => {
    if (dict.has('ByteRange')) throw new Refused('signed');
    if (dict.has('Annots')) annotationLists.push(dict.get('Annots'));
    if (dict.has('Metadata')) metadata.push(dict.get('Metadata'));
  });
  const keep = want.details ? await cleanDetails(pdf, root, reached, annotationLists, metadata, found) : reached;

  // Photos as they are, JPEGs, cleaned by the photo cleaner, which keeps every file's size.
  // With the details kept, earlier versions stay too, so their photos are found through every
  // section and cleaned where they are.
  const patches = [];
  const streams = new Map();
  let failed = false;
  const add = (value) => {
    if (value instanceof Stream && !streams.has(value.bytes.byteOffset)) streams.set(value.bytes.byteOffset, value);
  };
  for (const value of cleanEmbedded ? keep.values() : []) add(value);
  for (const offset of cleanEmbedded && !want.details ? pdf.listed : []) {
    try {
      add((await pdf.readObjectAt(offset)).value);
    } catch {
      failed = true;
    }
  }
  for (const value of streams.values()) {
    if (value.dict.get('Subtype') !== 'Image') continue;
    if ([value.dict.get('Filter')].flat().join() !== 'DCTDecode') continue;
    try {
      const photo = new File([value.bytes], 'image.jpg', { type: 'image/jpeg' });
      const result = await cleanEmbedded(photo, want);
      if (result.failed) failed = true;
      if (result.file === photo || !result.removed.length) continue;
      const bytes = new Uint8Array(await result.file.arrayBuffer());
      // A photo that came back another size cannot take its place: it stays as it was.
      if (bytes.length !== value.bytes.length) throw new Error('resized');
      patches.push({ at: value.bytes.byteOffset, bytes });
      value.bytes = bytes;
      for (const category of result.removed) found.add(category);
    } catch {
      failed = true;
    }
  }
  return { keep, root, found, patches, failed };
}

// The document's own details taken out of the objects reached; returns those left to write.
async function cleanDetails(pdf, root, reached, annotationLists, metadata, found) {
  const info = pdf.trailer.get('Info');
  let infoObjects = new Map();
  if (info !== undefined) {
    found.add('other');
    infoObjects = info instanceof Ref ? await walk([info], (ref) => pdf.get(ref)) : new Map();
    const dict = info instanceof Ref ? infoObjects.get(info.num) : info;
    if (dict instanceof Map) {
      for (const [key, category] of INFO_KEYS) {
        const v = dict.get(key);
        const text = v instanceof Ref ? infoObjects.get(v.num) : v;
        if (text instanceof Str && text.bytes.length) found.add(category);
      }
    }
  }
  for (const ref of metadata) {
    const stream = ref instanceof Ref ? reached.get(ref.num) : null;
    if (!(stream instanceof Stream)) continue;
    try {
      xmpCategories(latin1.decode(await decode(stream)), found);
    } catch {
      // Stored in a way not read here: it goes all the same, only its contents are unknown.
    }
  }

  // Earlier versions and objects nothing uses any more. A new identifier alone is no finding.
  if (pdf.sections > 1) found.add('history');
  const containers = new Set(pdf.xrefStreams);
  for (const entry of pdf.entries.values()) if (entry && entry.stream !== undefined) containers.add(entry.stream);
  for (const [num, entry] of pdf.entries) {
    if (entry && !reached.has(num) && !infoObjects.has(num) && !containers.has(num)) found.add('history');
  }

  const annotations = new Set();
  for (let list of annotationLists) {
    if (list instanceof Ref) list = reached.get(list.num);
    if (!Array.isArray(list)) continue;
    for (const item of list) annotations.add(item instanceof Ref ? reached.get(item.num) : item);
  }
  const strip = (dict) => {
    if (dict.delete('Metadata')) found.add('other');
    if (dict.delete('PieceInfo')) found.add('history');
    if (dict.delete('LastModified')) found.add('time');
    if (!annotations.has(dict) && dict.get('Type') !== 'Annot') return;
    // A form field's /T is its name, not an author.
    const t = dict.get('T');
    const author = t instanceof Ref ? reached.get(t.num) : t;
    if (author instanceof Str && author.bytes.length && dict.get('Subtype') !== 'Widget') {
      dict.set('T', EMPTY);
      found.add('people');
    }
    const modified = dict.delete('M');
    if (dict.delete('CreationDate') || modified) found.add('time');
  };
  for (const value of reached.values()) {
    const stack = [value];
    while (stack.length) {
      let v = stack.pop();
      if (v instanceof Stream) {
        v.dict.set('Length', v.bytes.length);
        v = v.dict;
      }
      if (Array.isArray(v)) {
        for (const item of v) stack.push(item);
      } else if (v instanceof Map) {
        strip(v);
        for (const item of v.values()) stack.push(item);
      }
    }
  }

  // Again from the catalog, as what was only reached through the removed entries goes too.
  const keep = await walk([root], (ref) => (info instanceof Ref && ref.num === info.num ? undefined : pdf.get(ref)));
  if (!keep.has(root.num)) throw damaged();
  return keep;
}

/* ---------- Writing ---------- */

function nameText(name) {
  let out = '/';
  for (let i = 0; i < name.length; i += 1) {
    const c = name.charCodeAt(i);
    out += c < 0x21 || c > 0x7e || c === 0x23 || CHAR[c] === 2 ? `#${c.toString(16).padStart(2, '0')}` : name[i];
  }
  return out;
}

function stringText(bytes) {
  let out = '(';
  for (const c of bytes) {
    if (c === 0x28 || c === 0x29 || c === 0x5c) out += `\\${String.fromCharCode(c)}`;
    else if (c === 13) out += '\\r';
    else if (c === 10) out += '\\n';
    else out += String.fromCharCode(c);
  }
  return `${out})`;
}

function serialize(v) {
  if (v === null) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  if (typeof v === 'string') return nameText(v);
  if (v instanceof Real) return v.text;
  if (v instanceof Ref) return `${v.num} ${v.gen} R`;
  if (v instanceof Str) return stringText(v.bytes);
  if (Array.isArray(v)) return `[${v.map(serialize).join(' ')}]`;
  if (v instanceof Map) return `<<${[...v].map(([key, item]) => `${nameText(key)} ${serialize(item)}`).join('')}>>`;
  throw damaged();
}

// The new file: header, objects in order, a cross-reference table and a trailer.
function write(pdf, keep, root) {
  const nums = [...keep.keys()].sort((a, b) => a - b);
  const count = nums[nums.length - 1] + 1;
  if (count > MAX_OBJECTS) throw damaged();
  const parts = [];
  let size = 0;
  const add = (part) => {
    const bytes = typeof part === 'string' ? Uint8Array.from(part, (c) => c.charCodeAt(0)) : part;
    parts.push(bytes);
    size += bytes.length;
  };
  add(`%PDF-${pdf.version}\n%\xe2\xe3\xcf\xd3\n`);
  const offsets = new Map();
  for (const num of nums) {
    offsets.set(num, size);
    const value = keep.get(num);
    const head = `${num} ${pdf.entries.get(num).gen ?? 0} obj\n`;
    if (value instanceof Stream) {
      add(`${head}${serialize(value.dict)}\nstream\n`);
      add(value.bytes);
      add('\nendstream\nendobj\n');
    } else {
      add(`${head}${serialize(value)}\nendobj\n`);
    }
  }

  const xrefAt = size;
  add(`xref\n0 ${count}\n`);
  // Unused numbers are free entries, each pointing to the next.
  const free = [];
  for (let num = 0; num < count; num += 1) if (!offsets.has(num)) free.push(num);
  let next = 1;
  let lines = '';
  for (let num = 0; num < count; num += 1) {
    if (offsets.has(num)) {
      lines += `${String(offsets.get(num)).padStart(10, '0')} ${String(pdf.entries.get(num).gen ?? 0).padStart(5, '0')} n\r\n`;
    } else {
      lines += `${String(free[next] ?? 0).padStart(10, '0')} ${num ? '00000' : '65535'} f\r\n`;
      next += 1;
    }
    if (lines.length > 65536) {
      add(lines);
      lines = '';
    }
  }
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  add(`${lines}trailer\n<</Size ${count}/Root ${root.num} ${root.gen} R/ID [<${id}><${id}>]>>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return parts;
}

// The original file with the cleaned photos written over their old bytes, and nothing else.
function patch(file, patches) {
  const parts = [];
  let at = 0;
  for (const { at: from, bytes } of patches.sort((a, b) => a.at - b.at)) {
    parts.push(file.slice(at, from), bytes);
    at = from + bytes.length;
  }
  parts.push(file.slice(at));
  return parts;
}

/**
 * The PDF without the hidden details chosen in `want`. `details`: its properties, XMP, private
 * application data, comments' authors and times, and edit history. `location` reaches only the
 * photos inside, through `cleanEmbedded` (a PDF's own place data is in its XMP); chosen alone,
 * the photos are cleaned where they are and nothing else in the file changes.
 *
 * @param {{ cleanEmbedded?: (media: Blob, want: object) => Promise<{ file: Blob, removed: string[], failed: boolean }> }} options
 * @returns {Promise<{ file: Blob, kind: string, removed: string[], failed: boolean, note: string }>}
 *   `kind` is 'pdf', or '' for any other file. `file` is the same object when nothing was
 *   found or the file is left as it is. `removed`: what was found and removed, of 'location',
 *   'device', 'people', 'time' and 'history'. `failed`: something chosen may be left, in a
 *   photo, or in the whole file, left as it is, with `note` 'encrypted', 'signed', 'damaged'
 *   or 'too-big'.
 */
export async function cleanPdf(file, want, { cleanEmbedded } = {}) {
  const leave = (kind, note = '', failed = !!note) => ({ file, kind, removed: [], failed, note });
  if (indexOf(new Uint8Array(await file.slice(0, 1024).arrayBuffer()), '%PDF-') < 0) return leave('');
  const details = !!(want && want.details);
  const photos = want && (want.location || want.details) ? cleanEmbedded : null;
  if (!details && !photos) return leave('pdf');
  if (file.size > MAX_SIZE) return leave('pdf', 'too-big');
  try {
    const pdf = await openPdf(new Uint8Array(await file.arrayBuffer()));
    const result = await clean(pdf, { ...want, details }, photos);
    if (!result.found.size) return leave('pdf', '', result.failed);
    const parts = details ? write(pdf, result.keep, result.root) : patch(file, result.patches);
    const cleaned = new File(parts, file.name, { type: file.type, lastModified: file.lastModified });
    return { file: cleaned, kind: 'pdf', removed: CATEGORIES.filter((c) => result.found.has(c)), failed: result.failed, note: '' };
  } catch (err) {
    return leave('pdf', err instanceof Refused ? err.message : 'damaged');
  }
}
