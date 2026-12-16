/**
 * EPHERA — ML-KEM-768 (FIPS 203)
 *
 * The key-encapsulation mechanism of FIPS 203 (August 2024) at its middle parameter set.
 * One device publishes an encapsulation key; the other uses it to make a ciphertext and a
 * 32-byte shared secret, and only the holder of the decapsulation key gets the same secret
 * back from the ciphertext. No known attack, on a quantum computer or any other, recovers
 * it from the key and the ciphertext, which is what X25519 alone cannot promise.
 *
 * Written from the standard: algorithm and section numbers below are FIPS 203's. Secret
 * values never choose a branch or go through a division, and the ciphertext check in
 * decapsulation runs to the end whatever it finds.
 *
 * Checked against NIST's ACVP vectors in client/test/mlkem.test.js.
 */

import { sha3_256, sha3_512, shake128Reader, shake256 } from './sha3.js';

const N = 256;
const Q = 3329;
// ML-KEM-768 (section 8, Table 2). η1 = η2 = 2, so one sampler serves both.
const K = 3;
const ETA = 2;
const DU = 10;
const DV = 4;

const SEED_BYTES = 32;
// One polynomial at 12 bits a coefficient.
const POLY_BYTES = 384;
const EK_BYTES = POLY_BYTES * K + 32;
const DK_BYTES = 2 * POLY_BYTES * K + 96;
const U_BYTES = 32 * DU;
const CT_BYTES = 32 * (DU * K + DV);

/** Sizes in bytes of the keys, the ciphertext and the shared secret. */
export const ML_KEM_768 = Object.freeze({ ekBytes: EK_BYTES, dkBytes: DK_BYTES, ctBytes: CT_BYTES, ssBytes: 32 });

// ζ = 17 is a primitive 256th root of unity mod q. ZETAS[i] = ζ^BitRev7(i) for the NTT
// (Algorithms 9 and 10) and GAMMAS[i] = ζ^(2 BitRev7(i) + 1) for MultiplyNTTs
// (Algorithm 11): the two tables of appendix A.
const ZETAS = new Uint16Array(128);
const GAMMAS = new Uint16Array(128);

(function buildZetas() {
  const power = new Uint16Array(256);
  power[0] = 1;
  for (let e = 1; e < 256; e++) power[e] = (power[e - 1] * 17) % Q;
  for (let i = 0; i < 128; i++) {
    let rev = 0;
    for (let b = 0; b < 7; b++) rev |= ((i >> b) & 1) << (6 - b);
    ZETAS[i] = power[rev];
    GAMMAS[i] = power[2 * rev + 1];
  }
})();

// floor(2^32 / q) / 2^32. For 0 <= x < 2^32, x times this, rounded down, is floor(x / q)
// or one less (Barrett reduction), and the product is exact, x floor(2^32 / q) being below
// 2^53. A divide instruction can take longer for some values than others, which is how
// the KyberSlash attacks read secrets out of Compress; this takes the same steps for
// every x, the last one made with a mask.
const BARRETT = Math.floor(2 ** 32 / Q) / 2 ** 32;

// floor(x / q) for 0 <= x < 2^32.
function divQ(x) {
  const t = Math.floor(x * BARRETT);
  return t + (((Q - 1 - (x - t * Q)) >> 31) & 1);
}

// x mod q for 0 <= x < 2^32.
function modQ(x) {
  const r = x - Math.floor(x * BARRETT) * Q - Q;
  return r + ((r >> 31) & Q);
}

// a + b and a - b mod q, for a and b already below q.
function addQ(a, b) {
  const s = a + b - Q;
  return s + ((s >> 31) & Q);
}

function subQ(a, b) {
  const d = a - b;
  return d + ((d >> 31) & Q);
}

// Compress_d and Decompress_d (section 4.2.1). Rounding 2^d x / q to the nearest integer
// is floor((2^(d + 1) x + q) / 2q).
const compress = (x, d) => (divQ((x << (d + 1)) + Q) >> 1) & ((1 << d) - 1);
const decompress = (y, d) => (Q * y + (1 << (d - 1))) >> d;

const poly = () => new Uint16Array(N);

function wipe(...items) {
  for (const item of items) {
    if (Array.isArray(item)) item.forEach((p) => p.fill(0));
    else item.fill(0);
  }
}

