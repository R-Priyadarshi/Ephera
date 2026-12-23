/**
 * EPHERA — Sealed notes (Stage 46)
 *
 * COVERS:
 * 1. Notes sealed and opened again, character for character: short, at each size's edge, in
 *    Hindi, with emoji, and as long as allowed; a new salt, so a new link, every time.
 * 2. The link says the version and the rounds (600,000 by default), and its length only
 *    which of the five sizes the note fits in.
 * 3. Wrong words, a changed byte anywhere, a link cut short or made longer, what is not a
 *    note, a later version and rounds out of range: each refused, with its reason.
 * 4. A note opened with the right words but made wrongly inside (no length, a length too
 *    long, padding that is not zero, text that is not UTF-8): refused as damaged.
 * 5. Notes that are empty or too long are not sealed; the limit counts bytes.
 * 6. The note in a pasted link is found, whatever is around it.
 */

import { SealedError, deriveKey, makeSealWords } from '../sealed.js';
import {
  NOTE_MAX_BYTES,
  NOTE_SIZES,
  noteLength,
  noteLink,
  openNote,
  readNoteLink,
  sealNote,
} from '../sealed-note.js';

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

// Few rounds, so that many notes are sealed quickly.
const FAST = { rounds: 100_000 };

function bytesOfToken(token) {
  const raw = atob(token.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function tokenOf(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function refused(token, words, code, what) {
  try {
    await openNote(token, words);
  } catch (err) {
    assert(err instanceof SealedError, `${what}: ${err && err.message}`);
    assert(err.code === code, `${what}: refused as '${err.code}', not '${code}'`);
    return;
  }
  throw new Error(`FAIL: ${what} was opened`);
}

// A note sealed the way sealNote does it, but with whatever plaintext the test gives.
async function sealRaw(plain, words, units = 1) {
  const header = new Uint8Array(18);
  header[0] = 1;
  header[1] = units;
  crypto.getRandomValues(header.subarray(2));
  const key = await deriveKey(words, header.subarray(2), units * 100_000);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12), additionalData: header }, key, plain));
  return tokenOf(new Uint8Array([...header, ...sealed]));
}

async function testRoundTrips(words) {
  const notes = [
    'x',
    'wifi: correct horse battery staple',
    'a'.repeat(62),
    'a'.repeat(63),
    'खाता संख्या 0123 4567 8901 — IFSC SBIN0000001',
    'emoji 🔐🗝️ and a\nsecond line\twith a tab',
    'b'.repeat(NOTE_MAX_BYTES),
    'क'.repeat(Math.floor(NOTE_MAX_BYTES / 3)),
  ];
  for (const note of notes) {
    const token = await sealNote(note, words, FAST);
    const back = await openNote(token, words);
    assert(back === note, `a note of ${noteLength(note)} bytes came back changed`);
    const size = bytesOfToken(token).length - 18 - 16;
    assert(NOTE_SIZES.includes(size), `a note sealed to ${size} bytes`);
    assert(size === NOTE_SIZES.find((n) => n >= noteLength(note) + 2), `a note of ${noteLength(note)} bytes sealed to ${size}, not the smallest size it fits`);
  }
  const once = await sealNote('the same note', words, FAST);
  const twice = await sealNote('the same note', words, FAST);
  assert(once !== twice, 'the same note sealed twice gave the same link');
  assert(bytesOfToken(once).subarray(2, 18).some((b, i) => b !== bytesOfToken(twice)[2 + i]), 'two notes shared a salt');
  // Pasted words are read as typed elsewhere: any case, any separators, by the caller.
  await refused(once, makeSealWords(), 'words', 'a note opened with other words');
}

async function testHeader(words) {
  const token = await sealNote('header', words);
  const bytes = bytesOfToken(token);
  assert(bytes[0] === 1, `version ${bytes[0]}`);
  assert(bytes[1] === 6, `the link says ${bytes[1] * 100_000} rounds, not 600,000`);
  assert(await openNote(token, words) === 'header', 'a note sealed with the default rounds did not open');
  assert(token.length <= 1411, `a link of ${token.length} characters`);
  const longest = await sealNote('c'.repeat(NOTE_MAX_BYTES), words, FAST);
  assert(longest.length === Math.ceil((18 + 1024 + 16) * 4 / 3), `the longest note's link is ${longest.length} characters`);
  assert(noteLink('https://ephera.pages.dev', 'abc') === 'https://ephera.pages.dev/#note=abc', 'the link is not written as expected');
}

