/**
 * EPHERA — Resume after a dropped connection (Stage 26)
 *
 * A transfer cut off by a dropped connection continues from where the receiver
 * stopped, once the same room is connected again and the new connection has passed
 * the same checks as the first one (link binding, passphrase proof, readiness).
 *
 * Everything needed is held in this tab's memory: the sender keeps the File it was
 * given and how many bytes the receiver confirmed; the receiver keeps the
 * half-written file open. Nothing is written to browser storage, and both sides let
 * go after RESUME_HOLD_MS or when the session ends.
 *
 * Wire format: a resumed transfer is an ordinary new transfer (new transfer id, so a
 * new key) whose META adds
 *   fid   – 128-bit random id of the file, chosen by the sender (32 hex chars)
 *   off   – the byte offset this transfer starts at   (resumed transfers only)
 *   total – the size of the whole file                (resumed transfers only)
 * META `size` stays the number of bytes in this transfer, so the per-transfer checks
 * (authenticated size, receipt bytes) are unchanged. With a passphrase, META is
 * encrypted and authenticated like any other transfer's.
 */

const FILE_ID_RE = /^[0-9a-f]{32}$/;

// How long an interrupted transfer is kept on either side.
const RESUME_HOLD_MS = 10 * 60 * 1000;
// How long a dropped connection is given to come back before the session ends.
const LINK_RECOVERY_MS = 2 * 60 * 1000;
// Bounds on what the receiver keeps for files it was sent.
const MAX_INBOUND_PARTIALS = 64;
const MAX_COMPLETED_FILE_IDS = 256;

function createFileId(cryptoObj = globalThis.crypto) {
  const bytes = new Uint8Array(16);
  cryptoObj.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function isFileId(value) {
  return typeof value === 'string' && FILE_ID_RE.test(value);
}

/**
 * Read the resume fields of a decoded META object.
 *
 * Returns null for a transfer that names no file id. Throws when the fields
 * contradict each other or the stated size of this transfer: such a transfer is
 * refused like any other malformed one.
 */
function readResumeFields(obj, sizeInThisTransfer) {
  if (!obj || typeof obj !== 'object' || !isFileId(obj.fid)) return null;

  const hasOff = Object.prototype.hasOwnProperty.call(obj, 'off');
  const hasTotal = Object.prototype.hasOwnProperty.call(obj, 'total');
  if (hasOff !== hasTotal) throw new Error('Resume metadata is incomplete');

  const size = Number.isSafeInteger(sizeInThisTransfer) && sizeInThisTransfer >= 0
    ? sizeInThisTransfer
    : null;

  if (!hasOff) {
    return { fileId: obj.fid, offset: 0, total: size, resumed: false };
  }

  const offset = obj.off;
  const total = obj.total;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Resume offset is invalid');
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('Resume total is invalid');
  if (size === null) throw new Error('A resumed transfer must state its size');
  if (offset + size !== total) throw new Error('Resume metadata does not add up');

  return { fileId: obj.fid, offset, total, resumed: true };
}

/**
 * Decide what to do with an incoming transfer.
 *   'fresh'   – a new file (or a restart from zero that nothing was kept for)
 *   'resume'  – continue the file kept for this id, from `offset`
 *   'already' – the file was completed here: take the bytes and confirm
 *   'refuse'  – the offset cannot be honoured (nothing kept, or less than it)
 */
function planInboundResume(fields, { partial = null, completed = null } = {}) {
  if (!fields) return { action: 'fresh', offset: 0 };

  if (partial) {
    const sameFile = partial.totalBytes === fields.total;
    if (sameFile && fields.offset <= partial.writtenBytes) {
      return { action: 'resume', offset: fields.offset };
    }
    return { action: 'refuse', offset: fields.offset, dropPartial: true };
  }

  if (fields.resumed && completed && completed.totalBytes === fields.total) {
    return { action: 'already', offset: fields.offset };
  }

  if (fields.offset === 0) return { action: 'fresh', offset: 0 };
  return { action: 'refuse', offset: fields.offset };
}

export {
  RESUME_HOLD_MS,
  LINK_RECOVERY_MS,
  MAX_INBOUND_PARTIALS,
  MAX_COMPLETED_FILE_IDS,
  createFileId,
  isFileId,
  readResumeFields,
  planInboundResume,
};
