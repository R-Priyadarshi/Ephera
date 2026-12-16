/**
 * EPHERA — Fingerprints files away from the page, so a big file never slows it (Stage 37).
 *
 * Each message is { id, blob }; the answer is { id, digest } or { id, error }. Nothing
 * is kept once a file's answer is sent.
 */

import { digestBlob } from './sha256.js';

self.onmessage = async ({ data }) => {
  const { id, blob } = data || {};
  try {
    self.postMessage({ id, digest: await digestBlob(blob) });
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
