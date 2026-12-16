/**
 * EPHERA — SHA-3 (FIPS 202)
 *
 * SHA3-256, SHA3-512, SHAKE128 and SHAKE256, which ML-KEM (client/mlkem.js) is built on.
 * Browsers offer none of them through WebCrypto, so they are computed here.
 *
 * Each 64-bit lane of the Keccak state is kept as two 32-bit halves, low then high, so
 * the permutation runs on plain integers: lane i is s[2i] and s[2i + 1], and byte p of a
 * block lands in word p >> 2 of the state, as FIPS 202 reads bytes into lanes (B.1).
 *
 * Checked against NIST's example values in client/test/mlkem.test.js.
 */

const ROUNDS = 24;

// The round constants of ι, low half then high half per round (section 3.2.5).
const RC = new Uint32Array(2 * ROUNDS);

// rc(t) of Algorithm 5: the output bit of an 8-bit LFSR.
function rc(t) {
  let r = 1;
  for (let i = 0; i < t % 255; i++) {
    r <<= 1;
    if (r & 0x100) r ^= 0x171;
  }
  return r & 1;
}

// Algorithm 6: bit 2^j - 1 of round r's constant is rc(j + 7r).
for (let round = 0; round < ROUNDS; round++) {
  for (let j = 0; j < 7; j++) {
    const bit = (1 << j) - 1;
    if (rc(j + 7 * round)) RC[2 * round + (bit >> 5)] |= 1 << (bit & 31);
  }
}

