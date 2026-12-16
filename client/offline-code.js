/**
 * EPHERA — Connecting without internet (Stage 36)
 *
 * Two devices on one network that cannot reach the server swap QR codes instead: the first
 * device's code carries its connection offer, the second device's code its answer. Each is
 * a page of SDP, of which a code carries only what the other browser needs to reach this
 * one: the ICE username and password, the certificate's fingerprint, the DTLS role and this
 * device's addresses on the network. The other side makes SDP of it again. The first
 * device's code also carries the passphrase, so files are encrypted with it from the start.
 *
 * A code is one line of text, fields separated by single spaces:
 *
 *   EPHERA1 O|A <mid> <ufrag> <pwd> <fingerprint> <setup> <addresses> [<passphrase>]
 *
 * The fingerprint is the SHA-256 one in base64url, the addresses `address/port` joined by
 * commas (`-` for none), and the passphrase base64url of its UTF-8 bytes, in offers only.
 * Every field is checked against what a browser writes before anything is made of it, so a
 * code read from a camera cannot put a line of its own into the SDP.
 */

const PREFIX = 'EPHERA1';
const KINDS = { O: 'offer', A: 'answer' };
// A phone has one or two addresses, a computer a few more. The first ones are its best.
const MAX_ADDRESSES = 8;
const FINGERPRINT_BYTES = 32;
const MAX_PASSPHRASE_BYTES = 256;

const MID_RE = /^[A-Za-z0-9_-]{1,32}$/;
// ICE characters (RFC 8839): letters, digits, + and /.
const UFRAG_RE = /^[A-Za-z0-9+/]{4,256}$/;
const PWD_RE = /^[A-Za-z0-9+/]{22,256}$/;
const SETUPS = new Set(['actpass', 'active', 'passive']);
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_RE = /^(?=.*:.*:)[0-9A-Fa-f:]{2,39}$/;
// What browsers put in place of a local address they keep to themselves.
const MDNS_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.local$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

const _enc = new TextEncoder();
const _dec = new TextDecoder('utf-8', { fatal: true });

function toBase64Url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  if (!B64URL_RE.test(text)) return null;
  try {
    const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function isAddress(value) {
  return IPV4_RE.test(value) || IPV6_RE.test(value) || MDNS_RE.test(value);
}

function isPort(value) {
  return Number.isInteger(value) && value > 0 && value < 65536;
}

function sdpValue(sdp, name) {
  const m = sdp.match(new RegExp(`^a=${name}:(.+?)\\s*$`, 'm'));
  return m ? m[1] : '';
}

// The parts of a description a code carries, or null when one is missing.
function squeeze(description) {
  const sdp = description && typeof description.sdp === 'string' ? description.sdp : '';
  const mid = sdpValue(sdp, 'mid');
  const ufrag = sdpValue(sdp, 'ice-ufrag');
  const pwd = sdpValue(sdp, 'ice-pwd');
  const setup = sdpValue(sdp, 'setup');
  const fp = /^sha-256 ((?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2})$/i.exec(sdpValue(sdp, 'fingerprint'));
  if (!MID_RE.test(mid) || !UFRAG_RE.test(ufrag) || !PWD_RE.test(pwd) || !SETUPS.has(setup) || !fp) return null;

  // The device's own UDP addresses. Others (a relay's, or this device as seen from
  // outside) take a server to find, and there is none.
  const addresses = [];
  const seen = new Set();
  for (const m of sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ host\b/gim)) {
    const key = `${m[1]}/${Number(m[2])}`;
    if (!isAddress(m[1]) || !isPort(Number(m[2])) || seen.has(key)) continue;
    seen.add(key);
    addresses.push(key);
    if (addresses.length === MAX_ADDRESSES) break;
  }
  const fingerprint = Uint8Array.from(fp[1].split(':'), (h) => parseInt(h, 16));
  return { mid, ufrag, pwd, setup, fingerprint, addresses };
}

function encode(kind, description, passphrase = null) {
  const parts = squeeze(description);
  if (!parts) return null;
  const fields = [
    PREFIX, kind, parts.mid, parts.ufrag, parts.pwd, toBase64Url(parts.fingerprint), parts.setup,
    parts.addresses.length ? parts.addresses.join(',') : '-',
  ];
  if (passphrase) {
    const bytes = _enc.encode(passphrase);
    if (bytes.byteLength > MAX_PASSPHRASE_BYTES) return null;
    fields.push(toBase64Url(bytes));
  }
  return fields.join(' ');
}

/** The first device's code: its offer, and the passphrase both devices will use. */
function encodeOfferCode(description, passphrase) {
  if (!description || description.type !== 'offer') return null;
  return encode('O', description, passphrase);
}

/** The second device's code: its answer. */
function encodeAnswerCode(description) {
  if (!description || description.type !== 'answer') return null;
  return encode('A', description);
}

function readAddresses(field) {
  if (field === '-') return [];
  const list = field.split(',');
  if (list.length > MAX_ADDRESSES) return null;
  const out = [];
  for (const item of list) {
    const slash = item.lastIndexOf('/');
    const address = item.slice(0, slash);
    const port = Number(item.slice(slash + 1));
    if (slash < 1 || !isAddress(address) || !/^\d{1,5}$/.test(item.slice(slash + 1)) || !isPort(port)) return null;
    out.push([address, port]);
  }
  return out;
}

function hexColon(bytes) {
  return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(':');
}

/**
 * What a scanned code says: { kind: 'offer' | 'answer', description, passphrase }, with the
 * description ready for setRemoteDescription. Null for anything that is not a whole,
 * well-formed code.
 */
function readOfflineCode(text) {
  if (typeof text !== 'string' || text.length > 2048) return null;
  const fields = text.trim().split(' ');
  if (fields[0] !== PREFIX || !(fields[1] in KINDS)) return null;
  const kind = KINDS[fields[1]];
  // Only an offer may carry the passphrase.
  if (fields.length < 8 || fields.length > (kind === 'offer' ? 9 : 8)) return null;
  const [, , mid, ufrag, pwd, fp, setup, addressField, passField] = fields;
  if (!MID_RE.test(mid) || !UFRAG_RE.test(ufrag) || !PWD_RE.test(pwd)) return null;
  // An offer leaves the DTLS role open; an answer takes one.
  if (kind === 'offer' ? setup !== 'actpass' : (setup !== 'active' && setup !== 'passive')) return null;
  const fingerprint = fromBase64Url(fp);
  if (!fingerprint || fingerprint.byteLength !== FINGERPRINT_BYTES) return null;
  const addresses = readAddresses(addressField);
  if (!addresses) return null;

  let passphrase = null;
  if (passField !== undefined) {
    const bytes = fromBase64Url(passField);
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_PASSPHRASE_BYTES) return null;
    try { passphrase = _dec.decode(bytes); } catch { return null; }
    if (/[\u0000-\u001f\u007f]/.test(passphrase)) return null;
  }

  const sdp = [
    'v=0',
    'o=- 0 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    `a=group:BUNDLE ${mid}`,
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    ...addresses.map(([address, port], i) => `a=candidate:${i + 1} 1 udp ${2122260223 - i} ${address} ${port} typ host`),
    'a=end-of-candidates',
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    `a=fingerprint:sha-256 ${hexColon(fingerprint)}`,
    `a=setup:${setup}`,
    `a=mid:${mid}`,
    'a=sctp-port:5000',
    'a=max-message-size:262144',
    '',
  ].join('\r\n');
  return { kind, description: { type: kind, sdp }, passphrase };
}

export { encodeOfferCode, encodeAnswerCode, readOfflineCode };
