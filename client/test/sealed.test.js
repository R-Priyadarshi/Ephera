/**
 * EPHERA — Sealed files (Stage 45)
 *
 * COVERS:
 * 1. Sealed and opened again, byte for byte: an empty file, a file smaller than a piece, one
 *    of exactly two pieces and one of a few pieces and a bit; the name and type come back.
 * 2. The header says the format, the rounds (600,000 by default) and the piece size.
 * 3. Wrong words, a changed header, a changed, dropped, repeated or swapped piece, a file cut
 *    short or with bytes added, a file that is not sealed and a later version: each refused.
 * 4. Words: made from the list, read in any case with anything between them, and the
 *    places of words not on the list given back.
 * 5. A name too long for the description is cut, keeping its ending.
 * 6. The first bytes can be read, checked, before the rest is opened.
 */

import {
  DESCRIPTION_BYTES,
  HEADER_BYTES,
  SEAL_ROUNDS,
  SEAL_WORDS,
  SealedError,
  looksSealed,
  makeSealWords,
  openSealed,
  readSealWords,
  readSealed,
  sealFile,
  sealedHead,
} from '../sealed.js';
import { WORDS } from '../spoken-code.js';

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

// Small pieces and few rounds, so that many files are sealed quickly.
const FAST = { rounds: 100_000, pieceBytes: 64 * 1024 };
const PIECE = FAST.pieceBytes;

function bytesOf(length, seed) {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

async function seal(plain, words, { name = 'notes.txt', type = 'text/plain', ...opts } = {}) {
  const parts = [];
  const size = await sealFile(new Blob([plain]), { name, type }, words, (bytes) => { parts.push(bytes.slice()); }, { ...FAST, ...opts });
  const sealed = new Uint8Array(await new Blob(parts).arrayBuffer());
  assert(sealed.length === size, `sealFile said ${size} bytes but wrote ${sealed.length}`);
  return sealed;
}

async function open(sealed, words) {
  const file = new Blob([sealed]);
  const opened = await readSealed(file, words);
  const parts = [];
  await openSealed(file, opened, (bytes) => { parts.push(bytes.slice()); });
  return { opened, plain: new Uint8Array(await new Blob(parts).arrayBuffer()) };
}

async function refused(sealed, words, code, what) {
  try {
    await open(sealed, words);
  } catch (err) {
    assert(err instanceof SealedError, `${what}: threw ${err && err.message} instead of a SealedError`);
    assert(err.code === code, `${what}: refused as "${err.code}", not "${code}"`);
    return;
  }
  throw new Error(`FAIL: ${what} was opened`);
}

const same = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);

async function testRoundTrips(words) {
  for (const [length, what] of [[0, 'an empty file'], [1000, 'a small file'], [2 * PIECE, 'two whole pieces'], [3 * PIECE + 77, 'a few pieces and a bit']]) {
    const plain = bytesOf(length, length + 1);
    const sealed = await seal(plain, words, { name: `${what}.bin`, type: 'application/octet-stream' });
    const pieces = Math.max(1, Math.ceil(length / PIECE));
    const expected = HEADER_BYTES + DESCRIPTION_BYTES + 16 + length + 16 * pieces;
    assert(sealed.length === expected, `${what}: ${sealed.length} sealed bytes, expected ${expected}`);
    const { opened, plain: back } = await open(sealed, words);
    assert(same(back, plain), `${what}: opened bytes differ from the original`);
    assert(opened.name === `${what}.bin` && opened.type === 'application/octet-stream' && opened.size === length,
      `${what}: description came back as ${JSON.stringify({ name: opened.name, type: opened.type, size: opened.size })}`);
    assert(looksSealed(sealed.subarray(0, 32)), `${what}: not recognised as sealed`);
    const head = await sealedHead(new Blob([sealed]), opened, 1024);
    assert(same(head, plain.subarray(0, 1024)), `${what}: the first bytes differ`);
  }
}

async function testHeader(words) {
  const parts = [];
  await sealFile(new Blob([new Uint8Array(10)]), { name: 'a', type: '' }, words, (bytes) => { parts.push(bytes.slice()); });
  const header = new Uint8Array(await new Blob(parts).slice(0, HEADER_BYTES).arrayBuffer());
  assert(new TextDecoder().decode(header.subarray(0, 16)) === 'EPHERA SEALED 1\n', 'the header does not start with the format');
  const view = new DataView(header.buffer);
  assert(view.getUint32(16) === SEAL_ROUNDS && SEAL_ROUNDS === 600_000, `the header says ${view.getUint32(16)} rounds`);
  assert(view.getUint32(20) === 1024 * 1024, `the header says pieces of ${view.getUint32(20)} bytes`);
  // Two sealings of the same file with the same words share nothing.
  const again = await seal(new Uint8Array(10), words);
  const first = await seal(new Uint8Array(10), words);
  assert(!same(again.subarray(24, 40), first.subarray(24, 40)), 'two sealings used the same salt');
  assert(!same(again.subarray(HEADER_BYTES), first.subarray(HEADER_BYTES)), 'two sealings gave the same bytes');
}

