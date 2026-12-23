/**
 * EPHERA — What a file really is (Stage 38)
 *
 * A file's name is chosen by whoever sends it, and a name can lie. "invoice.pdf" can be a
 * program; "invoice.pdf.exe" reads "invoice.pdf" on a computer that hides endings; and
 * characters that turn text around make "invoice<U+202E>fdp.exe" read "invoiceexe.pdf".
 * The device that receives a file checks its name and its first bytes, and says when it
 * is a program dressed up as something else. The same first bytes tell a photo that can
 * be shown on the page (Show only, Stage 38), and since Stage 45 a video or a recording that
 * can be played there, from anything else; a text to show is told by all of its bytes.
 *
 * Everything here works on what it is given and keeps nothing.
 */

// Characters that change the direction text runs in: embeddings, overrides and isolates.
const TURNING_RE = /[\u202A-\u202E\u2066-\u2069]/g;

// Endings a computer runs, or installs, when the file is opened.
const PROGRAMS = new Map([
  ...['exe', 'scr', 'com', 'pif', 'cpl', 'msi', 'msp', 'dll', 'appx', 'msix', 'application', 'gadget']
    .map((e) => [e, 'a Windows program']),
  ...['bat', 'cmd', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'reg', 'inf', 'scf']
    .map((e) => [e, 'a Windows script']),
  ['lnk', 'a Windows shortcut'],
  ['url', 'a Windows shortcut'],
  ['jar', 'a Java program'],
  ...['apk', 'xapk', 'apks'].map((e) => [e, 'an Android app']),
  ...['app', 'pkg', 'dmg', 'command'].map((e) => [e, 'a Mac program']),
  ...['sh', 'run', 'appimage', 'deb', 'rpm'].map((e) => [e, 'a Linux program']),
]);

// Endings a person takes for something to look at, read or listen to.
const LOOKS = new Map([
  ['pdf', 'a PDF'],
  ...['doc', 'docx'].map((e) => [e, 'a Word file']),
  ...['xls', 'xlsx'].map((e) => [e, 'an Excel file']),
  ...['ppt', 'pptx'].map((e) => [e, 'a PowerPoint file']),
  ...['txt', 'rtf', 'odt', 'ods', 'odp', 'csv', 'md', 'pages', 'numbers', 'key', 'epub']
    .map((e) => [e, 'a document']),
  ...['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp', 'tif', 'tiff', 'avif', 'svg']
    .map((e) => [e, 'a photo']),
  ...['mp4', 'mov', 'm4v', 'mkv', 'avi', 'webm', 'wmv', '3gp'].map((e) => [e, 'a video']),
  ...['mp3', 'm4a', 'wav', 'ogg', 'oga', 'flac', 'aac', 'opus', 'wma'].map((e) => [e, 'a sound file']),
  ['zip', 'a zip file'],
  ...['rar', '7z', 'tar', 'gz', 'tgz'].map((e) => [e, 'an archive']),
]);

function startsWith(bytes, signature, at = 0) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < at + signature.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (bytes[at + i] !== signature[i]) return false;
  }
  return true;
}

const ascii = (text) => Array.from(text, (c) => c.charCodeAt(0));

// A Windows program starts with "MZ" and says, at byte 60, where its "PE" header is. Text
// can start with "MZ" too; only the header makes it a program.
function isWindowsProgram(head) {
  if (!startsWith(head, ascii('MZ')) || head.byteLength < 64) return false;
  const at = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(60, true);
  return startsWith(head, [0x50, 0x45, 0x00, 0x00], at);
}

// What a file's first bytes say it is, when they say it is a program. '' otherwise.
function programFromBytes(head) {
  if (isWindowsProgram(head)) return 'a Windows program';
  if (startsWith(head, [0x7f, 0x45, 0x4c, 0x46])) return 'a Linux program';
  if (startsWith(head, [0xfe, 0xed, 0xfa, 0xce]) || startsWith(head, [0xfe, 0xed, 0xfa, 0xcf])
    || startsWith(head, [0xce, 0xfa, 0xed, 0xfe]) || startsWith(head, [0xcf, 0xfa, 0xed, 0xfe])) {
    return 'a Mac program';
  }
  // A Mac program for several processors, or Java's compiled code: a program either way.
  if (startsWith(head, [0xca, 0xfe, 0xba, 0xbe])) return 'a program';
  if (startsWith(head, [0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00])) return 'a Windows shortcut';
  if (startsWith(head, ascii('#!/'))) return 'a script';
  return '';
}