// ByteEncode_d (Algorithm 5): 256 d-bit integers, lowest bit first, into the 32d bytes
// of `out` from `at`.
function byteEncode(f, d, out, at) {
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < N; i++) {
    acc |= f[i] << bits;
    bits += d;
    while (bits >= 8) {
      out[at++] = acc;
      acc >>>= 8;
      bits -= 8;
    }
  }
}

// ByteDecode_d (Algorithm 6), the 32d bytes of `bytes` from `at` into f. For d = 12 the
// integers are taken mod q.
function byteDecode(bytes, at, d, f) {
  const mask = (1 << d) - 1;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < N; i++) {
    while (bits < d) {
      acc |= bytes[at++] << bits;
      bits += 8;
    }
    f[i] = d === 12 ? modQ(acc & mask) : acc & mask;
    acc >>>= d;
    bits -= d;
  }
  return f;
}

// NTT (Algorithm 9), in place.
function ntt(f) {
  let i = 1;
  for (let len = 128; len >= 2; len >>= 1) {
    for (let start = 0; start < N; start += 2 * len) {
      const zeta = ZETAS[i++];
      for (let j = start; j < start + len; j++) {
        const t = modQ(zeta * f[j + len]);
        f[j + len] = subQ(f[j], t);
        f[j] = addQ(f[j], t);
      }
    }
  }
}

// NTT^-1 (Algorithm 10), in place. 3303 is 128^-1 mod q.
function nttInverse(f) {
  let i = 127;
  for (let len = 2; len <= 128; len <<= 1) {
    for (let start = 0; start < N; start += 2 * len) {
      const zeta = ZETAS[i--];
      for (let j = start; j < start + len; j++) {
        const t = f[j];
        f[j] = addQ(t, f[j + len]);
        f[j + len] = modQ(zeta * subQ(f[j + len], t));
      }
    }
  }
  for (let j = 0; j < N; j++) f[j] = modQ(f[j] * 3303);
}

// acc += f * g in the NTT domain: MultiplyNTTs (Algorithm 11), whose 128 products of
// linear polynomials mod X^2 - γ are BaseCaseMultiply (Algorithm 12).
function multiplyAdd(acc, f, g) {
  for (let i = 0; i < 128; i++) {
    const a0 = f[2 * i];
    const a1 = f[2 * i + 1];
    const b0 = g[2 * i];
    const b1 = g[2 * i + 1];
    acc[2 * i] = addQ(acc[2 * i], modQ(a0 * b0 + modQ(a1 * b1) * GAMMAS[i]));
    acc[2 * i + 1] = addQ(acc[2 * i + 1], modQ(a0 * b1 + a1 * b0));
  }
}

function addTo(acc, f) {
  for (let i = 0; i < N; i++) acc[i] = addQ(acc[i], f[i]);
}

// Â[i, j] = SampleNTT(ρ || j || i) (Algorithm 7, as Algorithms 13 and 14 call it): 12-bit
// pieces of SHAKE128 output below q, three bytes for two, read a 168-byte block at a
// time. ρ is public, so how many are thrown away gives nothing away.
function matrixEntry(rho, i, j) {
  const seed = new Uint8Array(34);
  seed.set(rho);
  seed[32] = j;
  seed[33] = i;
  const xof = shake128Reader(seed);
  const a = poly();
  let n = 0;
  while (n < N) {
    const c = xof.read(168);
    for (let p = 0; p < 168 && n < N; p += 3) {
      const d1 = c[p] | ((c[p + 1] & 0x0f) << 8);
      const d2 = (c[p + 1] >> 4) | (c[p + 2] << 4);
      if (d1 < Q) a[n++] = d1;
      if (d2 < Q && n < N) a[n++] = d2;
    }
  }
  return a;
}

// SamplePolyCBD_2(PRF_2(s, b)) (Algorithm 8 and section 4.1): PRF is SHAKE256(s || b) to
// 128 bytes, and each half-byte of it is one coefficient, its two low bits added less its
// two high bits added.
function sampleCbd(s, b) {
  const input = new Uint8Array(SEED_BYTES + 1);
  input.set(s);
  input[SEED_BYTES] = b;
  const bytes = shake256(input, 64 * ETA);
  const f = poly();
  for (let i = 0; i < N; i++) {
    const v = bytes[i >> 1] >> ((i & 1) << 2);
    f[i] = subQ((v & 1) + ((v >> 1) & 1), ((v >> 2) & 1) + ((v >> 3) & 1));
  }
  wipe(input, bytes);
  return f;
}

// A vector of K polynomials from PRF counters n, n + 1, ...
function sampleVector(s, n) {
  return Array.from({ length: K }, (_, i) => sampleCbd(s, n + i));
}