// Keccak-p[1600, 24] (Algorithm 7), in place. The state sits in 50 locals, lane i in
// w(2i) and w(2i + 1), and every step is written out. A connection runs only a few
// hundred permutations, most of them before the engine has compiled anything, and
// written this way they take half the time a loop over arrays does.
function keccakF(s) {
  let w0 = s[0], w1 = s[1], w2 = s[2], w3 = s[3], w4 = s[4];
  let w5 = s[5], w6 = s[6], w7 = s[7], w8 = s[8], w9 = s[9];
  let w10 = s[10], w11 = s[11], w12 = s[12], w13 = s[13], w14 = s[14];
  let w15 = s[15], w16 = s[16], w17 = s[17], w18 = s[18], w19 = s[19];
  let w20 = s[20], w21 = s[21], w22 = s[22], w23 = s[23], w24 = s[24];
  let w25 = s[25], w26 = s[26], w27 = s[27], w28 = s[28], w29 = s[29];
  let w30 = s[30], w31 = s[31], w32 = s[32], w33 = s[33], w34 = s[34];
  let w35 = s[35], w36 = s[36], w37 = s[37], w38 = s[38], w39 = s[39];
  let w40 = s[40], w41 = s[41], w42 = s[42], w43 = s[43], w44 = s[44];
  let w45 = s[45], w46 = s[46], w47 = s[47], w48 = s[48], w49 = s[49];
  for (let round = 0; round < 2 * ROUNDS; round += 2) {
    // θ: every lane takes the parity of the column to its left and that of the column to
    // its right turned by one.
    const c0 = w0 ^ w10 ^ w20 ^ w30 ^ w40;
    const c1 = w1 ^ w11 ^ w21 ^ w31 ^ w41;
    const c2 = w2 ^ w12 ^ w22 ^ w32 ^ w42;
    const c3 = w3 ^ w13 ^ w23 ^ w33 ^ w43;
    const c4 = w4 ^ w14 ^ w24 ^ w34 ^ w44;
    const c5 = w5 ^ w15 ^ w25 ^ w35 ^ w45;
    const c6 = w6 ^ w16 ^ w26 ^ w36 ^ w46;
    const c7 = w7 ^ w17 ^ w27 ^ w37 ^ w47;
    const c8 = w8 ^ w18 ^ w28 ^ w38 ^ w48;
    const c9 = w9 ^ w19 ^ w29 ^ w39 ^ w49;
    const d0 = c8 ^ ((c2 << 1) | (c3 >>> 31));
    const d1 = c9 ^ ((c3 << 1) | (c2 >>> 31));
    const d2 = c0 ^ ((c4 << 1) | (c5 >>> 31));
    const d3 = c1 ^ ((c5 << 1) | (c4 >>> 31));
    const d4 = c2 ^ ((c6 << 1) | (c7 >>> 31));
    const d5 = c3 ^ ((c7 << 1) | (c6 >>> 31));
    const d6 = c4 ^ ((c8 << 1) | (c9 >>> 31));
    const d7 = c5 ^ ((c9 << 1) | (c8 >>> 31));
    const d8 = c6 ^ ((c0 << 1) | (c1 >>> 31));
    const d9 = c7 ^ ((c1 << 1) | (c0 >>> 31));
    w0 ^= d0; w1 ^= d1; w2 ^= d2; w3 ^= d3; w4 ^= d4; w5 ^= d5; w6 ^= d6; w7 ^= d7; w8 ^= d8; w9 ^= d9;
    w10 ^= d0; w11 ^= d1; w12 ^= d2; w13 ^= d3; w14 ^= d4; w15 ^= d5; w16 ^= d6; w17 ^= d7; w18 ^= d8; w19 ^= d9;
    w20 ^= d0; w21 ^= d1; w22 ^= d2; w23 ^= d3; w24 ^= d4; w25 ^= d5; w26 ^= d6; w27 ^= d7; w28 ^= d8; w29 ^= d9;
    w30 ^= d0; w31 ^= d1; w32 ^= d2; w33 ^= d3; w34 ^= d4; w35 ^= d5; w36 ^= d6; w37 ^= d7; w38 ^= d8; w39 ^= d9;
    w40 ^= d0; w41 ^= d1; w42 ^= d2; w43 ^= d3; w44 ^= d4; w45 ^= d5; w46 ^= d6; w47 ^= d7; w48 ^= d8; w49 ^= d9;
    // ρ and π: lane (x, y), turned left by its offset (section 3.2.2, Table 2), becomes
    // lane (y, 2x + 3y). A turn by 32 or more swaps the halves, then turns by the rest.
    const b0 = w0;
    const b1 = w1;
    const b20 = (w2 << 1) | (w3 >>> 31);
    const b21 = (w3 << 1) | (w2 >>> 31);
    const b40 = (w5 << 30) | (w4 >>> 2);
    const b41 = (w4 << 30) | (w5 >>> 2);
    const b10 = (w6 << 28) | (w7 >>> 4);
    const b11 = (w7 << 28) | (w6 >>> 4);
    const b30 = (w8 << 27) | (w9 >>> 5);
    const b31 = (w9 << 27) | (w8 >>> 5);
    const b32 = (w11 << 4) | (w10 >>> 28);
    const b33 = (w10 << 4) | (w11 >>> 28);
    const b2 = (w13 << 12) | (w12 >>> 20);
    const b3 = (w12 << 12) | (w13 >>> 20);
    const b22 = (w14 << 6) | (w15 >>> 26);
    const b23 = (w15 << 6) | (w14 >>> 26);
    const b42 = (w17 << 23) | (w16 >>> 9);
    const b43 = (w16 << 23) | (w17 >>> 9);
    const b12 = (w18 << 20) | (w19 >>> 12);
    const b13 = (w19 << 20) | (w18 >>> 12);
    const b14 = (w20 << 3) | (w21 >>> 29);
    const b15 = (w21 << 3) | (w20 >>> 29);
    const b34 = (w22 << 10) | (w23 >>> 22);
    const b35 = (w23 << 10) | (w22 >>> 22);
    const b4 = (w25 << 11) | (w24 >>> 21);
    const b5 = (w24 << 11) | (w25 >>> 21);
    const b24 = (w26 << 25) | (w27 >>> 7);
    const b25 = (w27 << 25) | (w26 >>> 7);
    const b44 = (w29 << 7) | (w28 >>> 25);
    const b45 = (w28 << 7) | (w29 >>> 25);
    const b46 = (w31 << 9) | (w30 >>> 23);
    const b47 = (w30 << 9) | (w31 >>> 23);
    const b16 = (w33 << 13) | (w32 >>> 19);
    const b17 = (w32 << 13) | (w33 >>> 19);
    const b36 = (w34 << 15) | (w35 >>> 17);
    const b37 = (w35 << 15) | (w34 >>> 17);
    const b6 = (w36 << 21) | (w37 >>> 11);
    const b7 = (w37 << 21) | (w36 >>> 11);
    const b26 = (w38 << 8) | (w39 >>> 24);
    const b27 = (w39 << 8) | (w38 >>> 24);
    const b28 = (w40 << 18) | (w41 >>> 14);
    const b29 = (w41 << 18) | (w40 >>> 14);
    const b48 = (w42 << 2) | (w43 >>> 30);
    const b49 = (w43 << 2) | (w42 >>> 30);
    const b18 = (w45 << 29) | (w44 >>> 3);
    const b19 = (w44 << 29) | (w45 >>> 3);
    const b38 = (w47 << 24) | (w46 >>> 8);
    const b39 = (w46 << 24) | (w47 >>> 8);
    const b8 = (w48 << 14) | (w49 >>> 18);
    const b9 = (w49 << 14) | (w48 >>> 18);
    // χ, along each row.
    w0 = b0 ^ (~b2 & b4);
    w1 = b1 ^ (~b3 & b5);
    w2 = b2 ^ (~b4 & b6);
    w3 = b3 ^ (~b5 & b7);
    w4 = b4 ^ (~b6 & b8);
    w5 = b5 ^ (~b7 & b9);
    w6 = b6 ^ (~b8 & b0);
    w7 = b7 ^ (~b9 & b1);
    w8 = b8 ^ (~b0 & b2);
    w9 = b9 ^ (~b1 & b3);
    w10 = b10 ^ (~b12 & b14);
    w11 = b11 ^ (~b13 & b15);
    w12 = b12 ^ (~b14 & b16);
    w13 = b13 ^ (~b15 & b17);
    w14 = b14 ^ (~b16 & b18);
    w15 = b15 ^ (~b17 & b19);
    w16 = b16 ^ (~b18 & b10);
    w17 = b17 ^ (~b19 & b11);
    w18 = b18 ^ (~b10 & b12);
    w19 = b19 ^ (~b11 & b13);
    w20 = b20 ^ (~b22 & b24);
    w21 = b21 ^ (~b23 & b25);
    w22 = b22 ^ (~b24 & b26);
    w23 = b23 ^ (~b25 & b27);
    w24 = b24 ^ (~b26 & b28);
    w25 = b25 ^ (~b27 & b29);
    w26 = b26 ^ (~b28 & b20);
    w27 = b27 ^ (~b29 & b21);
    w28 = b28 ^ (~b20 & b22);
    w29 = b29 ^ (~b21 & b23);
    w30 = b30 ^ (~b32 & b34);
    w31 = b31 ^ (~b33 & b35);
    w32 = b32 ^ (~b34 & b36);
    w33 = b33 ^ (~b35 & b37);
    w34 = b34 ^ (~b36 & b38);
    w35 = b35 ^ (~b37 & b39);
    w36 = b36 ^ (~b38 & b30);
    w37 = b37 ^ (~b39 & b31);
    w38 = b38 ^ (~b30 & b32);
    w39 = b39 ^ (~b31 & b33);
    w40 = b40 ^ (~b42 & b44);
    w41 = b41 ^ (~b43 & b45);
    w42 = b42 ^ (~b44 & b46);
    w43 = b43 ^ (~b45 & b47);
    w44 = b44 ^ (~b46 & b48);
    w45 = b45 ^ (~b47 & b49);
    w46 = b46 ^ (~b48 & b40);
    w47 = b47 ^ (~b49 & b41);
    w48 = b48 ^ (~b40 & b42);
    w49 = b49 ^ (~b41 & b43);
    // ι
    w0 ^= RC[round];
    w1 ^= RC[round + 1];
  }
  s[0] = w0; s[1] = w1; s[2] = w2; s[3] = w3; s[4] = w4;
  s[5] = w5; s[6] = w6; s[7] = w7; s[8] = w8; s[9] = w9;
  s[10] = w10; s[11] = w11; s[12] = w12; s[13] = w13; s[14] = w14;
  s[15] = w15; s[16] = w16; s[17] = w17; s[18] = w18; s[19] = w19;
  s[20] = w20; s[21] = w21; s[22] = w22; s[23] = w23; s[24] = w24;
  s[25] = w25; s[26] = w26; s[27] = w27; s[28] = w28; s[29] = w29;
  s[30] = w30; s[31] = w31; s[32] = w32; s[33] = w33; s[34] = w34;
  s[35] = w35; s[36] = w36; s[37] = w37; s[38] = w38; s[39] = w39;
  s[40] = w40; s[41] = w41; s[42] = w42; s[43] = w43; s[44] = w44;
  s[45] = w45; s[46] = w46; s[47] = w47; s[48] = w48; s[49] = w49;
}