/**
 * The type of a photo the page can show, from its first bytes: 'image/jpeg', 'image/png',
 * 'image/gif' or 'image/webp'. '' for anything else, whatever its name or stated type.
 */
function photoType(head) {
  if (startsWith(head, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(head, ascii('GIF87a')) || startsWith(head, ascii('GIF89a'))) return 'image/gif';
  if (startsWith(head, ascii('RIFF')) && startsWith(head, ascii('WEBP'), 8)) return 'image/webp';
  return '';
}

// The brands of an MP4 or QuickTime file that hold video or sound. HEIC and AVIF pictures
// are the same kind of file with brands of their own, which are not on this list.
const MOVIE_BRANDS = new Set(['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'mmp4', 'M4V ', 'M4VP', 'f4v ']);
const SOUND_BRANDS = new Set(['M4A ', 'M4B ']);

/**
 * The type of a video or a recording the page can try to play, from its first bytes:
 * 'video/mp4', 'video/quicktime', 'video/webm', 'audio/mp4', 'audio/mpeg', 'audio/aac',
 * 'audio/ogg', 'audio/wav' or 'audio/flac'. '' for anything else. Whether this browser
 * plays it is known only when it tries.
 */
function mediaType(head) {
  if (!(head instanceof Uint8Array) || head.length < 12) return '';
  if (startsWith(head, ascii('ftyp'), 4)) {
    const brand = String.fromCharCode(...head.subarray(8, 12));
    if (brand === 'qt  ') return 'video/quicktime';
    if (SOUND_BRANDS.has(brand)) return 'audio/mp4';
    return MOVIE_BRANDS.has(brand) ? 'video/mp4' : '';
  }
  // Matroska's header, with the WebM document type within its first bytes.
  if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) {
    return String.fromCharCode(...head.subarray(0, Math.min(head.length, 64))).includes('webm') ? 'video/webm' : '';
  }
  if (startsWith(head, ascii('OggS'))) return 'audio/ogg';
  if (startsWith(head, ascii('RIFF')) && startsWith(head, ascii('WAVE'), 8)) return 'audio/wav';
  if (startsWith(head, ascii('fLaC'))) return 'audio/flac';
  if (startsWith(head, ascii('ID3'))) return 'audio/mpeg';
  // A frame of MPEG sound: eleven bits set, then the version and layer. Layer III is MP3;
  // layer bits 00 are AAC in ADTS.
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) {
    const layer = (head[1] >> 1) & 0x03;
    if (layer === 0x01) return 'audio/mpeg';
    if (layer === 0x00 && (head[1] & 0xf6) === 0xf0) return 'audio/aac';
  }
  return '';
}

/**
 * A text the page can show: all of it UTF-8, and no NUL byte, which text never holds and
 * nearly every other kind of file does. The text, or null.
 */
function showableText(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

// How many first bytes the checks above look at: a Windows program's "PE" header is within
// them in practice.
const HEAD_BYTES = 1024;

// A name as it really reads: without the characters that turn text around.
function plainFileName(name) {
  return typeof name === 'string' ? name.replace(TURNING_RE, '') : '';
}

/**
 * What a received file's name, and its first bytes when they are known, say about it.
 * Null when nothing is wrong. Otherwise { name, real, looks }: the name as it really reads,
 * what the file is ('a Windows program', or '' when only the name was turned) and what it
 * was made to look like ('a PDF', or '' when that is not known).
 */
function checkReceivedFile(name, head = null) {
  const raw = typeof name === 'string' ? name : '';
  const plain = plainFileName(raw);
  // Spaces are a way of pushing the real ending out of sight: "invoice.pdf      .exe".
  const endings = plain.toLowerCase().split('.').slice(1).map((part) => part.trim());
  const last = endings.length > 0 ? endings[endings.length - 1] : '';
  const before = endings.length > 1 ? endings[endings.length - 2] : '';

  const byEnding = PROGRAMS.get(last) || '';
  const byBytes = programFromBytes(head);
  if (byEnding && LOOKS.has(before)) return { name: plain, real: byEnding, looks: LOOKS.get(before) };
  if (byBytes && LOOKS.has(last)) return { name: plain, real: byBytes, looks: LOOKS.get(last) };
  if (plain !== raw) return { name: plain, real: byEnding || byBytes, looks: '' };
  return null;
}

export { checkReceivedFile, mediaType, plainFileName, photoType, showableText, HEAD_BYTES };
