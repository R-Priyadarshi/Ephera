// The hidden details of a photo or video, removed before it is sent.
//
// Phones and cameras write more into a file than the picture. Where it was taken: GPS
// coordinates in its EXIF block, the same and place names in XMP and IPTC, and for videos a
// position in the movie's metadata. And the rest: the camera's make, model and serial
// numbers and the software used, the people who took or own it, when it was taken and
// changed, the history of its edits, and a thumbnail that can still show what was cropped
// away. cleanMedia() finds them through the file's own structure (never its name or type)
// in JPEG, including the further images inside one and the video of a motion photo,
// HEIC/HEIF/AVIF, PNG, WebP, TIFF and the raw formats built on it, and MP4/MOV/3GP.
//
// It overwrites them where they are. The file keeps its size and every other byte, so the
// picture itself is untouched and nothing is decoded or re-encoded. The result is a Blob
// made of slices of the original and the few changed bytes, so nothing is copied either.

const WINDOW = 64 * 1024;
// A file needing more reading than this to be checked is reported as not fully checked.
const READ_BUDGET = 256 * 1024 * 1024;
const CONCURRENCY = 4;
// The most a PNG's compressed XMP is unpacked to, to be checked.
const INFLATE_LIMIT = 16 * 1024 * 1024;

// What can be removed, in the order it is reported.
const CATEGORIES = ['location', 'device', 'people', 'time', 'history'];

const latin1 = new TextDecoder('latin1');
const ascii = (bytes, at, length) => latin1.decode(bytes.subarray(at, at + length));
const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
// Whether a text value says anything: more than zeros and spaces.
const says = (bytes) => bytes.some((b) => b !== 0 && b !== 0x20);

class Damaged extends Error {}

// One part of the walk. A part found damaged only marks the file as not fully checked.
async function guard(state, step) {
  try {
    await step();
  } catch (err) {
    if (!(err instanceof Damaged)) throw err;
    state.failed = true;
  }
}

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
const TAG_EXIF_IFD = 0x8769;
const TAG_XMP = 700;

// The tags the details take out of the first and EXIF directories, wherever they are found.
const TIFF_DETAILS = new Map([
  // Make, model, software, host computer, and DNG's camera model names and serial number.
  ...[0x010f, 0x0110, 0x0131, 0x013c, 0xc614, 0xc615, 0xc62f].map((tag) => [tag, 'device']),
  // The maker's own notes, which hold serial numbers, and the body's serial number, the
  // lens's make and model and its serial number.
  ...[0x927c, 0xa431, 0xa433, 0xa434, 0xa435].map((tag) => [tag, 'device']),
  // Artist, copyright, Windows' author and the camera's owner.
  ...[0x013b, 0x8298, 0x9c9d, 0xa430].map((tag) => [tag, 'people']),
  // When it was changed, taken and digitised, their time zones and fractions of a second.
  ...[0x0132, 0x9003, 0x9004, 0x9010, 0x9011, 0x9012, 0x9290, 0x9291, 0x9292].map((tag) => [tag, 'time']),
  // The picture's unique id, which ties its copies and edits together.
  [0xa420, 'history'],
]);

const TAG_COMPRESSION = 0x0103;
const TAG_PHOTOMETRIC = 0x0106;
const TAG_SUB_IFDS = 0x014a;
const TAG_DNG_VERSION = 0xc612;
// How a plain TIFF picture is stored: uncompressed, fax, LZW, JPEG, Deflate or PackBits.
const PLAIN_COMPRESSION = new Set([1, 2, 3, 4, 5, 7, 8, 32773, 32946]);
// A sensor's own data, as raw files keep it.
const RAW_PHOTOMETRIC = new Set([32803, 34892]);

// The directory at `at` in the TIFF block at `base`: its table, copied, and its entries.
async function readDirectory(r, base, length, at, le) {
  if (at < 8 || at + 2 > length) throw new Damaged('directory outside');
  const count = view(await r.get(base + at, 2)).getUint16(0, le);
  const tableLength = 2 + count * 12 + 4;
  if (count > 1000 || at + tableLength > length) throw new Damaged('directory');
  const table = await r.copy(base + at, tableLength);
  const t = view(table);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const p = 2 + i * 12;
    const type = t.getUint16(p + 2, le);
    const n = t.getUint32(p + 4, le);
    // `value` is the offset of a value of more than four bytes; a shorter one is at `at`.
    entries.push({ tag: t.getUint16(p, le), type, count: n, size: (TIFF_TYPE_SIZE[type] || 0) * n, value: t.getUint32(p + 8, le), at: p + 8 });
  }
  return { at, table, entries, next: t.getUint32(tableLength - 4, le) };
}

