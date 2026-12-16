// Stage 35: where a photo or video was taken, removed before it is sent.
//
// Phones and cameras write the place into the file: GPS coordinates in its EXIF block, the
// same and place names in XMP and IPTC, and for videos a position in the movie's metadata.
// removeLocation() finds them through the file's own structure (never its name or type) in
// JPEG, including the further images inside one and the video of a motion photo,
// HEIC/HEIF/AVIF, PNG, WebP, TIFF and the raw formats built on it, and MP4/MOV/3GP.
//
// It overwrites them where they are. The file keeps its size and every other byte, so the
// picture itself is untouched and nothing is decoded or re-encoded. The result is a Blob
// made of slices of the original and the few changed bytes, so nothing is copied either.

const WINDOW = 64 * 1024;
// A file needing more reading than this to be checked is reported as not fully checked.
const READ_BUDGET = 256 * 1024 * 1024;
const CONCURRENCY = 4;

const latin1 = new TextDecoder('latin1');
const ascii = (bytes, at, length) => latin1.decode(bytes.subarray(at, at + length));

class Damaged extends Error {}

// Reads of the file, served from a window of at least 64 KB, as headers come close together.
// A returned array is only valid until the next read.
class Reader {
  constructor(blob) {
    this.blob = blob;
    this.size = blob.size;
    this.start = 0;
    this.bytes = new Uint8Array(0);
    this.budget = READ_BUDGET;
  }

  async get(at, length) {
    if (!(at >= 0 && length >= 0 && at + length <= this.size)) throw new Damaged('outside the file');
    const from = at - this.start;
    if (from >= 0 && from + length <= this.bytes.length) return this.bytes.subarray(from, from + length);
    const end = Math.min(this.size, at + Math.max(length, WINDOW));
    this.budget -= end - at;
    if (this.budget < 0) throw new Damaged('too much to read');
    this.bytes = new Uint8Array(await this.blob.slice(at, end).arrayBuffer());
    this.start = at;
    return this.bytes.subarray(0, length);
  }

  async copy(at, length) {
    return (await this.get(at, length)).slice();
  }
}

// The bytes to change: each a run written over the original at an offset.
class Edits {
  constructor() {
    this.list = [];
  }

  write(at, bytes) {
    this.list.push({ at, bytes });
  }

  zero(at, length) {
    if (length > 0) this.write(at, new Uint8Array(length));
  }

  // An ISO box turned into an empty 'free' box of the same size, which every reader skips.
  free(box) {
    this.write(box.start + 4, new Uint8Array([0x66, 0x72, 0x65, 0x65]));
    this.zero(box.body, box.end - box.body);
  }

  addAll(other) {
    this.list.push(...other.list);
  }

  // `bytes` (a copy of the file from `at`) with these edits made to it.
  applyTo(bytes, at) {
    for (const edit of this.list) {
      const from = Math.max(edit.at, at);
      const to = Math.min(edit.at + edit.bytes.length, at + bytes.length);
      if (from < to) bytes.set(edit.bytes.subarray(from - edit.at, to - edit.at), from - at);
    }
    return bytes;
  }

  // The file with the edits made: overlapping runs are merged, the later one winning.
  applyToFile(file) {
    const runs = [];
    for (const edit of [...this.list].sort((a, b) => a.at - b.at)) {
      const last = runs[runs.length - 1];
      if (last && edit.at < last.at + last.bytes.length) {
        const end = Math.max(last.at + last.bytes.length, edit.at + edit.bytes.length);
        const merged = new Uint8Array(end - last.at);
        merged.set(last.bytes);
        merged.set(edit.bytes, edit.at - last.at);
        last.bytes = merged;
      } else {
        runs.push({ at: edit.at, bytes: edit.bytes });
      }
    }
    const parts = [];
    let at = 0;
    for (const run of runs) {
      parts.push(file.slice(at, run.at), run.bytes);
      at = run.at + run.bytes.length;
    }
    parts.push(file.slice(at));
    return new File(parts, file.name, { type: file.type, lastModified: file.lastModified });
  }
}

