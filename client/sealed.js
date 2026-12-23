/**
 * EPHERA — Sealed files (Stage 45)
 *
 * A file locked with seven words, to go any way the person likes (a chat, an email, a USB
 * stick) and to be opened in Ephera with the same words. It is sealed and opened on the
 * device: no server sees the file, the words, or that either exists. Ephera keeps neither;
 * the sealed file is the person's own, like any file they save.
 *
 * The words are made here, never chosen: seven from the 1,296 of client/spoken-code.js are
 * 72 bits, and PBKDF2 makes each guess cost 600,000 rounds of HMAC-SHA-256 on top.
 *
 * Format, version 1. A header of HEADER_BYTES:
 *   MAGIC (16) · PBKDF2 rounds (uint32, big-endian) · piece size (uint32) · salt (16)
 * then pieces, each sealed with AES-256-GCM (16-byte tag) under the header as associated
 * data, so no byte of it can be changed:
 *   piece 0, the description: JSON { name, type, size } padded with spaces to DESCRIPTION_BYTES,
 *   then the file in pieces of the piece size, the last one shorter or empty.
 * The nonce of piece i is i in 11 bytes, then 1 for the last piece and 0 for any other: the
 * STREAM construction (Hoang, Reyhanitabar, Rogaway and Vizár, 2015), so pieces cannot be
 * reordered, dropped, repeated or cut off without the opening failing. The salt is new for
 * each file, so no key is ever used twice.
 */

import { WORDS } from './spoken-code.js';

const MAGIC = new TextEncoder().encode('EPHERA SEALED 1\n');
const HEADER_BYTES = MAGIC.length + 4 + 4 + 16;
const DESCRIPTION_BYTES = 1024;
const TAG_BYTES = 16;
const SEAL_WORDS = 7;
const SEAL_ROUNDS = 600_000;
const PIECE_BYTES = 1024 * 1024;
// What an opening accepts, so that a made-up header cannot hold the page for minutes.
const MIN_ROUNDS = 100_000;
const MAX_ROUNDS = 10_000_000;
const MIN_PIECE_BYTES = 64 * 1024;
const MAX_PIECE_BYTES = 16 * 1024 * 1024;
const NAME_MAX = 255;
const TYPE_RE = /^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,60}$/;

const WORD_SET = new Set(WORDS);

class SealedError extends Error {
  // `code`: 'not-sealed', 'newer', 'damaged' or 'words'.
  constructor(code) {
    super(`Sealed file: ${code}`);
    this.name = 'SealedError';
    this.code = code;
  }
}

// Seven words, each drawn without bias: 64,800 is the largest multiple of 1,296 below 2^16.
function makeSealWords() {
  const words = [];
  const draw = new Uint16Array(1);
  while (words.length < SEAL_WORDS) {
    crypto.getRandomValues(draw);
    if (draw[0] < 64800) words.push(WORDS[draw[0] % WORDS.length]);
  }
  return words;
}

/**
 * The words as typed: any case, any spaces, commas or dashes between them. { words, unknown }:
 * `unknown` holds the 1-based places of words that are not on the list.
 */
function readSealWords(text) {
  const words = String(text || '').toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const unknown = [];
  words.forEach((word, i) => { if (!WORD_SET.has(word)) unknown.push(i + 1); });
  return { words, unknown };
}

function isSealWords(words) {
  return Array.isArray(words) && words.length === SEAL_WORDS && words.every((word) => WORD_SET.has(word));
}

function nonce(index, last) {
  const iv = new Uint8Array(12);
  let n = index;
  for (let i = 10; i >= 0 && n > 0; i--) {
    iv[i] = n % 256;
    n = Math.floor(n / 256);
  }
  iv[11] = last ? 1 : 0;
  return iv;
}

async function deriveKey(words, salt, rounds) {
  const secret = await crypto.subtle.importKey('raw', new TextEncoder().encode(words.join(' ')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds },
    secret,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function sealPiece(key, header, index, last, plain) {
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce(index, last), additionalData: header }, key, plain));
}

