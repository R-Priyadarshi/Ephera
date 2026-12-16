// A PDF's hidden details, removed before sending (client/pdf-details.js). Every file here is
// built byte by byte with known details in it; each check finds them gone, the pages and their
// content the same, and the result readable again. Files that cannot be cleaned safely are
// left exactly as they were.

import { deflateSync } from 'node:zlib';
import { cleanPdf, openPdf } from '../pdf-details.js';
import { cleanMedia } from '../media-details.js';

function check(ok, message) {
  if (!ok) throw new Error(`FAIL: ${message}`);
}

const text = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const latin = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('latin1');
const bytesOf = async (file) => new Uint8Array(await file.arrayBuffer());
const has = (bytes, needle) => latin(bytes).includes(needle);
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const WANT = { location: true, details: true };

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

const stream = (dict, data) => {
  const bytes = typeof data === 'string' ? text(data) : data;
  return concat([`<<${dict}/Length ${bytes.length}>>\nstream\n`, bytes, '\nendstream']);
};

// A PDF with a classic cross-reference table, or an update appended to `before`. Objects are
// [number, body]; `trailer` is what goes inside the trailer's << >>.
function build(objects, trailer, before = null, header = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n') {
  const parts = [before || text(header)];
  let size = parts[0].length;
  let xref = before ? 'xref\n' : 'xref\n0 1\n0000000000 65535 f\r\n';
  for (const [num, body] of objects) {
    const bytes = concat([`${num} 0 obj\n`, body, '\nendobj\n']);
    xref += `${num} 1\n${String(size).padStart(10, '0')} 00000 n\r\n`;
    parts.push(bytes);
    size += bytes.length;
  }
  const prev = before ? `/Prev ${/startxref\s+(\d+)\s+%%EOF\s*$/.exec(latin(before))[1]}` : '';
  parts.push(text(`${xref}trailer\n<<${trailer}${prev}>>\nstartxref\n${size}\n%%EOF\n`));
  return concat(parts);
}

const isRef = (v) => v !== null && typeof v === 'object' && 'num' in v && 'gen' in v;

// Loads every object reachable from the catalog; returns how many there are.
async function loadAll(pdf) {
  const seen = new Set();
  const queue = [pdf.trailer.get('Root')];
  while (queue.length) {
    const ref = queue.pop();
    if (seen.has(ref.num)) continue;
    seen.add(ref.num);
    const stack = [await pdf.get(ref)];
    while (stack.length) {
      const v = stack.pop();
      if (isRef(v)) queue.push(v);
      else if (Array.isArray(v)) stack.push(...v);
      else if (v instanceof Map) stack.push(...v.values());
      else if (v && v.dict instanceof Map) stack.push(...v.dict.values());
    }
  }
  return seen.size;
}

async function firstPage(pdf) {
  const catalog = await pdf.get(pdf.trailer.get('Root'));
  const pages = await pdf.get(catalog.get('Pages'));
  const page = await pdf.get(pages.get('Kids')[0]);
  return { catalog, pages, page, content: await pdf.get(page.get('Contents')) };
}

// What every cleaned file must be: readable, its pages and content the same, no document
// properties, and a new identifier made of two equal 16-byte strings.
async function checkCleaned(name, input, result, removed) {
  check(!result.failed && result.note === '' && result.kind === 'pdf', `${name}: cleaned`);
  check(result.removed.join() === removed, `${name}: removed ${result.removed.join()}, expected ${removed}`);
  check(result.file !== input && result.file.name === input.name && result.file.type === input.type
    && result.file.lastModified === input.lastModified, `${name}: same name, type and date`);
  const before = await openPdf(await bytesOf(input));
  const out = await bytesOf(result.file);
  const after = await openPdf(out);
  check(after.sections === 1 && !after.trailer.has('Info') && !after.trailer.has('Prev'), `${name}: one section, no Info`);
  check(latin(out.subarray(0, 8)) === `%PDF-${before.version}`, `${name}: header version kept`);
  const id = after.trailer.get('ID');
  check(id.length === 2 && id[0].bytes.length === 16 && same(id[0].bytes, id[1].bytes), `${name}: new identifier`);
  const oldId = before.trailer.get('ID');
  check(!oldId || !same(oldId[0].bytes, id[0].bytes), `${name}: identifier changed`);
  const a = await firstPage(before);
  const b = await firstPage(after);
  check(a.content && b.content, `${name}: content found`);
  check(b.pages.get('Count') === a.pages.get('Count') && b.pages.get('Kids').length === a.pages.get('Kids').length, `${name}: page count`);
  check(same(a.content.bytes, b.content.bytes) && b.content.dict.get('Length') === a.content.bytes.length, `${name}: content stream unchanged`);
  check((await loadAll(after)) > 0, `${name}: every object reads back`);
  return { out, after, page: b };
}