/* ---------- EXIF (TIFF) ---------- */

// Bytes per value of each TIFF field type, 1 to 13.
const TIFF_TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
const TAG_GPS_IFD = 0x8825;
const TAG_XMP = 700;

// The TIFF structure at `base` (`length` bytes): its GPS directory is wiped and taken out of
// the first directory, and XMP kept in it is cleaned. Returns whether anything was found.
async function scrubTiff(r, base, length, edits, state) {
  if (length < 8) throw new Damaged('short TIFF');
  const head = await r.get(base, 8);
  const order = ascii(head, 0, 2);
  if (order !== 'II' && order !== 'MM') throw new Damaged('not TIFF');
  const le = order === 'II';
  const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view(head).getUint16(2, le) !== 42) throw new Damaged('not TIFF');
  const ifd0 = view(head).getUint32(4, le);
  if (ifd0 < 8 || ifd0 + 2 > length) throw new Damaged('first directory outside');

  const count = view(await r.get(base + ifd0, 2)).getUint16(0, le);
  const tableLength = 2 + count * 12 + 4;
  if (count === 0 || count > 1000 || ifd0 + tableLength > length) throw new Damaged('first directory');
  const table = await r.copy(base + ifd0, tableLength);
  const t = view(table);
  let found = false;
  let gpsEntry = -1;
  for (let i = 0; i < count; i += 1) {
    const at = 2 + i * 12;
    const tag = t.getUint16(at, le);
    if (tag === TAG_GPS_IFD) gpsEntry = i;
    if (tag === TAG_XMP) {
      const size = (TIFF_TYPE_SIZE[t.getUint16(at + 2, le)] || 0) * t.getUint32(at + 4, le);
      const offset = t.getUint32(at + 8, le);
      if (size > 4 && offset + size <= length) {
        found = (await scrubXmpAt(r, base + offset, size, edits)) || found;
      }
    }
  }

  if (gpsEntry >= 0) {
    const gps = t.getUint32(2 + gpsEntry * 12 + 8, le);
    if (gps < 8 || gps + 2 > length) throw new Damaged('GPS directory outside');
    const n = view(await r.get(base + gps, 2)).getUint16(0, le);
    const gpsLength = 2 + n * 12 + 4;
    if (n > 256 || gps + gpsLength > length) throw new Damaged('GPS directory');
    const entries = await r.copy(base + gps, gpsLength);
    const g = view(entries);
    for (let i = 0; i < n; i += 1) {
      const at = 2 + i * 12;
      const size = (TIFF_TYPE_SIZE[g.getUint16(at + 2, le)] || 0) * g.getUint32(at + 4, le);
      const offset = g.getUint32(at + 8, le);
      // A value of more than four bytes is kept elsewhere: it goes too.
      if (size > 4) {
        if (offset + size > length) state.failed = true;
        else edits.zero(base + offset, size);
      }
    }
    edits.zero(base + gps, gpsLength);
    // The first directory without its GPS entry: the entries after it move up, and the 12
    // bytes freed at the end are cleared.
    const rewritten = new Uint8Array(tableLength);
    view(rewritten).setUint16(0, count - 1, le);
    rewritten.set(table.subarray(2, 2 + gpsEntry * 12), 2);
    rewritten.set(table.subarray(2 + (gpsEntry + 1) * 12), 2 + gpsEntry * 12);
    edits.write(base + ifd0, rewritten);
    found = true;
  }
  return found;
}

/* ---------- XMP ---------- */

// Place names in XMP, by namespace prefix. Coordinates are every property named GPS...
const XMP_PLACES = new Map([
  ['photoshop', new Set(['City', 'State', 'Country'])],
  ['Iptc4xmpCore', new Set(['Location', 'CountryCode'])],
  ['Iptc4xmpExt', new Set(['LocationCreated', 'LocationShown'])],
]);

