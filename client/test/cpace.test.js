/**
 * EPHERA — CPace (Stage 33)
 *
 * client/cpace.js against the test vectors of draft-irtf-cfrg-cpace-21, appendix B.1
 * (CPACE-X25519-SHA512) and A.1 to A.3, and a run between two devices with and without
 * the same code.
 */

import { CpaceRun, calculateGenerator, generatorString, lvCat } from '../cpace.js';

const hex = (h) => Uint8Array.from(h.replace(/\s+/g, '').match(/../g).map((b) => parseInt(b, 16)));
const toHex = (u) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('');
const enc = new TextEncoder();

function eq(actual, expected, message) {
  if (actual !== expected) throw new Error(`FAIL: ${message} (got ${actual}, expected ${expected})`);
}

async function rejects(promise, message) {
  try {
    await promise;
  } catch {
    return;
  }
  throw new Error(`FAIL: ${message} (it went through)`);
}

// Appendix B.1.
const PRS = enc.encode('Password');
const CI = hex('0b415f696e69746961746f720b425f726573706f6e646572');
const SID = hex('7e4b4791d6a8ef019b936c79fb7f2c57');
const YA_SCALAR = hex('21b4f4bd9e64ed355c3eb676a28ebedaf6d8f17bdc365995b319097153044080');
const YB_SCALAR = hex('848b0779ff415f0af4ea14df9dd1d3c29ac41d836c7808896c4eba19c51ac40a');

async function testVectors() {
  eq(toHex(lvCat(enc.encode('1234'), enc.encode('5'), new Uint8Array(0), enc.encode('678'))), '043132333401350003363738', 'lv_cat (A.1.4)');
  eq(toHex(lvCat(new Uint8Array(128)).subarray(0, 2)), '8001', 'a length of 128 takes two bytes (A.1.2)');
  eq(toHex(lvCat(new Uint8Array(300)).subarray(0, 2)), 'ac02', 'a length of 300 in LEB128');

  eq(toHex(generatorString(PRS, CI, SID)),
    '0843506163653235350850617373776f72646d' + '00'.repeat(109)
    + '180b415f696e69746961746f720b425f726573706f6e646572107e4b4791d6a8ef019b936c79fb7f2c57',
    'generator string (B.1.1)');
  eq(toHex(await calculateGenerator(PRS, CI, SID)), 'd04bf6d41f6a289632a2e929fa29bebd51092512a7829fdde7d314b62f05a73f', 'generator (B.1.1)');

  const a = await CpaceRun.start({ prs: PRS, ci: CI, sid: SID, ad: enc.encode('ADa'), initiator: true, scalar: YA_SCALAR });
  const b = await CpaceRun.start({ prs: PRS, ci: CI, sid: SID, ad: enc.encode('ADb'), initiator: false, scalar: YB_SCALAR });
  eq(toHex(a.share), '1d13c89278cdadd826f6d8d7f887701430f8380ddc17611cdd6dc989ce0c9f32', 'Ya (B.1.2)');
  eq(toHex(b.share), '248cccf6d5cdc3646f0ad593f9e6cef4e69d4945f8372e623512ecea32185623', 'Yb (B.1.3)');
  const isk = '6e19b875f7a561d6b3ca3dbb9ef42ac55de3e717881018204b8922b4d5e53bb2'
    + 'aa82c300bea7b65d2b671da71922ddf6472301b79bc270adfa8bf413285f2263';
  eq(toHex(await a.finish(b.share, enc.encode('ADb'))), isk, 'ISK at A (B.1.5)');
  eq(toHex(await b.finish(a.share, enc.encode('ADa'))), isk, 'ISK at B (B.1.5)');
  await rejects(a.finish(b.share, enc.encode('ADb')), 'a run is finished once');
}