const OLD_ID = '00112233445566778899aabbccddeeff';
const XMP = '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF '
  + 'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" '
  + 'xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" '
  + 'xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmp:CreatorTool="XmpTool 3"><dc:creator><rdf:Seq>'
  + '<rdf:li>Xmp Person</rdf:li></rdf:Seq></dc:creator><xmp:CreateDate>2020-05-05T10:00:00Z</xmp:CreateDate>'
  + '<xmpMM:DocumentID>uuid:feedface</xmpMM:DocumentID></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
const CONTENT = 'BT /F1 24 Tf 20 100 Td (Hello \\(world\\)) Tj ET\n';

// Escapes, nested brackets, a joined line, a CR LF, odd hex, names with #, reals and a comment.
const LEXER_DICT = '<</S (a\\(b\\)c \\\\ (nested (deep)) \\053\\101 end\\\nnext x\r\ny) % a comment\n'
  + '/C (a\\rb) /H <41 42 43 4> /N /A#20B#2f /R [-.5 3. +7 0.25] /B true /F false /Z null>>';

function richPdf() {
  return build([
    [1, `<</Type /Catalog /Pages 2 0 R /Metadata 7 0 R /Copy 11 0 R /PieceInfo <</Writer <</Private (draft notes)>>>> /AcroForm <</Fields [9 0 R]>>>>`],
    [2, '<</Type /Pages /Kids [3 0 R] /Count 1>>'],
    [3, '<</Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /LastModified (D:20200101120000Z) '
      + '/Annots [5 0 R 9 0 R <</Subtype /Square /Rect [0 0 5 5] /T (Direct Reviewer) /M (D:20200102)>>] '
      + `/Resources <</Font <</F1 10 0 R>>>> /Test ${LEXER_DICT}>>`],
    [4, concat([`<</Length 8 0 R>>\nstream\n`, CONTENT, '\nendstream'])],
    [5, '<</Type /Annot /Subtype /Text /Rect [10 10 30 30] /T (Jane Author) /M (D:20200301) /CreationDate (D:20200301) /Contents (Looks good) /Popup 6 0 R>>'],
    [6, '<</Type /Annot /Subtype /Popup /Parent 5 0 R /Rect [30 30 90 90]>>'],
    [7, stream('/Type /Metadata /Subtype /XML', XMP)],
    [8, String(CONTENT.length)],
    [9, '<</Type /Annot /Subtype /Widget /FT /Tx /T (field.name) /Rect [0 0 50 20] /P 3 0 R /M (D:20200401)>>'],
    [10, '<</Type /Font /Subtype /Type1 /BaseFont /Helvetica>>'],
    [11, '<</Author (Jane Author) /Creator (Writer 7.1) /Producer (Test Producer) /CreationDate (D:20200101) /ModDate (D:20200202) /Title (Secret plan)>>'],
  ], `/Size 12 /Root 1 0 R /Info 11 0 R /ID [<${OLD_ID}><${OLD_ID}>]`);
}