function isPlaceProperty(prefix, name) {
  return /^gps/i.test(name) || !!(XMP_PLACES.get(prefix) && XMP_PLACES.get(prefix).has(name));
}

const XMP_ATTRIBUTE = /\s([A-Za-z_][\w.-]*):([A-Za-z_][\w.-]*)\s*=\s*(?:"[^"]*"|'[^']*')/g;
const XMP_ELEMENT = /<([A-Za-z_][\w.-]*):([A-Za-z_][\w.-]*)(?:\s[^>]*?)?(\/?)>/g;

// The XMP text in `bytes` with every location property blanked out by spaces, which keeps
// it well-formed XML of the same length; null when there is none.
export function scrubXmpText(bytes) {
  let text = latin1.decode(bytes);
  const blank = (from, to) => {
    text = text.slice(0, from) + ' '.repeat(to - from) + text.slice(to);
  };
  let changed = false;
  for (const m of text.matchAll(XMP_ATTRIBUTE)) {
    if (!isPlaceProperty(m[1], m[2])) continue;
    blank(m.index, m.index + m[0].length);
    changed = true;
  }
  XMP_ELEMENT.lastIndex = 0;
  let m;
  while ((m = XMP_ELEMENT.exec(text))) {
    if (!isPlaceProperty(m[1], m[2])) continue;
    let end = m.index + m[0].length;
    if (!m[3]) {
      const close = text.indexOf(`</${m[1]}:${m[2]}`, end);
      const closeEnd = close < 0 ? -1 : text.indexOf('>', close);
      if (closeEnd < 0) continue;
      end = closeEnd + 1;
    }
    blank(m.index, end);
    changed = true;
    XMP_ELEMENT.lastIndex = end;
  }
  if (!changed) return null;
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i);
  return out;
}

async function scrubXmpAt(r, at, length, edits) {
  const cleaned = scrubXmpText(await r.copy(at, length));
  if (!cleaned) return false;
  edits.write(at, cleaned);
  return true;
}

/* ---------- IPTC (in a JPEG's Photoshop block) ---------- */

// City, sub-location, province or state, country code and name, location code and name.
const IPTC_PLACES = new Set([26, 27, 90, 92, 95, 100, 101]);

// Blanks the place names in the IPTC records of a Photoshop resource block, in place.
function scrubPhotoshopBlock(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let changed = false;
  let i = 0;
  while (i + 12 <= bytes.length && ascii(bytes, i, 4) === '8BIM') {
    const id = view.getUint16(i + 4);
    const nameField = (bytes[i + 6] + 2) & ~1;
    const sizeAt = i + 6 + nameField;
    if (sizeAt + 4 > bytes.length) break;
    const size = view.getUint32(sizeAt);
    const dataAt = sizeAt + 4;
    if (dataAt + size > bytes.length) break;
    if (id === 0x0404) {
      let j = dataAt;
      while (j + 5 <= dataAt + size && bytes[j] === 0x1c) {
        const length = view.getUint16(j + 3);
        if (length & 0x8000 || j + 5 + length > dataAt + size) break;
        if (bytes[j + 1] === 2 && IPTC_PLACES.has(bytes[j + 2]) && length > 0) {
          bytes.fill(0x20, j + 5, j + 5 + length);
          changed = true;
        }
        j += 5 + length;
      }
    }
    i = dataAt + size + (size & 1);
  }
  return changed;
}

/* ---------- JPEG ---------- */

const JPEG_EXIF = 'Exif\0\0';
const JPEG_XMP = 'http://ns.adobe.com/xap/1.0/\0';
const JPEG_XMP_EXTENSION = 'http://ns.adobe.com/xmp/extension/\0';
const JPEG_PHOTOSHOP = 'Photoshop 3.0\0';

