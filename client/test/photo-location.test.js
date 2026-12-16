// Stage 35: where a photo or video was taken, removed before sending (client/photo-location.js).
// Every file here is built byte by byte with a known location in it; each check finds the
// location gone, everything else the same, and the file still well-formed.

import { removeLocation, removeLocations, scrubXmpText } from '../photo-location.js';

function check(ok, message) {
  if (!ok) throw new Error(`FAIL: ${message}`);
}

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

function find(bytes, needle) {
  const n = typeof needle === 'string' ? text(needle) : needle;
  outer: for (let i = 0; i + n.length <= bytes.length; i += 1) {
    for (let j = 0; j < n.length; j += 1) if (bytes[i + j] !== n[j]) continue outer;
    return i;
  }
  return -1;
}

const bytesOf = async (file) => new Uint8Array(await file.arrayBuffer());

// The location in every file: 52°31'12.34"N 13°24'18.90"E, 34 m. The numerators are unusual
// enough that finding them anywhere means the coordinates are still there.
const LAT = [[0x5201a5a5, 1], [0x3101a5a5, 1], [0x1234a5a5, 100]];
const LON = [[0x1301b4b4, 1], [0x2401b4b4, 1], [0x1890b4b4, 100]];
const ISO6709 = '+52.5200+013.4050+034.000/';
const PLACE = 'Kreuzberg';

const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const ASCII = 2;
const BYTE = 1;

function rationals(list, le) {
  return concat(list.flatMap(([n, d]) => [u32(n, le), u32(d, le)]));
}