// The sponge of section 4 with pad10*1. `suffix` holds the domain bits (01 for SHA-3,
// 1111 for SHAKE, section 6) with the first 1 of the padding after them.
class Sponge {
  constructor(rateBytes, suffix) {
    this.state = new Uint32Array(50);
    this.rate = rateBytes;
    this.suffix = suffix;
    this.pos = 0;
  }

  absorb(bytes) {
    const s = this.state;
    let pos = this.pos;
    for (let i = 0; i < bytes.length; i++) {
      s[pos >> 2] ^= bytes[i] << ((pos & 3) << 3);
      if (++pos === this.rate) {
        keccakF(s);
        pos = 0;
      }
    }
    this.pos = pos;
  }

  // After this, the sponge only squeezes.
  pad() {
    const s = this.state;
    const last = this.rate - 1;
    s[this.pos >> 2] ^= this.suffix << ((this.pos & 3) << 3);
    s[last >> 2] ^= 0x80 << ((last & 3) << 3);
    keccakF(s);
    this.pos = 0;
  }

  squeeze(length) {
    const s = this.state;
    const out = new Uint8Array(length);
    let pos = this.pos;
    for (let i = 0; i < length; i++) {
      if (pos === this.rate) {
        keccakF(s);
        pos = 0;
      }
      out[i] = s[pos >> 2] >>> ((pos & 3) << 3);
      pos++;
    }
    this.pos = pos;
    return out;
  }
}

