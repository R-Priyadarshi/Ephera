/**
 * EPHERA — Offers (Stage 33)
 *
 * A batch of files is offered before any of it is sent. The receiving device sees what is
 * coming, the names, the sizes and small pictures of the images, and accepts or declines.
 * Once it has accepted, it takes the files that were offered and nothing else.
 *
 * An offer travels over the data channel like a file marked `kind: 'offer'`, never through
 * the signaling server (it names files), and is answered with a receipt. This module is
 * the part without a screen: writing an offer, reading one, and keeping to it.
 */

import { MAX_TRANSFERS_PER_CONNECTION } from './session/SessionManager.js';

// The whole offer as sent. Names and sizes take at most OFFER_LIST_MAX_BYTES of it; the
// files of a batch too large to list in full are counted instead.
export const OFFER_MAX_BYTES = 3 * 1024 * 1024;
export const OFFER_LIST_MAX_BYTES = 2 * 1024 * 1024;
export const OFFER_THUMBS_MAX = 12;
export const OFFER_THUMB_MAX_BYTES = 24 * 1024;
// Offers the receiving device holds unanswered at once. More are refused, not queued.
export const OFFER_PENDING_MAX = 4;

// What sender.js sanitizeMeta keeps of a name and a folder path.
const NAME_MAX = 256;
const PATH_MAX = 768;
const OFFER_KEYS = new Set(['v', 'files', 'more', 'thumbs']);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const THUMB_BASE64_MAX = Math.ceil(OFFER_THUMB_MAX_BYTES / 3) * 4;

const _enc = new TextEncoder();
const _dec = new TextDecoder('utf-8', { fatal: true });

function unreadable() {
  return new Error('Offer unreadable');
}