async function openPiece(key, header, index, last, sealed) {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(index, last), additionalData: header }, key, sealed));
}

// `name` cut to at most `max` characters, keeping its ending (".jpg"), and never inside a
// character drawn with two UTF-16 units.
function shorten(name, max) {
  const chars = Array.from(name);
  if (chars.length <= max) return name;
  const dot = name.lastIndexOf('.');
  const ending = dot > 0 && name.length - dot <= 16 ? Array.from(name.slice(dot)) : [];
  return chars.slice(0, Math.max(1, max - ending.length)).join('') + ending.join('');
}

// The description, padded to its fixed size. A name too long for it is cut, keeping its ending.
function describe(name, type, size) {
  const safeType = TYPE_RE.test(String(type || '').toLowerCase()) ? String(type).toLowerCase() : '';
  const encoder = new TextEncoder();
  for (let max = NAME_MAX; ; max -= 16) {
    const kept = shorten(String(name || ''), Math.max(1, max));
    const bytes = encoder.encode(JSON.stringify({ name: kept, type: safeType, size }));
    if (bytes.length <= DESCRIPTION_BYTES) {
      const padded = new Uint8Array(DESCRIPTION_BYTES).fill(0x20);
      padded.set(bytes);
      return padded;
    }
  }
}

/**
 * Seal `blob` (a File or a Blob). `write(bytes)` is awaited for each part of the sealed file,
 * in order; `onProgress(done, total)` follows the bytes read. Resolves with the sealed size.
 * `stopped()` is asked between pieces: true ends the sealing with an AbortError.
 */
async function sealFile(blob, { name, type }, words, write, {
  onProgress = () => {},
  stopped = () => false,
  rounds = SEAL_ROUNDS,
  pieceBytes = PIECE_BYTES,
} = {}) {
  if (!isSealWords(words)) throw new Error('Seven words from the list are needed');
  const size = Number(blob.size) || 0;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const header = new Uint8Array(HEADER_BYTES);
  header.set(MAGIC);
  const view = new DataView(header.buffer);
  view.setUint32(MAGIC.length, rounds);
  view.setUint32(MAGIC.length + 4, pieceBytes);
  header.set(salt, MAGIC.length + 8);

  const key = await deriveKey(words, salt, rounds);
  await write(header);
  await write(await sealPiece(key, header, 0, false, describe(name, type, size)));

  let written = HEADER_BYTES + DESCRIPTION_BYTES + TAG_BYTES;
  let index = 1;
  for (let at = 0; ; index++) {
    if (stopped()) throw new DOMException('Sealing stopped', 'AbortError');
    const end = Math.min(size, at + pieceBytes);
    const plain = new Uint8Array(await blob.slice(at, end).arrayBuffer());
    const last = end >= size;
    const sealed = await sealPiece(key, header, index, last, plain);
    plain.fill(0);
    await write(sealed);
    written += sealed.length;
    at = end;
    onProgress(at, size);
    if (last) break;
  }
  return written;
}

/**
 * Read a sealed file's header and, with the words, its description. Resolves with
 * { name, type, size, key, header, pieceBytes, pieces }, for openSealed. Throws a SealedError:
 * 'not-sealed', 'newer' (a later version of the format), 'damaged' or 'words' (these words do
 * not open it, or the file was changed: the two cannot be told apart).
 */
