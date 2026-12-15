/**
 * EPHERA — CPace (Stage 33)
 *
 * The balanced PAKE of draft-irtf-cfrg-cpace-21, suite CPACE-X25519-SHA512, in the
 * initiator-responder setting. Two devices that know the same short code end up with the
 * same 64-byte key, ISK. Anybody without the code, the signaling server included, gets
 * one guess per run, and learns nothing about the code from watching one.
 *
 * X25519 is the browser's own (WebCrypto). Only the map from a hash of the code to a
 * point on the curve (Elligator 2, RFC 9380) is computed here, in constant time.
 *
 * Checked against the draft's test vectors in client/test/cpace.test.js.
 */

const _enc = new TextEncoder();

const DSI = _enc.encode('CPace255');
const DSI_ISK = _enc.encode('CPace255_ISK');
// SHA-512 takes its input in blocks of this many bytes.
const HASH_BLOCK_BYTES = 128;
const POINT_BYTES = 32;

// An X25519 private key with no key in it yet: the PKCS #8 wrapping of RFC 8410.
const PKCS8_X25519_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// The length of `bytes` in LEB128, then the bytes.
function prependLen(bytes) {
  const len = [];
  let n = bytes.length;
  do {
    len.push(n < 128 ? n : (n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  } while (n > 0);
  return concat(Uint8Array.from(len), bytes);
}

function lvCat(...parts) {
  return concat(...parts.map(prependLen));
}

function generatorString(prs, ci, sid) {
  const zpad = Math.max(0, HASH_BLOCK_BYTES - 1 - prependLen(prs).length - prependLen(DSI).length);
  return lvCat(DSI, prs, new Uint8Array(zpad), ci, sid);
}

/* Field arithmetic modulo 2^255 - 19, on 16 limbs of 16 bits, after TweetNaCl. Every
 * step is the same whatever the values, as the draft requires of the map (section 10.10):
 * no branch and no memory access depends on them. */

function gf(init) {
  const r = new Float64Array(16);
  if (init) for (let i = 0; i < init.length; i++) r[i] = init[i];
  return r;
}

const GF0 = gf();
const GF1 = gf([1]);
// The curve constant A = 486662 of Curve25519.
const GF_A = gf([0x6d06, 0x0007]);

function carry(o) {
  for (let i = 0; i < 16; i++) {
    o[i] += 65536;
    const c = Math.floor(o[i] / 65536);
    o[(i + 1) * (i < 15 ? 1 : 0)] += c - 1 + 37 * (c - 1) * (i === 15 ? 1 : 0);
    o[i] -= c * 65536;
  }
}

// Swaps p and q when b is 1, leaves them when it is 0, in the same steps either way.
function swap(p, q, b) {
  const c = ~(b - 1);
  for (let i = 0; i < 16; i++) {
    const t = c & (p[i] ^ q[i]);
    p[i] ^= t;
    q[i] ^= t;
  }
}

function pack(n) {
  const out = new Uint8Array(32);
  const m = gf();
  const t = gf(n);
  carry(t);
  carry(t);
  carry(t);
  for (let j = 0; j < 2; j++) {
    m[0] = t[0] - 0xffed;
    for (let i = 1; i < 15; i++) {
      m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1);
      m[i - 1] &= 0xffff;
    }
    m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
    const b = (m[15] >> 16) & 1;
    m[14] &= 0xffff;
    swap(t, m, 1 - b);
  }
  for (let i = 0; i < 16; i++) {
    out[2 * i] = t[i] & 0xff;
    out[2 * i + 1] = t[i] >> 8;
  }
  return out;
}

// decodeUCoordinate of RFC 7748: little-endian, bit 255 ignored.
function unpack(bytes) {
  const o = gf();
  for (let i = 0; i < 16; i++) o[i] = bytes[2 * i] + (bytes[2 * i + 1] << 8);
  o[15] &= 0x7fff;
  return o;
}

function add(o, a, b) {
  for (let i = 0; i < 16; i++) o[i] = a[i] + b[i];
}

function sub(o, a, b) {
  for (let i = 0; i < 16; i++) o[i] = a[i] - b[i];
}

function mul(o, a, b) {
  const t = new Float64Array(31);
  for (let i = 0; i < 16; i++) {
    for (let j = 0; j < 16; j++) t[i + j] += a[i] * b[j];
  }
  for (let i = 0; i < 15; i++) t[i] += 38 * t[i + 16];
  for (let i = 0; i < 16; i++) o[i] = t[i];
  carry(o);
  carry(o);
}

// x^e for a fixed e whose bits from the second highest down are all 1 except at `zeros`.
function powFixed(x, topBit, zeros) {
  const c = gf(x);
  for (let a = topBit - 1; a >= 0; a--) {
    mul(c, c, c);
    if (!zeros.includes(a)) mul(c, c, x);
  }
  return c;
}

// 1/x as x^(p - 2), p - 2 = 2^255 - 21.
const invert = (x) => powFixed(x, 254, [4, 2]);
// The Legendre symbol x^((p - 1) / 2), (p - 1) / 2 = 2^254 - 10: 1 or p - 1 here.
const legendre = (x) => powFixed(x, 253, [3, 0]);

// The u coordinate Elligator 2 maps a field element to (the draft's appendix A.5):
// v = -A / (1 + 2 r^2), then v if v^3 + A v^2 + v is a square, else -v - A. It is never
// zero (A^2 - 4 is not a square), and 1 + 2 r^2 never is either (-1/2 is not a square).
function elligator2(rBytes) {
  const r = unpack(rBytes);
  const t = gf();
  mul(t, r, r);
  add(t, t, t);
  add(t, t, GF1);
  const v = gf();
  mul(v, invert(t), GF_A);
  sub(v, GF0, v);
  const gx = gf();
  const av = gf();
  mul(gx, v, v);
  mul(av, GF_A, v);
  add(gx, gx, av);
  add(gx, gx, GF1);
  mul(gx, gx, v);
  // p - 1 has bit 254 set, and 1 does not.
  const nonSquare = (pack(legendre(gx))[31] >> 6) & 1;
  const other = gf();
  sub(other, GF0, v);
  sub(other, other, GF_A);
  swap(v, other, nonSquare);
  return pack(v);
}

async function sha512(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-512', bytes));
}

// The generator both devices derive from the code and this run's inputs.
async function calculateGenerator(prs, ci, sid) {
  const hash = await sha512(generatorString(prs, ci, sid));
  return elligator2(hash.subarray(0, POINT_BYTES));
}

async function scalarMult(privateKey, u) {
  const point = await crypto.subtle.importKey('raw', u, { name: 'X25519' }, false, []);
  const out = new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: point }, privateKey, 256));
  // The browser refuses a low-order point itself; this is the draft's own abort, kept in
  // case one does not.
  if (out.every((b) => b === 0)) throw new Error('CPace: low-order point');
  return out;
}

