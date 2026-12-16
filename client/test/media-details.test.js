// Hidden details of photos and videos, removed before sending (client/media-details.js).
// Every file here is built byte by byte with a known location and known details in it; each
// check finds the chosen ones gone, everything else the same, and the file still well-formed.

import { cleanMedia, cleanMediaFiles, scrubXmpText } from '../media-details.js';

function check(ok, message) {
  if (!ok) throw new Error(`FAIL: ${message}`);
}

const LOCATION = { location: true, details: false };
const DETAILS = { location: false, details: true };
const BOTH = { location: true, details: true };
const ALL = ['location', 'device', 'people', 'time', 'history'];

const enc = new TextEncoder();
const text = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function concat(parts) {
  const arrays = parts.map((p) => (typeof p === 'string' ? text(p) : p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of arrays) {
    out.set(a, at);
    at += a.length;
  }
  return out;
}

const u16 = (v, le = false) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, le); return b; };
const u32 = (v, le = false) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, le); return b; };
const utf16 = (s) => concat([...Array.from(s, (c) => u16(c.charCodeAt(0), true)), [0, 0]]);

function find(bytes, needle) {
  const n = typeof needle === 'string' ? text(needle) : needle;
  outer: for (let i = 0; i + n.length <= bytes.length; i += 1) {
    for (let j = 0; j < n.length; j += 1) if (bytes[i + j] !== n[j]) continue outer;
    return i;
  }
  return -1;
}

const bytesOf = async (file) => new Uint8Array(await file.arrayBuffer());
const zeros = (bytes, from, length) => bytes.subarray(from, from + length).every((b) => b === 0);

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// The location in every file: 52°31'12.34"N 13°24'18.90"E, 34 m. The numerators are unusual
// enough that finding them anywhere means the coordinates are still there.
const LAT = [[0x5201a5a5, 1], [0x3101a5a5, 1], [0x1234a5a5, 100]];
const LON = [[0x1301b4b4, 1], [0x2401b4b4, 1], [0x1890b4b4, 100]];
const ISO6709 = '+52.5200+013.4050+034.000/';
const PLACE = 'Kreuzberg';

// The details, each as unusual.
const MAKE = 'Ephermake';
const MODEL = 'Ephermodel X1';
const SERIAL = 'SN-4417-';
const ARTIST = 'Jane Ephertest';
const DATE = '2031:04:05 06:07:08';
const UNIQUE_ID = 'e9a1c3f7e9a1c3f7e9a1c3f7e9a1c3f7';
const MAKER_NOTE = concat(['EpherNote\0', `${SERIAL}NOTE`, new Uint8Array(20).fill(0x5a)]);
const THUMBNAIL = concat([[0xff, 0xd8], 'THUMB-of-the-uncropped-picture', [0xff, 0xd9]]);
// Kept: a caption, a colour profile, an exposure time.
const CAPTION = 'A caption to keep';
const ICC = concat(['ICC-profile-to-keep', new Uint8Array(13).fill(0x3c)]);
const EXPOSURE = [[0x0001a5e1, 0x7d00]];

// What of each kind of detail the files hold, as found in their bytes.
const MARKS = {
  device: [MAKE, MODEL, SERIAL, 'EpherNote', 'Ephera test'],
  people: [ARTIST, utf16(ARTIST)],
  time: [DATE, '2031-04-05', '20310405'],
  history: [UNIQUE_ID],
};

// The marks of `categories` still found in `bytes`.
function left(bytes, categories) {
  return categories.flatMap((c) => MARKS[c] || []).filter((mark) => find(bytes, mark) >= 0)
    .map((mark) => (typeof mark === 'string' ? mark : 'UTF-16 artist'));
}

const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const ASCII = 2;
const BYTE = 1;
const UNDEFINED = 7;

function rationals(list, le) {
  return concat(list.flatMap(([n, d]) => [u32(n, le), u32(d, le)]));
}

// A TIFF block. The first directory holds the orientation, the software that made it, maybe
// XMP and maybe a pointer to a GPS directory with latitude, longitude and altitude, and a
// second directory follows (where a thumbnail would be). With `details`: the camera, people
// and times as well, a caption and colour profile to keep, an EXIF directory with more of
// them and a maker note, and a thumbnail in the second directory. `second: false` leaves the
// second directory out, `software: false` the software; `extra` adds entries to the first.
function tiff({ le = true, gps = true, xmp = null, details = false, second = true, software = true, extra = [] } = {}) {
  const string = (tag, value) => ({ tag, type: ASCII, count: value.length + 1, bytes: text(`${value}\0`) });
  const gpsEntries = [
    { tag: 0, type: BYTE, count: 4, bytes: [2, 3, 0, 0] },
    { tag: 1, type: ASCII, count: 2, bytes: text('N\0') },
    { tag: 2, type: RATIONAL, count: 3, bytes: rationals(LAT, le) },
    { tag: 3, type: ASCII, count: 2, bytes: text('E\0') },
    { tag: 4, type: RATIONAL, count: 3, bytes: rationals(LON, le) },
    { tag: 6, type: RATIONAL, count: 1, bytes: rationals([[0x34a5c3c3, 1]], le) },
  ];
  const exifEntries = [
    { tag: 0x829a, type: RATIONAL, count: 1, bytes: rationals(EXPOSURE, le) },
    string(0x9003, DATE),
    string(0x9004, DATE),
    string(0x9011, '+02:00'),
    string(0x9291, '417'),
    { tag: 0x927c, type: UNDEFINED, count: MAKER_NOTE.length, bytes: MAKER_NOTE },
    { tag: 0xa001, type: SHORT, count: 1, bytes: concat([u16(1, le), [0, 0]]) },
    string(0xa420, UNIQUE_ID),
    string(0xa430, ARTIST),
    string(0xa431, `${SERIAL}BODY`),
    string(0xa433, MAKE),
    string(0xa434, `${MODEL} lens`),
    string(0xa435, `${SERIAL}LENS`),
  ];
  const first = [
    { tag: 0x0112, type: SHORT, count: 1, bytes: concat([u16(6, le), [0, 0]]) },
    ...(software ? [{ tag: 0x0131, type: ASCII, count: 12, bytes: text('Ephera test\0') }] : []),
    ...extra,
  ];
  if (details) {
    first.push(
      string(0x010e, CAPTION),
      string(0x010f, MAKE),
      string(0x0110, MODEL),
      string(0x0132, DATE),
      string(0x013b, ARTIST),
      string(0x8298, `(c) ${ARTIST}`),
      { tag: 0x8773, type: UNDEFINED, count: ICC.length, bytes: ICC },
      { tag: 0x9c9d, type: BYTE, count: utf16(ARTIST).length, bytes: utf16(ARTIST) },
      { tag: 0x8769, type: LONG, count: 1, directory: exifEntries },
    );
  }
  if (xmp) first.push({ tag: 700, type: BYTE, count: xmp.length, bytes: xmp });
  if (gps) first.push({ tag: 0x8825, type: LONG, count: 1, directory: gpsEntries });
  first.sort((a, b) => a.tag - b.tag);

  const buf = new Uint8Array(16384);
  const dv = new DataView(buf.buffer);
  buf.set(le ? [0x49, 0x49, 0x2a, 0] : [0x4d, 0x4d, 0, 0x2a]);
  dv.setUint32(4, 8, le);
  // The directories' tables first, then the values too long to sit in them.
  const directories = [first, ...first.filter((e) => e.directory).map((e) => e.directory)];
  const places = new Map();
  let at = 8;
  for (const entries of directories) {
    places.set(entries, at);
    at += 2 + entries.length * 12 + 4;
  }
  let dataAt = at;
  const writeDirectory = (entries) => {
    const start = places.get(entries);
    dv.setUint16(start, entries.length, le);
    entries.forEach((e, i) => {
      const p = start + 2 + i * 12;
      dv.setUint16(p, e.tag, le);
      dv.setUint16(p + 2, e.type, le);
      dv.setUint32(p + 4, e.count, le);
      if (e.directory) {
        dv.setUint32(p + 8, places.get(e.directory), le);
      } else if (e.bytes.length <= 4) {
        buf.set(e.bytes, p + 8);
      } else {
        dv.setUint32(p + 8, dataAt, le);
        buf.set(e.bytes, dataAt);
        dataAt += e.bytes.length + (e.bytes.length & 1);
      }
    });
    dv.setUint32(start + 2 + entries.length * 12, 0, le);
  };
  directories.forEach(writeDirectory);
  if (!second) return buf.slice(0, dataAt);
  // The second directory, after everything else: empty, or a JPEG thumbnail's.
  const secondAt = dataAt;
  dv.setUint32(8 + 2 + first.length * 12, secondAt, le);
  if (!details) return buf.slice(0, secondAt + 6);
  const thumbnail = [
    { tag: 0x0103, type: SHORT, count: 1, bytes: concat([u16(6, le), [0, 0]]) },
    { tag: 0x0201, type: LONG, count: 1, bytes: u32(secondAt + 42, le) },
    { tag: 0x0202, type: LONG, count: 1, bytes: u32(THUMBNAIL.length, le) },
  ];
  places.set(thumbnail, secondAt);
  writeDirectory(thumbnail);
  buf.set(THUMBNAIL, secondAt + 42);
  return buf.slice(0, secondAt + 42 + THUMBNAIL.length);
}

