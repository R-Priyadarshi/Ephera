/**
 * EPHERA — ML-KEM-768
 *
 * client/sha3.js against NIST's FIPS 202 examples, client/mlkem.js against NIST's ACVP
 * vectors for ML-KEM-768 (a few of each kind, in fixtures/mlkem768-acvp.json, which says
 * where they come from), round trips with fresh keys, and the input checks of FIPS 203
 * section 7.
 */

import { readFile } from 'node:fs/promises';
import { sha3_256, sha3_512, shake128, shake256, shake128Reader, shake256Reader } from '../sha3.js';
import { ML_KEM_768, mlkemKeyGen, mlkemEncaps, mlkemDecaps } from '../mlkem.js';

const hex = (h) => Uint8Array.from(h.replace(/\s+/g, '').match(/../g).map((b) => parseInt(b, 16)));
const toHex = (u) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('');
const flat = (h) => h.replace(/\s+/g, '').toLowerCase();
const enc = new TextEncoder();
const brief = (v) => (typeof v === 'string' && v.length > 40 ? `${v.slice(0, 40)}...` : v);

function eq(actual, expected, message) {
  if (actual !== expected) throw new Error(`FAIL: ${message} (got ${brief(actual)}, expected ${brief(expected)})`);
}

function passes(fn) {
  try {
    fn();
  } catch {
    return false;
  }
  return true;
}