async function scrubJpeg(r, start, end, edits, state, nested = false) {
  let found = false;
  let mpf = null;
  let xmp = '';
  let at = start + 2;
  while (at + 4 <= end) {
    const m = await r.get(at, 4);
    if (m[0] !== 0xff) throw new Damaged('not a marker');
    const marker = m[1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    // The picture itself begins, or the file ends: no metadata comes after.
    if (marker === 0xda || marker === 0xd9) break;
    const length = (m[2] << 8) | m[3];
    if (length < 2 || at + 2 + length > end) throw new Damaged('segment');
    const data = at + 4;
    const size = length - 2;
    try {
      if (marker === 0xe1 || marker === 0xed || marker === 0xe2) {
        const head = ascii(await r.get(data, Math.min(size, 35)), 0, Math.min(size, 35));
        if (marker === 0xe1 && head.startsWith(JPEG_EXIF)) {
          found = (await scrubTiff(r, data + 6, size - 6, edits, state)) || found;
        } else if (marker === 0xe1 && head.startsWith(JPEG_XMP)) {
          const text = await r.copy(data + JPEG_XMP.length, size - JPEG_XMP.length);
          if (!nested) xmp = latin1.decode(text);
          const cleaned = scrubXmpText(text);
          if (cleaned) {
            edits.write(data + JPEG_XMP.length, cleaned);
            found = true;
          }
        } else if (marker === 0xe1 && head.startsWith(JPEG_XMP_EXTENSION)) {
          // Then a 32-byte id, the full length and this part's offset.
          const skip = JPEG_XMP_EXTENSION.length + 40;
          if (size > skip) found = (await scrubXmpAt(r, data + skip, size - skip, edits)) || found;
        } else if (marker === 0xed && head.startsWith(JPEG_PHOTOSHOP)) {
          const block = await r.copy(data + JPEG_PHOTOSHOP.length, size - JPEG_PHOTOSHOP.length);
          if (scrubPhotoshopBlock(block)) {
            edits.write(data + JPEG_PHOTOSHOP.length, block);
            found = true;
          }
        } else if (marker === 0xe2 && head.startsWith('MPF\0') && !nested) {
          mpf = { base: data + 4, length: size - 4 };
        }
      }
    } catch (err) {
      if (!(err instanceof Damaged)) throw err;
      state.failed = true;
    }
    at = data + size;
  }

  // The further pictures (Multi-Picture Format): a depth map, an HDR gain map, a preview.
  if (mpf) {
    try {
      for (const image of await readMpfImages(r, mpf)) {
        if (image.start + image.size > end) {
          state.failed = true;
          continue;
        }
        const soi = await r.get(image.start, 2);
        if (soi[0] !== 0xff || soi[1] !== 0xd8) {
          state.failed = true;
          continue;
        }
        found = (await scrubJpeg(r, image.start, image.start + image.size, edits, state, true)) || found;
      }
    } catch (err) {
      if (!(err instanceof Damaged)) throw err;
      state.failed = true;
    }
  }

  // A motion photo carries its video after the picture.
  if (xmp) {
    const video = motionPhotoVideo(xmp, r.size);
    if (video) {
      try {
        found = (await scrubMovie(r, video.start, r.size, edits, state)) || found;
      } catch (err) {
        if (!(err instanceof Damaged)) throw err;
        state.failed = true;
      }
    }
  }
  return found;
}

// The images an MPF block lists after the first, with their offsets made absolute.
async function readMpfImages(r, mpf) {
  const head = await r.get(mpf.base, 8);
  const order = ascii(head, 0, 2);
  if (order !== 'II' && order !== 'MM') throw new Damaged('MPF');
  const le = order === 'II';
  const dv = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ifd = dv(head).getUint32(4, le);
  if (ifd + 2 > mpf.length) throw new Damaged('MPF directory');
  const count = dv(await r.get(mpf.base + ifd, 2)).getUint16(0, le);
  if (count > 64 || ifd + 2 + count * 12 > mpf.length) throw new Damaged('MPF directory');
  const table = dv(await r.copy(mpf.base + ifd + 2, count * 12));
  for (let i = 0; i < count; i += 1) {
    if (table.getUint16(i * 12, le) !== 0xb002) continue;
    const size = table.getUint32(i * 12 + 4, le);
    const offset = table.getUint32(i * 12 + 8, le);
    if (size % 16 || size > 16 * 64 || offset + size > mpf.length) throw new Damaged('MPF entries');
    const entries = dv(await r.copy(mpf.base + offset, size));
    const images = [];
    // The first entry is the main picture, already read.
    for (let e = 16; e < size; e += 16) {
      const imageSize = entries.getUint32(e + 4, le);
      const imageOffset = entries.getUint32(e + 8, le);
      if (imageOffset > 0 && imageSize > 0) images.push({ start: mpf.base + imageOffset, size: imageSize });
    }
    return images;
  }
  return [];
}

// Where a motion photo's video starts, from its XMP: Google's container directory, or the
// older micro-video offset. Items follow the picture in order, so the video's start is the
// file's end less its length and that of the items after it.
function motionPhotoVideo(xmp, size) {
  const items = [...xmp.matchAll(/<[\w-]+:Item\b([^>]*)>/g)].map((m) => ({
    mime: (/[\w-]+:Mime="([^"]*)"/.exec(m[1]) || [])[1] || '',
    length: Number((/[\w-]+:Length="(\d+)"/.exec(m[1]) || [])[1] || 0),
    padding: Number((/[\w-]+:Padding="(\d+)"/.exec(m[1]) || [])[1] || 0),
  }));
  for (let i = 0; i < items.length; i += 1) {
    if (!items[i].mime.startsWith('video/') || !items[i].length) continue;
    const tail = items.slice(i).reduce((sum, item) => sum + item.length + item.padding, 0);
    if (tail > 0 && tail < size) return { start: size - tail };
  }
  const micro = /MicroVideoOffset="(\d+)"/.exec(xmp);
  if (micro && Number(micro[1]) > 0 && Number(micro[1]) < size) return { start: size - Number(micro[1]) };
  return null;
}