// Appendix B.1.10: a share that is a low-order point, on the curve or its twist, or one
// with bit 255 set that would be one if the bit were read, ends the run.
async function testLowOrder() {
  const scalar = hex('af46e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449aff');
  const refused = [
    '0000000000000000000000000000000000000000000000000000000000000000',
    '0100000000000000000000000000000000000000000000000000000000000000',
    'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
    'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
    '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
    'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
    'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  ];
  for (const u of refused) {
    const run = await CpaceRun.start({ prs: PRS, ci: CI, sid: SID, initiator: true, scalar });
    await rejects(run.finish(hex(u)), `low-order share ${u.slice(0, 8)}`);
  }
  await rejects((await CpaceRun.start({ prs: PRS, ci: CI, sid: SID, initiator: true })).finish(new Uint8Array(31)), 'a share of the wrong length');
  // Shares that are fine once bit 255 is ignored, as RFC 7748 says it must be, are taken.
  for (const u of [
    'daffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
    'dbffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
    'd9ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
    'cdeb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b880',
    '4c9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f11d7',
  ]) {
    const run = await CpaceRun.start({ prs: PRS, ci: CI, sid: SID, initiator: true, scalar });
    eq((await run.finish(hex(u))).length, 64, `share ${u.slice(0, 8)} is taken`);
  }
}

// The draft's map written plainly with BigInt (appendix A.5), to check the constant-time
// one on many generators, through both of its branches.
async function testMapAgainstReference() {
  const P = 2n ** 255n - 19n;
  const A = 486662n;
  const mod = (x) => ((x % P) + P) % P;
  const pow = (b, e) => {
    let r = 1n;
    let x = mod(b);
    for (let k = e; k > 0n; k >>= 1n) {
      if (k & 1n) r = (r * x) % P;
      x = (x * x) % P;
    }
    return r;
  };
  const reference = (hash) => {
    let r = 0n;
    for (let i = 31; i >= 0; i--) r = (r << 8n) | BigInt(i === 31 ? hash[i] & 0x7f : hash[i]);
    const v = mod(-A * pow(1n + 2n * r * r, P - 2n));
    const epsilon = pow(v * v * v + A * v * v + v, (P - 1n) / 2n);
    const x = mod(epsilon * v - mod(1n - epsilon) * A * pow(2n, P - 2n));
    return { square: epsilon === 1n, bytes: Uint8Array.from({ length: 32 }, (_, i) => Number((x >> BigInt(8 * i)) & 0xffn)) };
  };
  const seen = { square: 0, other: 0 };
  for (let i = 0; i < 64; i++) {
    const sid = crypto.getRandomValues(new Uint8Array(16));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-512', generatorString(PRS, CI, sid)));
    const want = reference(hash);
    seen[want.square ? 'square' : 'other'] += 1;
    eq(toHex(await calculateGenerator(PRS, CI, sid)), toHex(want.bytes), `generator ${i} against the plain map`);
  }
  eq(seen.square > 0 && seen.other > 0, true, `both branches of the map (${JSON.stringify(seen)})`);
}

async function testRun() {
  const ci = enc.encode('connection');
  const sid = crypto.getRandomValues(new Uint8Array(32));
  const run = async (codeA, codeB) => {
    const a = await CpaceRun.start({ prs: enc.encode(codeA), ci, sid, initiator: true });
    const b = await CpaceRun.start({ prs: enc.encode(codeB), ci, sid, initiator: false });
    return [toHex(await a.finish(b.share)), toHex(await b.finish(a.share))];
  };
  const [same1, same2] = await run('913802', '913802');
  eq(same1, same2, 'the same code gives the same key');
  const [other1, other2] = await run('913802', '913803');
  eq(other1 === other2, false, 'another code gives another key');
  const [again] = await run('913802', '913802');
  eq(again === same1, false, 'every run draws its own key');
}

export async function runCpaceTest() {
  await testVectors();
  await testLowOrder();
  await testMapAgainstReference();
  await testRun();
  console.log('PASS: CPace (draft-irtf-cfrg-cpace-21 test vectors, low-order points, runs)');
}