function hash(rateBytes, suffix, bytes, length) {
  const sponge = new Sponge(rateBytes, suffix);
  sponge.absorb(bytes);
  sponge.pad();
  const out = sponge.squeeze(length);
  sponge.state.fill(0);
  return out;
}

function reader(rateBytes, bytes) {
  const sponge = new Sponge(rateBytes, 0x1f);
  sponge.absorb(bytes);
  sponge.pad();
  return { read: (length) => sponge.squeeze(length) };
}

// Each rate, in bytes, is 1600 bits less a capacity of twice the security level
// (sections 6.1 and 6.2).
/** SHA3-256 and SHA3-512 of `bytes`; SHAKE128 and SHAKE256 of `bytes` to `length` bytes. */
export const sha3_256 = (bytes) => hash(136, 0x06, bytes, 32);
export const sha3_512 = (bytes) => hash(72, 0x06, bytes, 64);
export const shake128 = (bytes, length) => hash(168, 0x1f, bytes, length);
export const shake256 = (bytes, length) => hash(136, 0x1f, bytes, length);

/**
 * SHAKE128 or SHAKE256 of `bytes` as a stream: each read(length) returns the next
 * `length` bytes of output.
 */
export const shake128Reader = (bytes) => reader(168, bytes);
export const shake256Reader = (bytes) => reader(136, bytes);