async function testRefusals(words) {
  const plain = bytesOf(3 * PIECE + 500, 7);
  const sealed = await seal(plain, words);
  const firstPiece = HEADER_BYTES + DESCRIPTION_BYTES + 16;
  const step = PIECE + 16;
  const edit = (fn) => { const copy = sealed.slice(); fn(copy); return copy; };

  const other = makeSealWords();
  await refused(sealed, other, 'words', 'other words');
  await refused(sealed, words.slice(0, 6), 'words', 'six words');
  await refused(edit((b) => { b[30] ^= 1; }), words, 'words', 'a changed salt');
  await refused(edit((b) => { b[HEADER_BYTES + 5] ^= 1; }), words, 'words', 'a changed description');
  await refused(edit((b) => { b[firstPiece + step + 9] ^= 1; }), words, 'damaged', 'a changed piece');
  await refused(edit((b) => { b[sealed.length - 1] ^= 1; }), words, 'damaged', 'a changed last tag');

  // Rounds out of range, and the version, both before any work is done.
  await refused(edit((b) => { new DataView(b.buffer).setUint32(16, 50); }), words, 'damaged', 'too few rounds');
  await refused(edit((b) => { new DataView(b.buffer).setUint32(16, 4_000_000_000); }), words, 'damaged', 'too many rounds');
  await refused(edit((b) => { b[14] = 0x32; }), words, 'newer', 'a later version');
  await refused(new TextEncoder().encode('just a text file, long enough to have a header, and then some more'), words, 'not-sealed', 'a plain file');
  await refused(new Uint8Array(5), words, 'not-sealed', 'a tiny file');

  // Pieces dropped, repeated, swapped; the file cut short or made longer.
  const cut = (from, to) => new Uint8Array([...sealed.subarray(0, from), ...sealed.subarray(to)]);
  await refused(cut(firstPiece, firstPiece + step), words, 'damaged', 'a dropped piece');
  await refused(sealed.subarray(0, firstPiece + 3 * step), words, 'damaged', 'the last piece cut off');
  await refused(sealed.subarray(0, sealed.length - 10), words, 'damaged', 'a file cut short');
  await refused(new Uint8Array([...sealed, 1, 2, 3]), words, 'damaged', 'bytes added');
  const swapped = sealed.slice();
  swapped.set(sealed.subarray(firstPiece, firstPiece + step), firstPiece + step);
  swapped.set(sealed.subarray(firstPiece + step, firstPiece + 2 * step), firstPiece);
  await refused(swapped, words, 'damaged', 'two pieces swapped');
  const repeated = sealed.slice();
  repeated.set(sealed.subarray(firstPiece, firstPiece + step), firstPiece + step);
  await refused(repeated, words, 'damaged', 'a piece repeated');
  // A file of whole pieces cannot lose its last one unnoticed either.
  const whole = await seal(bytesOf(2 * PIECE, 3), words);
  await refused(whole.subarray(0, whole.length - step), words, 'damaged', 'the last whole piece cut off');
}

function testWords() {
  const list = new Set(WORDS);
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const words = makeSealWords();
    assert(words.length === SEAL_WORDS && SEAL_WORDS === 7, `${words.length} words made`);
    assert(words.every((w) => list.has(w)), `a word not on the list: ${words.join(' ')}`);
    seen.add(words.join(' '));
  }
  assert(seen.size === 200, 'the same words were made twice');
  const read = readSealWords('  Acid, ACORN-acre\nacts   afar  aged agent ');
  assert(read.words.join(' ') === 'acid acorn acre acts afar aged agent' && read.unknown.length === 0, `read as ${JSON.stringify(read)}`);
  const typo = readSealWords('acid acron acre acts afar aged agentt');
  assert(JSON.stringify(typo.unknown) === '[2,7]', `unknown places ${JSON.stringify(typo.unknown)}`);
}

async function testLongName(words) {
  const name = `${'a very long name '.repeat(30)}.jpg`;
  const { opened } = await open(await seal(new Uint8Array(3), words, { name }), words);
  assert(opened.name.length <= 255 && opened.name.endsWith('.jpg'), `a long name came back as ${opened.name.length} characters: ${opened.name.slice(-20)}`);
  const wide = `${'😀'.repeat(250)}.png`;
  const { opened: back } = await open(await seal(new Uint8Array(3), words, { name: wide, type: 'image/png' }), words);
  assert(back.name.endsWith('.png') && back.type === 'image/png', 'a long name of wide characters lost its ending');
  assert(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(back.name), 'a long name was cut inside a character');
}

export async function runSealedTest() {
  console.log('--- STARTING SEALED FILE TEST (STAGE 45) ---');
  const words = makeSealWords();
  await testRoundTrips(words);
  await testHeader(words);
  await testRefusals(words);
  testWords();
  await testLongName(words);
  console.log('--- SEALED FILE TEST (STAGE 45) PASSED ---');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runSealedTest().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
