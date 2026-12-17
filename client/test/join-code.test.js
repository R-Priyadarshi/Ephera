/**
 * EPHERA — Join codes (Stage 33)
 *
 * The code read out loud: how it is made, shown and read back, and the check digit that
 * catches a mistyped digit or two swapped neighbours before anything is sent.
 */

import { makeJoinCode, formatJoinCode, readJoinCode, joinCodeRun, dammDigit, joinCodesSupported } from '../join-code.js';
import { CpaceRun } from '../cpace.js';

function eq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`FAIL: ${message} (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`);
  }
}

// The table is Damm's: a quasigroup with zeros on its diagonal that is totally
// anti-symmetric. Those properties are what make one check digit enough.
function testCheckDigit() {
  eq(dammDigit('572'), 4, 'the published example');
  eq(dammDigit('5724'), 0, 'a number ending in its check digit');

  // Entry (row, digit) of the table, read through a one-digit prefix that reaches row.
  const prefix = [];
  for (let d = 0; d < 10; d++) prefix[dammDigit(`${d}`)] = `${d}`;
  const op = (row, digit) => dammDigit(`${prefix[row]}${digit}`);

  for (let r = 0; r < 10; r++) {
    const row = new Set();
    const column = new Set();
    for (let c = 0; c < 10; c++) {
      row.add(op(r, c));
      column.add(op(c, r));
    }
    eq(row.size, 10, `row ${r} is a permutation`);
    eq(column.size, 10, `column ${r} is a permutation`);
    eq(op(r, r), 0, `diagonal ${r}`);
    for (let x = 0; x < 10; x++) {
      for (let y = x + 1; y < 10; y++) {
        if (op(op(r, x), y) === op(op(r, y), x)) throw new Error(`FAIL: not anti-symmetric at ${r}, ${x}, ${y}`);
      }
    }
  }
}

function testMadeAndRead() {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const code = makeJoinCode('427');
    eq(code.length, 9, 'three, five and one digits');
    eq(code.slice(0, 3), '427', 'begins with the room number');
    const read = readJoinCode(formatJoinCode(code));
    eq(read.ok, true, 'the shown code reads back');
    eq(read.code, code, 'as the same digits');
    eq(read.nameplate, '427', 'with the room number');
    seen.add(code);
  }
  if (seen.size < 190) throw new Error(`FAIL: codes repeat too often (${seen.size} of 200 distinct)`);

  eq(formatJoinCode('427913802'), '427 913 802', 'shown in threes');
  eq(formatJoinCode('4271913802'), '4271 913 802', 'a longer room number stays together');
  eq(readJoinCode(makeJoinCode('4271')).nameplate, '4271', 'a four-digit room number');
  eq(readJoinCode(makeJoinCode('12345678')).nameplate, '12345678', 'the longest room number');

  const code = makeJoinCode('000');
  for (const typed of [code, ` ${formatJoinCode(code)} `, formatJoinCode(code).replace(/ /g, '-'), `${code.slice(0, 3)} ${code.slice(3)}`]) {
    eq(readJoinCode(typed).ok, true, `typed as ${JSON.stringify(typed)}`);
  }
}

function testRefused() {
  eq(readJoinCode('').reason, 'empty', 'nothing typed');
  eq(readJoinCode('   ').reason, 'empty', 'only spaces');
  eq(readJoinCode(null).reason, 'empty', 'not text');
  eq(readJoinCode('https://ephera.pages.dev/#room=a').reason, 'not-a-code', 'an invite link');
  eq(readJoinCode('427.913.802').reason, 'not-a-code', 'other separators');
  eq(readJoinCode('42791380').reason, 'not-a-code', 'too short');
  eq(readJoinCode('1'.repeat(15)).reason, 'not-a-code', 'too long');

  const code = makeJoinCode('427');
  for (let i = 0; i < code.length; i++) {
    for (let d = 0; d < 10; d++) {
      if (String(d) === code[i]) continue;
      const typo = `${code.slice(0, i)}${d}${code.slice(i + 1)}`;
      eq(readJoinCode(typo).reason, 'typo', `digit ${i + 1} typed as ${d}`);
    }
    if (i + 1 < code.length && code[i] !== code[i + 1]) {
      const swapped = `${code.slice(0, i)}${code[i + 1]}${code[i]}${code.slice(i + 2)}`;
      eq(readJoinCode(swapped).reason, 'typo', `digits ${i + 1} and ${i + 2} swapped`);
    }
  }
}

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