// Where the entry for `tag` sits in the directory at `ifd` of a TIFF block at `base`.
function entryOf(bytes, base, ifd, tag) {
  const le = bytes[base] === 0x49;
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  for (let i = 0, n = dv.getUint16(base + ifd, le); i < n; i += 1) {
    const at = base + ifd + 2 + i * 12;
    if (dv.getUint16(at, le) === tag) return { at, value: dv.getUint32(at + 8, le), le, dv };
  }
  return null;
}

// The tags of the directory at `ifd` and the next one's offset, read independently.
function readDirectory(bytes, base, ifd) {
  const le = bytes[base] === 0x49;
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const count = dv.getUint16(base + ifd, le);
  const tags = [];
  for (let i = 0; i < count; i += 1) tags.push(dv.getUint16(base + ifd + 2 + i * 12, le));
  return { tags, next: dv.getUint32(base + ifd + 2 + count * 12, le) };
}

// The tags of a TIFF block's first directory, and the orientation, read independently.
function readFirstDirectory(bytes, base) {
  const le = bytes[base] === 0x49;
  const ifd = new DataView(bytes.buffer, bytes.byteOffset).getUint32(base + 4, le);
  const dir = readDirectory(bytes, base, ifd);
  const orientation = entryOf(bytes, base, ifd, 0x0112);
  return { ...dir, orientation: orientation && orientation.dv.getUint16(orientation.at + 8, le), ifd };
}

// The tags of a TIFF block's EXIF directory.
function readExifDirectory(bytes, base) {
  const first = readFirstDirectory(bytes, base);
  return readDirectory(bytes, base, entryOf(bytes, base, first.ifd, 0x8769).value).tags;
}

const hexTags = (tags) => tags.map((t) => t.toString(16)).join();

function coordinatesGone(bytes) {
  for (const le of [true, false]) {
    for (const [n] of [...LAT, ...LON, [0x34a5c3c3]]) {
      if (find(bytes, u32(n, le)) >= 0) return false;
    }
    // The GPS directory itself: its entry saying north.
    if (find(bytes, concat([u16(1, le), u16(ASCII, le), u32(2, le), 'N\0\0\0'])) >= 0) return false;
  }
  return find(bytes, ISO6709) < 0 && find(bytes, 'GPS') < 0 && find(bytes, PLACE) < 0;
}

// The checks for the details of the first directory, EXIF and thumbnail of a TIFF block at
// `base`, after all of them went: what stays, and that the maker note and thumbnail are zeros.
function checkTiffDetailsGone(name, before, out, base) {
  const dir = readFirstDirectory(out, base);
  check(hexTags(dir.tags) === hexTags([0x010e, 0x0112, 0x8769, 0x8773]), `${name}: first directory keeps caption, orientation, EXIF and colour profile`);
  check(dir.orientation === 6, `${name}: orientation kept`);
  check(hexTags(readExifDirectory(out, base)) === hexTags([0x829a, 0xa001]), `${name}: EXIF keeps exposure and colour space`);
  check(find(out, rationals(EXPOSURE, out[base] === 0x49)) >= 0 && find(out, ICC) >= 0 && find(out, CAPTION) >= 0, `${name}: exposure, colour profile and caption kept`);
  check(zeros(out, find(before, MAKER_NOTE), MAKER_NOTE.length), `${name}: maker note zeroed`);
  check(dir.next === 0, `${name}: thumbnail unlinked`);
  check(zeros(out, find(before, THUMBNAIL), THUMBNAIL.length), `${name}: thumbnail zeroed`);
}

const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
 xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
 exif:GPSLatitude="52,31.2057N" exif:GPSLongitude='13,24.3150E' xmp:CreatorTool="Ephera test" photoshop:City="${PLACE}">
 <exif:GPSAltitude>34/1</exif:GPSAltitude>
 <exif:GPSAreaInformation/>
 <Iptc4xmpExt:LocationCreated><rdf:Bag><rdf:li Iptc4xmpExt:City="${PLACE}"/></rdf:Bag></Iptc4xmpExt:LocationCreated>
 <xmp:Rating>5</xmp:Rating>
