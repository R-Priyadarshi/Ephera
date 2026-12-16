/**
 * EPHERA — SHA-256 (FIPS 180-4), fed a piece at a time (Stage 37).
 *
 * A file's fingerprint is the SHA-256 of its bytes, the same number `sha256sum`,
 * `shasum -a 256` or `Get-FileHash` print. WebCrypto's digest needs the whole input
 * in memory at once; this takes a file of any size in slices.
 */

const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

// Bytes read from a file at a time while fingerprinting it.
const SLICE_BYTES = 4 * 1024 * 1024;

// Runs the 64-byte blocks of `bytes` from `start` to `end` into the state `h`.
function compress(h, w, bytes, start, end) {
  let h0 = h[0];
  let h1 = h[1];
  let h2 = h[2];
  let h3 = h[3];
  let h4 = h[4];
  let h5 = h[5];
  let h6 = h[6];
  let h7 = h[7];

  for (let off = start; off < end; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let hh = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (hh + S1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + hh) | 0;
  }

  h[0] = h0;
  h[1] = h1;
  h[2] = h2;
  h[3] = h3;
  h[4] = h4;
  h[5] = h5;
  h[6] = h6;
  h[7] = h7;
}

export class Sha256 {
  constructor() {
    this.state = Int32Array.from(IV);
    this.words = new Int32Array(64);
    this.block = new Uint8Array(64);
    this.used = 0;
    this.length = 0;
    this.finished = false;
  }

  update(data) {
    if (this.finished) throw new Error('The digest was already taken');
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const len = bytes.byteLength;
    let pos = 0;
    this.length += len;

    if (this.used > 0) {
      pos = Math.min(64 - this.used, len);
      this.block.set(bytes.subarray(0, pos), this.used);
      this.used += pos;
      if (this.used < 64) return this;
      compress(this.state, this.words, this.block, 0, 64);
      this.used = 0;
    }

    const whole = len - ((len - pos) % 64);
    compress(this.state, this.words, bytes, pos, whole);
    if (whole < len) {
      this.block.set(bytes.subarray(whole), 0);
      this.used = len - whole;
    }
    return this;
  }

  digest() {
    if (this.finished) throw new Error('The digest was already taken');
    this.finished = true;
    const block = this.block;
    let used = this.used;
    block[used++] = 0x80;
    if (used > 56) {
      block.fill(0, used);
      compress(this.state, this.words, block, 0, 64);
      used = 0;
    }
    block.fill(0, used, 56);
    const view = new DataView(block.buffer);
    const bits = this.length * 8;
    view.setUint32(56, Math.floor(bits / 0x100000000));
    view.setUint32(60, bits >>> 0);
    compress(this.state, this.words, block, 0, 64);

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) outView.setInt32(i * 4, this.state[i]);
    return out;
  }
}

// The SHA-256 of a Blob or File, read a slice at a time so a file of any size fits.
export async function digestBlob(blob) {
  const hash = new Sha256();
  for (let off = 0; off < blob.size; off += SLICE_BYTES) {
    hash.update(new Uint8Array(await blob.slice(off, off + SLICE_BYTES).arrayBuffer()));
  }
  return hash.digest();
}