function isJpeg(bytes) {
  return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

// A picture from an offer, as an address an <img> can show without anything to release.
export function jpegDataUrl(bytes) {
  return `data:image/jpeg;base64,${toBase64(bytes)}`;
}

function fromBase64(text) {
  if (text.length % 4 !== 0 || !BASE64_RE.test(text)) return null;
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * The offer for a batch. `files`: `{ name, path, size }` exactly as each file's metadata
 * will state them (sender.js sanitizeMeta), in sending order. `thumbs`: `{ index, bytes }`,
 * JPEG pictures of some of those files. Returns the bytes to send.
 */
export function writeOffer(files, thumbs = []) {
  const list = [];
  let listBytes = 0;
  let moreCount = 0;
  let moreBytes = 0;
  for (const f of files) {
    const entry = f.path ? [f.name || '', f.size, f.path] : [f.name || '', f.size];
    const bytes = _enc.encode(JSON.stringify(entry)).byteLength + 1;
    // The list stays a prefix of the batch, so a picture's index means the same file on
    // both devices.
    if (moreCount === 0 && listBytes + bytes <= OFFER_LIST_MAX_BYTES) {
      list.push(entry);
      listBytes += bytes;
    } else {
      moreCount += 1;
      moreBytes += f.size;
    }
  }

  const pictures = [];
  const pictured = new Set();
  for (const t of thumbs) {
    if (pictures.length >= OFFER_THUMBS_MAX) break;
    if (!Number.isInteger(t.index) || t.index < 0 || t.index >= list.length || pictured.has(t.index)) continue;
    if (!(t.bytes instanceof Uint8Array) || t.bytes.length > OFFER_THUMB_MAX_BYTES || !isJpeg(t.bytes)) continue;
    pictured.add(t.index);
    pictures.push([t.index, toBase64(t.bytes)]);
  }

  const offer = { v: 1, files: list };
  if (moreCount > 0) offer.more = [moreCount, moreBytes];
  if (pictures.length > 0) offer.thumbs = pictures;
  return _enc.encode(JSON.stringify(offer));
}

/**
 * Read an offer as it arrived. Anything that is not what writeOffer() makes, within the
 * limits above, throws: the offer is then refused whole.
 * Returns `{ files: [{ name, path, size }], more: { count, bytes }, thumbs: [{ index,
 * bytes }], count, totalBytes }`.
 */
export function readOffer(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > OFFER_MAX_BYTES) {
    throw unreadable();
  }
  let obj;
  try {
    obj = JSON.parse(_dec.decode(bytes));
  } catch {
    throw unreadable();
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.v !== 1 || !Array.isArray(obj.files)) {
    throw unreadable();
  }
  for (const key of Object.keys(obj)) {
    if (!OFFER_KEYS.has(key)) throw unreadable();
  }
  if (obj.files.length > MAX_TRANSFERS_PER_CONNECTION) throw unreadable();

  const files = [];
  let totalBytes = 0;
  for (const entry of obj.files) {
    if (!Array.isArray(entry) || (entry.length !== 2 && entry.length !== 3)) throw unreadable();
    const [name, size, path] = entry;
    if (typeof name !== 'string' || name.length > NAME_MAX) throw unreadable();
    if (!Number.isSafeInteger(size) || size < 0) throw unreadable();
    if (entry.length === 3 && (typeof path !== 'string' || !path || path.length > PATH_MAX)) throw unreadable();
    totalBytes += size;
    files.push({ name, path: entry.length === 3 ? path : null, size });
  }

  const more = { count: 0, bytes: 0 };
  if (obj.more !== undefined) {
    const m = obj.more;
    if (!Array.isArray(m) || m.length !== 2 || !Number.isSafeInteger(m[0]) || m[0] < 1
      || !Number.isSafeInteger(m[1]) || m[1] < 0) {
      throw unreadable();
    }
    more.count = m[0];
    more.bytes = m[1];
    totalBytes += m[1];
  }
  const count = files.length + more.count;
  if (count < 1 || count > MAX_TRANSFERS_PER_CONNECTION || !Number.isSafeInteger(totalBytes)) throw unreadable();

  const thumbs = [];
  if (obj.thumbs !== undefined) {
    if (!Array.isArray(obj.thumbs) || obj.thumbs.length > OFFER_THUMBS_MAX) throw unreadable();
    const pictured = new Set();
    for (const t of obj.thumbs) {
      if (!Array.isArray(t) || t.length !== 2) throw unreadable();
      const [index, data] = t;
      if (!Number.isInteger(index) || index < 0 || index >= files.length || pictured.has(index)) throw unreadable();
      if (typeof data !== 'string' || data.length > THUMB_BASE64_MAX) throw unreadable();
      const picture = fromBase64(data);
      if (!picture || picture.length > OFFER_THUMB_MAX_BYTES || !isJpeg(picture)) throw unreadable();
      pictured.add(index);
      thumbs.push({ index, bytes: picture });
    }
  }

  return { files, more, thumbs, count, totalBytes };
}

/**
 * What an accepted offer lets in: each listed file once, by the name this device gives it
 * and its size, and the files the offer only counted, up to their number and total size.
 * `nameOf(name, path)` is the same function this device applies to a file's metadata.
 */
export class OfferAdmission {
  constructor(offer, nameOf) {
    this._nameOf = nameOf;
    this._listed = new Map();
    for (const f of offer.files) {
      const key = admissionKey(nameOf(f.name, f.path), f.size);
      this._listed.set(key, (this._listed.get(key) || 0) + 1);
    }
    this._listedLeft = offer.files.length;
    this._moreCount = offer.more.count;
    this._moreBytes = offer.more.bytes;
  }

  // Files the offer still has room for.
  get remaining() {
    return this._listedLeft + this._moreCount;
  }

  // Takes one file in if the offer has room for it, and says whether it did. `size` is
  // the size of the whole file.
  admit(name, path, size) {
    if (!Number.isSafeInteger(size) || size < 0) return false;
    const key = admissionKey(this._nameOf(name, path), size);
    const n = this._listed.get(key) || 0;
    if (n > 0) {
      if (n === 1) this._listed.delete(key);
      else this._listed.set(key, n - 1);
      this._listedLeft -= 1;
      return true;
    }
    if (this._moreCount > 0 && size <= this._moreBytes) {
      this._moreCount -= 1;
      this._moreBytes -= size;
      return true;
    }
    return false;
  }
}

function admissionKey(name, size) {
  return `${name || ''}\u0000${size}`;
}
