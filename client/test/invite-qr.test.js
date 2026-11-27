import { buildInviteQrPayload } from '../invite-qr.js';
import { parseInvitePackageText } from '../invite-package.js';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const KEY = 'abcdef0123456789abcdef0123456789';

function parseLink(payload) {
  try {
    return new URL(payload);
  } catch {
    return null;
  }
}

function fragmentOf(url) {
  return new URLSearchParams(String(url.hash || '').replace(/^#/, ''));
}

export async function runInviteQrPayloadTest() {
  console.log('--- STARTING INVITE QR PAYLOAD TEST ---');

  {
    // A phone's camera app or Google Lens opens whatever the QR holds, so it has to be a
    // plain link to the app that joins on its own, with the secrets only in the fragment.
    const passphrase = 'amber river+7 & delta=#';
    const payload = buildInviteQrPayload({
      roomId: 'room-qr',
      roomJoinKey: KEY,
      joinLink: `https://ephera.test/index.html?roomId=room-qr&autojoin=1#roomJoinKey=${KEY}`,
      passphrase,
    });
    const url = parseLink(payload);
    assert(!!url, 'FAIL: QR payload must be a plain link');
    assert(url.origin === 'https://ephera.test' && url.pathname === '/index.html', 'FAIL: QR link must point at the app');
    assert(url.searchParams.get('roomId') === 'room-qr', 'FAIL: QR link roomId mismatch');
    assert(url.searchParams.get('autojoin') === '1', 'FAIL: QR link must join when opened');
    for (const k of ['roomJoinKey', 'joinKey', 'passphrase']) {
      assert(!url.searchParams.has(k), `FAIL: ${k} must stay out of the query, which reaches the server`);
    }
    const hash = fragmentOf(url);
    assert(hash.get('roomJoinKey') === KEY, 'FAIL: QR link fragment roomJoinKey mismatch');
    assert(hash.get('passphrase') === passphrase, 'FAIL: QR link fragment passphrase mismatch');

    const parsed = parseInvitePackageText(payload);
    assert(parsed.ok === true, "FAIL: Ephera's own scanner must accept the QR link");
    assert(parsed.roomId === 'room-qr', 'FAIL: parser roomId mismatch for QR link');
    assert(parsed.roomJoinKey === KEY, 'FAIL: parser roomJoinKey mismatch for QR link');
    assert(parsed.passphraseSeen === true, 'FAIL: parser should see the passphrase in the QR link');
    assert(parsed.passphrase === passphrase, 'FAIL: parser passphrase mismatch for QR link');
  }

  {
    // The join link may already carry a passphrase (the "put it in the link" option) or
    // stray secrets in its query; the QR link uses the current values and keeps them out
    // of the query.
    const payload = buildInviteQrPayload({
      roomId: 'room-qr',
      roomJoinKey: KEY,
      joinLink: `https://ephera.test/?roomId=room-qr&passphrase=leak&joinKey=leak#passphrase=old&roomJoinKey=${KEY}`,
      passphrase: 'new-pass',
    });
    const url = parseLink(payload);
    assert(!!url, 'FAIL: expected a QR link');
    assert(!url.searchParams.has('passphrase') && !url.searchParams.has('joinKey'), 'FAIL: secrets must be removed from the query');
    assert(fragmentOf(url).get('passphrase') === 'new-pass', 'FAIL: QR link must carry the current passphrase');
  }

  {
    // Without a passphrase (plain mode) the link carries none.
    const payload = buildInviteQrPayload({
      roomId: 'room-qr-no-pass',
      roomJoinKey: '00112233445566778899aabbccddeeff',
      joinLink: 'https://ephera.test/index.html?roomId=room-qr-no-pass#roomJoinKey=00112233445566778899aabbccddeeff',
      passphrase: '   ',
    });
    const url = parseLink(payload);
    assert(!!url, 'FAIL: missing passphrase should still produce a QR link');
    assert(!fragmentOf(url).has('passphrase'), 'FAIL: empty passphrase should not be emitted');
    const parsed = parseInvitePackageText(payload);
    assert(parsed.ok === true && parsed.passphraseSeen === false, 'FAIL: parser should accept a QR link without passphrase');
  }

  {
    const payload = buildInviteQrPayload({
      roomId: '',
      roomJoinKey: KEY,
      joinLink: `https://ephera.test/index.html?roomId=x#roomJoinKey=${KEY}`,
    });
    assert(payload === '', 'FAIL: missing roomId should produce empty payload');
  }

  {
    const payload = buildInviteQrPayload({
      roomId: 'room-qr',
      roomJoinKey: 'bad@key',
      joinLink: 'https://ephera.test/index.html?roomId=room-qr',
    });
    assert(payload === '', 'FAIL: invalid roomJoinKey should produce empty payload');
  }

  for (const joinLink of ['not a link', 'javascript:alert(1)', 'ftp://ephera.test/?roomId=room-qr']) {
    const payload = buildInviteQrPayload({ roomId: 'room-qr', roomJoinKey: KEY, joinLink, passphrase: 'p' });
    assert(payload === '', `FAIL: a non-web join link must produce empty payload (${joinLink})`);
  }

  {
    // QR codes shown by an older version held JSON; the scanner still reads them.
    const legacy = JSON.stringify({
      v: 1,
      roomId: 'room-qr',
      roomJoinKey: KEY,
      joinLink: `https://ephera.test/?roomId=room-qr#roomJoinKey=${KEY}`,
      passphrase: 'pass-qr',
    });
    const parsed = parseInvitePackageText(legacy);
    assert(parsed.ok === true && parsed.passphrase === 'pass-qr', 'FAIL: scanner must still read an older JSON QR');
  }

  console.log('--- INVITE QR PAYLOAD TEST PASSED ---');
}
