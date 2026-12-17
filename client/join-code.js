/**
 * EPHERA — Join codes (Stage 33)
 *
 * A code such as 427 913 802 is read out on one device and typed on the other. The first
 * group is the room number the server hands out (three digits, more when many rooms are
 * waiting). The next five digits are drawn on the device that shows the code and never
 * reach the server: the two devices check them between themselves (cpace.js). The last
 * digit is a check digit, so a mistyped digit or two swapped neighbours are caught before
 * anything is sent.
 */

import { lvCat } from './cpace.js';
import { compareBytes, concatBytes } from './crypto.js';

const SECRET_DIGITS = 5;
// The digits after the room number: the secret and the check digit.
const TAIL_DIGITS = SECRET_DIGITS + 1;
const MIN_NAMEPLATE_DIGITS = 3;
const MAX_NAMEPLATE_DIGITS = 8;

// Damm's quasigroup of order 10: one check digit catches every single wrong digit and
// every swap of two neighbouring digits.
const DAMM = [
  '0317598642', '7092154863', '4206871359', '1750983426', '6123045978',
  '3674209581', '5869720134', '8945362017', '9438617205', '2581436790',
];

// The check digit for `digits`; 0 for digits that end in their own check digit.
function dammDigit(digits) {
  let interim = 0;
  for (const d of digits) interim = Number(DAMM[interim][d]);
  return interim;
}

function randomDigits(count) {
  const range = 10 ** count;
  // Draws at or above the last multiple of the range would make low numbers likelier.
  const ceiling = Math.floor(0x100000000 / range) * range;
  const word = new Uint32Array(1);
  do crypto.getRandomValues(word); while (word[0] >= ceiling);
  return String(word[0] % range).padStart(count, '0');
}

// A new code for a room number.
function makeJoinCode(nameplate) {
  const body = `${nameplate}${randomDigits(SECRET_DIGITS)}`;
  return `${body}${dammDigit(body)}`;
}

// 427 913 802; a longer room number keeps its digits together: 4271 913 802.
function formatJoinCode(code) {
  return `${code.slice(0, -TAIL_DIGITS)} ${code.slice(-TAIL_DIGITS, -3)} ${code.slice(-3)}`;
}

/**
 * What a person typed, with any spaces or dashes. { ok: true, code, nameplate }, or
 * { ok: false, reason } with reason 'empty', 'not-a-code' (letters, or the wrong number
 * of digits) or 'typo' (the check digit does not fit).
 */
function readJoinCode(text) {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw) return { ok: false, reason: 'empty' };
  const code = raw.replace(/[\s-]+/g, '');
  const length = code.length;
  if (!/^[0-9]+$/.test(code)
    || length < MIN_NAMEPLATE_DIGITS + TAIL_DIGITS
    || length > MAX_NAMEPLATE_DIGITS + TAIL_DIGITS) {
    return { ok: false, reason: 'not-a-code' };
  }
  if (dammDigit(code) !== 0) return { ok: false, reason: 'typo' };
  return { ok: true, code, nameplate: code.slice(0, -TAIL_DIGITS) };
}

const RUN_CONTEXT = new TextEncoder().encode('ephera join code v1');
// Stage 38: an invite link's secret goes through the same run under a label of its own, so
// a run for the one can never be taken for a run for the other.
const LINK_RUN_CONTEXT = new TextEncoder().encode('ephera invite link v1');

/**
 * What a device gives CPace for one connection, from its own point of view. Both devices
 * arrive at the same inputs: the one whose greeting sorts first is A, and its certificate
 * and greeting come first. Binding the run to both certificates keeps out a relay in the
 * middle: its two connections have different certificates, so the runs on either side of
 * it never match, and it has one guess at the code, which a failure spends.
 */
function joinCodeRun({ code, localNonce, peerNonce, localCert, peerCert, link = false }) {
  const enc = new TextEncoder();
  const initiator = compareBytes(localNonce, peerNonce) < 0;
  const [certA, certB] = initiator ? [localCert, peerCert] : [peerCert, localCert];
  const [nonceA, nonceB] = initiator ? [localNonce, peerNonce] : [peerNonce, localNonce];
  return {
    prs: enc.encode(code),
    ci: lvCat(link ? LINK_RUN_CONTEXT : RUN_CONTEXT, enc.encode(certA), enc.encode(certB)),
    sid: concatBytes(nonceA, nonceB),
    initiator,
  };
}

// Join codes need X25519 in WebCrypto: every current browser, not some older ones.
let support = null;
function joinCodesSupported() {
  if (!support) {
    support = Promise.resolve()
      .then(() => crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']))
      .then(() => true, () => false);
  }
  return support;
}

export { makeJoinCode, formatJoinCode, readJoinCode, joinCodeRun, dammDigit, joinCodesSupported };