// Both devices' runs to the end: the key each arrives at.
async function keys(a, b) {
  const [ra, rb] = await Promise.all([CpaceRun.start(a), CpaceRun.start(b)]);
  const [ka, kb] = await Promise.all([ra.finish(rb.share), rb.finish(ra.share)]);
  return [hex(ka), hex(kb)];
}

// The inputs each device works out for its run, and what a relay in the middle gets.
async function testRunInputs() {
  const nonceA = crypto.getRandomValues(new Uint8Array(16));
  const nonceB = crypto.getRandomValues(new Uint8Array(16));
  const certA = 'sha-256 0A:1B:2C';
  const certB = 'sha-256 3D:4E:5F';
  const code = makeJoinCode('427');
  const run = (c, local, peer, localCert, peerCert) => joinCodeRun({ code: c, localNonce: local, peerNonce: peer, localCert, peerCert });

  const a = run(code, nonceA, nonceB, certA, certB);
  const b = run(code, nonceB, nonceA, certB, certA);
  eq(hex(a.ci), hex(b.ci), 'both devices bind the run to the same two certificates');
  eq(hex(a.sid), hex(b.sid), 'and to the same two greetings');
  eq(a.initiator !== b.initiator, true, 'exactly one of them goes first');
  const [ka, kb] = await keys(a, b);
  eq(ka, kb, 'the same code gives both devices the same key');

  let other = code;
  while (other === code) other = makeJoinCode('427');
  const [wa, wb] = await keys(a, run(other, nonceB, nonceA, certB, certA));
  eq(wa === wb, false, 'a different code gives different keys');

  // A relay passes greetings and shares along, but each device's connection ends at the
  // relay, with a certificate of the relay's.
  const [ma, mb] = await keys(run(code, nonceA, nonceB, certA, 'sha-256 66:66:66'), run(code, nonceB, nonceA, certB, 'sha-256 77:77:77'));
  eq(ma === mb, false, 'a relay in the middle leaves the two devices with different keys');

  // Stage 38: an invite link's own secret runs the same check, in a context of its own, so
  // a run for a link and one for a code never agree, even on the same secret.
  const secret = 'Zm9yIGEgbGluayBvbmx5AA';
  const linkRun = (local, peer, localCert, peerCert, link = true) => joinCodeRun({ code: secret, localNonce: local, peerNonce: peer, localCert, peerCert, link });
  const la = linkRun(nonceA, nonceB, certA, certB);
  const lb = linkRun(nonceB, nonceA, certB, certA);
  const [lka, lkb] = await keys(la, lb);
  eq(lka, lkb, 'the same link secret gives both devices the same key');
  eq(hex(la.ci) === hex(a.ci), false, 'a link run is bound to a context of its own');
  const [xa, xb] = await keys(la, linkRun(nonceB, nonceA, certB, certA, false));
  eq(xa === xb, false, 'a link run and a code run never agree');
  const [ra2, rb2] = await keys(linkRun(nonceA, nonceB, certA, 'sha-256 66:66:66'), linkRun(nonceB, nonceA, certB, 'sha-256 77:77:77'));
  eq(ra2 === rb2, false, 'a relay in the middle of a link check leaves different keys');
}

export async function runJoinCodeTest() {
  testCheckDigit();
  testMadeAndRead();
  testRefused();
  eq(await joinCodesSupported(), true, 'this runtime has X25519');
  await testRunInputs();
  console.log('PASS: join codes (made, shown, read back, typos caught, bound to one connection)');
}
