/**
 * EPHERA — Offers (Stage 33)
 *
 * The offer a batch of files is announced with: what is written, what a receiving device
 * reads and refuses, and what an accepted offer lets in afterwards.
 */

import {
  writeOffer,
  readOffer,
  OfferAdmission,
  OFFER_MAX_BYTES,
  OFFER_LIST_MAX_BYTES,
  OFFER_THUMBS_MAX,
  OFFER_THUMB_MAX_BYTES,
} from '../offer.js';

function eq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`FAIL: ${message} (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`);
  }
}

function refused(bytes, message) {
  try {
    readOffer(bytes);
  } catch (err) {
    eq(err.message, 'Offer unreadable', `${message}: refused with the usual reason`);
    return;
  }
  throw new Error(`FAIL: ${message} (an offer that should have been refused was read)`);
}

const enc = new TextEncoder();
const json = (value) => enc.encode(JSON.stringify(value));
const jpeg = (n = 64) => {
  const bytes = new Uint8Array(n);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return bytes;
};
const base64 = (bytes) => btoa(String.fromCharCode(...bytes));
// The receiving device's name for a file, as app.js derives it from the metadata.
const nameOf = (name, path) => path || name || '';

function testRoundTrip() {
  const files = [
    { name: 'a.jpg', path: null, size: 1000 },
    { name: 'b.txt', path: 'trip/day 1/b.txt', size: 0 },
    { name: 'c.png', path: null, size: 7 },
  ];
  const picture = jpeg(100);
  const offer = readOffer(writeOffer(files, [{ index: 0, bytes: picture }, { index: 2, bytes: jpeg(10) }]));
  eq(offer.count, 3, 'every file is counted');
  eq(offer.totalBytes, 1007, 'the sizes add up');
  eq(offer.files.length, 3, 'every file is listed');
  eq(offer.files[1].path, 'trip/day 1/b.txt', 'a folder path survives');
  eq(offer.files[0].path, null, 'a file without one has none');
  eq(offer.files[1].size, 0, 'an empty file is a file');
  eq(offer.more.count, 0, 'nothing is left over');
  eq(offer.thumbs.length, 2, 'both pictures arrive');
  eq(offer.thumbs[0].index, 0, 'a picture names its file');
  eq(offer.thumbs[0].bytes.length, 100, 'a picture arrives whole');
  eq(offer.thumbs[0].bytes.every((b, i) => b === picture[i]), true, 'a picture arrives unchanged');
}