async function testRich() {
  const input = new File([richPdf()], 'report.pdf', { type: 'application/pdf', lastModified: 1_700_000_000_000 });
  const result = await cleanPdf(input, WANT);
  const { out, after, page } = await checkCleaned('rich', input, result, 'device,people,time,history');
  for (const gone of ['Jane Author', 'Writer 7.1', 'Test Producer', 'D:2020', 'Secret plan', 'xmpMM', 'XmpTool',
    'Xmp Person', 'draft notes', 'PieceInfo', 'LastModified', 'Direct Reviewer', OLD_ID, '/Metadata', 'Info']) {
    check(!has(out, gone), `rich: ${gone} is gone`);
  }
  check(has(out, '(field.name)') && has(out, '(Looks good)'), 'rich: a form field name and comment text are kept');
  const annots = page.page.get('Annots');
  const text5 = await after.get(annots[0]);
  check(text5.get('T').bytes.length === 0 && !text5.has('M') && !text5.has('CreationDate'), 'rich: comment author and times gone');
  check(annots[2].get('T').bytes.length === 0 && !annots[2].has('M'), 'rich: a comment written in the page is cleaned too');
  check((await after.get(text5.get('Popup'))).get('Subtype') === 'Popup', 'rich: popup kept');
  check(!(await after.get(page.catalog.get('Copy'))), 'rich: the Info object goes even where the document points to it');
  check(!after.objects.has(8) && !(await after.get({ num: 8, gen: 0 })), 'rich: the separate length object is dropped');

  const t = page.page.get('Test');
  check(latin(t.get('S').bytes) === 'a(b)c \\ (nested (deep)) +A endnext x\ny', 'lexer: literal string');
  check(same(t.get('C').bytes, [97, 13, 98]), 'lexer: a carriage return in a string');
  check(latin(t.get('H').bytes) === 'ABC@' && t.get('N') === 'A B/', 'lexer: hex string and name');
  const r = t.get('R');
  check(r[0].text === '-.5' && r[1].text === '3.' && r[2] === 7 && r[3].text === '0.25', 'lexer: numbers');
  check(t.get('B') === true && t.get('F') === false && t.get('Z') === null, 'lexer: keywords');

  // Only compressed XMP: it alone tells all four.
  const xmpOnly = new File([build([[1, '<</Type /Catalog /Pages 2 0 R /Metadata 5 0 R>>'], ...plainObjects().slice(1),
    [5, stream('/Type /Metadata /Subtype /XML /Filter /FlateDecode', deflateSync(text(XMP)))]], '/Size 6 /Root 1 0 R')], 'xmp.pdf');
  const { out: xmpOut } = await checkCleaned('xmp only', xmpOnly, await cleanPdf(xmpOnly, WANT), 'device,people,time,history');
  check(!has(xmpOut, '/Metadata'), 'xmp only: gone');

  const again = await cleanPdf(result.file, WANT);
  check(again.file === result.file && !again.failed && !again.removed.length, 'rich: a cleaned file cleaned again comes back as it is');
}

async function testIncremental() {
  const first = build([
    [1, '<</Type /Catalog /Pages 2 0 R>>'],
    [2, '<</Type /Pages /Kids [3 0 R] /Count 1>>'],
    [3, '<</Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R>>'],
    [4, stream('', 'BT /F1 12 Tf (OLD-MARKER-7f3a) Tj ET')],
    [5, '<</Author (First Author) /CreationDate (D:20190101)>>'],
  ], '/Size 6 /Root 1 0 R /Info 5 0 R');
  const updated = build([
    [4, stream('', 'BT /F1 12 Tf (New text) Tj ET')],
    [6, '<</Producer (Updater 2)>>'],
  ], '/Size 7 /Root 1 0 R /Info 6 0 R', first);
  const input = new File([updated], 'edited.pdf', { type: 'application/pdf' });
  check((await openPdf(updated)).sections === 2, 'incremental: two sections read');
  const result = await cleanPdf(input, WANT);
  // The earlier version's details go with it, as history.
  const { out } = await checkCleaned('incremental', input, result, 'device,history');
  for (const gone of ['OLD-MARKER-7f3a', 'First Author', 'Updater 2', 'D:2019']) check(!has(out, gone), `incremental: ${gone} is gone`);
  check(has(out, '(New text)'), 'incremental: the current content is kept');
}

function pngRows(rows, width) {
  const out = [];
  let prev = new Uint8Array(width);
  rows.forEach((row, r) => {
    const type = r % 5;
    out.push(type);
    for (let i = 0; i < width; i += 1) {
      const left = i ? row[i - 1] : 0;
      const up = prev[i];
      const upLeft = i ? prev[i - 1] : 0;
      const p = left + up - upLeft;
      const paeth = Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - upLeft) ? left
        : Math.abs(p - up) <= Math.abs(p - upLeft) ? up : upLeft;
      out.push((row[i] - [0, left, up, (left + up) >> 1, paeth][type]) & 0xff);
    }
    prev = row;
  });
  return Uint8Array.from(out);
}