// A directory's table without the entries in `drop`: those after them move up, the next
// directory's offset follows them, and the bytes freed at the end are cleared.
function withoutEntries(dir, drop, next, le) {
  const out = new Uint8Array(dir.table.length);
  let at = 2;
  dir.entries.forEach((e, i) => {
    if (drop.has(i)) return;
    out.set(dir.table.subarray(2 + i * 12, 14 + i * 12), at);
    at += 12;
  });
  view(out).setUint16(0, (at - 2) / 12, le);
  view(out).setUint32(at, next, le);
  return out;
}

// An entry's SHORT or LONG numbers, wherever they are kept.
async function readNumbers(r, base, length, dir, e, le) {
  if ((e.type !== 3 && e.type !== 4) || e.count > 4096) throw new Damaged('numbers');
  let bytes = dir.table.subarray(e.at, e.at + e.size);
  if (e.size > 4) {
    if (e.value + e.size > length) throw new Damaged('numbers outside');
    bytes = await r.get(base + e.value, e.size);
  }
  const v = view(bytes);
  return Array.from({ length: e.count }, (_, k) => (e.type === 3 ? v.getUint16(k * 2, le) : v.getUint32(k * 4, le)));
}

// Whether a TIFF file is a plain picture: one directory, holding it in a standard form.
// Cameras' raw files are built on TIFF too, and raw converters choose how to decode them
// and their colours by make, model and maker notes, so in anything else those stay.
function isPlainPicture(first, le) {
  const tags = new Map(first.entries.map((e) => [e.tag, e]));
  const number = (tag, fallback) => {
    const e = tags.get(tag);
    if (!e) return fallback;
    if (e.size > 4) return -1;
    if (e.type === 3) return view(first.table).getUint16(e.at, le);
    return e.type === 4 ? view(first.table).getUint32(e.at, le) : -1;
  };
  return !first.next && !tags.has(TAG_SUB_IFDS) && !tags.has(TAG_DNG_VERSION)
    && PLAIN_COMPRESSION.has(number(TAG_COMPRESSION, 1)) && !RAW_PHOTOMETRIC.has(number(TAG_PHOTOMETRIC, 2));
}

// The TIFF structure at `base` (`length` bytes). Its GPS directory is wiped and taken out of
// the first directory, and XMP kept in it is cleaned. With the details, the tags above go
// from the first and EXIF directories, and the thumbnail in the second directory goes too.
// `whole`: the TIFF is the file itself, not EXIF inside another format.
async function scrubTiff(r, base, length, edits, state, whole = false) {
  if (length < 8) throw new Damaged('short TIFF');
  const head = await r.get(base, 8);
  const order = ascii(head, 0, 2);
  if (order !== 'II' && order !== 'MM') throw new Damaged('not TIFF');
  const le = order === 'II';
  if (view(head).getUint16(2, le) !== 42) throw new Damaged('not TIFF');
  const ifd0 = view(head).getUint32(4, le);
  const first = await readDirectory(r, base, length, ifd0, le);
  // A TIFF file needs its first directory to hold its picture. EXIF's may have been emptied
  // by an earlier cleaning: nothing is left in it.
  if (!first.entries.length) {
    if (whole) throw new Damaged('first directory');
    return;
  }

  for (const e of first.entries) {
    if (e.tag === TAG_XMP && e.size > 4 && e.value + e.size <= length) {
      await scrubXmpAt(r, base + e.value, e.size, edits, state);
    }
  }

  // Entries of the first directory taken out, and where the next directory now is.
  const drop = new Set();
  let next = first.next;
  const gpsEntry = first.entries.map((e) => e.tag).lastIndexOf(TAG_GPS_IFD);
  if (gpsEntry >= 0 && state.want.location) {
    await guard(state, async () => {
      const gps = await readDirectory(r, base, length, first.entries[gpsEntry].value, le);
      if (gps.entries.length > 256) throw new Damaged('GPS directory');
      for (const e of gps.entries) {
        // A value of more than four bytes is kept elsewhere: it goes too.
        if (e.size > 4) {
          if (e.value + e.size > length) state.failed = true;
          else edits.zero(base + e.value, e.size);
        }
      }
      edits.zero(base + gps.at, gps.table.length);
      drop.add(gpsEntry);
      state.removed.add('location');
    });
  }

  if (state.want.details) {
    const device = !whole || isPlainPicture(first, le);
    // The entries of a directory with a detail in them, whose values kept apart are cleared.
    const clear = async (dir) => {
      const gone = new Set();
      for (const [i, e] of dir.entries.entries()) {
        const category = TIFF_DETAILS.get(e.tag);
        if (!category || (category === 'device' && !device)) continue;
        if (e.size <= 4) {
          if (!says(dir.table.subarray(e.at, e.at + e.size))) continue;
        } else if (e.value < 8 || e.value + e.size > length) {
          state.failed = true;
        } else {
          if (!says(await r.get(base + e.value, e.size))) continue;
          edits.zero(base + e.value, e.size);
        }
        gone.add(i);
        state.removed.add(category);
      }
      return gone;
    };
    for (const i of await clear(first)) drop.add(i);

    const exif = first.entries.find((e) => e.tag === TAG_EXIF_IFD);
    if (exif) {
      await guard(state, async () => {
        const dir = await readDirectory(r, base, length, exif.value, le);
        const gone = await clear(dir);
        if (gone.size) edits.write(base + dir.at, withoutEntries(dir, gone, dir.next, le));
      });
    }

    // In a TIFF file the second directory is a page of its own or part of a raw file.
    if (!whole && next && next !== ifd0) {
      await guard(state, async () => {
        if (await clearThumbnail(r, base, length, next, le, edits, state)) {
          next = 0;
          state.removed.add('history');
        }
      });
    }
  }

  if (drop.size || next !== first.next) edits.write(base + ifd0, withoutEntries(first, drop, next, le));
}