/* ---------- ISO boxes: HEIF and movies ---------- */

async function readBox(r, at, limit) {
  const h = await r.get(at, Math.min(16, limit - at));
  const view = new DataView(h.buffer, h.byteOffset, h.byteLength);
  let size = view.getUint32(0);
  const type = ascii(h, 4, 4);
  let header = 8;
  if (size === 1) {
    if (h.length < 16) throw new Damaged('box');
    size = view.getUint32(8) * 2 ** 32 + view.getUint32(12);
    header = 16;
  } else if (size === 0) {
    size = limit - at;
  }
  if (size < header || at + size > limit) throw new Damaged('box');
  return { type, start: at, body: at + header, end: at + size };
}

async function readBoxes(r, from, to) {
  const boxes = [];
  for (let at = from; at + 8 <= to;) {
    const box = await readBox(r, at, to);
    boxes.push(box);
    if (boxes.length > 4096) throw new Damaged('too many boxes');
    at = box.end;
  }
  return boxes;
}

const XMP_UUID = 'be7acfcb97a942e89c71999491e3afac';
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

// A movie's location: QuickTime's ©xyz and 3GPP's loci boxes, Apple's keyed location
// items, and XMP. Each found box is emptied.
async function scrubMovie(r, from, to, edits, state) {
  let found = false;
  for (const box of await readBoxes(r, from, to)) {
    if (box.type === 'moov') found = (await scrubMovieBoxes(r, box, edits, state, 0)) || found;
    else if (box.type === 'uuid' && box.end - box.body > 16 && hex(await r.get(box.body, 16)) === XMP_UUID) {
      found = (await scrubXmpAt(r, box.body + 16, box.end - box.body - 16, edits)) || found;
    }
  }
  return found;
}

