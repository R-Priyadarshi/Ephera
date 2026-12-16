/**
 * EPHERA — Codes for connecting without internet (Stage 36)
 *
 * A code carries what the other browser needs from a description and nothing else; what
 * it is made into again holds the same credentials, fingerprint and addresses; and a code
 * that is not exactly what this build writes is refused whole, so nothing read from a
 * camera reaches the SDP unchecked.
 */

import { encodeOfferCode, encodeAnswerCode, readOfflineCode } from '../offline-code.js';

function eq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`FAIL: ${message} (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`);
  }
}

function ok(value, message) {
  if (!value) throw new Error(`FAIL: ${message}`);
}

const FP = 'AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89';
const MDNS = '3f1c2a9e-5b7d-4e21-9c3a-8d6f0b1e2a47.local';

// As Chrome writes an offer: everything in the media section, an mDNS name for its address.
const CHROME_OFFER = [
  'v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
  'a=extmap-allow-mixed', 'a=msid-semantic: WMS', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  `a=candidate:2305157916 1 udp 2113937151 ${MDNS} 44501 typ host generation 0 network-cost 999`,
  'a=ice-ufrag:Xy3k', 'a=ice-pwd:aB3dEf6hIj9kLmNoPqRsTuVw', 'a=ice-options:trickle',
  `a=fingerprint:sha-256 ${FP}`, 'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000',
  'a=max-message-size:262144', '',
].join('\r\n');

// As Firefox writes an answer: the fingerprint above the media section, UDP in capitals,
// a TCP candidate, and a real address once the page has used the camera.
const FIREFOX_ANSWER = [
  'v=0', 'o=mozilla...THIS_IS_SDPARTA-99.0 1793742219498815040 0 IN IP4 0.0.0.0', 's=-', 't=0 0',
  `a=fingerprint:sha-256 ${FP.toLowerCase()}`, 'a=group:BUNDLE 0', 'a=ice-options:trickle',
  'a=msid-semantic:WMS *', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  'a=candidate:0 1 UDP 2122252543 192.168.1.23 39582 typ host',
  'a=candidate:1 1 TCP 2105524479 192.168.1.23 9 typ host tcptype active',
  'a=candidate:2 1 UDP 2122187007 fe80::1c2b:3cff:fe4d:5e6f 40011 typ host',
  'a=candidate:3 1 UDP 1686052863 203.0.113.9 39582 typ srflx raddr 192.168.1.23 rport 39582',
  'a=sendrecv', 'a=end-of-candidates', 'a=ice-pwd:0f1e2d3c4b5a69788796a5b4c3d2e1f0',
  'a=ice-ufrag:9a8b7c6d', 'a=mid:0', 'a=setup:active', 'a=sctp-port:5000',
  'a=max-message-size:1073741823', '',
].join('\r\n');

function testOfferRoundTrip() {
  const code = encodeOfferCode({ type: 'offer', sdp: CHROME_OFFER }, '1a2b-3c4d-5e6f-7a8b-9c0d-1e2f');
  ok(code && code.startsWith('EPHERA1 O 0 Xy3k '), 'an offer code starts with its kind and mid');
  ok(code.length < 200, `an offer code stays short enough to scan easily (${code.length} characters)`);
  const read = readOfflineCode(code);
  eq(read.kind, 'offer', 'kind');
  eq(read.description.type, 'offer', 'description type');
  eq(read.passphrase, '1a2b-3c4d-5e6f-7a8b-9c0d-1e2f', 'the passphrase comes across');
  // What the other browser is given, whole: the credentials, the fingerprint as the security
  // code reads it, the address, the role and mid, that no more addresses will come, and
  // nothing else of the original.
  eq(read.description.sdp, [
    'v=0', 'o=- 0 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
    `a=candidate:1 1 udp 2122260223 ${MDNS} 44501 typ host`, 'a=end-of-candidates',
    'a=ice-ufrag:Xy3k', 'a=ice-pwd:aB3dEf6hIj9kLmNoPqRsTuVw', `a=fingerprint:sha-256 ${FP}`,
    'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', '',
  ].join('\r\n'), 'the description made of an offer code');
}

function testAnswerRoundTrip() {
  const code = encodeAnswerCode({ type: 'answer', sdp: FIREFOX_ANSWER });
  const read = readOfflineCode(code);
  eq(read.kind, 'answer', 'kind');
  eq(read.passphrase, null, 'an answer carries no passphrase');
  const sdp = read.description.sdp;
  ok(sdp.includes(`a=fingerprint:sha-256 ${FP}\r\n`), 'a fingerprint above the media section, in capitals');
  ok(sdp.includes('192.168.1.23 39582 typ host') && sdp.includes('fe80::1c2b:3cff:fe4d:5e6f 40011 typ host'), 'IPv4 and IPv6');
  ok(!sdp.includes('TCP') && !sdp.includes('203.0.113.9'), 'no TCP candidate and no outside address');
  ok(sdp.includes('a=setup:active\r\n'), 'role');
  eq(encodeAnswerCode({ type: 'offer', sdp: CHROME_OFFER }), null, 'an offer is not written as an answer');
  eq(encodeOfferCode({ type: 'answer', sdp: FIREFOX_ANSWER }, 'x'), null, 'nor an answer as an offer');
}