// Objects 1, 2, 3 and 7 packed in object stream 5; content 4 on its own.
function objectStream() {
  const packed = [
    [1, '<</Type /Catalog /Pages 2 0 R>>'],
    [2, '<</Type /Pages /Kids [3 0 R] /Count 1>>'],
    [3, '<</Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R>>'],
    [7, '<</Producer (Packed Producer) /CreationDate (D:20210101)>>'],
  ];
  let head = '';
  let body = '';
  for (const [num, src] of packed) {
    head += `${num} ${body.length} `;
    body += `${src}\n`;
  }
  return stream(`/Type /ObjStm /N 4 /First ${head.length} /Filter /FlateDecode`, deflateSync(text(head + body)));
}

async function testXrefStream() {
  const parts = [text('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n')];
  const at = [];
  const add = (num, body) => {
    at[num] = parts.reduce((n, p) => n + p.length, 0);
    parts.push(concat([`${num} 0 obj\n`, body, '\nendobj\n']));
  };
  add(4, stream('', CONTENT));
  add(5, objectStream());
  at[6] = parts.reduce((n, p) => n + p.length, 0);
  const row = (type, a, b) => [type, a >> 8, a & 0xff, b];
  const rows = [row(0, 0, 255), row(2, 5, 0), row(2, 5, 1), row(2, 5, 2), row(1, at[4], 0), row(1, at[5], 0), row(1, at[6], 0), row(2, 5, 3)];
  const data = deflateSync(pngRows(rows, 4));
  add(6, stream(`/Type /XRef /Size 8 /W [1 2 1] /Root 1 0 R /Info 7 0 R /ID [<${OLD_ID}><${OLD_ID}>] /Filter /FlateDecode /DecodeParms <</Predictor 12 /Columns 4>>`, data));
  parts.push(text(`startxref\n${at[6]}\n%%EOF\n`));
  const input = new File([concat(parts)], 'packed.pdf', { type: 'application/pdf' });
  const result = await cleanPdf(input, WANT);
  const { out } = await checkCleaned('xref stream', input, result, 'device,time');
  check(!has(out, 'Packed Producer') && !has(out, '/ObjStm') && !has(out, '/XRef'), 'xref stream: Info and containers gone');
}

async function testHybrid() {
  const parts = [text('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')];
  const at = [];
  const add = (num, body) => {
    at[num] = parts.reduce((n, p) => n + p.length, 0);
    parts.push(concat([`${num} 0 obj\n`, body, '\nendobj\n']));
  };
  add(4, stream('', CONTENT));
  add(5, objectStream());
  add(6, stream('/Type /XRef /Size 8 /W [1 1 1] /Index [1 3 7 1]', Uint8Array.from([2, 5, 0, 2, 5, 1, 2, 5, 2, 2, 5, 3])));
  const entry = (offset, type) => `${String(offset).padStart(10, '0')} ${type === 'f' ? '65535' : '00000'} ${type}\r\n`;
  const xrefAt = parts.reduce((n, p) => n + p.length, 0);
  // The objects in the object stream are free entries for readers that know only tables.
  const table = [entry(0, 'f'), entry(0, 'f'), entry(0, 'f'), entry(0, 'f'), entry(at[4], 'n'), entry(at[5], 'n'), entry(at[6], 'n'), entry(0, 'f')];
  parts.push(text(`xref\n0 8\n${table.join('')}trailer\n<</Size 8 /Root 1 0 R /Info 7 0 R /XRefStm ${at[6]}>>\nstartxref\n${xrefAt}\n%%EOF\n`));
  const input = new File([concat(parts)], 'hybrid.pdf');
  const result = await cleanPdf(input, WANT);
  const { out } = await checkCleaned('hybrid', input, result, 'device,time');
  check(!has(out, 'Packed Producer'), 'hybrid: Info gone');
}

function plainObjects(extra = []) {
  return [
    [1, '<</Type /Catalog /Pages 2 0 R>>'],
    [2, '<</Type /Pages /Kids [3 0 R] /Count 1>>'],
    [3, '<</Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R>>'],
    [4, stream('', CONTENT)],
    ...extra,
  ];
}

