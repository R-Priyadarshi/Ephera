/**
 * EPHERA — A batch of downloads as one zip (Stage 41)
 *
 * COVERS:
 * 1. CRC-32 gives the standard check value, also when fed in pieces.
 * 2. A zip read back record by record: every name, size, CRC, offset and byte is where the
 *    format says, and the bytes are the files' own.
 * 3. Names that would land on each other are told apart; the zip is named after a common
 *    folder, if there is one.
 */

import { crc32, makeZip, uniqueNames, zipName } from '../zip.js';

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

function testCrc() {
  const bytes = new TextEncoder().encode('123456789');
  assert(crc32(bytes) === 0xcbf43926, 'CRC-32 of "123456789" is not CBF43926');
  assert(crc32(bytes.subarray(4), crc32(bytes.subarray(0, 4))) === 0xcbf43926, 'CRC-32 in two pieces differs');
  assert(crc32(new Uint8Array(0)) === 0, 'CRC-32 of nothing is not 0');
}

function testNames() {
  const names = uniqueNames(['a.jpg', 'A.JPG', 'a.jpg', 'notes', 'notes/x.txt', 'Trip/b.png', 'trip/b.png']);
  assert(JSON.stringify(names) === JSON.stringify(['a.jpg', 'A (2).JPG', 'a (3).jpg', 'notes (2)', 'notes/x.txt', 'Trip/b.png', 'trip/b (2).png']),
    `unexpected names ${JSON.stringify(names)}`);
  assert(zipName(['Trip/a.jpg', 'Trip/sub/b.jpg']) === 'Trip.zip', 'a common folder does not name the zip');
  assert(zipName(['Trip/a.jpg', 'b.jpg']) === 'files.zip', 'files in different places gave a folder name');
  assert(zipName(['a.jpg', 'b.jpg']) === 'files.zip', 'loose files did not give files.zip');
}

// Reads the zip back the way an unzip tool does: from the end record to the central
// directory to each local header.
function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const endAt = bytes.byteLength - 22;
  assert(view.getUint32(endAt, true) === 0x06054b50, 'no end record where it should be');
  const count = view.getUint16(endAt + 10, true);
  assert(view.getUint16(endAt + 8, true) === count, 'entry counts disagree');
  const centralSize = view.getUint32(endAt + 12, true);
  let at = view.getUint32(endAt + 16, true);
  assert(at + centralSize === endAt, 'the central directory does not end where the end record starts');

  const entries = [];
  for (let i = 0; i < count; i++) {
    assert(view.getUint32(at, true) === 0x02014b50, `central header ${i} missing`);
    assert(view.getUint16(at + 8, true) === 0x0800, `entry ${i} does not say its name is UTF-8`);
    assert(view.getUint16(at + 10, true) === 0, `entry ${i} is not stored`);
    const crc = view.getUint32(at + 16, true);
    const size = view.getUint32(at + 20, true);
    assert(view.getUint32(at + 24, true) === size, `entry ${i} sizes disagree`);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));

    assert(view.getUint32(local, true) === 0x04034b50, `local header ${i} missing`);
    assert(view.getUint32(local + 14, true) === crc, `entry ${i} CRCs disagree`);
    assert(view.getUint32(local + 18, true) === size, `entry ${i} local size disagrees`);
    const localName = view.getUint16(local + 26, true);
    assert(decoder.decode(bytes.subarray(local + 30, local + 30 + localName)) === name, `entry ${i} names disagree`);
    const data = bytes.subarray(local + 30 + localName + view.getUint16(local + 28, true), local + 30 + localName + size);
    assert(crc32(data) === crc, `entry ${i} bytes do not match their CRC`);
    entries.push({ name, data });
    at += 46 + nameLength;
  }
  return entries;
}

async function testZipReadsBack() {
  const photo = new Uint8Array(200_000);
  for (let i = 0; i < photo.length; i++) photo[i] = (i * 31) & 0xff;
  const files = [
    { path: 'Trip/photo.jpg', blob: new Blob([photo]) },
    { path: 'Trip/empty.txt', blob: new Blob([]) },
    { path: 'Trip/notes – July.txt', blob: new Blob(['ünïcödé ✓']) },
    { path: 'Trip/photo.jpg', blob: new Blob(['second']) },
  ];
  let lastRead = 0;
  const zip = await makeZip(files, { when: new Date(2026, 11, 19, 14, 30, 10), onProgress: (read) => { lastRead = read; } });
  assert(zip.type === 'application/zip', 'the zip has the wrong type');
  assert(lastRead === files.reduce((sum, f) => sum + f.blob.size, 0), 'progress did not reach every byte');

  const entries = readZip(new Uint8Array(await zip.arrayBuffer()));
  assert(JSON.stringify(entries.map((e) => e.name)) === JSON.stringify(['Trip/photo.jpg', 'Trip/empty.txt', 'Trip/notes – July.txt', 'Trip/photo (2).jpg']),
    `unexpected entries ${JSON.stringify(entries.map((e) => e.name))}`);
  for (let i = 0; i < files.length; i++) {
    const original = new Uint8Array(await files[i].blob.arrayBuffer());
    assert(original.length === entries[i].data.length && original.every((b, j) => b === entries[i].data[j]), `entry ${i} is not the file's own bytes`);
  }

  let refused = false;
  try { await makeZip([]); } catch { refused = true; }
  assert(refused, 'an empty zip was made');
}

export async function runZipTest() {
  console.log('--- STARTING ZIP TEST (STAGE 41) ---');

  testCrc();
  testNames();
  await testZipReadsBack();

  console.log('--- ZIP TEST (STAGE 41) PASSED ---');
}
