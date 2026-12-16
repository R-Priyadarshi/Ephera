// Hidden details of office documents, removed before sending (client/office-details.js).
// Every archive here is built entry by entry with names, dates and ids in it; each check finds
// them gone, every other entry byte for byte the same, and the archive still well-formed.

import zlib from 'node:zlib';
import { cleanOffice } from '../office-details.js';

function check(ok, message) {
  if (!ok) throw new Error(`FAIL: ${message}`);
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const latin1 = new TextDecoder('latin1');
const ALL = ['location', 'device', 'people', 'time', 'history'];
const dosDate = (y, m, d) => ((y - 1980) << 9) | (m << 5) | d;
const DOS_1980 = dosDate(1980, 1, 1);

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function le(...fields) {
  const out = new Uint8Array(fields.reduce((n, [size]) => n + size, 0));
  const v = new DataView(out.buffer);
  let at = 0;
  for (const [size, value] of fields) {
    if (size === 2) v.setUint16(at, value, true);
    else v.setUint32(at, value, true);
    at += size;
  }
  return out;
}

// A ZIP of `entries` ({ name, data, method, time, date, extra, descriptor, flags, usize }), `usize`
// claiming another uncompressed size. Returns the file and each entry's compressed bytes.
function buildZip(entries, { comment = '' } = {}) {
  const parts = [];
  const central = [];
  const raw = new Map();
  let offset = 0;
  for (const e of entries) {
    const data = typeof e.data === 'string' ? enc.encode(e.data) : e.data;
    const method = e.method ?? 8;
    const body = method === 8 ? new Uint8Array(zlib.deflateRawSync(data)) : data;
    const nameBytes = enc.encode(e.name);
    const extra = e.extra || new Uint8Array(0);
    const flags = (e.flags || 0) | (e.descriptor ? 8 : 0);
    const date = e.date ?? dosDate(2023, 4, 5);
    const time = e.time ?? 0x3000;
    const crc = crc32(data);
    const fields = (zeroed) => [[2, 20], [2, flags], [2, method], [2, time], [2, date],
      [4, zeroed ? 0 : crc], [4, zeroed ? 0 : body.length], [4, zeroed ? 0 : e.usize ?? data.length], [2, nameBytes.length], [2, extra.length]];
    const local = concat([le([4, 0x04034b50], ...fields(e.descriptor)), nameBytes, extra]);
    const descriptor = e.descriptor ? le([4, 0x08074b50], [4, crc], [4, body.length], [4, data.length]) : new Uint8Array(0);
    parts.push(local, body, descriptor);
    central.push(concat([le([4, 0x02014b50], [2, 0x031e], ...fields(false), [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]), nameBytes, extra]));
    raw.set(e.name, body);
    offset += local.length + body.length + descriptor.length;
  }
  const cd = concat(central);
  const commentBytes = enc.encode(comment);
  const end = concat([le([4, 0x06054b50], [2, 0], [2, 0], [2, entries.length], [2, entries.length], [4, cd.length], [4, offset], [2, commentBytes.length]), commentBytes]);
  return { file: new File([...parts, cd, end], 'doc.zip', { type: 'application/octet-stream' }), raw };
}

// An archive read on its own terms: each entry's local header agrees with its directory
// entry, has no extra field or data descriptor, and its data (but `unchecked`'s) matches its checksum.
async function readZip(file, unchecked = '') {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const v = new DataView(bytes.buffer);
  const end = bytes.length - 22;
  check(v.getUint32(end, true) === 0x06054b50 && v.getUint16(end + 20, true) === 0, 'archive: end record, no comment');
  let at = v.getUint32(end + 16, true);
  check(at + v.getUint32(end + 12, true) === end, 'archive: directory before the end record');
  const entries = [];
  for (let i = 0; i < v.getUint16(end + 10, true); i += 1) {
    check(v.getUint32(at, true) === 0x02014b50, 'archive: directory entry');
    const n = v.getUint16(at + 28, true);
    const more = v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
    const offset = v.getUint32(at + 42, true);
    const name = dec.decode(bytes.subarray(at + 46, at + 46 + n));
    check(v.getUint32(offset, true) === 0x04034b50 && v.getUint16(offset + 28, true) === 0 && more === 0, `${name}: no extra fields`);
    for (let f = 0; f < 26; f += 1) check(bytes[offset + 4 + f] === bytes[at + 6 + f], `${name}: local header agrees`);
    const flags = v.getUint16(at + 8, true);
    const method = v.getUint16(at + 10, true);
    check(!(flags & 8), `${name}: no data descriptor`);
    const start = offset + 30 + n;
    const raw = bytes.slice(start, start + v.getUint32(at + 20, true));
    const data = method === 8 ? new Uint8Array(zlib.inflateRawSync(raw)) : raw;
    check(name === unchecked || (data.length === v.getUint32(at + 24, true) && crc32(data) === v.getUint32(at + 16, true)), `${name}: checksum`);
    entries.push({ name, method, time: v.getUint16(at + 12, true), date: v.getUint16(at + 14, true), raw, data, text: dec.decode(data) });
    at += 46 + n + more;
  }
  return entries;
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const has = (entries, needle) => entries.some((e) => e.text.includes(needle));
const part = (entries, name) => entries.find((e) => e.name === name);

// The photo cleaner the app passes: here it blanks a made-up GPS marker and says so.
const seen = [];
async function cleanEmbedded(media, want) {
  seen.push(media.name);
  const bytes = new Uint8Array(await media.arrayBuffer());
  const at = latin1.decode(bytes).indexOf('GPS:52.5200,13.4050');
  if (at < 0 || !want.location) return { file: media, removed: [] };
  const out = bytes.slice();
  out.fill(0x20, at, at + 20);
  return { file: new Blob([out]), removed: ['location'] };
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
const OOXML = 'http://schemas.openxmlformats.org';
const MS = 'http://schemas.microsoft.com/office';
const W = `xmlns:w="${OOXML}/wordprocessingml/2006/main"`;
const VT = `xmlns:vt="${OOXML}/officeDocument/2006/docPropsVTypes"`;
const CORE = `${XML}<cp:coreProperties xmlns:cp="${OOXML}/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"`
  + ' xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
  + '<dc:title>Quarterly Plan</dc:title><dc:subject>Bound Subject</dc:subject><dc:creator>Jane Q Public</dc:creator>'
  + '<cp:keywords>falcon</cp:keywords><cp:lastModifiedBy>Jane Q Public</cp:lastModifiedBy><cp:revision>7</cp:revision>'
  + '<cp:lastPrinted>2023-04-01T10:00:00Z</cp:lastPrinted><dcterms:created xsi:type="dcterms:W3CDTF">2023-03-01T09:00:00Z</dcterms:created>'
  + '<dcterms:modified xsi:type="dcterms:W3CDTF">2023-04-05T06:07:08Z</dcterms:modified></cp:coreProperties>';
const APP = `${XML}<Properties xmlns="${OOXML}/officeDocument/2006/extended-properties" ${VT}>`
  + '<Template>Normal.dotm</Template><TotalTime>93</TotalTime><Pages>1</Pages><Application>Microsoft Office Word</Application>'
  + '<Company>Hidden Corp Ltd</Company><Manager>Max Manager</Manager><HeadingPairs><vt:vector size="2" baseType="variant">'
  + '<vt:variant><vt:lpstr>Title</vt:lpstr></vt:variant><vt:variant><vt:i4>1</vt:i4></vt:variant></vt:vector></HeadingPairs>'
  + '<AppVersion>16.0000</AppVersion></Properties>';
const CUSTOM = `${XML}<Properties xmlns="${OOXML}/officeDocument/2006/custom-properties" ${VT}>`
  + '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="Owner"><vt:lpwstr>jane@example.com</vt:lpwstr></property></Properties>';
const BINDING = 'w:prefixMappings="xmlns:ns0=\'http://purl.org/dc/elements/1.1/\'" w:xpath="/ns1:coreProperties[1]/ns0:subject[1]"'
  + ' w:storeItemID="{6C3C8BC8-F283-45AE-878A-BAB7291924A1}"';
const LITERAL = '<w:t xml:space="preserve">Literal w:author="Visible Name" w:date="2020" stays</w:t>';
const DOCUMENT = `${XML}<w:document ${W} xmlns:w16du="${MS}/word/2023/wordml/word16du"><w:body>`
  + `<w:p w:rsidR="00112233" w:rsidRDefault="00445566"><w:r w:rsidRPr="00445566">${LITERAL}</w:r>`
  + '<w:ins w:id="1" w:author="Jane Q Public" w:date="2023-04-05T06:07:08Z" w16du:dateUtc="2023-04-05T06:07:08Z">'
  + '<w:r><w:t>added</w:t></w:r></w:ins>'
  + '<w:del w:id="2" w:author="Rex Reviewer" w:date="2023-04-05T06:07:09Z"><w:r><w:delText>gone</w:delText></w:r></w:del>'
  + '<w:commentRangeStart w:id="0"/><w:r><w:t>noted</w:t></w:r><w:commentRangeEnd w:id="0"/>'
  + '<w:fldSimple w:instr=" TITLE \\* MERGEFORMAT "><w:r><w:t>Quarterly Plan</w:t></w:r></w:fldSimple></w:p>'
  + `<w:sdt><w:sdtPr><w:dataBinding ${BINDING}/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>Bound Subject</w:t></w:r></w:p></w:sdtContent></w:sdt>`
  + '<w:sectPr w:rsidR="00112233"/></w:body></w:document>';
const COMMENTS = `${XML}<w:comments ${W}><w:comment w:id="0" w:author="Jane Q Public" w:date="2023-04-05T06:07:10Z" w:initials="JQP">`
  + '<w:p><w:r><w:t>Check this</w:t></w:r></w:p></w:comment></w:comments>';
const PEOPLE = `${XML}<w15:people xmlns:w15="${MS}/word/2012/wordml"><w15:person w15:author="Jane Q Public">`
  + '<w15:presenceInfo w15:providerId="AD" w15:userId="S::jane@example.com::0f1e"/></w15:person></w15:people>';
const SETTINGS = `${XML}<w:settings ${W} xmlns:r="${OOXML}/officeDocument/2006/relationships"><w:attachedTemplate r:id="rId1"/>`
  + '<w:rsids><w:rsidRoot w:val="00112233"/><w:rsid w:val="00112233"/><w:rsid w:val="00445566"/></w:rsids></w:settings>';
const SETTINGS_RELS = `${XML}<Relationships xmlns="${OOXML}/package/2006/relationships">`
  + `<Relationship Id="rId1" Type="${OOXML}/officeDocument/2006/relationships/attachedTemplate"`
  + ' Target="file:///C:\\Users\\janeqp\\AppData\\Roaming\\Microsoft\\Templates\\Normal.dotm" TargetMode="External"/></Relationships>';
const STYLES = `${XML}<w:styles ${W}><w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/>`
  + '<w:rsid w:val="00112233"/></w:style></w:styles>';
const TYPES = `${XML}<Types xmlns="${OOXML}/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`;
const RELS = `${XML}<Relationships xmlns="${OOXML}/package/2006/relationships"><Relationship Id="rId1" Type="t" Target="word/document.xml"/></Relationships>`;
const PHOTO = enc.encode('made-up photo GPS:52.5200,13.4050 end');

function docx(extra = []) {
  return buildZip([
    { name: '[Content_Types].xml', data: TYPES, extra: concat([le([2, 0x5455], [2, 5]), Uint8Array.of(1, 0x67, 0x45, 0x23, 0x01)]) },
    { name: '_rels/.rels', data: RELS, descriptor: true },
    { name: 'docProps/core.xml', data: CORE },
    { name: 'docProps/app.xml', data: APP, method: 0 },
    { name: 'docProps/custom.xml', data: CUSTOM },
    { name: 'word/document.xml', data: DOCUMENT },
    { name: 'word/comments.xml', data: COMMENTS, descriptor: true },
    { name: 'word/people.xml', data: PEOPLE },
    { name: 'word/settings.xml', data: SETTINGS },
    { name: 'word/_rels/settings.xml.rels', data: SETTINGS_RELS },
    { name: 'word/styles.xml', data: STYLES },
    { name: 'word/theme/theme1.xml', data: `${XML}<a:theme xmlns:a="a" name="Office"/>`, method: 0 },
    { name: 'word/media/image1.jpeg', data: PHOTO, method: 0 },
    { name: 'word/media/image2.png', data: enc.encode('\x89PNG no location here') },
    ...extra,
  ], { comment: 'made by Jane' });
}

async function testWord() {
  const { file, raw } = docx();
  seen.length = 0;
  const r = await cleanOffice(file, { location: true, details: true }, { cleanEmbedded });
  check(r.kind === 'document' && !r.failed && r.note === '' && r.file !== file, 'docx: cleaned');
  check(r.removed.join() === ALL.join(), `docx: all five found (${r.removed})`);
  check(seen.join() === 'image1.jpeg,image2.png', 'docx: only the media go to the photo cleaner');
  check(r.file.name === file.name && r.file.type === file.type, 'docx: same name and type');
  const out = await readZip(r.file);
  check(out.map((e) => e.name).join() === [...raw.keys()].join(), 'docx: same entries in the same order');
  check(out.every((e) => e.time === 0 && e.date === DOS_1980), 'docx: every time 1980-01-01 00:00');
  for (const needle of ['Jane Q Public', 'jane@example.com', 'janeqp', 'Hidden Corp', 'Max Manager', 'Rex Reviewer',
    '2023-', 'rsid', 'JQP', 'Microsoft Office Word', '16.0000', 'GPS:', 'TotalTime', 'falcon', '>7<']) {
    check(!has(out, needle), `docx: '${needle}' is gone`);
  }
  for (const name of ['[Content_Types].xml', '_rels/.rels', 'word/theme/theme1.xml', 'word/media/image2.png']) {
    check(same(part(out, name).raw, raw.get(name)), `docx: ${name} copied byte for byte`);
  }
  check(part(out, 'docProps/app.xml').method === 0 && part(out, 'docProps/core.xml').method === 8, 'docx: compression kept');
  const core = part(out, 'docProps/core.xml').text;
  check(core.includes('<dc:title>Quarterly Plan</dc:title><dc:subject>Bound Subject</dc:subject></cp:coreProperties>'), 'docx: a title in a field and a bound subject stay');
  check(core.startsWith(`${XML}<cp:coreProperties xmlns:cp=`) && core.includes('xmlns:xsi='), 'docx: the root keeps its namespaces');
  check(part(out, 'docProps/app.xml').text.endsWith('docPropsVTypes"></Properties>'), 'docx: app properties empty');
  check(part(out, 'docProps/custom.xml').text.endsWith('docPropsVTypes"></Properties>'), 'docx: custom properties empty');
  const doc = part(out, 'word/document.xml').text;
  check(doc.includes(LITERAL), 'docx: text that looks like markup is left alone');
  check(doc.includes('<w:ins w:id="1" w:author="Author">') && doc.includes('<w:del w:id="2" w:author="Author">'), 'docx: tracked changes by Author, undated');
  check(doc.includes(`<w:dataBinding ${BINDING}/>`) && doc.includes('<w:p><w:r>'), 'docx: content otherwise as it was');
  check(part(out, 'word/comments.xml').text.includes('<w:comment w:id="0" w:author="Author" w:initials="A">'), 'docx: comment by Author');
  check(part(out, 'word/people.xml').text.includes('<w15:person w15:author="Author"><w15:presenceInfo w15:providerId="None" w15:userId="Author"/></w15:person>'), 'docx: people neutral');
  check(part(out, 'word/settings.xml').text.endsWith('<w:attachedTemplate r:id="rId1"/></w:settings>'), 'docx: session ids gone');
  check(part(out, 'word/_rels/settings.xml.rels').text.includes('Target="Normal.dotm" TargetMode="External"'), 'docx: template path cut to its name');
  check(part(out, 'word/styles.xml').text.includes('<w:qFormat/></w:style>'), 'docx: style session id gone');
  check(part(out, 'word/media/image1.jpeg').method === 0 && !same(part(out, 'word/media/image1.jpeg').raw, raw.get('word/media/image1.jpeg')), 'docx: the photo cleaned, still stored');

  const again = await cleanOffice(r.file, { location: true, details: true }, { cleanEmbedded });
  check(again.file === r.file && again.removed.length === 0 && !again.failed, 'docx: cleaning twice changes nothing');

  // Times already at 1980 are not reported as found.
  const dated = buildZip([
    { name: '[Content_Types].xml', data: TYPES, time: 0, date: DOS_1980 },
    { name: 'docProps/core.xml', data: CORE.replace(/<dc:title>.*<\/cp:coreProperties>/, '<dc:creator>Jane</dc:creator></cp:coreProperties>'), time: 0, date: DOS_1980 },
  ]).file;
  check((await cleanOffice(dated, { location: true, details: true })).removed.join() === 'people', 'docx: zip times at 1980 not counted');
  const clean = buildZip([
    { name: '[Content_Types].xml', data: TYPES, time: 0, date: DOS_1980 },
    { name: 'word/comments.xml', data: COMMENTS.replace(/ w:date="[^"]*"/, '').replace(/"Jane Q Public"/, '"Author"').replace('"JQP"', '""'), time: 0, date: DOS_1980 },
  ]).file;
  const none = await cleanOffice(clean, { location: true, details: true });
  check(none.file === clean && !none.removed.length, 'docx: nothing left to remove, blank initials included');
}

async function testLocationOnly() {
  const { file, raw } = docx();
  const r = await cleanOffice(file, { location: true, details: false }, { cleanEmbedded });
  check(r.removed.join() === 'location' && r.file !== file, 'location only: the photo cleaned');
  const out = await readZip(r.file);
  check(out.every((e) => e.date === dosDate(2023, 4, 5) && e.time === 0x3000), 'location only: times kept');
  check(out.every((e) => e.name === 'word/media/image1.jpeg' || same(e.raw, raw.get(e.name))), 'location only: nothing else changed');
  check(has(out, 'Jane Q Public') && has(out, 'rsid'), 'location only: details kept');

  const plain = docx().file;
  const without = await cleanOffice(plain, { location: true, details: false });
  check(without.file === plain && without.kind === 'document' && !without.removed.length, 'no photo cleaner: same object back');
  const neither = await cleanOffice(plain, { location: false, details: false }, { cleanEmbedded });
  check(neither.file === plain && !neither.failed, 'nothing wanted: same object back');

  // A photo cleaner that fails leaves the photo as it was, and says so.
  const broken = await cleanOffice(plain, { location: true, details: false }, { cleanEmbedded: () => Promise.reject(new Error('no')) });
  check(broken.file === plain && broken.failed && broken.note === '', 'failing photo cleaner: reported');
}

async function testExcel() {
  const S = `xmlns="${OOXML}/spreadsheetml/2006/main"`;
  const P = `${OOXML}/package/2006/relationships`;
  const R = `${OOXML}/officeDocument/2006/relationships`;
  const MC = `${OOXML}/markup-compatibility/2006`;
  const app = APP.replace('<Company>Hidden Corp Ltd</Company><Manager>Max Manager</Manager>', '');
  const types = `${XML}<Types xmlns="${OOXML}/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="w"/>`
    + '<Override PartName="/xl/revisions/revisionHeaders.xml" ContentType="h"/><Override PartName="/xl/revisions/revisionLog1.xml" ContentType="l"/></Types>';
  const workbook = `${XML}<workbook ${S} xmlns:r="${R}" xmlns:mc="${MC}"><fileVersion appName="xl"/>`
    + '<fileSharing userName="Jane Q Public" readOnlyRecommended="1"/><workbookPr/>'
    + `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice Requires="x15"><x15ac:absPath url="C:\\Users\\janeqp\\Documents\\"`
    + ` xmlns:x15ac="${MS}/spreadsheetml/2010/11/ac"/></mc:Choice></mc:AlternateContent>`
    + '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const rels = `${XML}<Relationships xmlns="${P}"><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/>`
    + `<Relationship Id="rId2" Type="${R}/revisionHeaders" Target="revisions/revisionHeaders.xml"/></Relationships>`;
  const comments = `${XML}<comments ${S}><authors><author>Jane Q Public</author><author>tc={0}</author></authors>`
    + '<commentList><comment ref="A1" authorId="0"><text><t>Jane Q Public: see</t></text></comment></commentList></comments>';
  const threaded = `${XML}<ThreadedComments xmlns="p"><threadedComment ref="A1" dT="2023-04-05T06:07:08.00" personId="{1}" id="{0}">`
    + '<text>see</text></threadedComment></ThreadedComments>';
  const { file, raw } = buildZip([
    { name: '[Content_Types].xml', data: types },
    { name: 'docProps/app.xml', data: app },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: rels },
    { name: 'xl/worksheets/sheet1.xml', data: `${XML}<worksheet ${S}><sheetData/></worksheet>` },
    { name: 'xl/comments1.xml', data: comments },
    { name: 'xl/persons/person.xml', data: `${XML}<personList xmlns="p"><person displayName="Jane Q Public" id="{1}" userId="jane@example.com" providerId="AD"/></personList>` },
    { name: 'xl/threadedComments/threadedComment1.xml', data: threaded },
    { name: 'xl/revisions/revisionHeaders.xml', data: `${XML}<headers ${S}><header userName="Jane Q Public" dateTime="2023-04-05T06:07:08"/></headers>` },
    { name: 'xl/revisions/_rels/revisionHeaders.xml.rels', data: `${XML}<Relationships xmlns="${P}"><Relationship Id="rId1" Type="${R}/revisionLog" Target="revisionLog1.xml"/></Relationships>` },
    { name: 'xl/revisions/revisionLog1.xml', data: `${XML}<revisions ${S}><rcc><oc r="A1"><v>old secret</v></oc></rcc></revisions>` },
    { name: 'xl/media/image1.png', data: PHOTO },
  ]);
  const r = await cleanOffice(file, { location: true, details: true }, { cleanEmbedded });
  check(r.removed.join() === ALL.join() && !r.failed, `xlsx: all five found (${r.removed})`);
  const out = await readZip(r.file);
  const left = [...raw.keys()].filter((n) => !n.startsWith('xl/revisions/'));
  check(out.map((e) => e.name).join() === left.join(), 'xlsx: the change history removed, the rest in order');
  for (const needle of ['jane@example.com', 'janeqp', 'revisions/', '2023-', 'old secret']) check(!has(out, needle), `xlsx: '${needle}' is gone`);
  check(part(out, 'xl/comments1.xml').text.includes('<authors><author>Author</author><author>tc={0}</author></authors>'), 'xlsx: comment author neutral, the threaded link kept');
  check(part(out, 'xl/comments1.xml').text.includes('<t>Jane Q Public: see</t>'), 'xlsx: comment text left as written');
  check(part(out, 'xl/persons/person.xml').text.includes('<person displayName="Author" id="{1}" userId="Author" providerId="None"/>'), 'xlsx: person neutral');
  check(part(out, 'xl/threadedComments/threadedComment1.xml').text.includes('dT="1980-01-01T00:00:00"'), 'xlsx: threaded comment date neutral');
  const wb = part(out, 'xl/workbook.xml').text;
  check(wb.includes('<fileSharing readOnlyRecommended="1"/><workbookPr/><sheets>'), 'xlsx: saved folder and reserving user gone');
  check(part(out, '[Content_Types].xml').text.endsWith('<Override PartName="/xl/workbook.xml" ContentType="w"/></Types>'), 'xlsx: history types gone');
  check(part(out, 'xl/_rels/workbook.xml.rels').text.endsWith('Target="worksheets/sheet1.xml"/></Relationships>'), 'xlsx: history unlinked');
  check(same(part(out, 'xl/worksheets/sheet1.xml').raw, raw.get('xl/worksheets/sheet1.xml')), 'xlsx: sheet copied byte for byte');
}

async function testPowerPoint() {
  const PNS = `xmlns:p="${OOXML}/presentationml/2006/main"`;
  const P188 = `xmlns:p188="${MS}/powerpoint/2018/8/main"`;
  const PRESENCE = `<p:extLst><p:ext uri="{19B8F6BF-5375-455C-9EA6-DF929625EA0E}"><p15:presenceInfo xmlns:p15="${MS}/powerpoint/2012/main"`;
  const authors = `${XML}<p:cmAuthorLst ${PNS}><p:cmAuthor id="1" name="Jane Q Public" initials="JQP" lastIdx="1" clrIdx="0">`
    + `${PRESENCE} userId="jane@example.com" providerId="AD"/></p:ext></p:extLst></p:cmAuthor></p:cmAuthorLst>`;
  const modern = `${XML}<p188:cmLst ${P188}><p188:cm id="{2}" authorId="{1}" created="2023-04-05T06:07:08.000"><p188:replyLst>`
    + '<p188:reply id="{3}" authorId="{1}" created="2023-04-05T06:07:09.000"/></p188:replyLst></p188:cm></p188:cmLst>';
  const { file, raw } = buildZip([
    { name: '[Content_Types].xml', data: TYPES, date: DOS_1980 },
    { name: 'ppt/presentation.xml', data: `${XML}<p:presentation ${PNS}/>`, date: DOS_1980 },
    { name: 'ppt/commentAuthors.xml', data: authors, date: DOS_1980 },
    { name: 'ppt/comments/comment1.xml', data: `${XML}<p:cmLst ${PNS}><p:cm authorId="1" dt="2023-04-05T06:07:08.000" idx="1"><p:text>Fix</p:text></p:cm></p:cmLst>`, date: DOS_1980 },
    { name: 'ppt/authors.xml', data: `${XML}<p188:authorLst ${P188}><p188:author id="{1}" name="Jane Q Public" initials="JQP" userId="S::jane@example.com::1" providerId="AD"/></p188:authorLst>`, date: DOS_1980 },
    { name: 'ppt/comments/modernComment_1.xml', data: modern, date: DOS_1980 },
  ]);
  const r = await cleanOffice(file, { location: true, details: true }, { cleanEmbedded });
  check(r.removed.join() === 'people,time', `pptx: people and times found (${r.removed})`);
  const out = await readZip(r.file);
  check(!has(out, 'Jane') && !has(out, 'jane@') && !has(out, 'JQP') && !has(out, '2023-'), 'pptx: names and dates gone');
  const neutral = `<p:cmAuthor id="1" name="Author" initials="A" lastIdx="1" clrIdx="0">${PRESENCE} userId="Author" providerId="None"/>`;
  check(part(out, 'ppt/commentAuthors.xml').text.includes(neutral), 'pptx: comment author neutral');
  check(part(out, 'ppt/authors.xml').text.includes('name="Author" initials="A" userId="Author" providerId="None"'), 'pptx: author list neutral');
  check(part(out, 'ppt/comments/comment1.xml').text.includes('<p:cm authorId="1" idx="1">'), 'pptx: comment undated');
  check(part(out, 'ppt/comments/modernComment_1.xml').text.split('created="1980-01-01T00:00:00"').length === 3, 'pptx: modern comments dated neutrally');
  check(same(part(out, 'ppt/presentation.xml').raw, raw.get('ppt/presentation.xml')), 'pptx: slides copied byte for byte');
}

const ODF_NS = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"'
  + ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"';
const META = `${XML}<office:document-meta ${ODF_NS} xmlns:xlink="http://www.w3.org/1999/xlink" office:version="1.3"><office:meta>`
  + '<meta:initial-creator>Jane Q Public</meta:initial-creator><dc:creator>Jane Q Public</dc:creator><dc:title>Quarterly Plan</dc:title>'
  + '<meta:creation-date>2023-03-01T09:00:00</meta:creation-date><dc:date>2023-04-05T06:07:08</dc:date>'
  + '<meta:printed-by>Jane Q Public</meta:printed-by><meta:print-date>2023-04-01T10:00:00</meta:print-date>'
  + '<meta:editing-cycles>7</meta:editing-cycles><meta:editing-duration>PT1H33M</meta:editing-duration>'
  + '<meta:template xlink:type="simple" xlink:href="../../janeqp/Templates/plan.ott" xlink:title="plan"/>'
  + '<meta:generator>LibreOffice/24.2</meta:generator><meta:document-statistic meta:page-count="1"/>'
  + '<meta:user-defined meta:name="Client">Acme</meta:user-defined><meta:user-defined meta:name="Reviewer">rex@example.com</meta:user-defined>'
  + '</office:meta></office:document-meta>';
const CONTENT = `${XML}<office:document-content ${ODF_NS} office:version="1.3"><office:body><office:text>`
  + '<text:tracked-changes><text:changed-region text:id="ct1"><text:insertion><office:change-info><dc:creator>Rex Reviewer</dc:creator>'
  + '<dc:date>2023-04-05T06:07:08</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes>'
  + '<text:p>Title: <text:title>Quarterly Plan</text:title>, client: <text:user-defined text:name="Client">Acme</text:user-defined>.</text:p>'
  + '<text:p><office:annotation><dc:creator>Jane Q Public</dc:creator><dc:date>2023-04-05T06:07:09</dc:date>'
  + '<meta:creator-initials>JQP</meta:creator-initials><text:p>Comment</text:p></office:annotation>'
  + 'Body <text:change-start text:change-id="ct1"/>new<text:change-end text:change-id="ct1"/> dc:creator stays.</text:p>'
  + '</office:text></office:body></office:document-content>';
const STYLES_ODF = `${XML}<office:document-styles ${ODF_NS} office:version="1.3"/>`;
const MANIFEST = `${XML}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">`
  + '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/></manifest:manifest>';

function odt({ manifest = MANIFEST, mimetypeFirst = true } = {}) {
  const mimetype = { name: 'mimetype', data: 'application/vnd.oasis.opendocument.text', method: 0 };
  const rest = [
    { name: 'content.xml', data: CONTENT },
    { name: 'styles.xml', data: STYLES_ODF },
    { name: 'meta.xml', data: META },
    { name: 'Pictures/1000.jpg', data: PHOTO, method: 0 },
    { name: 'Thumbnails/thumbnail.png', data: enc.encode('\x89PNG thumb'), method: 0 },
    { name: 'META-INF/manifest.xml', data: manifest },
  ];
  return buildZip(mimetypeFirst ? [mimetype, ...rest] : [rest[0], mimetype, ...rest.slice(1)]);
}

async function testOpenDocument() {
  const { file, raw } = odt();
  const r = await cleanOffice(file, { location: true, details: true }, { cleanEmbedded });
  check(r.removed.join() === ALL.join() && !r.failed, `odt: all five found (${r.removed})`);
  const out = await readZip(r.file);
  check(out.map((e) => e.name).join() === [...raw.keys()].join(), 'odt: same entries in the same order');
  check(out[0].name === 'mimetype' && out[0].method === 0 && same(out[0].raw, raw.get('mimetype')), 'odt: mimetype first and stored');
  for (const needle of ['Jane', 'Rex', 'rex@', 'janeqp', 'JQP', '2023-', 'LibreOffice', 'PT1H33M', 'GPS:']) check(!has(out, needle), `odt: '${needle}' is gone`);
  const meta = part(out, 'meta.xml').text;
  const shown = '<dc:title>Quarterly Plan</dc:title><meta:user-defined meta:name="Client">Acme</meta:user-defined>';
  check(meta.endsWith(`office:version="1.3"><office:meta>${shown}</office:meta></office:document-meta>`), 'odt: meta empty but for what fields show');
  const content = part(out, 'content.xml').text;
  const change = '<office:change-info><dc:creator>Author</dc:creator><dc:date>1980-01-01T00:00:00</dc:date></office:change-info>';
  check(content.includes(change), 'odt: tracked change neutral');
  const comment = '<office:annotation><dc:creator>Author</dc:creator><meta:creator-initials>A</meta:creator-initials><text:p>Comment</text:p>';
  check(content.includes(comment), 'odt: comment by Author, undated');
  check(content.includes('<text:title>Quarterly Plan</text:title>') && content.includes(' dc:creator stays.'), 'odt: text left alone');
  for (const name of ['styles.xml', 'Thumbnails/thumbnail.png', 'META-INF/manifest.xml']) check(same(part(out, name).raw, raw.get(name)), `odt: ${name} copied byte for byte`);

  const moved = await cleanOffice(odt({ mimetypeFirst: false }).file, { location: false, details: true });
  check((await readZip(moved.file))[0].name === 'mimetype', 'odt: mimetype put first');

  const locked = odt({ manifest: MANIFEST.replace('/>', '><manifest:encryption-data/></manifest:file-entry>') }).file;
  const e = await cleanOffice(locked, { location: true, details: true }, { cleanEmbedded });
  check(e.file === locked && e.kind === 'document' && e.failed && e.note === 'encrypted', 'odt with a password: left, said to be encrypted');
}

// Sizes an entry claims but does not hold: no memory is set aside for them.
async function testClaimedSizes() {
  const want = { location: true, details: true };
  // The deflated photo claims 512 MiB. Any array asked for over 16 MiB is noted and refused.
  const { file, raw } = buildZip([
    { name: '[Content_Types].xml', data: TYPES },
    { name: 'docProps/core.xml', data: CORE },
    { name: 'word/media/image1.jpeg', data: PHOTO, usize: 512 * 1024 * 1024 },
  ]);
  const RealUint8Array = Uint8Array;
  let largest = 0;
  globalThis.Uint8Array = new Proxy(RealUint8Array, {
    construct(target, args, newTarget) {
      if (typeof args[0] === 'number') {
        largest = Math.max(largest, args[0]);
        if (args[0] > 16 * 1024 * 1024) throw new RangeError('set aside');
      }
      return Reflect.construct(target, args, newTarget);
    },
  });
  let r;
  try {
    r = await cleanOffice(file, want, { cleanEmbedded });
  } finally {
    globalThis.Uint8Array = RealUint8Array;
  }
  check(largest < 1024 * 1024, `claimed 512 MiB: no memory set aside for it (largest ${largest})`);
  check(r.failed && r.note === '' && r.kind === 'document' && r.removed.join() === 'people,time,history', `claimed 512 MiB: not fully checked, the rest cleaned (${r.removed})`);
  const out = await readZip(r.file, 'word/media/image1.jpeg');
  check(same(part(out, 'word/media/image1.jpeg').raw, raw.get('word/media/image1.jpeg')), 'claimed 512 MiB: the photo left as it was');
  check(!has(out, 'Jane Q Public'), 'claimed 512 MiB: the properties still cleaned');

  // An XML part claimed over 64 MiB is not read; the others are cleaned as usual.
  const large = buildZip([
    { name: '[Content_Types].xml', data: TYPES },
    { name: 'docProps/core.xml', data: CORE },
    { name: 'word/comments.xml', data: COMMENTS, usize: 64 * 1024 * 1024 + 1 },
  ]);
  const r2 = await cleanOffice(large.file, want);
  check(r2.failed && r2.note === '' && r2.removed.join() === 'people,time,history', `large part: not fully checked, the rest cleaned (${r2.removed})`);
  const out2 = await readZip(r2.file, 'word/comments.xml');
  check(same(part(out2, 'word/comments.xml').raw, large.raw.get('word/comments.xml')), 'large part: left as it was');
  check(!part(out2, 'docProps/core.xml').text.includes('Jane Q Public'), 'large part: the properties still cleaned');
}

// A compound file with `streams` at its top, and `nested` inside a storage, its directory
// spread over two sectors.
function compound(streams, nested = []) {
  const sector = () => new Uint8Array(512);
  const header = sector();
  const h = new DataView(header.buffer);
  header.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  h.setUint16(24, 0x3e, true);
  h.setUint16(26, 3, true);
  h.setUint16(28, 0xfffe, true);
  h.setUint16(30, 9, true);
  h.setUint16(32, 6, true);
  h.setUint32(44, 1, true);
  h.setUint32(48, 1, true);
  h.setUint32(56, 4096, true);
  h.setUint32(60, 0xfffffffe, true);
  h.setUint32(68, 0xfffffffe, true);
  for (let i = 0; i < 109; i += 1) h.setUint32(76 + i * 4, i === 0 ? 0 : 0xffffffff, true);
  const fat = new DataView(sector().buffer);
  for (let i = 0; i < 128; i += 1) fat.setUint32(i * 4, 0xffffffff, true);
  fat.setUint32(0, 0xfffffffd, true);
  fat.setUint32(4, 2, true);
  fat.setUint32(8, 0xfffffffe, true);
  const dir = new Uint8Array(1024);
  const d = new DataView(dir.buffer);
  const entry = (id, name, type, child = 0xffffffff, right = 0xffffffff) => {
    for (let i = 0; i < name.length; i += 1) d.setUint16(id * 128 + i * 2, name.charCodeAt(i), true);
    d.setUint16(id * 128 + 64, (name.length + 1) * 2, true);
    dir[id * 128 + 66] = type;
    d.setUint32(id * 128 + 68, 0xffffffff, true);
    d.setUint32(id * 128 + 72, right, true);
    d.setUint32(id * 128 + 76, child, true);
  };
  const top = [...streams.map((s) => [s, 2]), ...(nested.length ? [['MBD0001', 1]] : [])];
  entry(0, 'Root Entry', 5, 1);
  top.forEach(([name, type], i) => entry(i + 1, name, type, type === 1 ? top.length + 1 : 0xffffffff, i + 1 < top.length ? i + 2 : 0xffffffff));
  nested.forEach((name, i) => entry(top.length + 1 + i, name, 2, 0xffffffff, i + 1 < nested.length ? top.length + 2 + i : 0xffffffff));
  return new File([header, new Uint8Array(fat.buffer), dir], 'old.bin');
}

async function testCompound() {
  const doc = compound(['\x05SummaryInformation', 'Data', '1Table', 'WordDocument']);
  const r1 = await cleanOffice(doc, { location: true, details: true });
  check(r1.file === doc && r1.kind === 'document' && r1.failed && r1.note === 'old-format', '.doc: old format, left as it is');
  for (const stream of ['Workbook', 'Book', 'PowerPoint Document']) {
    check((await cleanOffice(compound(['x', stream]), { details: true })).note === 'old-format', `${stream}: old format`);
  }
  const locked = compound(['\x06DataSpaces', 'EncryptionInfo', 'EncryptedPackage']);
  const r2 = await cleanOffice(locked, { location: true, details: true });
  check(r2.file === locked && r2.kind === 'document' && r2.failed && r2.note === 'encrypted', 'password-protected docx: encrypted');
  const other = await cleanOffice(compound(['Contents', '__properties_version1.0'], ['WordDocument']), { details: true });
  check(other.kind === '' && !other.failed && other.note === '', 'another compound file, a document only inside it: not one');
  const cut = compound(['WordDocument']).slice(0, 700);
  check((await cleanOffice(cut, { details: true })).kind === '', 'a cut compound file: not known');
}

async function testRefused() {
  const want = { location: true, details: true };
  const full = new Uint8Array(await docx().file.arrayBuffer());
  const truncated = new File([full.slice(0, full.length - 40)], 'cut.docx');
  const r1 = await cleanOffice(truncated, want, { cleanEmbedded });
  check(r1.file === truncated && r1.kind === 'document' && r1.failed && r1.note === 'damaged', 'cut docx: damaged');

  const bad = new Uint8Array(full);
  const at = latin1.decode(bad).indexOf('docProps/core.xml') + 'docProps/core.xml'.length;
  bad[at + 3] ^= 0xff;
  const r2 = await cleanOffice(new File([bad], 'bad.docx'), want, { cleanEmbedded });
  check(r2.failed && r2.note === 'damaged' && r2.kind === 'document', 'corrupt part: damaged');

  const locked = docx([{ name: 'word/vbaData.xml', data: 'x', flags: 1 }]).file;
  check((await cleanOffice(locked, want)).note === 'damaged', 'encrypted entry: damaged');
  // The first directory entry's compressed size set to the ZIP64 marker. The archive comment
  // is 12 bytes, so the end record starts 34 bytes from the end.
  const zip64 = new Uint8Array(full);
  const z = new DataView(zip64.buffer);
  z.setUint32(z.getUint32(zip64.length - 34 + 16, true) + 20, 0xffffffff, true);
  check((await cleanOffice(new File([zip64], 'z.docx'), want)).note === 'damaged', 'ZIP64 sizes: damaged');

  const signed = docx([{ name: '_xmlsignatures/sig1.xml', data: '<Signature/>' }]).file;
  const r3 = await cleanOffice(signed, want, { cleanEmbedded });
  check(r3.file === signed && r3.failed && r3.note === 'signed', 'signed docx: left as it is');

  // Over 512 MiB: a stored part made 600 MiB longer, read only where it is asked for.
  const { file } = buildZip([{ name: '[Content_Types].xml', data: TYPES }, { name: 'word/document.xml', data: DOCUMENT, method: 0 }]);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const v = new DataView(bytes.buffer);
  const end = bytes.length - 22;
  const cd = v.getUint32(end + 16, true);
  const second = cd + 46 + '[Content_Types].xml'.length;
  const gap = v.getUint32(second + 42, true) + 30 + 'word/document.xml'.length;
  const pad = 600 * 1024 * 1024;
  v.setUint32(second + 20, v.getUint32(second + 20, true) + pad, true);
  v.setUint32(second + 24, v.getUint32(second + 24, true) + pad, true);
  v.setUint32(end + 16, cd + pad, true);
  const big = {
    size: bytes.length + pad,
    slice(from, to) {
      const out = new Uint8Array(to - from);
      for (let i = from; i < to; i += 1) out[i - from] = i < gap ? bytes[i] : i >= gap + pad ? bytes[i - pad] : 0;
      return new Blob([out]);
    },
  };
  const tooBig = await cleanOffice(big, want);
  check(tooBig.file === big && tooBig.note === 'too-big' && tooBig.failed && tooBig.kind === 'document', 'over 512 MiB: too big');
}

async function testNotDocuments() {
  const want = { location: true, details: true };
  for (const [label, file] of [
    ['text', new File(['just some text, long enough to be read as a header'], 'a.txt')],
    ['empty', new File([], 'e')],
    ['plain zip', buildZip([{ name: 'a.txt', data: 'hello' }, { name: 'docProps/core.xml', data: CORE }]).file],
    ['epub', buildZip([{ name: 'mimetype', data: 'application/epub+zip', method: 0 }, { name: 'META-INF/container.xml', data: '<c/>' }]).file],
    ['zip with another mimetype', buildZip([{ name: 'mimetype', data: 'application/x-other', method: 0 }, { name: 'META-INF/manifest.xml', data: MANIFEST }]).file],
    ['broken plain zip', new File([new Uint8Array(await buildZip([{ name: 'a.txt', data: 'hello' }]).file.arrayBuffer()).slice(0, 40)], 'b.zip')],
  ]) {
    const r = await cleanOffice(file, want, { cleanEmbedded });
    check(r.file === file && r.kind === '' && !r.failed && r.note === '' && !r.removed.length, `${label}: not a document, left as it is`);
  }
}

export async function runOfficeDetailsTest() {
  await testWord();
  await testLocationOnly();
  await testExcel();
  await testPowerPoint();
  await testOpenDocument();
  await testClaimedSizes();
  await testCompound();
  await testRefused();
  await testNotDocuments();
  console.log('--- OFFICE DETAILS TESTS PASSED ---');
}
