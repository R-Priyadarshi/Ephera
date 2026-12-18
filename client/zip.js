/**
 * EPHERA — A batch of downloads as one zip (Stage 41)
 *
 * In "Download when finished" mode each file is held in this tab's memory until it is
 * complete and then handed to the browser, so a batch of fifty photos is fifty downloads.
 * With the zip option the files of a batch are handed over once, as one zip.
 *
 * The zip is a Blob made of the files' own Blobs and a few headers, so the browser holds
 * no second copy of them. Entries are stored, not compressed: photos and videos are
 * compressed already, and a stored zip takes one read of each file, for its CRC-32. Names
 * are UTF-8 (general purpose flag bit 11).
 *
 * Download mode holds at most 2 GiB (client/download-sink.js), well inside the 4 GiB a zip
 * without ZIP64 can describe. makeZip refuses anything larger instead of writing a zip
 * that no tool can open.
 */

const MAX_ZIP_ENTRIES = 0xffff;
const MAX_ZIP_BYTES = 0xffffffff;

const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;
const VERSION = 20;
const UTF8_NAMES = 0x0800;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE 802.3) of `bytes`, continuing from `crc` (0 to start). */
function crc32(bytes, crc = 0) {
  let c = ~crc;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

async function crc32OfBlob(blob, onBytes) {
  const reader = blob.stream().getReader();
  let crc = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { done, value } = await reader.read();
    if (done) return crc;
    crc = crc32(value, crc);
    onBytes(value.byteLength);
  }
}

// MS-DOS time and date, the only ones every zip tool reads.
function dosDateTime(when) {
  const year = Math.min(2107, Math.max(1980, when.getFullYear()));
  return {
    time: (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
  };
}

/**
 * No two entries may share a name, or differ only in letter case, or be named like a
 * folder another entry is in: most file systems would put one on top of the other. A
 * later one becomes "name (2).ext", in its own folder.
 */
function uniqueNames(paths) {
  const taken = new Set();
  for (const path of paths) {
    for (let i = path.indexOf('/'); i > 0; i = path.indexOf('/', i + 1)) taken.add(path.slice(0, i).toLowerCase());
  }
  return paths.map((path) => {
    let name = path;
    if (taken.has(name.toLowerCase())) {
      const slash = path.lastIndexOf('/') + 1;
      const dot = path.lastIndexOf('.');
      const cut = dot > slash ? dot : path.length;
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${path.slice(0, cut)} (${n})${path.slice(cut)}`;
    }
    taken.add(name.toLowerCase());
    return name;
  });
}

/** The zip is named after the folder all of its files are in, if they are all in one. */
function zipName(paths) {
  const first = paths[0] || '';
  const top = first.includes('/') ? first.slice(0, first.indexOf('/')) : '';
  return top && paths.every((p) => p.startsWith(`${top}/`)) ? `${top}.zip` : 'files.zip';
}

function record(fixedBytes, name) {
  const bytes = new Uint8Array(fixedBytes + name.length);
  bytes.set(name, fixedBytes);
  return { bytes, view: new DataView(bytes.buffer) };
}

/**
 * `entries`: [{ path, blob }], in the order they go in. `path` is a relative path with
 * `/` between folders, already made safe by the caller. Resolves with the zip as a Blob.
 * `onProgress(readBytes, totalBytes)` follows the one read of each file.
 */
async function makeZip(entries, { when = new Date(), onProgress = () => {} } = {}) {
  if (!Array.isArray(entries) || entries.length < 1) throw new Error('Nothing to zip');
  if (entries.length > MAX_ZIP_ENTRIES) throw new Error('Too many files for one zip');

  const names = uniqueNames(entries.map((entry) => entry.path));
  const { time, date } = dosDateTime(when);
  const totalBytes = entries.reduce((sum, entry) => sum + entry.blob.size, 0);
  const encoder = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  let readBytes = 0;

  for (let i = 0; i < entries.length; i++) {
    const { blob } = entries[i];
    const name = encoder.encode(names[i]);
    // eslint-disable-next-line no-await-in-loop
    const crc = await crc32OfBlob(blob, (n) => {
      readBytes += n;
      onProgress(readBytes, totalBytes);
    });

    const local = record(LOCAL_HEADER_BYTES, name);
    local.view.setUint32(0, 0x04034b50, true);
    local.view.setUint16(4, VERSION, true);
    local.view.setUint16(6, UTF8_NAMES, true);
    local.view.setUint16(10, time, true);
    local.view.setUint16(12, date, true);
    local.view.setUint32(14, crc, true);
    local.view.setUint32(18, blob.size, true);
    local.view.setUint32(22, blob.size, true);
    local.view.setUint16(26, name.length, true);

    const entry = record(CENTRAL_HEADER_BYTES, name);
    entry.view.setUint32(0, 0x02014b50, true);
    entry.view.setUint16(4, VERSION, true);
    entry.view.setUint16(6, VERSION, true);
    entry.view.setUint16(8, UTF8_NAMES, true);
    entry.view.setUint16(12, time, true);
    entry.view.setUint16(14, date, true);
    entry.view.setUint32(16, crc, true);
    entry.view.setUint32(20, blob.size, true);
    entry.view.setUint32(24, blob.size, true);
    entry.view.setUint16(28, name.length, true);
    entry.view.setUint32(42, offset, true);

    parts.push(local.bytes, blob);
    central.push(entry.bytes);
    offset += local.bytes.length + blob.size;
    if (offset > MAX_ZIP_BYTES) throw new Error('Too large for one zip');
  }

  const centralBytes = central.reduce((sum, bytes) => sum + bytes.length, 0);
  if (offset + centralBytes + END_RECORD_BYTES > MAX_ZIP_BYTES) throw new Error('Too large for one zip');
  const end = record(END_RECORD_BYTES, new Uint8Array(0));
  end.view.setUint32(0, 0x06054b50, true);
  end.view.setUint16(8, entries.length, true);
  end.view.setUint16(10, entries.length, true);
  end.view.setUint32(12, centralBytes, true);
  end.view.setUint32(16, offset, true);

  return new Blob([...parts, ...central, end.bytes], { type: 'application/zip' });
}

export { MAX_ZIP_ENTRIES, crc32, makeZip, uniqueNames, zipName };
