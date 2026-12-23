/**
 * EPHERA — Sealed notes (Stage 46)
 *
 * A short text locked with seven words into a link: a password, an account number, an
 * address. The locked note is the link's fragment, the part after '#', which a browser never
 * sends to a server, so the note is kept nowhere but in the link itself. The page opens it on
 * the device, with the words. The words and the key are made as a sealed file's are
 * (client/sealed.js).
 *
 * Format, version 1, in base64url after `#note=`:
 *   version (1 byte) · PBKDF2 rounds in hundreds of thousands (1 byte) · salt (16)
 *   · the padded note, sealed with AES-256-GCM, and its 16-byte tag
 * The first 18 bytes are the associated data, so none of them can be changed. The salt is new
 * for each note, so no key seals twice, and the nonce is zero. The padded note is its length
 * in UTF-8 (uint16, big-endian), the note, and zeros up to the first of NOTE_SIZES it fits
 * in: the link tells only which of the five sizes it is.
 */

import { SEAL_ROUNDS, SealedError, deriveKey, isSealWords } from './sealed.js';

const NOTE_VERSION = 1;
const NOTE_HEADER_BYTES = 18;
const NOTE_SIZES = Object.freeze([64, 128, 256, 512, 1024]);
// What a person may write: the largest size, less the length, rounded down.
const NOTE_MAX_BYTES = 1000;
const TAG_BYTES = 16;
const ROUNDS_UNIT = 100_000;
// 100,000 to 10,000,000 rounds, as a sealed file accepts.
const MAX_ROUNDS_UNITS = 100;
const NOTE_KEY = 'note';
const NOTE_RE = /(?:^|[#&?])note=([A-Za-z0-9_-]+)/;
const LONGEST_TOKEN = Math.ceil(((NOTE_HEADER_BYTES + NOTE_SIZES[NOTE_SIZES.length - 1] + TAG_BYTES) * 4) / 3);
const ZERO_NONCE = new Uint8Array(12);

function toBase64Url(bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return null;
  const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

// How many bytes the note takes, which is what the limit counts.
function noteLength(text) {
  return new TextEncoder().encode(String(text || '')).length;
}

/** The note sealed with `words`, as the text that goes after `#note=`. */
async function sealNote(text, words, { rounds = SEAL_ROUNDS } = {}) {
  if (!isSealWords(words)) throw new Error('Seven words from the list are needed');
  const units = rounds / ROUNDS_UNIT;
  if (!Number.isInteger(units) || units < 1 || units > MAX_ROUNDS_UNITS) throw new RangeError('Rounds must be whole hundreds of thousands');
  const body = new TextEncoder().encode(String(text || ''));
  if (body.length === 0 || body.length > NOTE_MAX_BYTES) throw new RangeError(`A note is 1 to ${NOTE_MAX_BYTES} bytes`);
  const plain = new Uint8Array(NOTE_SIZES.find((size) => size >= body.length + 2));
  plain[0] = body.length >> 8;
  plain[1] = body.length & 0xff;
  plain.set(body, 2);
  body.fill(0);
  const header = new Uint8Array(NOTE_HEADER_BYTES);
  header[0] = NOTE_VERSION;
  header[1] = units;
  crypto.getRandomValues(header.subarray(2));
  try {
    const key = await deriveKey(words, header.subarray(2), rounds);
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ZERO_NONCE, additionalData: header }, key, plain));
    const out = new Uint8Array(NOTE_HEADER_BYTES + sealed.length);
    out.set(header);
    out.set(sealed, NOTE_HEADER_BYTES);
    return toBase64Url(out);
  } finally {
    plain.fill(0);
  }
}

/**
 * The note in `token`, opened with `words`. Throws SealedError: 'not-sealed' for what is not a
 * sealed note, 'newer' for a later version, 'damaged' for one cut short or changed so that it
 * cannot be read, and 'words' when the words do not open it, or it was changed on the way.
 */
async function openNote(token, words) {
  const text = String(token || '');
  if (!text || text.length > LONGEST_TOKEN + 4) throw new SealedError(text ? 'damaged' : 'not-sealed');
  const bytes = fromBase64Url(text);
  if (!bytes || bytes.length === 0 || bytes[0] === 0) throw new SealedError('not-sealed');
  if (bytes[0] > NOTE_VERSION) throw new SealedError('newer');
  const units = bytes[1];
  if (!NOTE_SIZES.includes(bytes.length - NOTE_HEADER_BYTES - TAG_BYTES) || !(units >= 1 && units <= MAX_ROUNDS_UNITS)) {
    throw new SealedError('damaged');
  }
  if (!isSealWords(words)) throw new SealedError('words');
  const header = bytes.subarray(0, NOTE_HEADER_BYTES);
  const key = await deriveKey(words, header.subarray(2), units * ROUNDS_UNIT);
  let plain;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ZERO_NONCE, additionalData: header }, key, bytes.subarray(NOTE_HEADER_BYTES)));
  } catch {
    throw new SealedError('words');
  }
  try {
    const length = (plain[0] << 8) | plain[1];
    if (length === 0 || length > plain.length - 2 || plain.subarray(2 + length).some((byte) => byte !== 0)) throw new SealedError('damaged');
    return new TextDecoder('utf-8', { fatal: true }).decode(plain.subarray(2, 2 + length));
  } catch (err) {
    throw err instanceof SealedError ? err : new SealedError('damaged');
  } finally {
    plain.fill(0);
  }
}

/** The whole link for a sealed note, on this site. */
function noteLink(origin, token) {
  return `${origin}/#${NOTE_KEY}=${token}`;
}

/** The sealed note in a link as pasted, or in a page's fragment: its token, or ''. */
function readNoteLink(text) {
  const m = NOTE_RE.exec(String(text || '').trim());
  return m ? m[1] : '';
}

export {
  NOTE_KEY,
  NOTE_MAX_BYTES,
  NOTE_SIZES,
  noteLength,
  noteLink,
  openNote,
  readNoteLink,
  sealNote,
};