/**
 * One device's side of one run. `prs`: the code. `ci`: binds the run to the connection
 * (both devices must give the same). `sid`: unique to the run. `ad`: this device's
 * associated data, sent in the clear with its share. `initiator`: whether this device is
 * A. `scalar`: for tests only; a run draws its own.
 */
class CpaceRun {
  static async start({ prs, ci, sid, ad = new Uint8Array(0), initiator, scalar = null }) {
    const g = await calculateGenerator(prs, ci, sid);
    const privateKey = scalar
      ? await crypto.subtle.importKey('pkcs8', concat(PKCS8_X25519_PREFIX, scalar), { name: 'X25519' }, false, ['deriveBits'])
      : (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])).privateKey;
    const share = await scalarMult(privateKey, g);
    return new CpaceRun({ privateKey, share, sid, ad, initiator: !!initiator });
  }

  constructor({ privateKey, share, sid, ad, initiator }) {
    this._privateKey = privateKey;
    this.share = share;
    this._sid = sid;
    this._ad = ad;
    this._initiator = initiator;
  }

  // ISK from the other device's share and associated data. Throws if the share is not a
  // point this device can use; the run is then over.
  async finish(peerShare, peerAd = new Uint8Array(0)) {
    if (!this._privateKey) throw new Error('CPace: run already finished');
    if (!(peerShare instanceof Uint8Array) || peerShare.length !== POINT_BYTES) throw new Error('CPace: bad share');
    const privateKey = this._privateKey;
    this._privateKey = null;
    const k = await scalarMult(privateKey, peerShare);
    const mine = lvCat(this.share, this._ad);
    const theirs = lvCat(peerShare, peerAd);
    const transcript = this._initiator ? concat(mine, theirs) : concat(theirs, mine);
    return sha512(concat(lvCat(DSI_ISK, this._sid, k), transcript));
  }
}

export { CpaceRun, calculateGenerator, generatorString, lvCat, POINT_BYTES };