async function testNothingToRemove() {
  // An identifier is no finding: a new one alone is no reason to write the file again.
  const input = new File([build(plainObjects(), `/Size 5 /Root 1 0 R /ID [<${OLD_ID}><${OLD_ID}>]`)], 'plain.pdf');
  const result = await cleanPdf(input, WANT);
  check(result.file === input && result.kind === 'pdf' && !result.failed && result.removed.length === 0, 'plain: the same file back');

  // An object nothing uses, as left behind by an editor: it goes.
  const orphan = new File([build(plainObjects([[5, stream('', 'BT (ORPHAN-TEXT) Tj ET')]]), '/Size 6 /Root 1 0 R')], 'orphan.pdf');
  const cleaned = await cleanPdf(orphan, WANT);
  const { out } = await checkCleaned('orphan', orphan, cleaned, 'history');
  check(!has(out, 'ORPHAN-TEXT'), 'orphan: unused object gone');

  // Only a title: it goes, with nothing to report.
  const titled = new File([build(plainObjects([[5, '<</Title (Quarterly)>>']]), '/Size 6 /Root 1 0 R /Info 5 0 R')], 'titled.pdf');
  const untitled = await cleanPdf(titled, WANT);
  check(untitled.removed.length === 0 && untitled.file !== titled && !has(await bytesOf(untitled.file), 'Quarterly'), 'title: removed, nothing reported');
}

// A JPEG whose EXIF holds only a GPS latitude, its numerators unusual enough to find.
const LATITUDE = [[0x5201a5a5, 1], [0x3101a5a5, 1], [0x1234a5a5, 100]];
const LATITUDE_BYTES = latin(Uint8Array.of(0xa5, 0xa5, 0x01, 0x52));
const LATER_LATITUDE = [[0x5301c3c3, 1], [0x2101c3c3, 1], [0x4321c3c3, 100]];
const LATER_LATITUDE_BYTES = latin(Uint8Array.of(0xc3, 0xc3, 0x01, 0x53));

function gpsJpeg(latitude = LATITUDE) {
  const tiff = new Uint8Array(80);
  const dv = new DataView(tiff.buffer);
  const entry = (at, tag, type, count, value) => {
    dv.setUint16(at, tag, true);
    dv.setUint16(at + 2, type, true);
    dv.setUint32(at + 4, count, true);
    dv.setUint32(at + 8, value, true);
  };
  tiff.set([0x49, 0x49, 42, 0]);
  dv.setUint32(4, 8, true);
  dv.setUint16(8, 1, true);
  entry(10, 0x8825, 4, 1, 26);
  dv.setUint16(26, 2, true);
  entry(28, 1, 2, 2, 0x4e);
  entry(40, 2, 5, 3, 56);
  latitude.forEach(([n, d], i) => {
    dv.setUint32(56 + i * 8, n, true);
    dv.setUint32(60 + i * 8, d, true);
  });
  const length = 2 + 6 + tiff.length;
  return concat([[0xff, 0xd8, 0xff, 0xe1, length >> 8, length & 0xff], 'Exif\0\0', tiff, [0xff, 0xd9]]);
}