</rdf:Description></rdf:RDF></x:xmpmeta>`;

// XMP with every kind of detail, a place, and what has to keep working: an HDR gain map, a
// panorama, a title, keywords and a headline in UTF-8 whose bytes include 0x80 to 0x9f.
const XMP_DETAILED = enc.encode(`<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
 xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#" xmlns:stRef="http://ns.adobe.com/xap/1.0/sType/ResourceRef#"
 xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" xmlns:exif="http://ns.adobe.com/exif/1.0/"
 xmlns:aux="http://ns.adobe.com/exif/1.0/aux/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
 xmlns:xmpRights="http://ns.adobe.com/xap/1.0/rights/" xmlns:Iptc4xmpCore="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/"
 xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" xmlns:GPano="http://ns.google.com/photos/1.0/panorama/"
 xmp:CreateDate="2031-04-05T06:07:08" xmp:CreatorTool="Ephera test" tiff:Make="${MAKE}" aux:SerialNumber="${SERIAL}AUX"
 xmpMM:DocumentID="xmp.did:${UNIQUE_ID}" xmpRights:Marked="True" photoshop:DateCreated='2031-04-05'
 exif:GPSLatitude="52,31.2057N" hdrgm:Version="1.0" GPano:ProjectionType="equirectangular" xmp:Rating="5">
 <dc:creator><rdf:Seq><rdf:li>${ARTIST}</rdf:li></rdf:Seq></dc:creator>
 <dc:rights><rdf:Alt><rdf:li xml:lang="x-default">(c) ${ARTIST}</rdf:li></rdf:Alt></dc:rights>
 <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${CAPTION}</rdf:li></rdf:Alt></dc:title>
 <dc:subject><rdf:Bag><rdf:li>keyword-to-keep</rdf:li></rdf:Bag></dc:subject>
 <xmpMM:History><rdf:Seq><rdf:li stEvt:action="saved" stEvt:when="2031-04-05T06:07:08" stEvt:softwareAgent="Ephera test"/></rdf:Seq></xmpMM:History>
 <xmpMM:DerivedFrom stRef:documentID="xmp.did:${UNIQUE_ID}"/>
 <photoshop:DocumentAncestors><rdf:Bag><rdf:li>${UNIQUE_ID}</rdf:li></rdf:Bag></photoshop:DocumentAncestors>
 <Iptc4xmpCore:CreatorContactInfo Iptc4xmpCore:CiEmailWork="${ARTIST}@example.org"/>
 <photoshop:Headline>Über – “kept” ŸŠ</photoshop:Headline>
 <exif:GPSAltitude>34/1</exif:GPSAltitude>