async function testRefusals(words) {
  const token = await sealNote('refusals', words, FAST);
  const bytes = bytesOfToken(token);
  const edit = (fn) => {
    const copy = bytes.slice();
    fn(copy);
    return tokenOf(copy);
  };
  await refused(edit((b) => { b[5] ^= 1; }), words, 'words', 'a changed salt');
  await refused(edit((b) => { b[18] ^= 1; }), words, 'words', 'a changed first byte of the note');
  await refused(edit((b) => { b[b.length - 1] ^= 1; }), words, 'words', 'a changed tag');
  await refused(edit((b) => { b[1] = 2; }), words, 'words', 'rounds changed to others in range');
  await refused(edit((b) => { b[1] = 0; }), words, 'damaged', 'no rounds');
  await refused(edit((b) => { b[1] = 101; }), words, 'damaged', 'too many rounds');
  await refused(edit((b) => { b[0] = 2; }), words, 'newer', 'a later version');
  await refused(edit((b) => { b[0] = 0; }), words, 'not-sealed', 'version 0');
  await refused(tokenOf(bytes.subarray(0, bytes.length - 1)), words, 'damaged', 'a link one byte short');
  await refused(tokenOf(bytes.subarray(0, 40)), words, 'damaged', 'a link cut short');
  await refused(tokenOf(new Uint8Array([...bytes, 0])), words, 'damaged', 'a link one byte longer');
  await refused(token.slice(0, -3), words, 'damaged', 'a link missing its last characters');
  await refused('', words, 'not-sealed', 'nothing');
  await refused('not a note!', words, 'not-sealed', 'text that is not base64url');
  await refused('A'.repeat(3000), words, 'damaged', 'a link far too long');
  await refused(token, words.slice(0, 6), 'words', 'six words');
}

async function testMadeWrongly(words) {
  const plain = (length, fill = 0x61, pad = 0) => {
    const out = new Uint8Array(64);
    out[0] = length >> 8;
    out[1] = length & 0xff;
    out.fill(fill, 2, 2 + Math.min(length, 62));
    out.fill(pad, 2 + Math.min(length, 62));
    return out;
  };
  assert(await openNote(await sealRaw(plain(5), words), words) === 'aaaaa', 'a note made by hand did not open');
  await refused(await sealRaw(plain(0), words), words, 'damaged', 'a note of no length');
  await refused(await sealRaw(plain(63), words), words, 'damaged', 'a length longer than the note');
  await refused(await sealRaw(plain(5, 0x61, 1), words), words, 'damaged', 'padding that is not zero');
  await refused(await sealRaw(plain(5, 0xff), words), words, 'damaged', 'a note that is not UTF-8');
}

async function testLimits(words) {
  for (const [note, what] of [['', 'an empty note'], ['d'.repeat(NOTE_MAX_BYTES + 1), 'a note one byte too long'], ['क'.repeat(334), 'Hindi past the limit']]) {
    let threw = false;
    try {
      await sealNote(note, words, FAST);
    } catch {
      threw = true;
    }
    assert(threw, `${what} was sealed`);
  }
  assert(noteLength('क') === 3 && noteLength('ab') === 2 && noteLength('🔐') === 4, 'note lengths are not counted in bytes');
  let threw = false;
  try {
    await sealNote('words', words.slice(1), FAST);
  } catch {
    threw = true;
  }
  assert(threw, 'a note was sealed with six words');
}

function testReadLink() {
  const token = 'AQYabc-_09';
  assert(readNoteLink(`https://ephera.pages.dev/#note=${token}`) === token, 'a whole link');
  assert(readNoteLink(`  https://ephera.pages.dev/#note=${token}.  `) === token, 'a link with a full stop after it');
  assert(readNoteLink(`Here: https://ephera.pages.dev/#note=${token}) and the words come later`) === token, 'a link in a sentence');
  assert(readNoteLink(`#note=${token}`) === token, 'a fragment');
  assert(readNoteLink(`note=${token}`) === token, 'the note alone');
  assert(readNoteLink('https://ephera.pages.dev/#roomId=1234') === '', 'a link without a note');
  assert(readNoteLink('https://ephera.pages.dev/#denote=abc') === '', 'a key that only ends in note');
  assert(readNoteLink('') === '', 'nothing');
}

export async function runSealedNoteTest() {
  console.log('--- STARTING SEALED NOTE TEST (STAGE 46) ---');
  const words = makeSealWords();
  await testRoundTrips(words);
  await testHeader(words);
  await testRefusals(words);
  await testMadeWrongly(words);
  await testLimits(words);
  testReadLink();
  console.log('--- SEALED NOTE TEST (STAGE 46) PASSED ---');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runSealedNoteTest().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