function throws(fn, message) {
  if (passes(fn)) throw new Error(`FAIL: ${message} (it went through)`);
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// NIST's examples for FIPS 202 (csrc.nist.gov, Cryptographic Standards and Guidelines,
// "Examples with Intermediate Values"): the empty message (Msg0) and 200 bytes of 0xa3
// (Msg1600), SHAKE to 4096 bits. 'abc' is the usual short message.
const EMPTY = new Uint8Array(0);
const ABC = enc.encode('abc');
const A3 = new Uint8Array(200).fill(0xa3);

const SHAKE128_EMPTY = flat(`
  7f9c2ba4e88f827d616045507605853ed73b8093f6efbc88eb1a6eacfa66ef26
  3cb1eea988004b93103cfb0aeefd2a686e01fa4a58e8a3639ca8a1e3f9ae57e2
  35b8cc873c23dc62b8d260169afa2f75ab916a58d974918835d25e6a435085b2
  badfd6dfaac359a5efbb7bcc4b59d538df9a04302e10c8bc1cbf1a0b3a5120ea
  17cda7cfad765f5623474d368ccca8af0007cd9f5e4c849f167a580b14aabdef
  aee7eef47cb0fca9767be1fda69419dfb927e9df07348b196691abaeb580b32d
  ef58538b8d23f87732ea63b02b4fa0f4873360e2841928cd60dd4cee8cc0d4c9
  22a96188d032675c8ac850933c7aff1533b94c834adbb69c6115bad4692d8619
  f90b0cdf8a7b9c264029ac185b70b83f2801f2f4b3f70c593ea3aeeb613a7f1b
  1de33fd75081f592305f2e4526edc09631b10958f464d889f31ba010250fda7f
  1368ec2967fc84ef2ae9aff268e0b1700affc6820b523a3d917135f2dff2ee06
  bfe72b3124721d4a26c04e53a75e30e73a7a9c4a95d91c55d495e9f51dd0b5e9
  d83c6d5e8ce803aa62b8d654db53d09b8dcff273cdfeb573fad8bcd45578bec2
  e770d01efde86e721a3f7c6cce275dabe6e2143f1af18da7efddc4c7b70b5e34
  5db93cc936bea323491ccb38a388f546a9ff00dd4e1300b9b2153d2041d205b4
  43e41b45a653f2a5c4492c1add544512dda2529833462b71a41a45be97290b6f`);
const SHAKE128_A3 = flat(`
  131ab8d2b594946b9c81333f9bb6e0ce75c3b93104fa3469d3917457385da037
  cf232ef7164a6d1eb448c8908186ad852d3f85a5cf28da1ab6fe343817197846
  7f1c05d58c7ef38c284c41f6c2221a76f12ab1c04082660250802294fb871802
  13fdef5b0ecb7df50ca1f8555be14d32e10f6edcde892c09424b29f597afc270
  c904556bfcb47a7d40778d390923642b3cbd0579e60908d5a000c1d08b98ef93
  3f806445bf87f8b009ba9e94f7266122ed7ac24e5e266c42a82fa1bbefb7b8db
  0066e16a85e0493f07df4809aec084a593748ac3dde5a6d7aae1e8b6e5352b2d
  71efbb47d4caeed5e6d633805d2d323e6fd81b4684b93a2677d45e7421c2c6ae
  a259b855a698fd7d13477a1fe53e5a4a6197dbec5ce95f505b520bcd9570c4a8
  265a7e01f89c0c002c59bfec6cd4a5c109258953ee5ee70cd577ee217af21fa7
  0178f0946c9bf6ca8751793479f6b537737e40b6ed28511d8a2d7e73eb75f8da
  ac912ff906e0ab955b083bac45a8e5e9b744c8506f37e9b4e749a184b30f43eb
  188d855f1b70d71ff3e50c537ac1b0f8974f0fe1a6ad295ba42f6aec74d123a7
  abedde6e2c0711cab36be5acb1a5a11a4b1db08ba6982efccd716929a7741cfc
  63aa4435e0b69a9063e880795c3dc5ef3272e11c497a91acf699fefee206227a
  44c9fb359fd56ac0a9a75a743cff6862f17d7259ab075216c0699511643b6439`);
const SHAKE256_EMPTY = flat(`
  46b9dd2b0ba88d13233b3feb743eeb243fcd52ea62b81b82b50c27646ed5762f
  d75dc4ddd8c0f200cb05019d67b592f6fc821c49479ab48640292eacb3b7c4be
  141e96616fb13957692cc7edd0b45ae3dc07223c8e92937bef84bc0eab862853
  349ec75546f58fb7c2775c38462c5010d846c185c15111e595522a6bcd16cf86
  f3d122109e3b1fdd943b6aec468a2d621a7c06c6a957c62b54dafc3be87567d6
  77231395f6147293b68ceab7a9e0c58d864e8efde4e1b9a46cbe854713672f5c
  aaae314ed9083dab4b099f8e300f01b8650f1f4b1d8fcf3f3cb53fb8e9eb2ea2
  03bdc970f50ae55428a91f7f53ac266b28419c3778a15fd248d339ede785fb7f
  5a1aaa96d313eacc890936c173cdcd0fab882c45755feb3aed96d477ff96390b
  f9a66d1368b208e21f7c10d04a3dbd4e360633e5db4b602601c14cea737db3dc
  f722632cc77851cbdde2aaf0a33a07b373445df490cc8fc1e4160ff118378f11
  f0477de055a81a9eda57a4a2cfb0c83929d310912f729ec6cfa36c6ac6a75837
  143045d791cc85eff5b21932f23861bcf23a52b5da67eaf7baae0f5fb1369db7
  8f3ac45f8c4ac5671d85735cdddb09d2b1e34a1fc066ff4a162cb263d6541274
  ae2fcc865f618abe27c124cd8b074ccd516301b91875824d09958f341ef274bd
  ab0bae316339894304e35877b0c28a9b1fd166c796b9cc258a064a8f57e27f2a`);
const SHAKE256_A3 = flat(`
  cd8a920ed141aa0407a22d59288652e9d9f1a7ee0c1e7c1ca699424da84a904d
  2d700caae7396ece96604440577da4f3aa22aeb8857f961c4cd8e06f0ae6610b
  1048a7f64e1074cd629e85ad7566048efc4fb500b486a3309a8f26724c0ed628
  001a1099422468de726f1061d99eb9e93604d5aa7467d4b1bd6484582a384317
  d7f47d750b8f5499512bb85a226c4243556e696f6bd072c5aa2d9b69730244b5
  6853d16970ad817e213e470618178001c9fb56c54fefa5fee67d2da524bb3b0b
  61ef0e9114a92cdbb6cccb98615cfe76e3510dd88d1cc28ff99287512f24bfaf
  a1a76877b6f37198e3a641c68a7c42d45fa7acc10dae5f3cefb7b735f12d4e58
  9f7a456e78c0f5e4c4471fffa5e4fa0514ae974d8c2648513b5db494cea84715
  6d277ad0e141c24c7839064cd08851bc2e7ca109fd4e251c35bb0a04fb05b364
  ff8c4d8b59bc303e25328c09a882e952518e1a8ae0ff265d61c465896973d749
  0499dc639fb8502b39456791b1b6ec5bcc5d9ac36a6df622a070d43fed781f5f
  149f7b62675e7d1a4d6dec48c1c7164586eae06a51208c0b791244d307726505
  c3ad4b26b6822377257aa152037560a739714a3ca79bd605547c9b78dd1f596f
  2d4f1791bc689a0e9b799a37339c04275733740143ef5d2b58b96a363d4e0807
  6a1a9d7846436e4dca5728b6f760eef0ca92bf0be5615e96959d767197a0beeb`);

function testSha3() {
  eq(toHex(sha3_256(EMPTY)), 'a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a', 'SHA3-256 of nothing');
  eq(toHex(sha3_256(ABC)), '3a985da74fe225b2045c172d6bd390bd855f086e3e9d525b46bfe24511431532', 'SHA3-256 of abc');
  eq(toHex(sha3_256(A3)), '79f38adec5c20307a98ef76e8324afbfd46cfd81b22e3973c65fa1bd9de31787', 'SHA3-256 of 0xa3 x 200');
  eq(toHex(sha3_512(EMPTY)), 'a69f73cca23a9ac5c8b567dc185a756e97c982164fe25859e0d1dcc1475c80a6'
    + '15b2123af1f5f94c11e3e9402c3ac558f500199d95b6d3e301758586281dcd26', 'SHA3-512 of nothing');
  eq(toHex(sha3_512(ABC)), 'b751850b1a57168a5693cd924b6b096e08f621827444f70d884f5d0240d2712e'
    + '10e116e9192af3c91a7ec57647e3934057340b4cf408d5a56592f8274eec53f0', 'SHA3-512 of abc');
  eq(toHex(sha3_512(A3)), 'e76dfad22084a8b1467fcf2ffa58361bec7628edf5f3fdc0e4805dc48caeeca8'
    + '1b7c13c30adf52a3659584739a2df46be589c51ca1a4a8416df6545a1ce8ba00', 'SHA3-512 of 0xa3 x 200');

  eq(toHex(shake128(EMPTY, 512)), SHAKE128_EMPTY, 'SHAKE128 of nothing to 4096 bits');
  eq(toHex(shake128(A3, 512)), SHAKE128_A3, 'SHAKE128 of 0xa3 x 200 to 4096 bits');
  eq(toHex(shake256(EMPTY, 512)), SHAKE256_EMPTY, 'SHAKE256 of nothing to 4096 bits');
  eq(toHex(shake256(A3, 512)), SHAKE256_A3, 'SHAKE256 of 0xa3 x 200 to 4096 bits');
  eq(toHex(shake128(ABC, 32)), '5881092dd818bf5cf8a3ddb793fbcba74097d5c526a6d35f97b83351940f2cc8', 'SHAKE128 of abc');
  eq(toHex(shake256(ABC, 64)), '483366601360a8771c6863080cc4114d8db44530f8f1e1ee4f94ea37e78b5739'
    + 'd5a15bef186a5386c75744c0527e1faa9f8726e462a12a4feb06bd8801e751e4', 'SHAKE256 of abc');

  // A reader gives the same stream whatever the size of each read, across every block edge
  // (168 bytes for SHAKE128, 136 for SHAKE256).
  const readers = [['SHAKE128', shake128Reader, SHAKE128_A3], ['SHAKE256', shake256Reader, SHAKE256_A3]];
  for (const [name, reader, expected] of readers) {
    const xof = reader(A3);
    const pieces = [1, 2, 3, 165, 168, 1, 136, 36].map((n) => toHex(xof.read(n)));
    eq(pieces.join(''), expected, `${name} read in pieces`);
  }
}

async function testAcvp() {
  const vectors = JSON.parse(await readFile(new URL('./fixtures/mlkem768-acvp.json', import.meta.url), 'utf8'));
  eq(vectors.source.parameterSet, 'ML-KEM-768', 'the vectors are for ML-KEM-768');

  for (const t of vectors.keyGen) {
    const { ek, dk } = mlkemKeyGen(hex(t.d), hex(t.z));
    eq(toHex(ek), flat(t.ek), `keyGen tcId ${t.tcId}: ek`);
    eq(toHex(dk), flat(t.dk), `keyGen tcId ${t.tcId}: dk`);
  }

  for (const t of vectors.encapsulation) {
    const { ss, ct } = mlkemEncaps(hex(t.ek), hex(t.m));
    eq(toHex(ct), flat(t.c), `encapsulation tcId ${t.tcId}: c`);
    eq(toHex(ss), flat(t.k), `encapsulation tcId ${t.tcId}: K`);
  }

  // A modified ciphertext is answered with J(z || c), z being the last 32 bytes of dk.
  let modified = 0;
  for (const t of vectors.decapsulation) {
    const dk = hex(t.dk);
    const c = hex(t.c);
    eq(toHex(mlkemDecaps(dk, c)), flat(t.k), `decapsulation tcId ${t.tcId} (${t.reason})`);
    const rejection = toHex(shake256(concat(dk.subarray(dk.length - 32), c), 32));
    eq(rejection === flat(t.k), t.reason === 'modified ciphertext', `decapsulation tcId ${t.tcId}: implicit rejection`);
    if (t.reason === 'modified ciphertext') modified++;
  }
  eq(modified > 0 && modified < vectors.decapsulation.length, true, 'valid and modified ciphertexts among the vectors');

  for (const t of vectors.encapsulationKeyCheck) {
    eq(passes(() => mlkemEncaps(hex(t.ek))), t.testPassed, `encapsulation key check tcId ${t.tcId} (${t.reason})`);
  }
  for (const t of vectors.decapsulationKeyCheck) {
    const check = () => mlkemDecaps(hex(t.dk), new Uint8Array(ML_KEM_768.ctBytes));
    eq(passes(check), t.testPassed, `decapsulation key check tcId ${t.tcId} (${t.reason})`);
  }
  for (const kind of ['encapsulationKeyCheck', 'decapsulationKeyCheck']) {
    const outcomes = new Set(vectors[kind].map((t) => t.testPassed));
    eq(outcomes.size, 2, `${kind}: a valid key and an invalid one among the vectors`);
  }
}

function testRoundTrips() {
  eq(JSON.stringify(ML_KEM_768), '{"ekBytes":1184,"dkBytes":2400,"ctBytes":1088,"ssBytes":32}', 'sizes');
  eq(Object.isFrozen(ML_KEM_768), true, 'the sizes cannot be changed');

  const secrets = new Set();
  for (let i = 0; i < 16; i++) {
    const { ek, dk } = mlkemKeyGen();
    eq(ek.length, ML_KEM_768.ekBytes, 'ek length');
    eq(dk.length, ML_KEM_768.dkBytes, 'dk length');
    const { ss, ct } = mlkemEncaps(ek);
    eq(ct.length, ML_KEM_768.ctBytes, 'ciphertext length');
    eq(ss.length, ML_KEM_768.ssBytes, 'secret length');
    eq(toHex(mlkemDecaps(dk, ct)), toHex(ss), `round trip ${i}`);
    secrets.add(toHex(ss));

    // One bit changed anywhere gives another secret, J(z || c), and no error.
    const changed = ct.slice();
    changed[(i * 67) % changed.length] ^= 1 << (i % 8);
    const other = toHex(mlkemDecaps(dk, changed));
    eq(other === toHex(ss), false, `a changed ciphertext ${i} gives another secret`);
    const rejection = toHex(shake256(concat(dk.subarray(dk.length - 32), changed), 32));
    eq(other, rejection, `a changed ciphertext ${i} gives J(z || c)`);
  }
  eq(secrets.size, 16, 'every run draws its own secret');

  // The keys follow from the seeds alone, which are left as they were given.
  const d = crypto.getRandomValues(new Uint8Array(32));
  const z = crypto.getRandomValues(new Uint8Array(32));
  const dBefore = toHex(d);
  const first = mlkemKeyGen(d, z);
  eq(toHex(mlkemKeyGen(d, z).dk), toHex(first.dk), 'the same seeds give the same keys');
  eq(toHex(d), dBefore, 'the seed d is not changed');
  eq(toHex(first.dk.subarray(1152, 2336)), toHex(first.ek), 'dk carries ek');

  // Another decapsulation key does not open the ciphertext.
  const { ss, ct } = mlkemEncaps(first.ek);
  eq(toHex(mlkemDecaps(mlkemKeyGen().dk, ct)) === toHex(ss), false, 'another key gets another secret');
}

// Sets coefficient `index` of polynomial `poly` of t-hat in ek to `value`, 12 bits.
function setCoefficient(ek, poly, index, value) {
  const bit = 3072 * poly + 12 * index;
  for (let b = 0; b < 12; b++) {
    const at = (bit + b) >> 3;
    const mask = 1 << ((bit + b) & 7);
    ek[at] = (value >> b) & 1 ? ek[at] | mask : ek[at] & ~mask;
  }
}

function testInputChecks() {
  const { ek, dk } = mlkemKeyGen();
  const { ct } = mlkemEncaps(ek);

  throws(() => mlkemEncaps(ek.subarray(0, 1183)), 'an encapsulation key a byte short');
  throws(() => mlkemEncaps(concat(ek, new Uint8Array(1))), 'an encapsulation key a byte long');
  throws(() => mlkemEncaps(Array.from(ek)), 'an encapsulation key that is not bytes');
  throws(() => mlkemEncaps(ek, new Uint8Array(31)), 'a 31-byte m');
  throws(() => mlkemKeyGen(new Uint8Array(31)), 'a 31-byte d');
  throws(() => mlkemKeyGen(undefined, new Uint8Array(33)), 'a 33-byte z');
  throws(() => mlkemDecaps(dk, ct.subarray(0, 1087)), 'a ciphertext a byte short');
  throws(() => mlkemDecaps(dk, concat(ct, new Uint8Array(1))), 'a ciphertext a byte long');
  throws(() => mlkemDecaps(dk.subarray(0, 2399), ct), 'a decapsulation key a byte short');
  throws(() => mlkemDecaps(concat(dk, new Uint8Array(1)), ct), 'a decapsulation key a byte long');

  // Section 7.2: every coefficient of t-hat must be below q = 3329, wherever it sits in
  // the bytes; q - 1 is fine.
  for (const [poly, index] of [[0, 0], [1, 101], [2, 255]]) {
    for (const value of [3329, 4095]) {
      const bad = ek.slice();
      setCoefficient(bad, poly, index, value);
      throws(() => mlkemEncaps(bad), `an encapsulation key with ${value} at t[${poly}][${index}]`);
    }
    const edge = ek.slice();
    setCoefficient(edge, poly, index, 3328);
    eq(passes(() => mlkemEncaps(edge)), true, `an encapsulation key with 3328 at t[${poly}][${index}]`);
  }

  // Section 7.3: H(ek) inside dk must be the hash of the ek inside it.
  const badHash = dk.slice();
  badHash[2336] ^= 1;
  throws(() => mlkemDecaps(badHash, ct), 'a decapsulation key with H(ek) changed');
  const badEk = dk.slice();
  badEk[1152 + 700] ^= 0x10;
  throws(() => mlkemDecaps(badEk, ct), 'a decapsulation key with ek changed');
}

export async function runMlkemTest() {
  testSha3();
  await testAcvp();
  testRoundTrips();
  testInputChecks();
  console.log('--- ML-KEM TESTS PASSED ---');
}
