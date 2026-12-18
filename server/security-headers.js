/**
 * EPHERA — The headers every response carries, wherever Ephera is served from: the app
 * server (server/serve.js) and the Cloudflare copy (cloudflare/, whose `_headers` file is
 * written from this one by scripts/build-cloudflare.cjs).
 *
 * Kept conservative so as not to break WebRTC. No identifying headers.
 */

// Narrow, and still allows ws/wss signaling and module scripts.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  // A video or a voice note made in the page (client/capture.js), played back from memory.
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
].join('; ');

// Nothing is cached, on the device or on the way: every visit gets the files as published.
const SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
});

// Sent only over HTTPS on a real host name (serve.js wantsStrictTransport).
const STRICT_TRANSPORT_SECURITY = 'max-age=31536000';

module.exports = {
  CONTENT_SECURITY_POLICY,
  SECURITY_HEADERS,
  STRICT_TRANSPORT_SECURITY,
};