function photoPdf(info = false) {
  return build([
    [1, '<</Type /Catalog /Pages 2 0 R>>'],
    [2, '<</Type /Pages /Kids [3 0 R] /Count 1>>'],
    [3, '<</Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources <</XObject <</Im1 5 0 R>>>>>>'],
    [4, stream('', 'q 100 0 0 100 0 0 cm /Im1 Do Q\n')],
    [5, stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode', gpsJpeg())],
    ...(info ? [[6, '<</Producer (Photo Producer)>>']] : []),
  ], `/Size 7 /Root 1 0 R${info ? ' /Info 6 0 R' : ''}`);
}

async function imageOf(file) {
  const pdf = await openPdf(await bytesOf(file));
  return pdf.get((await firstPage(pdf)).page.get('Resources').get('XObject').get('Im1'));
}

async function testPhotos() {
  const media = (want) => ({ cleanEmbedded: (part) => cleanMedia(part, want) });
  const input = new File([photoPdf()], 'photo.pdf');
  check(has(await bytesOf(input), LATITUDE_BYTES), 'photo: the test JPEG holds its latitude');
  const original = (await (await openPdf(await bytesOf(input))).get({ num: 5, gen: 0 })).bytes;

  // Its only finding is the photo's place: the file is written again as usual.
  const result = await cleanPdf(input, WANT, media(WANT));
  const { out } = await checkCleaned('photo', input, result, 'location');
  const image = await (await openPdf(out)).get({ num: 5, gen: 0 });
  check(!has(out, LATITUDE_BYTES) && image.bytes.length === original.length && image.bytes[0] === 0xff && image.bytes[1] === 0xd8,
    'photo: no latitude, same size, still a JPEG');

  // Location alone: the photo is cleaned where it is and nothing else changes.
  const placeOnly = { location: true, details: false };
  const withInfo = new File([photoPdf(true)], 'info.pdf');
  const inPlace = await cleanPdf(withInfo, placeOnly, media(placeOnly));
  const inPlaceBytes = await bytesOf(inPlace.file);
  const before = await bytesOf(withInfo);
  const changed = before.reduce((n, b, i) => n + (b !== inPlaceBytes[i]), 0);
  check(inPlace.removed.join() === 'location' && !inPlace.failed && inPlaceBytes.length === before.length, 'location only: same size');
  const expected = await bytesOf((await cleanMedia(new File([original], 'photo.jpg'), placeOnly)).file);
  check(!has(inPlaceBytes, LATITUDE_BYTES) && has(inPlaceBytes, 'Photo Producer') && changed > 0 && changed <= original.length,
    'location only: the photo cleaned, the rest kept');
  check(same((await imageOf(inPlace.file)).bytes, expected), 'location only: the cleaned photo in its place');
  // A photo replaced by an update: the earlier one stays with the earlier version, cleaned too.
  const replaced = build([[5, stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode',
    gpsJpeg(LATER_LATITUDE))]], '/Size 7 /Root 1 0 R /Info 6 0 R', photoPdf(true));
  check(has(replaced, LATITUDE_BYTES) && has(replaced, LATER_LATITUDE_BYTES), 'replaced photo: both positions in the file');
  const both = await cleanPdf(new File([replaced], 'replaced.pdf'), placeOnly, media(placeOnly));
  const bothBytes = await bytesOf(both.file);
  check(both.removed.join() === 'location' && !both.failed && bothBytes.length === replaced.length, 'replaced photo: cleaned in place');
  check(!has(bothBytes, LATITUDE_BYTES) && !has(bothBytes, LATER_LATITUDE_BYTES) && (await openPdf(bothBytes)).sections === 2,
    'replaced photo: neither position left, both versions kept');

  const none = await cleanPdf(withInfo, { location: false, details: false }, media(placeOnly));
  check(none.file === withInfo && !none.failed, 'nothing chosen: untouched');

  // Without a photo cleaner, or with one that returns another size or breaks: the photo stays.
  const plain = await cleanPdf(input, WANT);
  check(plain.file === input && !plain.removed.length && !plain.failed, 'no photo cleaner: untouched');
  const resized = { cleanEmbedded: async () => ({ file: new Blob([new Uint8Array(10)]), kind: 'photo', removed: ['location'], failed: false }) };
  const wrong = await cleanPdf(input, WANT, resized);
  check(wrong.file === input && wrong.failed && !wrong.removed.length && wrong.note === '', 'another size: kept, said to be unchecked');
  const unchecked = { cleanEmbedded: async (part) => ({ file: part, kind: 'photo', removed: [], failed: true }) };
  const partly = await cleanPdf(input, WANT, unchecked);
  check(partly.file === input && partly.failed && !partly.removed.length, 'a photo not fully read: said to be unchecked');
  const broken = { cleanEmbedded: async () => { throw new Error('unreadable'); } };
  const thrown = await cleanPdf(new File([photoPdf(true)], 'b.pdf'), WANT, broken);
  check(thrown.failed && thrown.removed.join() === 'device' && same((await imageOf(thrown.file)).bytes, original), 'a failing photo cleaner: photo kept, rest cleaned');
}

async function testLengths() {
  // A stream whose length is too short: read to its 'endstream' instead.
  const short = build([...plainObjects().slice(0, 3), [4, concat(['<</Length 3>>\nstream\n', CONTENT, '\nendstream'])], [5, '<</Producer (X)>>']],
    '/Size 6 /Root 1 0 R /Info 5 0 R');
  const result = await cleanPdf(new File([short], 'short.pdf'), WANT);
  check(!result.failed, 'wrong length: cleaned');
  const { content } = await firstPage(await openPdf(await bytesOf(result.file)));
  check(latin(content.bytes) === CONTENT && content.dict.get('Length') === CONTENT.length, 'wrong length: corrected');

  // Neither a right length nor an 'endstream' before the next object: refused.
  const lost = build([...plainObjects().slice(0, 3), [4, concat(['<</Length 3>>\nstream\n', CONTENT])], [5, stream('', 'x')], [6, '<</Producer (X)>>']],
    '/Size 7 /Root 1 0 R /Info 6 0 R');
  const refused = await cleanPdf(new File([lost], 'lost.pdf'), WANT);
  check(refused.failed && refused.note === 'damaged', 'missing endstream: damaged');
}