// K-PKE.KeyGen (Algorithm 13): writes ek_PKE into ek and dk_PKE into the start of dk.
function kpkeKeyGen(d, ek, dk) {
  const seed = new Uint8Array(SEED_BYTES + 1);
  seed.set(d);
  seed[SEED_BYTES] = K;
  const g = sha3_512(seed);
  const rho = g.subarray(0, 32);
  const sigma = g.subarray(32);
  const s = sampleVector(sigma, 0);
  const e = sampleVector(sigma, K);
  s.forEach(ntt);
  e.forEach(ntt);
  for (let i = 0; i < K; i++) {
    const t = poly();
    for (let j = 0; j < K; j++) multiplyAdd(t, matrixEntry(rho, i, j), s[j]);
    addTo(t, e[i]);
    byteEncode(t, 12, ek, POLY_BYTES * i);
    byteEncode(s[i], 12, dk, POLY_BYTES * i);
  }
  ek.set(rho, POLY_BYTES * K);
  wipe(seed, g, s, e);
}

// K-PKE.Encrypt (Algorithm 14) into ct.
function kpkeEncrypt(ek, m, r, ct) {
  const tHat = Array.from({ length: K }, (_, i) => byteDecode(ek, POLY_BYTES * i, 12, poly()));
  const rho = ek.subarray(POLY_BYTES * K, POLY_BYTES * K + 32);
  const y = sampleVector(r, 0);
  const e1 = sampleVector(r, K);
  const e2 = sampleCbd(r, 2 * K);
  y.forEach(ntt);
  // u = NTT^-1(Â^T y) + e1, sent at DU bits a coefficient.
  const u = Array.from({ length: K }, poly);
  for (let i = 0; i < K; i++) {
    for (let j = 0; j < K; j++) multiplyAdd(u[i], matrixEntry(rho, j, i), y[j]);
    nttInverse(u[i]);
    addTo(u[i], e1[i]);
    for (let c = 0; c < N; c++) u[i][c] = compress(u[i][c], DU);
    byteEncode(u[i], DU, ct, U_BYTES * i);
  }
  // v = NTT^-1(t^T y) + e2 + μ, at DV bits, where μ holds the bits of m as 0 or (q + 1) / 2.
  const v = poly();
  for (let j = 0; j < K; j++) multiplyAdd(v, tHat[j], y[j]);
  nttInverse(v);
  addTo(v, e2);
  const mu = byteDecode(m, 0, 1, poly());
  for (let c = 0; c < N; c++) mu[c] = decompress(mu[c], 1);
  addTo(v, mu);
  for (let c = 0; c < N; c++) v[c] = compress(v[c], DV);
  byteEncode(v, DV, ct, U_BYTES * K);
  wipe(y, e1, e2, u, v, mu);
}

// K-PKE.Decrypt (Algorithm 15): the 32-byte message.
function kpkeDecrypt(dkPke, ct) {
  const w = poly();
  for (let i = 0; i < K; i++) {
    const u = byteDecode(ct, U_BYTES * i, DU, poly());
    for (let c = 0; c < N; c++) u[c] = decompress(u[c], DU);
    ntt(u);
    const s = byteDecode(dkPke, POLY_BYTES * i, 12, poly());
    multiplyAdd(w, s, u);
    wipe(s, u);
  }
  nttInverse(w);
  const v = byteDecode(ct, U_BYTES * K, DV, poly());
  for (let c = 0; c < N; c++) w[c] = compress(subQ(decompress(v[c], DV), w[c]), 1);
  const m = new Uint8Array(32);
  byteEncode(w, 1, m, 0);
  wipe(w);
  return m;
}

// -1 (every bit set) if a and b, of the same length, are equal, else 0, after reading
// all of both.
function sameMask(a, b) {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return (diff - 1) >> 31;
}

function checkBytes(value, length, what) {
  if (!(value instanceof Uint8Array) || value.length !== length) throw new Error(`ML-KEM: bad ${what}`);
}

function seedOrRandom(seed, what) {
  if (seed == null) return crypto.getRandomValues(new Uint8Array(SEED_BYTES));
  checkBytes(seed, SEED_BYTES, what);
  return seed;
}

// G (section 4.1) of a || b, two 32-byte strings: SHA3-512, read as two 32-byte halves.
function G(a, b) {
  const input = new Uint8Array(64);
  input.set(a);
  input.set(b, 32);
  const out = sha3_512(input);
  wipe(input);
  return out;
}

