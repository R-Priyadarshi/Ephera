/**
 * EPHERA — Spoken Code Test (Stage 40)
 *
 * GOAL:
 * The four words say exactly what the eight characters of the security code say:
 *
 * - the list has 1,296 different words of three to five letters, and none sounds like another
 *   that is also on it (the EFF list had "yo-yo" and "yoyo");
 * - every code has its own four words, and the words give the code back;
 * - anything that is not a security code gives no words.
 */

import { WORDS, SPOKEN_WORDS, spokenCode } from '../spoken-code.js';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function codeOf(value) {
  let letters = '';
  for (let i = 0; i < 8; i += 1) {
    letters = ALPHABET[Number(value % 32n)] + letters;
    value /= 32n;
  }
  return `${letters.slice(0, 4)} ${letters.slice(4)}`;
}

function valueOf(words) {
  return words.reduce((value, word) => value * 1296n + BigInt(WORDS.indexOf(word)), 0n);
}

function testList() {
  assert(WORDS.length === 1296, `The list has ${WORDS.length} words`);
  assert(new Set(WORDS).size === 1296, 'A word is on the list twice');
  for (const word of WORDS) assert(/^[a-z]{3,5}$/.test(word), `"${word}" is not three to five plain letters`);
  assert(!WORDS.includes('yo-yo') && WORDS.includes('yoyo') && WORDS.includes('yacht'), 'yo-yo is still beside yoyo');
  assert(1296n ** BigInt(SPOKEN_WORDS) >= 2n ** 40n, 'Four words hold less than the code');
}

function testEveryCodeHasItsOwnWords() {
  const ends = [0n, 1n, 1295n, 1296n, 2n ** 40n - 1n];
  const seen = new Map();
  let seed = 0x9e3779b9n;
  const values = [...ends];
  for (let i = 0; i < 4000; i += 1) {
    seed = (seed * 6364136223846793005n + 1442695040888963407n) % (2n ** 64n);
    values.push(seed % (2n ** 40n));
  }
  for (const value of values) {
    const code = codeOf(value);
    const words = spokenCode(code, ALPHABET);
    assert(words.length === 4, `${code} gave ${words.length} words`);
    assert(valueOf(words) === value, `${code} does not come back from ${words.join(' ')}`);
    const said = words.join(' ');
    assert(!seen.has(said) || seen.get(said) === code, `${code} and ${seen.get(said)} both say "${said}"`);
    seen.set(said, code);
  }
  assert(spokenCode('0000 0000', ALPHABET).join(' ') === 'acid acid acid acid', 'The smallest code');
  assert(spokenCode('ZZZZ ZZZZ', ALPHABET).join(' ') === 'grasp cadet stomp ritzy', 'The largest code');
}

function testNotACode() {
  for (const bad of ['', '7KQ2', '7KQ2 M9XDX', '7KQ2 M9XI', '7kq2 m9xd', null, undefined, 12345678]) {
    assert(spokenCode(bad, ALPHABET).length === 0, `${JSON.stringify(bad)} gave words`);
  }
  assert(spokenCode('7KQ2 M9XD', 'ABC').length === 0, 'A wrong alphabet gave words');
}

export async function runSpokenCodeTest() {
  console.log('--- STARTING SPOKEN CODE TEST (STAGE 40) ---');

  testList();
  testEveryCodeHasItsOwnWords();
  testNotACode();

  console.log('--- SPOKEN CODE TEST (STAGE 40) PASSED ---');
}