async function testRefused() {
  const refused = async (name, bytes, note) => {
    const input = new File([bytes], `${name}.pdf`);
    const result = await cleanPdf(input, WANT);
    check(result.file === input && result.failed && result.note === note && result.kind === 'pdf' && !result.removed.length, `${name}: ${note}`);
  };
  await refused('encrypted', build(plainObjects([[5, '<</Filter /Standard /V 1 /R 2 /O <00> /U <00> /P -4>>']]), '/Size 6 /Root 1 0 R /Encrypt 5 0 R'), 'encrypted');

  const signedObjects = (flags, value = ' /V 6 0 R') => [
    [1, `<</Type /Catalog /Pages 2 0 R /AcroForm <</Fields [5 0 R]${flags}>>>>`],
    [2, '<</Type /Pages /Kids [3 0 R] /Count 1>>'],
    [3, '<</Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Annots [5 0 R]>>'],
    [4, stream('', CONTENT)],
    [5, `<</Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [0 0 0 0] /P 3 0 R${value}>>`],
    [6, '<</Type /Sig /Filter /Adobe.PPKLite /ByteRange [0 10 20 30] /Contents <00>>>'],
  ];
  await refused('signed', build(signedObjects(' /SigFlags 3'), '/Size 7 /Root 1 0 R'), 'signed');
  await refused('signature-flag', build(signedObjects(' /SigFlags 1', ''), '/Size 7 /Root 1 0 R'), 'signed');
  await refused('signature-only', build(signedObjects(''), '/Size 7 /Root 1 0 R'), 'signed');

  await refused('garbage', text('%PDF-1.4\nthis is not a PDF at all\n'), 'damaged');
  const good = richPdf();
  await refused('truncated', good.subarray(0, good.length - 40), 'damaged');
  // An object listed a few bytes from where it is.
  const plain = latin(build(plainObjects([[5, '<</Producer (X)>>']]), '/Size 6 /Root 1 0 R /Info 5 0 R'));
  const shifted = plain.replace(/\n4 1\n(\d{10})/, (m, at) => `\n4 1\n${String(Number(at) + 3).padStart(10, '0')}`);
  check(shifted !== plain, 'shifted: offset changed');
  await refused('shifted', text(shifted), 'damaged');
  // A dictionary saying the same thing twice: readers disagree on which counts.
  await refused('duplicate', build(plainObjects([[5, '<</Producer (X) /Producer (Y)>>']]), '/Size 6 /Root 1 0 R /Info 5 0 R'), 'damaged');

  const huge = { size: 300 * 1024 * 1024, name: 'huge.pdf', type: 'application/pdf', slice: () => new Blob(['%PDF-1.7\n']) };
  const big = await cleanPdf(huge, WANT);
  check(big.file === huge && big.failed && big.note === 'too-big' && big.kind === 'pdf', 'too big: left alone');
}

async function testLeftAlone() {
  const notPdf = new File(['just some text, %PD not quite'], 'notes.txt');
  const a = await cleanPdf(notPdf, WANT);
  check(a.file === notPdf && a.kind === '' && !a.failed && a.note === '' && !a.removed.length, 'not a PDF: untouched');

  const rich = new File([richPdf()], 'r.pdf');
  const b = await cleanPdf(rich, { location: true, details: false });
  check(b.file === rich && b.kind === 'pdf' && !b.failed && !b.removed.length, 'details off: untouched');

  // Something before the header, with offsets counted from the header.
  const prefixed = new File([concat(['JUNK BEFORE\n', richPdf()])], 'prefixed.pdf');
  const c = await cleanPdf(prefixed, WANT);
  check(!c.failed && latin((await bytesOf(c.file)).subarray(0, 8)) === '%PDF-1.7', 'prefixed: cleaned, header first');
}

export async function runPdfDetailsTest() {
  await testRich();
  await testIncremental();
  await testXrefStream();
  await testHybrid();
  await testNothingToRemove();
  await testPhotos();
  await testLengths();
  await testRefused();
  await testLeftAlone();
  console.log('--- PDF DETAILS TESTS PASSED ---');
}