function testPicturesWritten() {
  const files = Array.from({ length: 20 }, (_, i) => ({ name: `${i}.jpg`, path: null, size: i }));
  const many = files.map((_, i) => ({ index: i, bytes: jpeg() }));
  eq(readOffer(writeOffer(files, many)).thumbs.length, OFFER_THUMBS_MAX, 'no more pictures than the limit');

  const odd = [
    { index: 0, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
    { index: 1, bytes: jpeg(OFFER_THUMB_MAX_BYTES + 1) },
    { index: 99, bytes: jpeg() },
    { index: 2, bytes: jpeg() },
    { index: 2, bytes: jpeg() },
  ];
  const kept = readOffer(writeOffer(files, odd)).thumbs;
  eq(kept.length, 1, 'only a JPEG of allowed size for a listed file, once');
  eq(kept[0].index, 2, 'the one that qualifies is kept');
}

function testLongBatchIsCounted() {
  const name = 'n'.repeat(200);
  const per = enc.encode(JSON.stringify([name, 123456])).byteLength + 1;
  const fit = Math.floor(OFFER_LIST_MAX_BYTES / per);
  const files = Array.from({ length: fit + 50 }, () => ({ name, path: null, size: 123456 }));
  const bytes = writeOffer(files, [{ index: fit + 10, bytes: jpeg() }, { index: 3, bytes: jpeg() }]);
  eq(bytes.byteLength <= OFFER_MAX_BYTES, true, 'the offer stays within its limit');
  const offer = readOffer(bytes);
  eq(offer.files.length, fit, 'the list takes what fits');
  eq(offer.more.count, 50, 'the rest are counted');
  eq(offer.more.bytes, 50 * 123456, 'and their size is stated');
  eq(offer.count, fit + 50, 'the count covers both');
  eq(offer.thumbs.length, 1, 'a picture of a file that is not listed is left out');

  // The list stays a prefix of the batch: a short file after the first counted one would
  // still fit, and is counted all the same.
  const short = { name: 's', path: null, size: 1 };
  const room = OFFER_LIST_MAX_BYTES - fit * per;
  eq(room >= enc.encode(JSON.stringify([short.name, short.size])).byteLength + 1, true, 'the short file would fit');
  const tail = readOffer(writeOffer([...files.slice(0, fit + 1), short]));
  eq(tail.files.length, fit, 'nothing after a counted file is listed');
  eq(tail.more.count, 2, 'it is counted with the file before it');
}

function testRefused() {
  const ok = { v: 1, files: [['a', 1]] };
  readOffer(json(ok));
  const padded = (n) => enc.encode(JSON.stringify(ok).padEnd(n, ' '));
  readOffer(padded(OFFER_MAX_BYTES));
  refused(new Uint8Array(0), 'nothing at all');
  refused(padded(OFFER_MAX_BYTES + 1), 'more than the limit');
  refused(enc.encode('{"v":1,'), 'not JSON');
  refused(new Uint8Array([...enc.encode('{"v":1,"files":[["a'), 0xff, ...enc.encode('",1]]}')]), 'not UTF-8');
  refused(json([['a', 1]]), 'not an object');
  refused(json({ ...ok, v: 2 }), 'another version');
  refused(json({ ...ok, extra: 1 }), 'a field it does not know');
  refused(json({ v: 1 }), 'no list');
  refused(json({ v: 1, files: [] }), 'no files');
  refused(json({ v: 1, files: [['a']] }), 'an entry without a size');
  refused(json({ v: 1, files: [['a', 1, 'p', 4]] }), 'an entry too long');
  refused(json({ v: 1, files: [[1, 1]] }), 'a name that is not text');
  refused(json({ v: 1, files: [['n'.repeat(257), 1]] }), 'a name longer than metadata carries');
  refused(json({ v: 1, files: [['a', -1]] }), 'a negative size');
  refused(json({ v: 1, files: [['a', 1.5]] }), 'a fractional size');
  refused(json({ v: 1, files: [['a', 2 ** 53]] }), 'a size past exact integers');
  refused(json({ v: 1, files: [['a', 1, '']] }), 'an empty path');
  refused(json({ v: 1, files: [['a', 1, 'p'.repeat(769)]] }), 'a path longer than metadata carries');
  refused(json({ v: 1, files: [['a', 2 ** 52], ['b', 2 ** 52]] }), 'a total past exact integers');
  refused(json({ ...ok, more: [0, 0] }), 'nothing more, said as more');
  refused(json({ ...ok, more: [1] }), 'more without its size');
  refused(json({ ...ok, more: [1, -1] }), 'more of a negative size');
  refused(json({ v: 1, files: [], more: [200001, 1] }), 'more files than a connection carries');
  refused(json({ ...ok, thumbs: [[0, 'not base64!']] }), 'a picture that is not base64');
  refused(json({ ...ok, thumbs: [[0, base64(new Uint8Array([1, 2, 3, 4]))]] }), 'a picture that is not a JPEG');
  refused(json({ ...ok, thumbs: [[0, base64(jpeg(OFFER_THUMB_MAX_BYTES + 3))]] }), 'a picture too large');
  refused(json({ ...ok, thumbs: [[1, base64(jpeg())]] }), 'a picture of no listed file');
  refused(json({ v: 1, files: [['a', 1], ['b', 1]], thumbs: [[0, base64(jpeg())], [0, base64(jpeg())]] }), 'two pictures of one file');
  refused(json({
    v: 1,
    files: Array.from({ length: OFFER_THUMBS_MAX + 1 }, (_, i) => [`${i}.jpg`, 1]),
    thumbs: Array.from({ length: OFFER_THUMBS_MAX + 1 }, (_, i) => [i, base64(jpeg())]),
  }), 'more pictures than the limit');
  refused(json({ ...ok, thumbs: [[0.5, base64(jpeg())]] }), 'a picture with a fractional index');
}

function testAdmission() {
  const offer = readOffer(writeOffer([
    { name: 'a.jpg', path: null, size: 10 },
    { name: 'a.jpg', path: null, size: 10 },
    { name: 'b.txt', path: 'dir/b.txt', size: 5 },
  ]));
  const admission = new OfferAdmission(offer, nameOf);
  eq(admission.remaining, 3, 'three files to come');
  eq(admission.admit('b.txt', null, 5), false, 'a name without its folder is another file');
  eq(admission.admit('a.jpg', null, 11), false, 'another size is another file');
  eq(admission.admit('evil.exe', null, 10), false, 'a file that was not offered');
  eq(admission.admit('a.jpg', null, 10), true, 'an offered file');
  eq(admission.admit('a.jpg', null, 10), true, 'the same name offered twice comes twice');
  eq(admission.admit('a.jpg', null, 10), false, 'and not a third time');
  eq(admission.admit('b.txt', 'dir/b.txt', 5), true, 'a file in a folder');
  eq(admission.admit('b.txt', 'dir/b.txt', 5), false, 'only once');
  eq(admission.remaining, 0, 'nothing left');
  eq(admission.admit('a.jpg', null, Number.NaN), false, 'a file without a size is refused');

  const counted = readOffer(json({ v: 1, files: [['a', 1]], more: [2, 100] }));
  const rest = new OfferAdmission(counted, nameOf);
  eq(rest.admit('x', null, 101), false, 'larger than the counted files together');
  eq(rest.admit('x', null, 60), true, 'a counted file');
  eq(rest.admit('y', null, 41), false, 'beyond what is left of the counted size');
  eq(rest.admit('y', null, 40), true, 'within it');
  eq(rest.admit('z', null, 0), false, 'beyond the counted number');
  eq(rest.admit('a', null, 1), true, 'the listed file still comes');
  eq(rest.remaining, 0, 'all used');

  // The receiving device applies its own naming to the list and to each file alike.
  const lower = (name, path) => String(path || name).toLowerCase();
  const named = new OfferAdmission(readOffer(writeOffer([{ name: 'Photo.JPG', path: null, size: 3 }])), lower);
  eq(named.admit('photo.jpg', null, 3), true, 'matched on the name this device gives the file');
}

export async function runOfferTest() {
  testRoundTrip();
  testPicturesWritten();
  testLongBatchIsCounted();
  testRefused();
  testAdmission();
  console.log('PASS: offers (written, read, refused, kept to)');
}