// EXIF's second directory holds a thumbnail, which can show the picture as it was before it
// was cropped. Its bytes and the directory are cleared. Returns whether there was one.
async function clearThumbnail(r, base, length, at, le, edits, state) {
  const dir = await readDirectory(r, base, length, at, le);
  const numbers = async (tag) => {
    const e = dir.entries.find((entry) => entry.tag === tag);
    return e ? readNumbers(r, base, length, dir, e, le) : [];
  };
  // A JPEG thumbnail, or strips of an uncompressed one.
  const [jpegAt = 0] = await numbers(0x0201);
  const [jpegSize = 0] = await numbers(0x0202);
  const stripSizes = await numbers(0x0117);
  const runs = [[jpegAt, jpegSize], ...(await numbers(0x0111)).map((offset, k) => [offset, stripSizes[k] || 0])];
  if (!runs.some(([, size]) => size > 0)) return false;
  for (const [offset, size] of runs) {
    if (offset < 8 || offset + size > length) state.failed = true;
    else edits.zero(base + offset, size);
  }
  edits.zero(base + at, dir.table.length);
  return true;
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

// The properties the details take out of XMP. Everything else stays, the motion photo's
// container, HDR gain map, panorama and depth map among it.
const XMP_DETAILS = new Map(Object.entries({
  device: 'tiff:Make tiff:Model tiff:Software aux:SerialNumber aux:LensSerialNumber aux:Lens aux:LensID '
    + 'exifEX:BodySerialNumber exifEX:LensMake exifEX:LensModel exifEX:LensSerialNumber xmp:CreatorTool',
  people: 'dc:creator dc:rights tiff:Artist tiff:Copyright photoshop:AuthorsPosition photoshop:CaptionWriter '
    + 'photoshop:Credit photoshop:Source Iptc4xmpCore:CreatorContactInfo aux:OwnerName exifEX:CameraOwnerName',
  time: 'tiff:DateTime xmp:CreateDate xmp:ModifyDate xmp:MetadataDate exif:DateTimeOriginal '
    + 'exif:DateTimeDigitized photoshop:DateCreated',
  history: 'photoshop:DocumentAncestors photoshop:History exif:ImageUniqueID',
}).flatMap(([category, names]) => names.split(' ').map((name) => [name, category])));
// Namespaces whose every property goes: the media management one (ids, edit history,
// what it was made from) and the rights one.
const XMP_DETAIL_PREFIXES = new Map([['xmpMM', 'history'], ['xmpRights', 'people']]);
// Older files name these three of Adobe's namespaces xap.
const XMP_OLD_PREFIXES = new Map([['xap', 'xmp'], ['xapMM', 'xmpMM'], ['xapRights', 'xmpRights']]);

function xmpCategory(prefix, name, want) {
  if (want.location && isPlaceProperty(prefix, name)) return 'location';
  if (!want.details) return '';
  const known = XMP_OLD_PREFIXES.get(prefix) || prefix;
  return XMP_DETAILS.get(`${known}:${name}`) || XMP_DETAIL_PREFIXES.get(known) || '';
}

const XMP_ATTRIBUTE = /\s([A-Za-z_][\w.-]*):([A-Za-z_][\w.-]*)\s*=\s*(?:"[^"]*"|'[^']*')/g;
const XMP_ELEMENT = /<([A-Za-z_][\w.-]*):([A-Za-z_][\w.-]*)(?:\s[^>]*?)?(\/?)>/g;

// The XMP text in `bytes` with every property chosen in `want` blanked out by spaces, which
// keeps it well-formed XML of the same length; null when there is none. What was found is
// added to the set `removed`. Only blanked bytes change: the text is matched as Latin-1,
// which browsers read as Windows-1252, so it is never written back.
export function scrubXmpText(bytes, want, removed) {
  let text = latin1.decode(bytes);
  let out = null;
  const blank = (from, to, category) => {
    text = text.slice(0, from) + ' '.repeat(to - from) + text.slice(to);
    out = out || bytes.slice();
    out.fill(0x20, from, to);
    removed.add(category);
  };
  for (const m of text.matchAll(XMP_ATTRIBUTE)) {
    const category = xmpCategory(m[1], m[2], want);
    if (category) blank(m.index, m.index + m[0].length, category);
  }
  XMP_ELEMENT.lastIndex = 0;
  let m;
  while ((m = XMP_ELEMENT.exec(text))) {
    const category = xmpCategory(m[1], m[2], want);
    if (!category) continue;
    let end = m.index + m[0].length;
    if (!m[3]) {
      const close = text.indexOf(`</${m[1]}:${m[2]}`, end);
      const closeEnd = close < 0 ? -1 : text.indexOf('>', close);
      if (closeEnd < 0) continue;
      end = closeEnd + 1;
    }
    blank(m.index, end, category);
    XMP_ELEMENT.lastIndex = end;
  }
  return out;
}

async function scrubXmpAt(r, at, length, edits, state) {
  const cleaned = scrubXmpText(await r.copy(at, length), state.want, state.removed);
  if (cleaned) edits.write(at, cleaned);
}

/* ---------- IPTC (in a JPEG's Photoshop block) ---------- */

// City, sub-location, province or state, country code and name, location code and name.
const IPTC_PLACES = new Set([26, 27, 90, 92, 95, 100, 101]);
// What the details take out: the by-line and its title, credit, source, copyright notice,
// contact and writer; the dates and times; the program that made it and its version.
const IPTC_DETAILS = new Map([
  ...[80, 85, 110, 115, 116, 118, 122].map((dataset) => [dataset, 'people']),
  ...[55, 60, 62, 63].map((dataset) => [dataset, 'time']),
  ...[65, 70].map((dataset) => [dataset, 'device']),
]);

// Blanks the chosen IPTC records of a Photoshop resource block, in place.
function scrubPhotoshopBlock(bytes, want, removed) {
  const dv = view(bytes);
  let changed = false;
  let i = 0;
  while (i + 12 <= bytes.length && ascii(bytes, i, 4) === '8BIM') {
    const id = dv.getUint16(i + 4);
    const nameField = (bytes[i + 6] + 2) & ~1;
    const sizeAt = i + 6 + nameField;
    if (sizeAt + 4 > bytes.length) break;
    const size = dv.getUint32(sizeAt);
    const dataAt = sizeAt + 4;
    if (dataAt + size > bytes.length) break;
    if (id === 0x0404) {
      let j = dataAt;
      while (j + 5 <= dataAt + size && bytes[j] === 0x1c) {
        const length = dv.getUint16(j + 3);
        if (length & 0x8000 || j + 5 + length > dataAt + size) break;
        const dataset = bytes[j + 2];
        const category = want.location && IPTC_PLACES.has(dataset) ? 'location' : (want.details && IPTC_DETAILS.get(dataset)) || '';
        // A record already blanked says nothing.
        if (bytes[j + 1] === 2 && category && says(bytes.subarray(j + 5, j + 5 + length))) {
          bytes.fill(0x20, j + 5, j + 5 + length);
          removed.add(category);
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
    await guard(state, async () => {
      if (marker === 0xe1 || marker === 0xed || marker === 0xe2) {
        const head = ascii(await r.get(data, Math.min(size, 35)), 0, Math.min(size, 35));
        if (marker === 0xe1 && head.startsWith(JPEG_EXIF)) {
          await scrubTiff(r, data + 6, size - 6, edits, state);
        } else if (marker === 0xe1 && head.startsWith(JPEG_XMP)) {
          const text = await r.copy(data + JPEG_XMP.length, size - JPEG_XMP.length);
          if (!nested) xmp = latin1.decode(text);
          const cleaned = scrubXmpText(text, state.want, state.removed);
          if (cleaned) edits.write(data + JPEG_XMP.length, cleaned);
        } else if (marker === 0xe1 && head.startsWith(JPEG_XMP_EXTENSION)) {
          // Then a 32-byte id, the full length and this part's offset.
          const skip = JPEG_XMP_EXTENSION.length + 40;
          if (size > skip) await scrubXmpAt(r, data + skip, size - skip, edits, state);
        } else if (marker === 0xed && head.startsWith(JPEG_PHOTOSHOP)) {
          const block = await r.copy(data + JPEG_PHOTOSHOP.length, size - JPEG_PHOTOSHOP.length);
          if (scrubPhotoshopBlock(block, state.want, state.removed)) edits.write(data + JPEG_PHOTOSHOP.length, block);
        } else if (marker === 0xe2 && head.startsWith('MPF\0') && !nested) {
          mpf = { base: data + 4, length: size - 4 };
        }
      } else if (marker === 0xfe && state.want.details && size > 0) {
        // A comment, which mostly names the software that saved the picture.
        if (says(await r.get(data, size))) {
          edits.write(data, new Uint8Array(size).fill(0x20));
          state.removed.add('device');
        }
      }
    });
    at = data + size;
  }

  // The further pictures (Multi-Picture Format): a depth map, an HDR gain map, a preview.
  if (mpf) {
    await guard(state, async () => {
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
        await scrubJpeg(r, image.start, image.start + image.size, edits, state, true);
      }
    });
  }

  // A motion photo carries its video after the picture.
  if (xmp) {
    const video = motionPhotoVideo(xmp, r.size);
    if (video) await guard(state, () => scrubMovie(r, video.start, r.size, edits, state));
  }
}

// The images an MPF block lists after the first, with their offsets made absolute.
async function readMpfImages(r, mpf) {
  const head = await r.get(mpf.base, 8);
  const order = ascii(head, 0, 2);
  if (order !== 'II' && order !== 'MM') throw new Damaged('MPF');
  const le = order === 'II';
  const ifd = view(head).getUint32(4, le);
  if (ifd + 2 > mpf.length) throw new Damaged('MPF directory');
  const count = view(await r.get(mpf.base + ifd, 2)).getUint16(0, le);
  if (count > 64 || ifd + 2 + count * 12 > mpf.length) throw new Damaged('MPF directory');
  const table = view(await r.copy(mpf.base + ifd + 2, count * 12));
  for (let i = 0; i < count; i += 1) {
    if (table.getUint16(i * 12, le) !== 0xb002) continue;
    const size = table.getUint32(i * 12 + 4, le);
    const offset = table.getUint32(i * 12 + 8, le);
    if (size % 16 || size > 16 * 64 || offset + size > mpf.length) throw new Damaged('MPF entries');
    const entries = view(await r.copy(mpf.base + offset, size));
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
  const dv = view(h);
  let size = dv.getUint32(0);
  const type = ascii(h, 4, 4);
  let header = 8;
  if (size === 1) {
    if (h.length < 16) throw new Damaged('box');
    size = dv.getUint32(8) * 2 ** 32 + dv.getUint32(12);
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

// What the details take out of a movie's metadata, by box type (© is \xa9): make, model,
// software, encoder, format, requirements and Samsung's own boxes; author, artist, writer,
// owner, and 3GPP's author, copyright and performer; the date and 3GPP's recording year.
const MOVIE_DETAILS = new Map([
  ...['\xa9mak', '\xa9mod', '\xa9swr', '\xa9too', '\xa9enc', '\xa9fmt', '\xa9req', 'smta', 'SDLN'].map((type) => [type, 'device']),
  ...['\xa9aut', '\xa9ART', '\xa9wrt', '\xa9own', 'auth', 'cprt', 'perf'].map((type) => [type, 'people']),
  ...['\xa9day', 'yrrc'].map((type) => [type, 'time']),
]);
// Apple's and Android's keyed items, by what their key names.
const MOVIE_KEYS = [
  [/make|model|software|camera\.identifier|lens|android\.version|android\.manufacturer/i, 'device'],
  [/author|artist|owner|copyright|publisher/i, 'people'],
  [/creationdate/i, 'time'],
  // The id pairing a Live Photo's still with its video.
  [/content\.identifier/i, 'history'],
];

function movieBoxCategory(type, want) {
  if (want.location && (type === '\xa9xyz' || type === 'loci')) return 'location';
  return (want.details && MOVIE_DETAILS.get(type)) || '';
}

function movieKeyCategory(name, want) {
  if (want.location && /location/i.test(name)) return 'location';
  const key = want.details ? MOVIE_KEYS.find(([pattern]) => pattern.test(name)) : null;
  return key ? key[1] : '';
}

// A movie's location: QuickTime's ©xyz and 3GPP's loci boxes, Apple's keyed location
// items, and XMP; with the details its other metadata items and its times. Each found box
// is emptied.
async function scrubMovie(r, from, to, edits, state) {
  for (const box of await readBoxes(r, from, to)) {
    if (box.type === 'moov') await scrubMovieBoxes(r, box, edits, state, 0);
    else if (box.type === 'uuid' && box.end - box.body > 16 && hex(await r.get(box.body, 16)) === XMP_UUID) {
      await scrubXmpAt(r, box.body + 16, box.end - box.body - 16, edits, state);
    }
  }
}

async function scrubMovieBoxes(r, parent, edits, state, depth) {
  const { details } = state.want;
  for (const box of await readBoxes(r, parent.body, parent.end)) {
    const category = movieBoxCategory(box.type, state.want);
    if (category) {
      edits.free(box);
      state.removed.add(category);
    } else if ((box.type === 'udta' || box.type === 'trak' || (box.type === 'mdia' && details)) && depth < 3) {
      await scrubMovieBoxes(r, box, edits, state, depth + 1);
    } else if (box.type === 'meta') {
      await scrubMovieMeta(r, box, edits, state);
    } else if (box.type === 'XMP_') {
      await scrubXmpAt(r, box.body, box.end - box.body, edits, state);
    } else if (details && (box.type === 'mvhd' || box.type === 'tkhd' || box.type === 'mdhd')) {
      await zeroTimes(r, box, edits, state);
    }
  }
}

// The creation and change times that open the movie's, a track's and its media's headers.
// Zero says none; playing never uses them.
async function zeroTimes(r, box, edits, state) {
  const head = await r.get(box.body, Math.min(20, box.end - box.body));
  const width = head[0] === 1 ? 16 : 8;
  if (head[0] > 1 || head.length < 4 + width || !head.subarray(4, 4 + width).some((b) => b)) return;
  edits.zero(box.body + 4, width);
  state.removed.add('time');
}

// A 'meta' box is a full box (four more header bytes) in ISO files, a plain one in QuickTime.
async function metaChildren(r, meta) {
  const peek = meta.end - meta.body >= 8 ? ascii(await r.get(meta.body + 4, 4), 0, 4) : '';
  return readBoxes(r, peek === 'hdlr' ? meta.body : meta.body + 4, meta.end);
}

async function scrubMovieMeta(r, meta, edits, state) {
  const boxes = await metaChildren(r, meta);
  const names = new Map();
  const keys = boxes.find((b) => b.type === 'keys');
  if (keys) {
    const bytes = await r.copy(keys.body, keys.end - keys.body);
    const dv = view(bytes);
    const count = bytes.length >= 8 ? dv.getUint32(4) : 0;
    for (let i = 0, at = 8; i < count && at + 8 <= bytes.length; i += 1) {
      const size = dv.getUint32(at);
      if (size < 8 || at + size > bytes.length) break;
      names.set(i + 1, ascii(bytes, at + 8, size - 8));
      at += size;
    }
  }
  for (const ilst of boxes.filter((b) => b.type === 'ilst')) {
    for (const item of await readBoxes(r, ilst.body, ilst.end)) {
      const index = view(await r.get(item.start + 4, 4)).getUint32(0);
      const category = movieBoxCategory(item.type, state.want) || movieKeyCategory(names.get(index) || '', state.want);
      if (category) {
        edits.free(item);
        state.removed.add(category);
      }
    }
  }
}

// HEIF, HEIC and AVIF keep EXIF and XMP as items, found through the item list and locations.
async function scrubHeif(r, meta, edits, state) {
  const boxes = await readBoxes(r, meta.body + 4, meta.end);
  const iinf = boxes.find((b) => b.type === 'iinf');
  const iloc = boxes.find((b) => b.type === 'iloc');
  if (!iinf || !iloc) return;
  const idat = boxes.find((b) => b.type === 'idat');

  const wanted = new Map();
  const infoHead = await r.get(iinf.body, 1);
  for (const infe of await readBoxes(r, iinf.body + (infoHead[0] === 0 ? 6 : 8), iinf.end)) {
    if (infe.type !== 'infe') continue;
    const bytes = await r.copy(infe.body, infe.end - infe.body);
    const version = bytes[0];
    if (version < 2) continue;
    const dv = view(bytes);
    const idSize = version === 2 ? 2 : 4;
    const id = idSize === 2 ? dv.getUint16(4) : dv.getUint32(4);
    const type = ascii(bytes, 4 + idSize + 2, 4);
    if (type === 'Exif') {
      wanted.set(id, 'exif');
    } else if (type === 'mime') {
      const strings = ascii(bytes, 4 + idSize + 6, bytes.length - (4 + idSize + 6)).split('\0');
      if (strings[1] === 'application/rdf+xml') wanted.set(id, 'xmp');
    }
  }
  if (!wanted.size) return;

  for (const [id, location] of await readItemLocations(r, iloc, idat)) {
    const kind = wanted.get(id);
    if (!kind) continue;
    if (!location) {
      state.failed = true;
      continue;
    }
    await guard(state, async () => {
      if (kind === 'exif') {
        if (location.length < 4) throw new Damaged('EXIF item');
        const skip = view(await r.get(location.offset, 4)).getUint32(0);
        if (4 + skip >= location.length) throw new Damaged('EXIF item');
        await scrubTiff(r, location.offset + 4 + skip, location.length - 4 - skip, edits, state);
      } else {
        await scrubXmpAt(r, location.offset, location.length, edits, state);
      }
    });
  }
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

// PNG text the details take out, by keyword.
const PNG_TEXT = new Map([
  ['Author', 'people'], ['Copyright', 'people'], ['Creation Time', 'time'], ['Software', 'device'],
  ['Source', 'device'], ['Comment', 'device'], ['Disclaimer', 'device'], ['Warning', 'device'],
]);

async function scrubPng(r, edits, state) {
  const { details } = state.want;
  for (let at = 8; at + 12 <= r.size;) {
    const head = await r.get(at, 8);
    const length = view(head).getUint32(0);
    const type = ascii(head, 4, 4);
    const data = at + 8;
    if (data + length + 4 > r.size) throw new Damaged('chunk');
    if (type === 'IEND') break;
    const local = new Edits();
    await guard(state, async () => {
      if (type === 'eXIf') {
        await scrubTiff(r, data, length, local, state);
      } else if (type === 'iTXt' || (details && (type === 'tEXt' || type === 'zTXt'))) {
        await scrubPngText(r, at, type, length, local, state);
      } else if (type === 'tIME' && details && length >= 2) {
        // When the picture was last changed.
        blankChunk(at, length, local);
        state.removed.add('time');
      }
    });
    if (local.list.length) {
      // The chunk's checksum covers its type and data, so it is worked out again.
      const chunk = local.applyTo(await r.copy(at + 4, 4 + length), at + 4);
      const crc = new Uint8Array(4);
      view(crc).setUint32(0, crc32(chunk));
      edits.addAll(local);
      edits.write(data + length, crc);
    }
    at = data + length + 4;
  }
}

// A text chunk: its XMP is cleaned, and with the details the text of the keywords above is
// blanked by spaces. Compressed text cannot be blanked where it is, so that chunk is blanked
// whole, and compressed XMP is unpacked first to see whether anything in it is chosen.
async function scrubPngText(r, at, type, length, edits, state) {
  const data = at + 8;
  const head = await r.get(data, Math.min(length, 80));
  const end = head.indexOf(0);
  if (end < 1) return;
  const xmp = type === 'iTXt' && ascii(head, 0, end) === 'XML:com.adobe.xmp';
  const category = state.want.details && PNG_TEXT.get(ascii(head, 0, end));
  if (!xmp && !category) return;
  const bytes = await r.copy(data, length);
  let textAt = end + 1;
  let compressed = false;
  if (type === 'zTXt') {
    // Then the compression method.
    textAt = end + 2;
    compressed = true;
  } else if (type === 'iTXt') {
    // Then the compression flag and method, the language and the translated keyword.
    compressed = bytes[end + 1] !== 0;
    const language = bytes.indexOf(0, end + 3);
    const translated = language < 0 ? -1 : bytes.indexOf(0, language + 1);
    if (translated < 0) return;
    textAt = translated + 1;
  }
  if (xmp && !compressed) {
    if (length > 22) await scrubXmpAt(r, data + textAt, length - textAt, edits, state);
  } else if (xmp) {
    if (!state.want.details) return;
    const found = new Set();
    if (!scrubXmpText(await inflate(bytes.subarray(textAt)), state.want, found)) return;
    blankChunk(at, length, edits);
    for (const c of found) state.removed.add(c);
  } else if (compressed) {
    blankChunk(at, length, edits);
    state.removed.add(category);
  } else if (says(bytes.subarray(textAt))) {
    edits.write(data + textAt, new Uint8Array(length - textAt).fill(0x20));
    state.removed.add(category);
  }
}

// A chunk turned, in place, into a tEXt chunk of the same length saying nothing: keyword
// Comment, cut short in a chunk too small for it, and spaces.
function blankChunk(at, length, edits) {
  const start = `tEXt${'Comment'.slice(0, length - 1)}`;
  const bytes = new Uint8Array(4 + length).fill(0x20);
  bytes.set(Array.from(start, (c) => c.charCodeAt(0)));
  bytes[start.length] = 0;
  edits.write(at + 4, bytes);
}

// What a zlib stream holds, unpacked in memory.
async function inflate(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const parts = [];
  let size = 0;
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.length;
      if (size > INFLATE_LIMIT) throw new Damaged('too much to unpack');
      parts.push(part.value);
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err instanceof Damaged ? err : new Damaged('not zlib');
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

async function scrubWebp(r, edits, state) {
  const end = Math.min(r.size, 8 + view(await r.get(4, 4)).getUint32(0, true));
  for (let at = 12; at + 8 <= end;) {
    const head = await r.get(at, 8);
    const type = ascii(head, 0, 4);
    const size = view(head).getUint32(4, true);
    const data = at + 8;
    if (data + size > end) throw new Damaged('chunk');
    await guard(state, async () => {
      if (type === 'EXIF') {
        const skip = size > 6 && ascii(await r.get(data, 6), 0, 6) === JPEG_EXIF ? 6 : 0;
        await scrubTiff(r, data + skip, size - skip, edits, state);
      } else if (type === 'XMP ') {
        await scrubXmpAt(r, data, size, edits, state);
      }
    });
    at = data + size + (size & 1);
  }
}

/* ---------- One file ---------- */

const MOVIE_FIRST_BOXES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);

// What kind of file it is: 'photo', 'video' or ''.
async function scrub(r, edits, state) {
  if (r.size < 12) return '';
  const head = await r.copy(0, Math.min(r.size, 16));
  const tag = ascii(head, 0, 4);
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    await scrubJpeg(r, 0, r.size, edits, state);
    return 'photo';
  }
  if (ascii(head, 0, 8) === '\x89PNG\r\n\x1a\n') {
    await scrubPng(r, edits, state);
    return 'photo';
  }
  if (tag === 'RIFF' && ascii(head, 8, 4) === 'WEBP') {
    await scrubWebp(r, edits, state);
    return 'photo';
  }
  if (tag === 'II*\0' || tag === 'MM\0*') {
    await scrubTiff(r, 0, r.size, edits, state, true);
    return 'photo';
  }
  if (!MOVIE_FIRST_BOXES.has(ascii(head, 4, 4))) return '';

  const boxes = await readBoxes(r, 0, r.size);
  const meta = boxes.find((b) => b.type === 'meta');
  const moov = boxes.find((b) => b.type === 'moov');
  if (meta) await scrubHeif(r, meta, edits, state);
  if (moov || boxes.some((b) => b.type === 'uuid')) await scrubMovie(r, 0, r.size, edits, state);
  return moov ? 'video' : 'photo';
}

/**
 * The file without the hidden details chosen in `want`: `location`, where it was taken, and
 * `details`, the camera and software, the people named, its times and its editing history.
 *
 * @returns {Promise<{ file: File, kind: string, removed: string[], failed: boolean }>}
 *   `file` is the same object when nothing was found. `kind`: 'photo', 'video' or ''.
 *   `removed`: what was found and taken out, of 'location', 'device', 'people', 'time' and
 *   'history', in that order. `failed`: a photo or video whose structure could not be read
 *   in full, so something chosen may be left in it.
 */
export async function cleanMedia(file, want) {
  const r = new Reader(file);
  const edits = new Edits();
  const state = { want, failed: false, removed: new Set() };
  let kind = '';
  try {
    kind = await scrub(r, edits, state);
  } catch (err) {
    if (!(err instanceof Damaged)) throw err;
    state.failed = true;
    kind = 'photo';
  }
  const removed = CATEGORIES.filter((category) => state.removed.has(category));
  if (!edits.list.length) return { file, kind, removed, failed: state.failed };
  return { file: edits.applyToFile(file), kind, removed, failed: state.failed };
}

/** cleanMedia() for many files, a few at a time, in their order. */
export async function cleanMediaFiles(files, want) {
  const results = new Array(files.length);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const i = next;
      next += 1;
      try {
        results[i] = await cleanMedia(files[i], want);
      } catch {
        results[i] = { file: files[i], kind: '', removed: [], failed: true };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker));
  return results;
}
