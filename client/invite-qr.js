import { sanitizePassphrase } from './crypto.js';
import { sanitizeRoomJoinKey } from './invite-package.js';

/**
 * The invite QR holds a plain join link, so a phone's camera app or Google Lens can open
 * it and the page joins the room on its own. The room ID and autojoin go in the query.
 * The join key and passphrase go in the fragment, which browsers never send to a server,
 * and the page removes them from the address bar as soon as it has read them.
 * Ephera's own scanner reads the same link (parseInvitePackageText).
 */
function buildInviteQrPayload({ roomId = '', roomJoinKey = '', joinLink = '', passphrase = '' } = {}) {
  const rid = typeof roomId === 'string' ? roomId.trim() : '';
  const key = sanitizeRoomJoinKey(roomJoinKey);
  const link = typeof joinLink === 'string' ? joinLink.trim() : '';
  const pass = sanitizePassphrase(typeof passphrase === 'string' ? passphrase : '') || '';

  if (!rid || !key || !link) return '';

  let url;
  try {
    url = new URL(link);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';

  url.searchParams.set('roomId', rid);
  url.searchParams.set('autojoin', '1');
  for (const k of ['roomJoinKey', 'joinKey', 'passphrase']) url.searchParams.delete(k);

  const secret = new URLSearchParams(url.hash.replace(/^#/, ''));
  secret.delete('joinKey');
  secret.set('roomJoinKey', key);
  if (pass) secret.set('passphrase', pass);
  else secret.delete('passphrase');
  url.hash = `#${secret.toString()}`;

  return url.toString();
}

export {
  buildInviteQrPayload,
};