/**
 * ML-KEM.KeyGen (Algorithm 19, with KeyGen_internal, Algorithm 16). `d` and `z`: 32-byte
 * seeds, for tests; each is drawn here when left out. Returns the encapsulation key `ek`
 * (1184 bytes, public) and the decapsulation key `dk` (2400 bytes, secret).
 */
export function mlkemKeyGen(d, z) {
  const ownD = d == null;
  const ownZ = z == null;
  d = seedOrRandom(d, 'seed d');
  z = seedOrRandom(z, 'seed z');
  const ek = new Uint8Array(EK_BYTES);
  const dk = new Uint8Array(DK_BYTES);
  kpkeKeyGen(d, ek, dk);
  // dk = dk_PKE || ek || H(ek) || z
  dk.set(ek, POLY_BYTES * K);
  dk.set(sha3_256(ek), 2 * POLY_BYTES * K + 32);
  dk.set(z, 2 * POLY_BYTES * K + 64);
  if (ownD) wipe(d);
  if (ownZ) wipe(z);
  return { ek, dk };
}

/**
 * ML-KEM.Encaps (Algorithm 20, with Encaps_internal, Algorithm 17) to the encapsulation
 * key `ek`. `m`: 32 random bytes, for tests; drawn here when left out. Throws if `ek`
 * fails the check of section 7.2 (its length, and every coefficient below q). Returns the
 * shared secret `ss` (32 bytes) and the ciphertext `ct` (1088 bytes) to send.
 */
export function mlkemEncaps(ek, m) {
  checkBytes(ek, EK_BYTES, 'encapsulation key');
  const coefficients = poly();
  const again = new Uint8Array(POLY_BYTES);
  for (let i = 0; i < K; i++) {
    byteEncode(byteDecode(ek, POLY_BYTES * i, 12, coefficients), 12, again, 0);
    for (let j = 0; j < POLY_BYTES; j++) {
      if (again[j] !== ek[POLY_BYTES * i + j]) throw new Error('ML-KEM: encapsulation key out of range');
    }
  }
  const ownM = m == null;
  m = seedOrRandom(m, 'message m');
  // (K, r) = G(m || H(ek))
  const g = G(m, sha3_256(ek));
  const ss = g.slice(0, 32);
  const ct = new Uint8Array(CT_BYTES);
  kpkeEncrypt(ek, m, g.subarray(32), ct);
  wipe(g);
  if (ownM) wipe(m);
  return { ss, ct };
}

/**
 * ML-KEM.Decaps (Algorithm 21, with Decaps_internal, Algorithm 18): the shared secret
 * (32 bytes) in the ciphertext `ct`, with the decapsulation key `dk`. Throws if either
 * has the wrong length or `dk` fails its hash check (section 7.3). A ciphertext that was
 * not made to this key gives a secret of its own (implicit rejection), not an error, so
 * the sender learns nothing until the keys are used.
 */
export function mlkemDecaps(dk, ct) {
  checkBytes(ct, CT_BYTES, 'ciphertext');
  checkBytes(dk, DK_BYTES, 'decapsulation key');
  const dkPke = dk.subarray(0, POLY_BYTES * K);
  const ekPke = dk.subarray(POLY_BYTES * K, 2 * POLY_BYTES * K + 32);
  const h = dk.subarray(2 * POLY_BYTES * K + 32, 2 * POLY_BYTES * K + 64);
  const z = dk.subarray(2 * POLY_BYTES * K + 64);
  if (!sameMask(sha3_256(ekPke), h)) throw new Error('ML-KEM: decapsulation key fails its hash check');

  const m = kpkeDecrypt(dkPke, ct);
  // (K', r') = G(m' || h), and K-bar = J(z || c), J being SHAKE256 to 32 bytes.
  const g = G(m, h);
  const zc = new Uint8Array(32 + CT_BYTES);
  zc.set(z);
  zc.set(ct, 32);
  const kBar = shake256(zc, 32);
  const again = new Uint8Array(CT_BYTES);
  kpkeEncrypt(ekPke, m, g.subarray(32), again);
  // K' if c' = c, else K-bar, picked with a mask.
  const same = sameMask(ct, again);
  const ss = new Uint8Array(32);
  for (let i = 0; i < 32; i++) ss[i] = kBar[i] ^ ((g[i] ^ kBar[i]) & same);
  wipe(m, g, zc, kBar, again);
  return ss;
}