async function scrubMovieBoxes(r, parent, edits, state, depth) {
  let found = false;
  for (const box of await readBoxes(r, parent.body, parent.end)) {
    if (box.type === '\xa9xyz' || box.type === 'loci') {
      edits.free(box);
      found = true;
    } else if ((box.type === 'udta' || box.type === 'trak') && depth < 3) {
      found = (await scrubMovieBoxes(r, box, edits, state, depth + 1)) || found;
    } else if (box.type === 'meta') {
      found = (await scrubMovieMeta(r, box, edits)) || found;
    } else if (box.type === 'XMP_') {
      found = (await scrubXmpAt(r, box.body, box.end - box.body, edits)) || found;
    }
  }
  return found;
}

// A 'meta' box is a full box (four more header bytes) in ISO files, a plain one in QuickTime.
async function metaChildren(r, meta) {
  const peek = meta.end - meta.body >= 8 ? ascii(await r.get(meta.body + 4, 4), 0, 4) : '';
  return readBoxes(r, peek === 'hdlr' ? meta.body : meta.body + 4, meta.end);
}

async function scrubMovieMeta(r, meta, edits) {
  const boxes = await metaChildren(r, meta);
  const names = new Map();
  const keys = boxes.find((b) => b.type === 'keys');
  if (keys) {
    const bytes = await r.copy(keys.body, keys.end - keys.body);
    const view = new DataView(bytes.buffer);
    const count = bytes.length >= 8 ? view.getUint32(4) : 0;
    for (let i = 0, at = 8; i < count && at + 8 <= bytes.length; i += 1) {
      const size = view.getUint32(at);
      if (size < 8 || at + size > bytes.length) break;
      names.set(i + 1, ascii(bytes, at + 8, size - 8));
      at += size;
    }
  }
  let found = false;
  for (const ilst of boxes.filter((b) => b.type === 'ilst')) {
    for (const item of await readBoxes(r, ilst.body, ilst.end)) {
      const index = new DataView((await r.copy(item.start + 4, 4)).buffer).getUint32(0);
      if (item.type === '\xa9xyz' || /location/i.test(names.get(index) || '')) {
        edits.free(item);
        found = true;
      }
    }
  }
  return found;
}

// HEIF, HEIC and AVIF keep EXIF and XMP as items, found through the item list and locations.
async function scrubHeif(r, meta, edits, state) {
  const boxes = await readBoxes(r, meta.body + 4, meta.end);
  const iinf = boxes.find((b) => b.type === 'iinf');
  const iloc = boxes.find((b) => b.type === 'iloc');
  if (!iinf || !iloc) return false;
  const idat = boxes.find((b) => b.type === 'idat');

  const wanted = new Map();
  const infoHead = await r.get(iinf.body, 1);
  for (const infe of await readBoxes(r, iinf.body + (infoHead[0] === 0 ? 6 : 8), iinf.end)) {
    if (infe.type !== 'infe') continue;
    const bytes = await r.copy(infe.body, infe.end - infe.body);
    const version = bytes[0];
    if (version < 2) continue;
    const view = new DataView(bytes.buffer);
    const idSize = version === 2 ? 2 : 4;
    const id = idSize === 2 ? view.getUint16(4) : view.getUint32(4);
    const type = ascii(bytes, 4 + idSize + 2, 4);
    if (type === 'Exif') {
      wanted.set(id, 'exif');
    } else if (type === 'mime') {
      const strings = ascii(bytes, 4 + idSize + 6, bytes.length - (4 + idSize + 6)).split('\0');
      if (strings[1] === 'application/rdf+xml') wanted.set(id, 'xmp');
    }
  }
  if (!wanted.size) return false;

  let found = false;
  for (const [id, location] of await readItemLocations(r, iloc, idat)) {
    const kind = wanted.get(id);
    if (!kind) continue;
    if (!location) {
      state.failed = true;
      continue;
    }
    try {
      if (kind === 'exif') {
        if (location.length < 4) throw new Damaged('EXIF item');
        const skip = new DataView((await r.copy(location.offset, 4)).buffer).getUint32(0);
        if (4 + skip >= location.length) throw new Damaged('EXIF item');
        found = (await scrubTiff(r, location.offset + 4 + skip, location.length - 4 - skip, edits, state)) || found;
      } else {
        found = (await scrubXmpAt(r, location.offset, location.length, edits)) || found;
      }
    } catch (err) {
      if (!(err instanceof Damaged)) throw err;
      state.failed = true;
    }
  }
  return found;
}