</rdf:Description></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>`);

// What the detailed XMP must keep.
const XMP_KEPT = ['hdrgm:Version="1.0"', 'GPano:ProjectionType="equirectangular"', 'xmp:Rating="5"', CAPTION, 'keyword-to-keep', 'xmlns:xmpMM=', enc.encode('Über – “kept” ŸŠ')];

// Every element closed in order, in valid UTF-8: what a reader needs from the blanks.
function wellFormed(bytes) {
  let s;
  try {
    s = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  const open = [];
  for (const m of s.matchAll(/<(\/?)([^\s/>?!]+)[^>]*?(\/?)>/g)) {
    if (m[1] && open.pop() !== m[2]) return false;
    if (!m[1] && !m[3]) open.push(m[2]);
  }
  return open.length === 0;
}

/* ---------- builders ---------- */

const segment = (marker, payload) => concat([[0xff, marker], u16(payload.length + 2), payload]);
const SCAN = concat([[0xff, 0xda], u16(8), [1, 1, 0, 0, 0x3f, 0], [0x11, 0x22, 0xff, 0x00, 0x33, 0x44], [0xff, 0xd9]]);
const ICC_SEGMENT = segment(0xe2, concat(['ICC_PROFILE\0', [1, 1], ICC]));

function photoshopIptc({ details = false } = {}) {
  const record = (dataset, value) => concat([[0x1c, 2, dataset], u16(value.length), value]);
  const records = [record(5, 'Holiday'), record(90, PLACE), record(101, 'Germany')];
  if (details) {
    records.push(record(55, '20310405'), record(65, 'Ephera test'), record(80, ARTIST), record(116, `(c) ${ARTIST}`), record(120, CAPTION));
  }
  const iim = concat(records);
  return concat(['Photoshop 3.0\0', '8BIM', u16(0x0404), [0, 0], u32(iim.length), iim, iim.length & 1 ? [0] : []]);
}

function jpeg({ le = true, extra = [], details = false } = {}) {
  return concat([
    [0xff, 0xd8],
    segment(0xe1, concat(['Exif\0\0', tiff({ le, details })])),
    segment(0xe1, details ? concat(['http://ns.adobe.com/xap/1.0/\0', XMP_DETAILED]) : concat(['http://ns.adobe.com/xap/1.0/\0', XMP])),
    segment(0xed, photoshopIptc({ details })),
    ...(details ? [ICC_SEGMENT, segment(0xfe, text('Saved by Ephera test'))] : []),
    ...extra,
    SCAN,
  ]);
}

// A JPEG with a second picture listed in its MPF block, which has a location of its own.
function jpegWithMpf({ details = false } = {}) {
  const second = concat([[0xff, 0xd8], segment(0xe1, concat(['Exif\0\0', tiff({ le: false, details })])), SCAN]);
  const build = (primarySize, secondOffset) => {
    const mpf = concat([
      'MPF\0', [0x4d, 0x4d, 0, 0x2a], u32(8), u16(1),
      u16(0xb002), u16(7), u32(32), u32(28), u32(0),
      [0, 0], u32(0x20000), u32(primarySize), u32(0), u32(0),
      u32(0x20000), u32(second.length), u32(secondOffset), u32(0),
    ]);
    return segment(0xe2, mpf);
  };
  const probe = jpeg({ extra: [build(0, 0)] });
  const mpfBase = find(probe, 'MPF\0') + 4;
  const primary = jpeg({ extra: [build(probe.length, probe.length - mpfBase)] });
  return concat([primary, second]);
}

const box = (type, ...parts) => {
  const payload = concat(parts);
  return concat([u32(payload.length + 8), typeof type === 'string' ? text(type) : type, payload]);
};

// The times in a movie's headers, unusual enough to find.
const TIME = 0xe1a5c3f0;

function movie({ details = false } = {}) {
  const key = (name) => concat([u32(name.length + 8), 'mdta', name]);
  const data = (value) => box('data', u32(1), u32(0), value);
  const quicktimeText = (type, value) => box(type, u16(value.length), u16(0x15c7), value);
  if (!details) {
    return concat([
      box('ftyp', 'isom', u32(0x200), 'isommp41'),
      box('moov',
        box('mvhd', new Uint8Array(100)),
        box('udta',
          box('\xa9xyz', u16(ISO6709.length), u16(0x15c7), ISO6709),
          box('\xa9mak', u16(5), u16(0x15c7), 'Ephra'),
          // 3GPP: name, role, then longitude, latitude and altitude as 16.16 numbers.
          box('loci', u32(0), u16(0x15c7), `${PLACE}\0`, [0], u32(LON[0][0]), u32(LAT[0][0]), u32(0x34a5c3c3), 'Earth\0', '\0')),
        box('meta',
          box('hdlr', u32(0), u32(0), 'mdta', new Uint8Array(12), [0]),
          box('keys', u32(0), u32(2), key('com.apple.quicktime.location.ISO6709'), key('com.apple.quicktime.make')),
          box('ilst', box(u32(1), data(ISO6709)), box(u32(2), data('Apple'))))),
      box('mdat', new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1])),
    ]);
  }
  // A header box: version and flags, the creation and change times (32 or 64 bits), the rest.
  const header = (type, version, rest) => box(type, [version, 0, 0, 0],
    version ? concat([u32(0), u32(TIME), u32(0), u32(TIME)]) : concat([u32(TIME), u32(TIME)]), rest);
  const names = ['location.ISO6709', 'make', 'model', 'software', 'creationdate', 'content.identifier', 'author', 'title'];
  const values = [ISO6709, MAKE, MODEL, 'Ephera test', DATE, UNIQUE_ID, ARTIST, CAPTION];
  return concat([
    box('ftyp', 'qt  ', u32(0x200), 'qt  '),
    box('moov',
      header('mvhd', 0, new Uint8Array(88)),
      box('trak',
        header('tkhd', 1, new Uint8Array(76)),
        box('mdia',
          header('mdhd', 0, concat([u32(600), u32(1200), u16(0x55c4), u16(0)])),
          box('hdlr', u32(0), u32(0), 'vide', new Uint8Array(12), 'Video\0'))),
      box('udta',
        quicktimeText('\xa9xyz', ISO6709),
        quicktimeText('\xa9mak', MAKE),
        quicktimeText('\xa9mod', MODEL),
        quicktimeText('\xa9day', DATE),
        quicktimeText('\xa9ART', ARTIST),
        quicktimeText('\xa9nam', CAPTION),
        box('cprt', u32(0), u16(0x15c7), `(c) ${ARTIST}\0`),
        box('smta', u32(0), box('mdln', `${SERIAL}CAM`)),
        box('SDLN', 'SEQ_PLAY'),
        box('meta', u32(0),
          box('hdlr', u32(0), u32(0), 'mdir', 'appl', new Uint8Array(9)),
          box('ilst', box('\xa9too', data('Ephera test encoder')), box('\xa9nam', data(CAPTION))))),
      box('meta',
        box('hdlr', u32(0), u32(0), 'mdta', new Uint8Array(12), [0]),
        box('keys', u32(0), u32(names.length + 1), ...names.map((n) => key(`com.apple.quicktime.${n}`)), key('com.android.capture.fps')),
        box('ilst', ...values.map((v, i) => box(u32(i + 1), data(v))), box(u32(names.length + 1), data('240.0'))))),
    box('mdat', new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1])),
  ]);
}

// Whether the boxes of a movie still nest exactly: every container's children fill it.
function boxesHold(bytes, from = 0, to = bytes.length, depth = 0) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  let at = from;
  while (at < to) {
    const size = dv.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (size < 8 || at + size > to) return false;
    if (['moov', 'trak', 'mdia', 'udta', 'ilst'].includes(type) && depth < 4 && !boxesHold(bytes, at + 8, at + size, depth + 1)) return false;
    at += size;
  }
  return at === to;
}

// A motion photo: a JPEG whose XMP says a video of N bytes follows it, in Google's container
// directory or, as older phones wrote it, as the video's distance from the end.
function motionPhoto({ micro = false, details = false } = {}) {
  const video = movie({ details });
  const xmp = micro
    ? `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description
 xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" GCamera:MicroVideo="1" GCamera:MicroVideoVersion="1"
 GCamera:MicroVideoOffset="${video.length}"/></rdf:RDF></x:xmpmeta>`
    : `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description
 xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/"
 xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:CreateDate="2031-04-05T06:07:08">
 <Container:Directory><rdf:Seq>
 <rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/></rdf:li>
 <rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${video.length}" Item:Padding="0"/></rdf:li>
 </rdf:Seq></Container:Directory></rdf:Description></rdf:RDF></x:xmpmeta>`;
  const picture = concat([[0xff, 0xd8], segment(0xe1, concat(['http://ns.adobe.com/xap/1.0/\0', xmp])), SCAN]);
  return { bytes: concat([picture, video]), pictureLength: picture.length };
}

// HEIC, or AVIF with `brand: 'avif'`: the same boxes, another codec.
function heic({ details = false, brand = 'heic' } = {}) {
  const exif = concat([u32(6), 'Exif\0\0', tiff({ le: false, details })]);
  const xmp = details ? XMP_DETAILED : new Uint8Array(0);
  const build = (offset) => concat([
    box('ftyp', brand, u32(0), `mif1${brand}`),
    box('meta', u32(0),
      box('hdlr', u32(0), u32(0), 'pict', new Uint8Array(12), [0]),
      box('iinf', u32(0), u16(details ? 3 : 2),
        box('infe', [2, 0, 0, 0], u16(1), u16(0), brand === 'avif' ? 'av01' : 'hvc1', [0]),
        box('infe', [2, 0, 0, 0], u16(2), u16(0), 'Exif', [0]),
        ...(details ? [box('infe', [2, 0, 0, 0], u16(3), u16(0), 'mime', [0], 'application/rdf+xml\0')] : [])),
      box('iloc', [1, 0, 0, 0], [0x44, 0x00], u16(details ? 2 : 1),
        u16(2), u16(0), u16(0), u16(1), u32(offset), u32(exif.length),
        ...(details ? [u16(3), u16(0), u16(0), u16(1), u32(offset + exif.length), u32(xmp.length)] : []))),
    box('mdat', exif, xmp),
  ]);
  const probe = build(0);
  return build(probe.length - exif.length - xmp.length);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

const chunk = (type, data) => concat([u32(data.length), type, data, u32(crc32(concat([type, data])))]);
const IHDR = chunk('IHDR', concat([u32(1), u32(1), [8, 2, 0, 0, 0]]));
const IDAT = chunk('IDAT', new Uint8Array([0x78, 0x9c, 0x63, 0x60, 0x60, 0x60, 0, 0, 0, 4, 0, 1]));
const IEND = chunk('IEND', new Uint8Array(0));

function png() {
  return concat([
    PNG_SIGNATURE,
    IHDR,
    chunk('eXIf', tiff({ le: false })),
    chunk('iTXt', concat(['XML:com.adobe.xmp\0', [0, 0], '\0', '\0', XMP])),
    IDAT,
    IEND,
  ]);
}

// A PNG with details in EXIF, in plain, compressed and international text, in compressed
// XMP and in its last-changed time, and a title to keep.
async function pngDetailed() {
  return concat([
    PNG_SIGNATURE,
    IHDR,
    chunk('eXIf', tiff({ le: false, details: true })),
    chunk('tEXt', concat(['Title\0', CAPTION])),
    chunk('tEXt', 'Software\0Ephera test'),
    chunk('tEXt', `Creation Time\0${DATE}`),
    chunk('zTXt', concat(['Author\0', [0], await deflate(text(ARTIST))])),
    chunk('iTXt', concat(['Copyright\0', [0, 0], 'en\0', 'Urheberrecht\0', `(c) ${ARTIST}`])),
    chunk('iTXt', concat(['XML:com.adobe.xmp\0', [1, 0], '\0', '\0', await deflate(XMP_DETAILED)])),
    chunk('tIME', [0x07, 0xef, 4, 5, 6, 7, 8]),
    IDAT,
    IEND,
  ]);
}

// Each chunk's checksum, as a reader checks it.
function pngChecksumsHold(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  for (let at = 8; at < bytes.length;) {
    const length = dv.getUint32(at);
    const stored = dv.getUint32(at + 8 + length);
    if (crc32(bytes.subarray(at + 4, at + 8 + length)) !== stored) return false;
    at += 12 + length;
  }
  return true;
}

// The chunks of a PNG: type, and the keyword of a text chunk.
function pngChunks(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const chunks = [];
  for (let at = 8; at < bytes.length;) {
    const length = dv.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + length);
    chunks.push({ type, keyword: type.endsWith('Xt') ? String.fromCharCode(...data.subarray(0, data.indexOf(0))) : '', data });
    at += 12 + length;
  }
  return chunks;
}

function webp({ details = false } = {}) {
  const part = (type, data) => concat([type, u32(data.length, true), data, data.length & 1 ? [0] : []]);
  const body = concat([
    'WEBP',
    part('VP8X', new Uint8Array([0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    part('VP8 ', new Uint8Array([1, 2, 3, 4, 5, 6])),
    part('EXIF', concat(['Exif\0\0', tiff({ details })])),
    part('XMP ', details ? XMP_DETAILED : text(XMP)),
  ]);
  return concat(['RIFF', u32(body.length, true), body]);
}

/* ---------- checks ---------- */

// The file kept its size, lost what was chosen (each detail of the categories removed), and
// differs only inside `metadata` ranges. Cleaned again, as when a cleaned file is sent on,
// nothing more is found and nothing changes.
async function cleaned(name, bytes, { kind = 'photo', metadata = [], want = LOCATION, removed = ['location'] } = {}) {
  const original = new File([bytes], name, { type: 'application/octet-stream', lastModified: 1234 });
  const result = await cleanMedia(original, want);
  check(result.removed.join() === removed.join() && !result.failed && result.kind === kind, `${name}: removed ${result.removed}, failed ${result.failed}, ${result.kind}`);
  check(result.file !== original && result.file.name === name && result.file.lastModified === 1234, `${name}: name and date kept`);
  const out = await bytesOf(result.file);
  check(out.length === bytes.length, `${name}: same size`);
  if (want.location) check(coordinatesGone(out), `${name}: no location left`);
  else check(!coordinatesGone(out), `${name}: location kept when not chosen`);
  const remaining = left(out, removed);
  check(!remaining.length, `${name}: details left: ${remaining}`);
  for (let i = 0; i < bytes.length; i += 1) {
    if (out[i] !== bytes[i] && !metadata.some(([from, to]) => i >= from && i < to)) {
      throw new Error(`FAIL: ${name}: byte ${i} changed outside the metadata`);
    }
  }
  const again = await cleanMedia(result.file, want);
  check(again.file === result.file && !again.removed.length && !again.failed, `${name}: cleaned again: removed ${again.removed}, failed ${again.failed}`);
  return out;
}

async function testJpeg() {
  for (const le of [true, false]) {
    const bytes = jpeg({ le });
    const scan = find(bytes, [0xff, 0xda]);
    const out = await cleaned(`photo-${le ? 'II' : 'MM'}.jpg`, bytes, { metadata: [[0, scan]] });
    const dir = readFirstDirectory(out, 12);
    check(dir.tags.join() === [0x0112, 0x0131].join(), 'JPEG: the first directory holds the same tags but GPS');
    check(dir.next > 0 && dir.next === readFirstDirectory(bytes, 12).next, 'JPEG: the thumbnail directory still reachable');
    check(dir.tags.includes(0x0131) && dir.orientation === 6, 'JPEG: the rest of EXIF kept, the orientation too');
    check(find(out, 'Holiday') >= 0 && find(out, 'Germany') < 0, 'JPEG: IPTC place gone, the rest kept');
    check(find(out, 'xmp:CreatorTool="Ephera test"') >= 0 && find(out, '<xmp:Rating>5</xmp:Rating>') >= 0, 'JPEG: the rest of XMP kept');
    check(find(out, '<x:xmpmeta') >= 0 && find(out, '</x:xmpmeta>') >= 0, 'JPEG: XMP still whole');
  }
}

async function testJpegDetails() {
  for (const le of [true, false]) {
    const name = `details-${le ? 'II' : 'MM'}.jpg`;
    const bytes = jpeg({ le, details: true });
    const scan = find(bytes, [0xff, 0xda]);
    const out = await cleaned(name, bytes, { want: BOTH, removed: ALL, metadata: [[0, scan]] });
    checkTiffDetailsGone(name, bytes, out, 12);
    check(find(out, ICC_SEGMENT) >= 0, `${name}: colour profile segment kept`);
    check(find(out, 'Holiday') >= 0 && find(out, CAPTION) >= 0 && find(out, 'Germany') < 0, `${name}: IPTC caption kept, place and details gone`);
    check(find(out, 'Saved by') < 0 && find(out, [0xff, 0xfe]) > 0, `${name}: comment blanked, its segment kept`);
    const xmp = out.subarray(find(out, '<?xpacket begin'), find(out, '<?xpacket end') + 19);
    check(wellFormed(xmp) && XMP_KEPT.every((s) => find(xmp, s) >= 0), `${name}: XMP well-formed, the rest of it kept`);
  }

  // Only the details: the location stays.
  const bytes = jpeg({ details: true });
  const out = await cleaned('details-only.jpg', bytes, { want: DETAILS, removed: ['device', 'people', 'time', 'history'], metadata: [[0, find(bytes, [0xff, 0xda])]] });
  check(readFirstDirectory(out, 12).tags.includes(0x8825) && find(out, 'Germany') >= 0, 'details only: GPS and IPTC place kept');

  // Only the location, as before: every detail stays.
  const kept = await cleaned('location-only.jpg', bytes, { metadata: [[0, find(bytes, [0xff, 0xda])]] });
  check(left(kept, ['device', 'people', 'time', 'history']).length === left(bytes, ['device', 'people', 'time', 'history']).length, 'location only: every detail kept');
  check(readFirstDirectory(kept, 12).next === readFirstDirectory(bytes, 12).next && find(kept, THUMBNAIL) >= 0, 'location only: thumbnail kept');
  check(find(kept, 'Saved by Ephera test') >= 0 && find(kept, MAKER_NOTE) >= 0, 'location only: comment and maker note kept');

  // EXIF whose first directory held only a make and GPS: it is left empty, and found empty,
  // not damaged, when cleaned again.
  const block = tiff({ software: false, second: false });
  const orientation = entryOf(block, 0, 8, 0x0112);
  orientation.dv.setUint16(orientation.at, 0x010f, orientation.le);
  const emptied = concat([[0xff, 0xd8], segment(0xe1, concat(['Exif\0\0', block])), SCAN]);
  const empty = await cleaned('emptied.jpg', emptied, { want: BOTH, removed: ['location', 'device'], metadata: [[0, find(emptied, SCAN)]] });
  check(!readFirstDirectory(empty, 12).tags.length, 'emptied: no entries left in the first directory');
}

async function testMpf() {
  const bytes = jpegWithMpf();
  const out = await cleaned('mpf.jpg', bytes, { metadata: [[0, bytes.length]] });
  const second = find(out.subarray(1), [0xff, 0xd8]) + 1;
  check(!readFirstDirectory(out, second + 12).tags.includes(0x8825), 'MPF: second picture has no GPS pointer');
  check(find(out, SCAN) >= 0, 'MPF: pictures intact');

  const detailed = jpegWithMpf({ details: true });
  const all = await cleaned('mpf-details.jpg', detailed, { want: BOTH, removed: ALL, metadata: [[0, detailed.length]] });
  checkTiffDetailsGone('MPF second picture', detailed, all, find(all.subarray(1), [0xff, 0xd8]) + 13);
}

async function testMotionPhoto() {
  for (const micro of [false, true]) {
    const { bytes, pictureLength } = motionPhoto({ micro });
    const out = await cleaned(micro ? 'micro.jpg' : 'motion.jpg', bytes, { metadata: [[pictureLength, bytes.length]] });
    check(find(out, 'Ephra') >= 0 && find(out, 'Apple') >= 0, 'motion photo: other video metadata kept');
  }
  const { bytes, pictureLength } = motionPhoto({ details: true });
  const out = await cleaned('motion-details.jpg', bytes, { want: BOTH, removed: ALL, metadata: [[0, bytes.length]] });
  check(find(out, 'Item:Length="') >= 0 && find(out, 'xmp:CreateDate') < 0, 'motion photo: container kept, picture time gone');
  check(boxesHold(out, pictureLength) && find(out, u32(TIME)) < 0, 'motion photo: video still well-formed, its times gone');
}

async function testMovie() {
  const bytes = movie();
  const out = await cleaned('clip.mp4', bytes, { kind: 'video', metadata: [[find(bytes, 'moov'), find(bytes, 'mdat')]] });
  check(find(out, 'free') >= 0 && find(out, 'Apple') >= 0 && find(out, 'com.apple.quicktime.make') >= 0, 'movie: emptied boxes, the rest kept');
  check(find(out, [9, 8, 7, 6, 5]) >= 0, 'movie: the video itself intact');
}

async function testMovieDetails() {
  const bytes = movie({ details: true });
  const metadata = [[find(bytes, 'moov'), find(bytes, 'mdat')]];
  const out = await cleaned('details.mov', bytes, { kind: 'video', want: BOTH, removed: ALL, metadata });
  check(boxesHold(out) && find(out, [9, 8, 7, 6, 5]) >= 0, 'movie details: boxes still nest, the video intact');
  check(find(out, u32(TIME)) < 0, 'movie details: movie, track and media times zeroed');
  check(find(out, 'SEQ_PLAY') < 0 && find(out, 'encoder') < 0 && find(out, ARTIST) < 0, 'movie details: Samsung boxes, encoder, owner gone');
  const captions = new TextDecoder('latin1').decode(out).split(CAPTION).length - 1;
  check(captions === 3 && find(out, '240.0') >= 0, 'movie details: titles and the slow-motion rate kept');
  check(find(out, 'vide') >= 0 && find(out, 'Video\0') >= 0 && find(out, u32(600)) >= 0, 'movie details: track handler and time scale kept');

  // Only the details, then only the location: the details stay.
  await cleaned('details-only.mov', bytes, { kind: 'video', want: DETAILS, removed: ['device', 'people', 'time', 'history'], metadata });
  const kept = await cleaned('location-only.mov', bytes, { kind: 'video', metadata });
  check(find(kept, u32(TIME)) >= 0 && find(kept, MAKE) >= 0 && find(kept, 'SEQ_PLAY') >= 0, 'location only: movie details kept');
}

async function testHeic() {
  for (const brand of ['heic', 'avif']) {
    const bytes = heic({ brand });
    // The item's bytes, not the item type 'Exif' in the item list.
    const exifAt = find(bytes, concat(['Exif\0\0', [0x4d, 0x4d]]));
    const out = await cleaned(`photo.${brand}`, bytes, { metadata: [[exifAt, bytes.length]] });
    check(!readFirstDirectory(out, exifAt + 6).tags.includes(0x8825), `${brand}: GPS pointer gone`);

    const detailed = heic({ details: true, brand });
    const at = find(detailed, concat(['Exif\0\0', [0x4d, 0x4d]]));
    const all = await cleaned(`details.${brand}`, detailed, { want: BOTH, removed: ALL, metadata: [[at, detailed.length]] });
    checkTiffDetailsGone(brand, detailed, all, at + 6);
    check(wellFormed(all.subarray(find(all, '<?xpacket begin'))) && XMP_KEPT.every((s) => find(all, s) >= 0), `${brand}: XMP item well-formed, the rest of it kept`);
  }
}

async function testPng() {
  const bytes = png();
  const out = await cleaned('photo.png', bytes, { metadata: [[find(bytes, 'eXIf') - 4, find(bytes, 'IDAT') - 4]] });
  check(pngChecksumsHold(out), 'PNG: every chunk checksum holds');
}

async function testPngDetails() {
  const bytes = await pngDetailed();
  const out = await cleaned('details.png', bytes, { want: BOTH, removed: ALL, metadata: [[find(bytes, 'eXIf') - 4, find(bytes, 'IDAT') - 4]] });
  check(pngChecksumsHold(out), 'PNG details: every chunk checksum holds');
  const exifAt = find(out, 'eXIf') + 4;
  checkTiffDetailsGone('PNG', bytes, out, exifAt);
  const before = pngChunks(bytes);
  const after = pngChunks(out);
  check(after.length === before.length && after.every((c, i) => c.data.length === before[i].data.length), 'PNG details: every chunk where it was, the same length');
  const described = after.map((c) => (c.keyword ? `${c.type}:${c.keyword}` : c.type)).join();
  check(described === 'IHDR,eXIf,tEXt:Title,tEXt:Software,tEXt:Creation Time,tEXt:Comment,iTXt:Copyright,tEXt:Comment,tEXt:Commen,IDAT,IEND', `PNG details: compressed text, compressed XMP and time rewritten as plain text (${described})`);
  check(find(out, CAPTION) >= 0 && find(out, 'Urheberrecht') >= 0, 'PNG details: title and translated keyword kept');
  const blank = (c) => c.data.subarray(c.data.lastIndexOf(0) + 1).every((b) => b === 0x20);
  check([3, 4, 5, 6, 7].every((i) => blank(after[i])), 'PNG details: the text of each is spaces');
}

async function testWebp() {
  const bytes = webp();
  await cleaned('photo.webp', bytes, { metadata: [[find(bytes, 'EXIF'), bytes.length]] });

  const detailed = webp({ details: true });
  const out = await cleaned('details.webp', detailed, { want: BOTH, removed: ALL, metadata: [[find(detailed, 'EXIF'), detailed.length]] });
  checkTiffDetailsGone('WebP', detailed, out, find(out, 'EXIF') + 14);
  check(wellFormed(out.subarray(find(out, '<?xpacket begin'))), 'WebP: XMP well-formed');
}

async function testTiffFile() {
  const xmp = text(XMP);
  for (const le of [true, false]) {
    const bytes = concat([tiff({ le, xmp }), new Uint8Array([7, 7, 7, 7])]);
    const out = await cleaned(`photo-${le ? 'II' : 'MM'}.tif`, bytes, { metadata: [[0, bytes.length - 4]] });
    const dir = readFirstDirectory(out, 0);
    check(dir.tags.join() === [0x0112, 0x0131, 700].join() && dir.next === readFirstDirectory(bytes, 0).next, 'TIFF: GPS pointer gone, the rest kept');
  }
}

async function testTiffDetails() {
  const pixels = new Uint8Array([7, 7, 7, 7]);
  for (const le of [true, false]) {
    // A plain picture: everything goes but the picture's own tags.
    const plain = concat([tiff({ le, xmp: XMP_DETAILED, details: true, second: false }), pixels]);
    const out = await cleaned(`details-${le ? 'II' : 'MM'}.tif`, plain, { want: BOTH, removed: ALL, metadata: [[0, plain.length - 4]] });
    const dir = readFirstDirectory(out, 0);
    check(hexTags(dir.tags) === hexTags([0x010e, 0x0112, 700, 0x8769, 0x8773]) && dir.next === 0, 'TIFF details: first directory keeps the picture');
    check(hexTags(readExifDirectory(out, 0)) === hexTags([0x829a, 0xa001]) && zeros(out, find(plain, MAKER_NOTE), MAKER_NOTE.length), 'TIFF details: EXIF directory cleaned, maker note zeroed');
  }

  // A raw file (DNG): its make, model, maker note and serial numbers stay; nothing else does.
  const dng = tiff({ details: true, second: false, extra: [{ tag: 0xc612, type: BYTE, count: 4, bytes: [1, 4, 0, 0] }] });
  await cleaned('location.dng', dng, { metadata: [[0, dng.length]] });
  const raw = await cleaned('details.dng', dng, { want: BOTH, removed: ['location', 'people', 'time', 'history'], metadata: [[0, dng.length]] });
  check(left(raw, ['device']).length === left(dng, ['device']).length, 'raw: the camera stays');
  check(hexTags(readFirstDirectory(raw, 0).tags) === hexTags([0x010e, 0x010f, 0x0110, 0x0112, 0x0131, 0x8769, 0x8773, 0xc612]), 'raw: first directory without people and time');
  check(hexTags(readExifDirectory(raw, 0)) === hexTags([0x829a, 0x927c, 0xa001, 0xa431, 0xa433, 0xa434, 0xa435]), 'raw: EXIF directory without people, times and id');

  // A TIFF file with a second directory: that is a page of its own, and the camera may be
  // needed to read the file, so both stay.
  const pages = tiff({ details: true });
  const paged = await cleaned('pages.tif', pages, { want: BOTH, removed: ['location', 'people', 'time', 'history'], metadata: [[0, pages.length]] });
  check(readFirstDirectory(paged, 0).next === readFirstDirectory(pages, 0).next && find(paged, THUMBNAIL) >= 0, 'pages: the second directory stays');
  check(find(paged, MAKE) >= 0 && find(paged, MAKER_NOTE) >= 0, 'pages: the camera stays');
}

function testXmpText() {
  const found = new Set();
  check(scrubXmpText(text('<x:xmpmeta><rdf:Description xmp:Rating="5"/></x:xmpmeta>'), BOTH, found) === null && !found.size, 'XMP without a place or details: unchanged');
  const out = scrubXmpText(text(XMP), LOCATION, found);
  check(out.length === XMP.length && find(out, 'GPS') < 0 && find(out, PLACE) < 0, 'XMP: same length, no place');
  check(find(out, 'xmp:CreatorTool="Ephera test"') >= 0 && [...found].join() === 'location', 'XMP location only: the creator tool kept');
  check(enc.encode(XMP).length === XMP.length, 'test XMP is plain ASCII');

  for (const [want, expected] of [[DETAILS, 'device,history,people,time'], [BOTH, 'device,history,location,people,time'], [LOCATION, 'location']]) {
    const removed = new Set();
    const scrubbed = scrubXmpText(XMP_DETAILED, want, removed);
    check([...removed].sort().join() === expected, `XMP ${expected}: found ${[...removed]}`);
    check(scrubbed.length === XMP_DETAILED.length && wellFormed(scrubbed), `XMP ${expected}: same length, well-formed`);
    check(XMP_KEPT.every((s) => find(scrubbed, s) >= 0), `XMP ${expected}: gain map, panorama, title, keywords and headline kept`);
    check(want.location === (find(scrubbed, 'GPS') < 0), `XMP ${expected}: location as chosen`);
    const remaining = left(scrubbed, ['device', 'people', 'time', 'history']);
    check(want.details ? !remaining.length && find(scrubbed, 'xmpMM:') < 0 && find(scrubbed, '@example.org') < 0 : remaining.length > 0, `XMP ${expected}: details as chosen (${remaining})`);
  }

  // The older xap prefixes, and only blanked bytes change: none outside them.
  const old = text('<rdf:Description xap:CreateDate="2031-04-05" xapMM:InstanceID="x" photoshop:Headline="\x80\x93\x9f"/>');
  const scrubbed = scrubXmpText(old, DETAILS, new Set());
  check(find(scrubbed, '2031') < 0 && find(scrubbed, 'InstanceID') < 0 && find(scrubbed, [0x80, 0x93, 0x9f]) >= 0, 'XMP: xap prefixes, bytes outside the blanks unchanged');
}

async function testLeftAlone() {
  const files = [
    new File([jpeg().subarray(0, 2), SCAN], 'plain.jpg'),
    new File([concat([[0xff, 0xd8], segment(0xe1, concat(['Exif\0\0', tiff({ gps: false })])), SCAN])], 'no-gps.jpg'),
    new File(['just some text, not a picture'], 'notes.txt'),
    new File([new Uint8Array(0)], 'empty'),
  ];
  for (const file of files) {
    const result = await cleanMedia(file, LOCATION);
    check(result.file === file && !result.removed.length && !result.failed, `${file.name}: left alone`);
  }

  // Nothing to take out with the details either: an orientation, a caption, an empty date,
  // artist and copyright, an empty thumbnail directory, a PNG title, compressed XMP saying
  // nothing chosen, a movie with no times or details.
  const orientationOnly = tiff({
    gps: false,
    software: false,
    extra: [
      { tag: 0x010e, type: ASCII, count: CAPTION.length + 1, bytes: text(`${CAPTION}\0`) },
      { tag: 0x0132, type: ASCII, count: 2, bytes: text(' \0') },
      { tag: 0x013b, type: ASCII, count: 8, bytes: new Uint8Array(8) },
      { tag: 0x8298, type: ASCII, count: 6, bytes: text('     \0') },
    ],
  });
  const quiet = [
    new File([concat([[0xff, 0xd8], segment(0xe1, concat(['Exif\0\0', orientationOnly])), ICC_SEGMENT, SCAN])], 'quiet.jpg'),
    new File([concat([PNG_SIGNATURE, IHDR, chunk('tEXt', concat(['Title\0', CAPTION])),
      chunk('iTXt', concat(['XML:com.adobe.xmp\0', [1, 0], '\0', '\0', await deflate(text('<x:xmpmeta><rdf:Description xmp:Rating="5"/></x:xmpmeta>'))])), IDAT, IEND])], 'quiet.png'),
    new File([box('ftyp', 'isom', u32(0), 'isom'), box('moov', box('mvhd', new Uint8Array(100)), box('udta', box('\xa9nam', u16(5), u16(0), 'Title'))), box('mdat', [1])], 'quiet.mp4'),
  ];
  for (const file of quiet) {
    const result = await cleanMedia(file, BOTH);
    check(result.file === file && !result.removed.length && !result.failed, `${file.name}: left alone (${result.removed}, failed ${result.failed})`);
  }
  for (const file of files) {
    const result = await cleanMedia(file, BOTH);
    check(result.removed.join() === (file.name === 'no-gps.jpg' ? 'device' : '') && !result.failed, `${file.name}: only its software taken out`);
  }
}

async function testDamaged() {
  // A JPEG whose first block says it is longer than the file.
  const broken = new File([concat([[0xff, 0xd8, 0xff, 0xe1], u16(0xfff0), 'Exif\0\0', SCAN])], 'broken.jpg');
  const result = await cleanMedia(broken, BOTH);
  check(result.file === broken && result.failed && !result.removed.length, 'damaged JPEG: said to be unchecked');

  // A GPS directory placed inside the first one: the edits overlap, and the file keeps its size.
  const bytes = tiff();
  const dv = new DataView(bytes.buffer);
  const entries = dv.getUint16(8, true);
  for (let i = 0; i < entries; i += 1) {
    if (dv.getUint16(10 + i * 12, true) === 0x8825) dv.setUint32(10 + i * 12 + 8, 8, true);
  }
  const overlap = await cleanMedia(new File([bytes], 'overlap.tif'), LOCATION);
  check((await bytesOf(overlap.file)).length === bytes.length, 'overlapping edits keep the size');

  // A latitude said to run into the XMP after it: both are cleaned, and the XMP stays whole.
  const withXmp = tiff({ xmp: text(XMP) });
  const xmpAt = entryOf(withXmp, 0, 8, 700).value;
  const gps = entryOf(withXmp, 0, 8, 0x8825).value;
  const latitude = entryOf(withXmp, 0, gps, 2);
  withXmp.fill(0, latitude.value, latitude.value + 24);
  latitude.dv.setUint32(latitude.at + 8, xmpAt - 8, latitude.le);
  const into = await cleanMedia(new File([withXmp], 'into-xmp.tif'), LOCATION);
  const intoBytes = await bytesOf(into.file);
  check(into.removed.join() === 'location' && coordinatesGone(intoBytes), 'overlapping edits: no location left');
  check(find(intoBytes, 'xmp:CreatorTool="Ephera test"') >= 0 && find(intoBytes, '</x:xmpmeta>') >= 0, 'overlapping edits: the later one is kept whole');

  // An EXIF directory and a thumbnail said to be outside the block: the first directory is
  // still cleaned, the thumbnail still unlinked, and the file said to be not fully checked.
  const block = tiff({ details: true });
  const exif = entryOf(block, 0, 8, 0x8769);
  exif.dv.setUint32(exif.at + 8, 0xfff0, true);
  const thumbnail = entryOf(block, 0, readFirstDirectory(block, 0).next, 0x0201);
  thumbnail.dv.setUint32(thumbnail.at + 8, 0xfff0, true);
  const outside = await cleanMedia(new File([concat([[0xff, 0xd8], segment(0xe1, concat(['Exif\0\0', block])), SCAN])], 'outside.jpg'), BOTH);
  const outsideBytes = await bytesOf(outside.file);
  check(outside.failed && outside.removed.join() === ALL.join(), `EXIF outside: said to be unchecked (${outside.removed})`);
  const outsideFirst = readFirstDirectory(outsideBytes, 12);
  check(hexTags(outsideFirst.tags) === hexTags([0x010e, 0x0112, 0x8769, 0x8773]) && outsideFirst.next === 0, 'EXIF outside: first directory cleaned, thumbnail unlinked');

  // Compressed XMP that will not unpack: left as it is, and said to be unchecked.
  const badXmp = concat([PNG_SIGNATURE, IHDR, chunk('iTXt', concat(['XML:com.adobe.xmp\0', [1, 0], '\0', '\0', [0x78, 0x9c, 1, 2, 3, 4, 5]])), IDAT, IEND]);
  const bad = await cleanMedia(new File([badXmp], 'bad.png'), BOTH);
  check(bad.failed && !bad.removed.length && (await bytesOf(bad.file)).every((b, i) => b === badXmp[i]), 'bad compressed XMP: left, said to be unchecked');

  // A movie that would take more reading than is allowed: 3,000 tracks of 70 KB, each read
  // twice from a part of the file of its own. Nothing of it is held: the gaps are one blob.
  const gap = new Blob([new Uint8Array(70_000 - 16)]);
  const tracks = [];
  for (let i = 0; i < 3000; i += 1) tracks.push(concat([u32(70_000), 'trak', u32(70_000 - 8), 'free']), gap);
  const huge = new File([box('ftyp', 'isom', u32(0), 'isom'), concat([u32(8 + 3000 * 70_000), 'moov']), ...tracks], 'huge.mp4');
  const tooMuch = await cleanMedia(huge, BOTH);
  check(tooMuch.failed && !tooMuch.removed.length && tooMuch.file === huge, 'a file needing too much reading: said to be unchecked');
}

async function testMany() {
  // A file that can no longer be read, as when its drive has been taken out.
  const gone = { name: 'd.jpg', size: 4096, type: 'image/jpeg', slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }) };
  const files = [new File([jpeg()], 'a.jpg'), new File(['text'], 'b.txt'), new File([movie()], 'c.mov'), gone];
  const results = await cleanMediaFiles(files, LOCATION);
  check(results.map((r) => [r.removed.join('+'), r.kind]).join() === 'location,photo,,,location,video,,', 'many: in order');
  check(results[3].failed && results[3].file === gone && !results.slice(0, 3).some((r) => r.failed), 'many: an unreadable file is said to be unchecked');
  const all = await cleanMediaFiles(files, BOTH);
  check(all.map((r) => r.removed.join('+')).join() === 'location+device,,location+device,', 'many: details too');
}

export async function runMediaDetailsTest() {
  console.log('--- STARTING MEDIA DETAILS TEST ---');
  testXmpText();
  await testJpeg();
  await testJpegDetails();
  await testMpf();
  await testMotionPhoto();
  await testMovie();
  await testMovieDetails();
  await testHeic();
  await testPng();
  await testPngDetails();
  await testWebp();
  await testTiffFile();
  await testTiffDetails();
  await testLeftAlone();
  await testDamaged();
  await testMany();
  console.log('--- MEDIA DETAILS TEST PASSED ---');
}