async function readSealed(file, words) {
  const total = Number(file.size) || 0;
  if (total < HEADER_BYTES) throw new SealedError('not-sealed');
  const header = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
  const prefix = MAGIC.subarray(0, MAGIC.length - 2);
  if (!prefix.every((byte, i) => header[i] === byte)) throw new SealedError('not-sealed');
  if (header[MAGIC.length - 2] !== MAGIC[MAGIC.length - 2] || header[MAGIC.length - 1] !== MAGIC[MAGIC.length - 1]) {
    throw new SealedError('newer');
  }
  const view = new DataView(header.buffer);
  const rounds = view.getUint32(MAGIC.length);
  const pieceBytes = view.getUint32(MAGIC.length + 4);
  const salt = header.slice(MAGIC.length + 8, HEADER_BYTES);
  if (rounds < MIN_ROUNDS || rounds > MAX_ROUNDS || pieceBytes < MIN_PIECE_BYTES || pieceBytes > MAX_PIECE_BYTES) {
    throw new SealedError('damaged');
  }

  // Everything after the description is whole pieces and one last piece of at least a tag.
  const rest = total - HEADER_BYTES - DESCRIPTION_BYTES - TAG_BYTES;
  const step = pieceBytes + TAG_BYTES;
  if (rest < TAG_BYTES) throw new SealedError('damaged');
  const pieces = Math.ceil(rest / step);
  const lastBytes = rest - (pieces - 1) * step;
  if (lastBytes < TAG_BYTES) throw new SealedError('damaged');
  const size = (pieces - 1) * pieceBytes + lastBytes - TAG_BYTES;

  if (!isSealWords(words)) throw new SealedError('words');
  const key = await deriveKey(words, salt, rounds);
  const sealed = new Uint8Array(await file.slice(HEADER_BYTES, HEADER_BYTES + DESCRIPTION_BYTES + TAG_BYTES).arrayBuffer());
  let description = null;
  try {
    description = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await openPiece(key, header, 0, false, sealed)));
  } catch {
    throw new SealedError('words');
  }
  if (!description || typeof description !== 'object' || description.size !== size) throw new SealedError('damaged');
  const name = typeof description.name === 'string' ? shorten(description.name, NAME_MAX) : '';
  const type = typeof description.type === 'string' && TYPE_RE.test(description.type) ? description.type : '';
  return { name, type, size, key, header, pieceBytes, pieces };
}

/**
 * Open what readSealed read: each piece is checked and handed to `write(bytes)` in order. A
 * piece that does not open throws a SealedError('damaged'): whatever was written before it
 * must then be thrown away by the caller.
 */
async function openSealed(file, opened, write, { onProgress = () => {}, stopped = () => false } = {}) {
  const { key, header, pieceBytes, pieces, size } = opened;
  const step = pieceBytes + TAG_BYTES;
  let at = HEADER_BYTES + DESCRIPTION_BYTES + TAG_BYTES;
  let done = 0;
  for (let index = 1; index <= pieces; index++) {
    if (stopped()) throw new DOMException('Opening stopped', 'AbortError');
    const sealed = new Uint8Array(await file.slice(at, at + step).arrayBuffer());
    let plain = null;
    try {
      plain = await openPiece(key, header, index, index === pieces, sealed);
    } catch {
      throw new SealedError('damaged');
    }
    at += sealed.length;
    done += plain.length;
    await write(plain);
    onProgress(done, size);
  }
  return done;
}

// The first `count` bytes of what is sealed, checked, without opening the rest: enough to
// tell what the file really is before it is saved (client/file-check.js).
async function sealedHead(file, opened, count) {
  const { key, header, pieceBytes, pieces } = opened;
  const at = HEADER_BYTES + DESCRIPTION_BYTES + TAG_BYTES;
  const sealed = new Uint8Array(await file.slice(at, at + pieceBytes + TAG_BYTES).arrayBuffer());
  try {
    return (await openPiece(key, header, 1, pieces === 1, sealed)).slice(0, count);
  } catch {
    throw new SealedError('damaged');
  }
}

// Only the first bytes are needed to tell a sealed file from any other.
function looksSealed(head) {
  const prefix = MAGIC.subarray(0, MAGIC.length - 2);
  return head instanceof Uint8Array && head.length >= prefix.length && prefix.every((byte, i) => head[i] === byte);
}

export {
  DESCRIPTION_BYTES,
  HEADER_BYTES,
  SEAL_ROUNDS,
  SEAL_WORDS,
  SealedError,
  deriveKey,
  isSealWords,
  looksSealed,
  makeSealWords,
  openSealed,
  readSealWords,
  readSealed,
  sealFile,
  sealedHead,
};