// A TIFF block: the first directory holds the orientation, a made-up camera tag, maybe XMP
// and maybe a pointer to a GPS directory with latitude, longitude and altitude.
function tiff({ le = true, gps = true, xmp = null } = {}) {
  const gpsEntries = [
    { tag: 0, type: BYTE, count: 4, bytes: [2, 3, 0, 0] },
    { tag: 1, type: ASCII, count: 2, bytes: text('N\0') },
    { tag: 2, type: RATIONAL, count: 3, bytes: rationals(LAT, le) },
    { tag: 3, type: ASCII, count: 2, bytes: text('E\0') },
    { tag: 4, type: RATIONAL, count: 3, bytes: rationals(LON, le) },
    { tag: 6, type: RATIONAL, count: 1, bytes: rationals([[0x34a5c3c3, 1]], le) },
  ];
  const first = [
    { tag: 0x0112, type: SHORT, count: 1, bytes: concat([u16(6, le), [0, 0]]) },
    { tag: 0x0131, type: ASCII, count: 12, bytes: text('Ephera test\0') },
  ];
  if (xmp) first.push({ tag: 700, type: BYTE, count: xmp.length, bytes: xmp });
  if (gps) first.push({ tag: 0x8825, type: LONG, count: 1, bytes: null });
  first.sort((a, b) => a.tag - b.tag);

  const buf = new Uint8Array(8192);
  const dv = new DataView(buf.buffer);
  buf.set(le ? [0x49, 0x49, 0x2a, 0] : [0x4d, 0x4d, 0, 0x2a]);
  dv.setUint32(4, 8, le);
  const firstSize = 2 + first.length * 12 + 4;
  const gpsAt = 8 + firstSize;
  let dataAt = gpsAt + (gps ? 2 + gpsEntries.length * 12 + 4 : 0);
  const writeDirectory = (at, entries) => {
    dv.setUint16(at, entries.length, le);
    entries.forEach((e, i) => {
      const p = at + 2 + i * 12;
      dv.setUint16(p, e.tag, le);
      dv.setUint16(p + 2, e.type, le);
      dv.setUint32(p + 4, e.count, le);
      if (e.bytes === null) {
        dv.setUint32(p + 8, gpsAt, le);
      } else if (e.bytes.length <= 4) {
        buf.set(e.bytes, p + 8);
      } else {
        dv.setUint32(p + 8, dataAt, le);
        buf.set(e.bytes, dataAt);
        dataAt += e.bytes.length + (e.bytes.length & 1);
      }
    });
    dv.setUint32(at + 2 + entries.length * 12, 0, le);
  };
  writeDirectory(8, first);
  if (gps) writeDirectory(gpsAt, gpsEntries);
  // A second, empty directory (where a thumbnail would be), which must stay reachable.
  dv.setUint32(8 + 2 + first.length * 12, dataAt, le);
  return buf.slice(0, dataAt + 6);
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

// The tags of a TIFF block's first directory, and the orientation, read independently.
function readFirstDirectory(bytes, base) {
  const le = bytes[base] === 0x49;
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const ifd = base + dv.getUint32(base + 4, le);
  const count = dv.getUint16(ifd, le);
  const tags = [];
  let orientation = null;
  for (let i = 0; i < count; i += 1) {
    const tag = dv.getUint16(ifd + 2 + i * 12, le);
    tags.push(tag);
    if (tag === 0x0112) orientation = dv.getUint16(ifd + 2 + i * 12 + 8, le);
  }
  return { tags, orientation, next: dv.getUint32(ifd + 2 + count * 12, le) };
}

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

const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
 xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
 exif:GPSLatitude="52,31.2057N" exif:GPSLongitude='13,24.3150E' xmp:CreatorTool="Ephera test" photoshop:City="${PLACE}">
 <exif:GPSAltitude>34/1</exif:GPSAltitude>
 <exif:GPSAreaInformation/>
 <Iptc4xmpExt:LocationCreated><rdf:Bag><rdf:li Iptc4xmpExt:City="${PLACE}"/></rdf:Bag></Iptc4xmpExt:LocationCreated>
 <xmp:Rating>5</xmp:Rating>
</rdf:Description></rdf:RDF></x:xmpmeta>`;

/* ---------- builders ---------- */

const segment = (marker, payload) => concat([[0xff, marker], u16(payload.length + 2), payload]);
const SCAN = concat([[0xff, 0xda], u16(8), [1, 1, 0, 0, 0x3f, 0], [0x11, 0x22, 0xff, 0x00, 0x33, 0x44], [0xff, 0xd9]]);

function photoshopIptc() {
  const record = (dataset, value) => concat([[0x1c, 2, dataset], u16(value.length), value]);
  const iim = concat([record(5, 'Holiday'), record(90, PLACE), record(101, 'Germany')]);
  return concat(['Photoshop 3.0\0', '8BIM', u16(0x0404), [0, 0], u32(iim.length), iim, iim.length & 1 ? [0] : []]);
}

function jpeg({ le = true, extra = [] } = {}) {
  return concat([
    [0xff, 0xd8],
    segment(0xe1, concat(['Exif\0\0', tiff({ le })])),
    segment(0xe1, concat(['http://ns.adobe.com/xap/1.0/\0', XMP])),
    segment(0xed, photoshopIptc()),
    ...extra,
    SCAN,
  ]);
}

// A JPEG with a second picture listed in its MPF block, which has a location of its own.
function jpegWithMpf() {
  const second = concat([[0xff, 0xd8], segment(0xe1, concat(['Exif\0\0', tiff({ le: false })])), SCAN]);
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

function movie() {
  const key = (name) => concat([u32(name.length + 8), 'mdta', name]);
  const data = (value) => box('data', u32(1), u32(0), value);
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

// A motion photo: a JPEG whose XMP says a video of N bytes follows it, in Google's container
// directory or, as older phones wrote it, as the video's distance from the end.
function motionPhoto({ micro = false } = {}) {
  const video = movie();
  const xmp = micro
    ? `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description
 xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" GCamera:MicroVideo="1" GCamera:MicroVideoVersion="1"
 GCamera:MicroVideoOffset="${video.length}"/></rdf:RDF></x:xmpmeta>`
    : `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description
 xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/">
 <Container:Directory><rdf:Seq>
 <rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/></rdf:li>
 <rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${video.length}" Item:Padding="0"/></rdf:li>
 </rdf:Seq></Container:Directory></rdf:Description></rdf:RDF></x:xmpmeta>`;
  const picture = concat([[0xff, 0xd8], segment(0xe1, concat(['http://ns.adobe.com/xap/1.0/\0', xmp])), SCAN]);
  return { bytes: concat([picture, video]), pictureLength: picture.length };
}

function heic() {
  const exif = concat([u32(6), 'Exif\0\0', tiff({ le: false })]);
  const build = (offset) => concat([
    box('ftyp', 'heic', u32(0), 'mif1heic'),
    box('meta', u32(0),
      box('hdlr', u32(0), u32(0), 'pict', new Uint8Array(12), [0]),
      box('iinf', u32(0), u16(2),
        box('infe', [2, 0, 0, 0], u16(1), u16(0), 'hvc1', [0]),
        box('infe', [2, 0, 0, 0], u16(2), u16(0), 'Exif', [0])),
      box('iloc', [1, 0, 0, 0], [0x44, 0x00], u16(1), u16(2), u16(0), u16(0), u16(1), u32(offset), u32(exif.length))),
    box('mdat', exif),
  ]);
  const probe = build(0);
  return build(probe.length - exif.length);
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

function png() {
  return concat([
    PNG_SIGNATURE,
    chunk('IHDR', concat([u32(1), u32(1), [8, 2, 0, 0, 0]])),
    chunk('eXIf', tiff({ le: false })),
    chunk('iTXt', concat(['XML:com.adobe.xmp\0', [0, 0], '\0', '\0', XMP])),
    chunk('IDAT', new Uint8Array([0x78, 0x9c, 0x63, 0x60, 0x60, 0x60, 0, 0, 0, 4, 0, 1])),
    chunk('IEND', new Uint8Array(0)),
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

function webp() {
  const part = (type, data) => concat([type, u32(data.length, true), data, data.length & 1 ? [0] : []]);
  const body = concat([
    'WEBP',
    part('VP8X', new Uint8Array([0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    part('VP8 ', new Uint8Array([1, 2, 3, 4, 5, 6])),
    part('EXIF', concat(['Exif\0\0', tiff()])),
    part('XMP ', text(XMP)),
  ]);
  return concat(['RIFF', u32(body.length, true), body]);
}

/* ---------- checks ---------- */

// The file kept its size, lost its location, and differs only inside `metadata` ranges.
async function cleaned(name, bytes, { kind = 'photo', metadata = [] } = {}) {
  const original = new File([bytes], name, { type: 'application/octet-stream', lastModified: 1234 });
  const result = await removeLocation(original);
  check(result.removed && !result.failed && result.kind === kind, `${name}: removed ${result.removed}, failed ${result.failed}, ${result.kind}`);
  check(result.file !== original && result.file.name === name && result.file.lastModified === 1234, `${name}: name and date kept`);
  const out = await bytesOf(result.file);
  check(out.length === bytes.length, `${name}: same size`);
  check(coordinatesGone(out), `${name}: no location left`);
  for (let i = 0; i < bytes.length; i += 1) {
    if (out[i] !== bytes[i] && !metadata.some(([from, to]) => i >= from && i < to)) {
      throw new Error(`FAIL: ${name}: byte ${i} changed outside the metadata`);
    }
  }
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

async function testMpf() {
  const bytes = jpegWithMpf();
  const out = await cleaned('mpf.jpg', bytes, { metadata: [[0, bytes.length]] });
  const second = find(out.subarray(1), [0xff, 0xd8]) + 1;
  check(!readFirstDirectory(out, second + 12).tags.includes(0x8825), 'MPF: second picture has no GPS pointer');
  check(find(out, SCAN) >= 0, 'MPF: pictures intact');
}

async function testMotionPhoto() {
  for (const micro of [false, true]) {
    const { bytes, pictureLength } = motionPhoto({ micro });
    const out = await cleaned(micro ? 'micro.jpg' : 'motion.jpg', bytes, { metadata: [[pictureLength, bytes.length]] });
    check(find(out, 'Ephra') >= 0 && find(out, 'Apple') >= 0, 'motion photo: other video metadata kept');
  }
}

async function testMovie() {
  const bytes = movie();
  const out = await cleaned('clip.mp4', bytes, { kind: 'video', metadata: [[find(bytes, 'moov'), find(bytes, 'mdat')]] });
  check(find(out, 'free') >= 0 && find(out, 'Apple') >= 0 && find(out, 'com.apple.quicktime.make') >= 0, 'movie: emptied boxes, the rest kept');
  check(find(out, [9, 8, 7, 6, 5]) >= 0, 'movie: the video itself intact');
}

async function testHeic() {
  const bytes = heic();
  // The item's bytes, not the item type 'Exif' in the item list.
  const exifAt = find(bytes, concat(['Exif\0\0', [0x4d, 0x4d]]));
  const out = await cleaned('photo.heic', bytes, { metadata: [[exifAt, bytes.length]] });
  check(!readFirstDirectory(out, exifAt + 6).tags.includes(0x8825), 'HEIC: GPS pointer gone');
}

async function testPng() {
  const bytes = png();
  const out = await cleaned('photo.png', bytes, { metadata: [[find(bytes, 'eXIf') - 4, find(bytes, 'IDAT') - 4]] });
  check(pngChecksumsHold(out), 'PNG: every chunk checksum holds');
}

async function testWebp() {
  const bytes = webp();
  await cleaned('photo.webp', bytes, { metadata: [[find(bytes, 'EXIF'), bytes.length]] });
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

async function testLeftAlone() {
  const files = [
    new File([jpeg().subarray(0, 2), SCAN], 'plain.jpg'),
    new File([concat([[0xff, 0xd8], segment(0xe1, concat(['Exif\0\0', tiff({ gps: false })])), SCAN])], 'no-gps.jpg'),
    new File(['just some text, not a picture'], 'notes.txt'),
    new File([new Uint8Array(0)], 'empty'),
  ];
  for (const file of files) {
    const result = await removeLocation(file);
    check(result.file === file && !result.removed && !result.failed, `${file.name}: left alone`);
  }
}

async function testDamaged() {
  // A JPEG whose first block says it is longer than the file.
  const broken = new File([concat([[0xff, 0xd8, 0xff, 0xe1], u16(0xfff0), 'Exif\0\0', SCAN])], 'broken.jpg');
  const result = await removeLocation(broken);
  check(result.file === broken && result.failed && !result.removed, 'damaged JPEG: said to be unchecked');

  // A GPS directory placed inside the first one: the edits overlap, and the file keeps its size.
  const bytes = tiff();
  const dv = new DataView(bytes.buffer);
  const entries = dv.getUint16(8, true);
  for (let i = 0; i < entries; i += 1) {
    if (dv.getUint16(10 + i * 12, true) === 0x8825) dv.setUint32(10 + i * 12 + 8, 8, true);
  }
  const overlap = await removeLocation(new File([bytes], 'overlap.tif'));
  check((await bytesOf(overlap.file)).length === bytes.length, 'overlapping edits keep the size');

  // A latitude said to run into the XMP after it: both are cleaned, and the XMP stays whole.
  const withXmp = tiff({ xmp: text(XMP) });
  const xmpAt = entryOf(withXmp, 0, 8, 700).value;
  const gps = entryOf(withXmp, 0, 8, 0x8825).value;
  const latitude = entryOf(withXmp, 0, gps, 2);
  withXmp.fill(0, latitude.value, latitude.value + 24);
  latitude.dv.setUint32(latitude.at + 8, xmpAt - 8, latitude.le);
  const into = await removeLocation(new File([withXmp], 'into-xmp.tif'));
  const intoBytes = await bytesOf(into.file);
  check(into.removed && coordinatesGone(intoBytes), 'overlapping edits: no location left');
  check(find(intoBytes, 'xmp:CreatorTool="Ephera test"') >= 0 && find(intoBytes, '</x:xmpmeta>') >= 0, 'overlapping edits: the later one is kept whole');

  // A movie that would take more reading than is allowed: 3,000 tracks of 70 KB, each read
  // twice from a part of the file of its own. Nothing of it is held: the gaps are one blob.
  const gap = new Blob([new Uint8Array(70_000 - 16)]);
  const tracks = [];
  for (let i = 0; i < 3000; i += 1) tracks.push(concat([u32(70_000), 'trak', u32(70_000 - 8), 'free']), gap);
  const huge = new File([box('ftyp', 'isom', u32(0), 'isom'), concat([u32(8 + 3000 * 70_000), 'moov']), ...tracks], 'huge.mp4');
  const tooMuch = await removeLocation(huge);
  check(tooMuch.failed && !tooMuch.removed && tooMuch.file === huge, 'a file needing too much reading: said to be unchecked');
}

async function testMany() {
  // A file that can no longer be read, as when its drive has been taken out.
  const gone = { name: 'd.jpg', size: 4096, type: 'image/jpeg', slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }) };
  const files = [new File([jpeg()], 'a.jpg'), new File(['text'], 'b.txt'), new File([movie()], 'c.mov'), gone];
  const results = await removeLocations(files);
  check(results.map((r) => [r.removed, r.kind]).join() === 'true,photo,false,,true,video,false,', 'many: in order');
  check(results[3].failed && results[3].file === gone && !results.slice(0, 3).some((r) => r.failed), 'many: an unreadable file is said to be unchecked');
}

function testXmpText() {
  check(scrubXmpText(text('<x:xmpmeta><rdf:Description xmp:Rating="5"/></x:xmpmeta>')) === null, 'XMP without a place: unchanged');
  const out = scrubXmpText(text(XMP));
  check(out.length === XMP.length && find(out, 'GPS') < 0 && find(out, PLACE) < 0, 'XMP: same length, no place');
  check(enc.encode(XMP).length === XMP.length, 'test XMP is plain ASCII');
}

export async function runPhotoLocationTest() {
  console.log('--- STARTING PHOTO LOCATION TEST ---');
  testXmpText();
  await testJpeg();
  await testMpf();
  await testMotionPhoto();
  await testMovie();
  await testHeic();
  await testPng();
  await testWebp();
  await testTiffFile();
  await testLeftAlone();
  await testDamaged();
  await testMany();
  console.log('--- PHOTO LOCATION TEST PASSED ---');
}