// Item id -> { offset, length } in the file, or null where an item is not one plain run.
async function readItemLocations(r, iloc, idat) {
  const bytes = await r.copy(iloc.body, iloc.end - iloc.body);
  const version = bytes[0];
  let at = 4;
  const sizes = bytes[at];
  const offsetSize = sizes >> 4;
  const lengthSize = sizes & 15;
  const baseSize = bytes[at + 1] >> 4;
  const indexSize = version === 1 || version === 2 ? bytes[at + 1] & 15 : 0;
  at += 2;
  const number = (size) => {
    if (at + size > bytes.length) throw new Damaged('item locations');
    let value = 0;
    for (let i = 0; i < size; i += 1) value = value * 256 + bytes[at + i];
    at += size;
    return value;
  };
  const count = number(version < 2 ? 2 : 4);
  const locations = new Map();
  for (let i = 0; i < count; i += 1) {
    const id = number(version < 2 ? 2 : 4);
    const method = version === 1 || version === 2 ? number(2) & 15 : 0;
    number(2);
    const base = number(baseSize);
    const extents = number(2);
    const runs = [];
    for (let e = 0; e < extents; e += 1) {
      number(indexSize);
      runs.push({ offset: number(offsetSize), length: number(lengthSize) });
    }
    let location = null;
    if (runs.length === 1 && (method === 0 || (method === 1 && idat))) {
      const origin = method === 0 ? 0 : idat.body;
      const limit = method === 0 ? r.size : idat.end;
      const offset = origin + base + runs[0].offset;
      const length = runs[0].length || limit - offset;
      if (offset + length <= limit) location = { offset, length };
    }
    locations.set(id, location);
  }
  return locations;
}

/* ---------- PNG and WebP ---------- */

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

async function scrubPng(r, edits, state) {
  let found = false;
  for (let at = 8; at + 12 <= r.size;) {
    const head = await r.get(at, 8);
    const length = new DataView(head.buffer, head.byteOffset, 8).getUint32(0);
    const type = ascii(head, 4, 4);
    const data = at + 8;
    if (data + length + 4 > r.size) throw new Damaged('chunk');
    if (type === 'IEND') break;
    const local = new Edits();
    try {
      if (type === 'eXIf') {
        await scrubTiff(r, data, length, local, state);
      } else if (type === 'iTXt' && length > 22) {
        const text = await r.copy(data, length);
        const keyword = text.indexOf(0);
        // Uncompressed XMP: keyword, compression flag 0, method, language and translated keyword.
        if (ascii(text, 0, keyword) === 'XML:com.adobe.xmp' && text[keyword + 1] === 0) {
          const language = text.indexOf(0, keyword + 3);
          const translated = language < 0 ? -1 : text.indexOf(0, language + 1);
          if (translated > 0) await scrubXmpAt(r, data + translated + 1, length - translated - 1, local);
        }
      }
    } catch (err) {
      if (!(err instanceof Damaged)) throw err;
      state.failed = true;
    }
    if (local.list.length) {
      // The chunk's checksum covers its type and data, so it is worked out again.
      const chunk = local.applyTo(await r.copy(at + 4, 4 + length), at + 4);
      const crc = new Uint8Array(4);
      new DataView(crc.buffer).setUint32(0, crc32(chunk));
      edits.addAll(local);
      edits.write(data + length, crc);
      found = true;
    }
    at = data + length + 4;
  }
  return found;
}