function testPassphrases() {
  const pass = 'grüne Brücke über 3 Flüsse ✓';
  eq(readOfflineCode(encodeOfferCode({ type: 'offer', sdp: CHROME_OFFER }, pass)).passphrase, pass, 'any text');
  eq(readOfflineCode(encodeOfferCode({ type: 'offer', sdp: CHROME_OFFER }, null)).passphrase, null, 'or none');
  eq(encodeOfferCode({ type: 'offer', sdp: CHROME_OFFER }, 'x'.repeat(257)), null, 'too long a passphrase is not written');
}

function testAddressLimits() {
  const many = Array.from({ length: 12 }, (_, i) => `a=candidate:${i} 1 udp 1 10.0.0.${i + 1} ${5000 + i} typ host`);
  const sdp = CHROME_OFFER.replace(/a=candidate:[^\r]*\r\n/, `${many.join('\r\n')}\r\n`);
  const read = readOfflineCode(encodeOfferCode({ type: 'offer', sdp }, 'p'));
  eq((read.description.sdp.match(/typ host/g) || []).length, 8, 'eight addresses at most, the first ones');
  const none = readOfflineCode(encodeOfferCode({ type: 'offer', sdp: CHROME_OFFER.replace(/a=candidate:[^\r]*\r\n/, '') }, 'p'));
  ok(none && !none.description.sdp.includes('typ host'), 'a device that names no address can still be reached');
  const sha1 = CHROME_OFFER.replace(`sha-256 ${FP}`, 'sha-1 AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01');
  eq(encodeOfferCode({ type: 'offer', sdp: sha1 }, 'p'), null, 'only a SHA-256 fingerprint');
}

function testRefused() {
  const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const good = encodeOfferCode({ type: 'offer', sdp: CHROME_OFFER }, 'pass');
  const fields = good.split(' ');
  const swap = (i, value) => fields.map((f, j) => (j === i ? value : f)).join(' ');
  const bad = {
    'not a string': 42,
    'too long': `${good} ${'x'.repeat(2048)}`,
    'another prefix': good.replace('EPHERA1', 'EPHERA2'),
    'an invite link': 'https://ephera.pages.dev/#room=abc',
    'an unknown kind': swap(1, 'X'),
    'a line break in the mid': swap(2, '0\r\na=setup:active'),
    'a short ufrag': swap(3, 'ab'),
    'a space in the password': good.replace(fields[4], `${fields[4].slice(0, 10)} ${fields[4].slice(10)}`),
    'a short fingerprint': swap(5, fields[5].slice(0, 20)),
    'a fingerprint with padding': swap(5, `${fields[5]}=`),
    'a fingerprint of 31 bytes': swap(5, b64url(new Uint8Array(31).fill(171))),
    'a fingerprint of 33 bytes': swap(5, b64url(new Uint8Array(33).fill(171))),
    'an offer that takes a role': swap(6, 'active'),
    'an address with a line in it': swap(7, `10.0.0.1/5000\r\na=candidate:9 1 udp 1 6.6.6.6 1 typ host`),
    'a port of 0': swap(7, '10.0.0.1/0'),
    'a port past 65535': swap(7, '10.0.0.1/65536'),
    'an address that is a name': swap(7, 'example.com/5000'),
    'a .local name no browser made': swap(7, 'printer.local/5000'),
    'an IPv4 address out of range': swap(7, '256.0.0.1/5000'),
    'a port written as 5e3': swap(7, '10.0.0.1/5e3'),
    'a port with a sign': swap(7, '10.0.0.1/+5000'),
    'nine addresses': swap(7, Array.from({ length: 9 }, (_, i) => `10.0.0.${i + 1}/5000`).join(',')),
    'a passphrase that is not base64url': swap(8, 'a+b/c'),
    'a passphrase with a control character': swap(8, btoa('a\u0007b').replace(/=+$/, '')),
    'a field too many': `${good} extra`,
    'two spaces': good.replace(' ', '  '),
  };
  for (const [what, text] of Object.entries(bad)) eq(readOfflineCode(text), null, `refused: ${what}`);

  const answer = encodeAnswerCode({ type: 'answer', sdp: FIREFOX_ANSWER });
  eq(readOfflineCode(`${answer} cGFzcw`), null, 'refused: an answer with a passphrase');
  eq(readOfflineCode(answer.replace(' active ', ' actpass ')), null, 'refused: an answer that leaves the role open');
  ok(readOfflineCode(`  ${answer}\n`), 'the whitespace a scanner adds around a code is fine');
}

export async function runOfflineCodeTest() {
  testOfferRoundTrip();
  testAnswerRoundTrip();
  testPassphrases();
  testAddressLimits();
  testRefused();
  console.log('OK offline codes: what a code carries, what it is made into, and what is refused');
}