async function scrubWebp(r, edits, state) {
  let found = false;
  const end = Math.min(r.size, 8 + new DataView((await r.copy(4, 4)).buffer).getUint32(0, true));
  for (let at = 12; at + 8 <= end;) {
    const head = await r.get(at, 8);
    const type = ascii(head, 0, 4);
    const size = new DataView(head.buffer, head.byteOffset, 8).getUint32(4, true);
    const data = at + 8;
    if (data + size > end) throw new Damaged('chunk');
    try {
      if (type === 'EXIF') {
        const skip = size > 6 && ascii(await r.get(data, 6), 0, 6) === JPEG_EXIF ? 6 : 0;
        found = (await scrubTiff(r, data + skip, size - skip, edits, state)) || found;
      } else if (type === 'XMP ') {
        found = (await scrubXmpAt(r, data, size, edits)) || found;
      }
    } catch (err) {
      if (!(err instanceof Damaged)) throw err;
      state.failed = true;
    }
    at = data + size + (size & 1);
  }
  return found;
}

/* ---------- One file ---------- */

const MOVIE_FIRST_BOXES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);

// What kind of file it is ('photo', 'video' or '') and whether any location was found.
async function scrub(r, edits, state) {
  if (r.size < 12) return { kind: '', found: false };
  const head = await r.copy(0, Math.min(r.size, 16));
  const tag = ascii(head, 0, 4);
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return { kind: 'photo', found: await scrubJpeg(r, 0, r.size, edits, state) };
  }
  if (ascii(head, 0, 8) === '\x89PNG\r\n\x1a\n') return { kind: 'photo', found: await scrubPng(r, edits, state) };
  if (tag === 'RIFF' && ascii(head, 8, 4) === 'WEBP') return { kind: 'photo', found: await scrubWebp(r, edits, state) };
  if (tag === 'II*\0' || tag === 'MM\0*') return { kind: 'photo', found: await scrubTiff(r, 0, r.size, edits, state) };
  if (!MOVIE_FIRST_BOXES.has(ascii(head, 4, 4))) return { kind: '', found: false };

  const boxes = await readBoxes(r, 0, r.size);
  const meta = boxes.find((b) => b.type === 'meta');
  const moov = boxes.find((b) => b.type === 'moov');
  let found = false;
  if (meta) found = (await scrubHeif(r, meta, edits, state)) || found;
  if (moov || boxes.some((b) => b.type === 'uuid')) found = (await scrubMovie(r, 0, r.size, edits, state)) || found;
  return { kind: moov ? 'video' : 'photo', found };
}

/**
 * The file without where it was taken.
 *
 * @returns {Promise<{ file: File, removed: boolean, failed: boolean, kind: string }>}
 *   `file` is the same object when nothing was found. `failed`: a photo or video whose
 *   structure could not be read in full, so a location may be left in it.
 */
export async function removeLocation(file) {
  const r = new Reader(file);
  const edits = new Edits();
  const state = { failed: false };
  let result = { kind: '', found: false };
  try {
    result = await scrub(r, edits, state);
  } catch (err) {
    if (!(err instanceof Damaged)) throw err;
    state.failed = true;
    result.kind = result.kind || 'photo';
  }
  if (!edits.list.length) return { file, removed: false, failed: state.failed, kind: result.kind };
  return { file: edits.applyToFile(file), removed: true, failed: state.failed, kind: result.kind };
}

/** removeLocation() for many files, a few at a time, in their order. */
export async function removeLocations(files) {
  const results = new Array(files.length);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const i = next;
      next += 1;
      try {
        results[i] = await removeLocation(files[i]);
      } catch {
        results[i] = { file: files[i], removed: false, failed: true, kind: '' };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker));
  return results;
}
