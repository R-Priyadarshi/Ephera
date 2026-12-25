/**
 * Capability negotiation utilities.
 *
 * This is a control-plane contract only. No payload data is persisted.
 */

export const CAPABILITIES_SCHEMA_VERSION = 1;
export const DEFAULT_PROTOCOL_VERSION = 1;
export const DEFAULT_MIN_SUPPORTED_VERSION = 1;

const MAX_VERSION = 65535;
const MAX_FEATURES = 32;
const MAX_REQUIRED_FEATURES = 16;
const FEATURE_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export const DEFAULT_FEATURES = Object.freeze([
  'capabilities-v1',
  'ready-v1',
  'meaning-v1',
  'receipt-v1',
  // Receipts are encrypted in their own nonce/AAD domain (Stage 21).
  'receipt-v2',
  'secure-passphrase-v1',
  // Receiver-driven flow window with MSG_ACK (Stage 22). Optional: a peer
  // that does not advertise it is sent no ACK frames and no window is applied.
  'flow-v1',
  // Passphrase keys are bound to the connection and the direction, a transfer id is
  // accepted once, and an encrypted transfer must state its size (Stage 25).
  'link-binding-v1',
  // A transfer cut off by a dropped connection continues where it stopped (Stage 26).
  // Optional: with a peer that does not advertise it, an interrupted file is sent again.
  'resume-v1',
  // A short text travels like a file marked `kind: 'text'` and is shown, never saved
  // (Stage 32). Optional: a peer that does not advertise it is sent no text.
  'text-v1',
  // A batch of files is offered first and sent once the receiving device accepts it; that
  // device then takes only what it accepted (Stage 33). Optional: a peer that does not
  // advertise it is sent files as before, once it has chosen where they go.
  'offer-v1',
  // A beat each second, MSG_ALIVE, so that a device that vanishes is noticed in seconds
  // (Stage 33). Optional: a peer that does not advertise it is sent no beat.
  'alive-v1',
  // Join codes, checked with CPace over reserved-domain META frames (Stage 33). Those
  // frames go only to a peer that advertises this, or that has sent one itself.
  'code-v1',
  // A quantum-safe secret (ML-KEM-768 with X25519) agreed over the data channel joins every
  // key, with or without a passphrase (Stage 37). Optional: with a peer that does not
  // advertise it, keys are made as before, and the page says the connection is not
  // quantum-safe.
  'pq-v1',
  // Each device tells the other the SHA-256 of every file it sent or saved, and both show
  // whether they match (Stage 37). Optional: a peer that does not advertise it is told none.
  'fingerprint-v1',
  // An invite link carries a secret of its own that never reaches the server, and a device
  // that came with one checks the connection with it, by CPace, before anything else
  // (Stage 38). A device holding one refuses a peer that does not advertise this.
  'link-key-v1',
  // A photo or a message can be sent to be seen once and never saved (Stage 38). Optional:
  // a peer that does not advertise it is sent neither.
  'view-once-v1',
  // Show only also takes a video, a voice note or a text file (Stage 45). Optional: a peer
  // that advertises only view-once-v1 is sent photos to see once, and nothing else.
  'view-media-v1',
  // A device can watch the other one's screen, negotiated over the connection itself
  // (Stage 45). Optional: a peer that does not advertise it is never asked to watch.
  'screen-v1',
  // A live call, negotiated over the connection itself as a screen is (Stage 46). Optional: a
  // peer that does not advertise it is never called.
  'call-v1',
  // Calls and screens also go through Ephera's own relay (Stage 49, client/live-relay.js).
  // Optional: with a peer that does not advertise it, a connection through the relay is
  // offered neither.
  'live-relay-v1',
  // This device can be told that a call has more than two in it (Stage 49). Optional: a peer
  // that does not advertise it is called alone.
  'group-call-v1',
]);

export const FEATURE_FLOW_CONTROL = 'flow-v1';
export const FEATURE_LINK_BINDING = 'link-binding-v1';
export const FEATURE_RESUME = 'resume-v1';
export const FEATURE_TEXT = 'text-v1';
export const FEATURE_OFFER = 'offer-v1';
export const FEATURE_ALIVE = 'alive-v1';
export const FEATURE_CODE = 'code-v1';
export const FEATURE_PQ = 'pq-v1';
export const FEATURE_FINGERPRINT = 'fingerprint-v1';
export const FEATURE_LINK_KEY = 'link-key-v1';
export const FEATURE_VIEW = 'view-once-v1';
export const FEATURE_VIEW_MEDIA = 'view-media-v1';
export const FEATURE_SCREEN = 'screen-v1';
export const FEATURE_CALL = 'call-v1';
export const FEATURE_LIVE_RELAY = 'live-relay-v1';
export const FEATURE_GROUP = 'group-call-v1';

export function peerSupportsFeature(peerCaps, feature) {
  const caps = sanitizeCapabilities(peerCaps);
  if (!caps || typeof feature !== 'string') return false;
  return caps.features.includes(feature);
}

// Required, not optional: a peer that could opt out of the Stage 25 binding could be
// talked into the older, unbound keys by whoever relays the capability messages.
export const DEFAULT_REQUIRED_FEATURES = Object.freeze([
  'capabilities-v1',
  'link-binding-v1',
]);

function toVersion(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_VERSION) return null;
  return n;
}

function sanitizeFeatureName(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  if (!s) return null;
  if (!FEATURE_RE.test(s)) return null;
  return s;
}

export function sanitizeFeatureList(value, { limit = MAX_FEATURES } = {}) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < value.length; i++) {
    const f = sanitizeFeatureName(value[i]);
    if (!f || seen.has(f)) continue;
    out.push(f);
    seen.add(f);
    if (out.length >= limit) break;
  }
  return out;
}

export function sanitizeCapabilities(payload) {
  if (!payload || typeof payload !== 'object') return null;

  const v = toVersion(payload.v);
  if (v !== CAPABILITIES_SCHEMA_VERSION) return null;

  const protocolVersion = toVersion(payload.protocolVersion);
  const minSupported = toVersion(payload.minSupported);
  if (!protocolVersion || !minSupported) return null;
  if (minSupported > protocolVersion) return null;

  const features = sanitizeFeatureList(payload.features, { limit: MAX_FEATURES });
  const requiredFeatures = sanitizeFeatureList(payload.requiredFeatures, { limit: MAX_REQUIRED_FEATURES });

  return {
    v: CAPABILITIES_SCHEMA_VERSION,
    protocolVersion,
    minSupported,
    features,
    requiredFeatures,
  };
}

export function buildLocalCapabilities(overrides = {}) {
  const rawVersion = Object.prototype.hasOwnProperty.call(overrides, 'protocolVersion')
    ? overrides.protocolVersion
    : DEFAULT_PROTOCOL_VERSION;
  const rawMin = Object.prototype.hasOwnProperty.call(overrides, 'minSupported')
    ? overrides.minSupported
    : DEFAULT_MIN_SUPPORTED_VERSION;

  const protocolVersion = toVersion(rawVersion) || DEFAULT_PROTOCOL_VERSION;
  const minSupportedRaw = toVersion(rawMin) || DEFAULT_MIN_SUPPORTED_VERSION;
  const minSupported = Math.min(minSupportedRaw, protocolVersion);

  const rawFeatures = Array.isArray(overrides.features)
    ? overrides.features
    : Array.from(DEFAULT_FEATURES);
  const rawRequired = Array.isArray(overrides.requiredFeatures)
    ? overrides.requiredFeatures
    : Array.from(DEFAULT_REQUIRED_FEATURES);

  const features = sanitizeFeatureList(rawFeatures, { limit: MAX_FEATURES });
  const requiredFeatures = sanitizeFeatureList(rawRequired, { limit: MAX_REQUIRED_FEATURES });

  // Local requirements should always be advertised as supported.
  const seen = new Set(features);
  for (let i = 0; i < requiredFeatures.length; i++) {
    const f = requiredFeatures[i];
    if (seen.has(f)) continue;
    if (features.length >= MAX_FEATURES) break;
    features.push(f);
    seen.add(f);
  }

  if (!seen.has('capabilities-v1')) {
    if (features.length < MAX_FEATURES) {
      features.push('capabilities-v1');
      seen.add('capabilities-v1');
    }
  }

  const requiredSeen = new Set(requiredFeatures);
  if (!requiredSeen.has('capabilities-v1')) {
    if (requiredFeatures.length < MAX_REQUIRED_FEATURES) {
      requiredFeatures.push('capabilities-v1');
    }
  }

  return {
    v: CAPABILITIES_SCHEMA_VERSION,
    protocolVersion,
    minSupported,
    features,
    requiredFeatures,
  };
}

function formatRange(caps) {
  return `${caps.minSupported}-${caps.protocolVersion}`;
}

export function evaluateCapabilityCompatibility(localCaps, peerCaps) {
  const local = sanitizeCapabilities(localCaps);
  const peer = sanitizeCapabilities(peerCaps);

  if (!local || !peer) {
    return {
      ok: false,
      negotiatedVersion: null,
      reason: 'Protocol negotiation pending',
      code: 'pending',
    };
  }

  const overlapMin = Math.max(local.minSupported, peer.minSupported);
  const overlapMax = Math.min(local.protocolVersion, peer.protocolVersion);
  if (overlapMin > overlapMax) {
    return {
      ok: false,
      negotiatedVersion: null,
      reason: `Protocol version mismatch (local ${formatRange(local)} / peer ${formatRange(peer)})`,
      code: 'version_mismatch',
    };
  }

  const peerFeatures = new Set(peer.features);
  const localFeatures = new Set(local.features);

  const missingPeer = [];
  for (let i = 0; i < local.requiredFeatures.length; i++) {
    const f = local.requiredFeatures[i];
    if (!peerFeatures.has(f)) missingPeer.push(f);
  }
  if (missingPeer.length > 0) {
    return {
      ok: false,
      negotiatedVersion: null,
      reason: `Peer missing required feature(s): ${missingPeer.join(', ')}`,
      code: 'peer_missing_required',
    };
  }

  const missingLocal = [];
  for (let i = 0; i < peer.requiredFeatures.length; i++) {
    const f = peer.requiredFeatures[i];
    if (!localFeatures.has(f)) missingLocal.push(f);
  }
  if (missingLocal.length > 0) {
    return {
      ok: false,
      negotiatedVersion: null,
      reason: `Local missing required feature(s): ${missingLocal.join(', ')}`,
      code: 'local_missing_required',
    };
  }

  return {
    ok: true,
    negotiatedVersion: overlapMax,
    reason: `Protocol compatible (v${overlapMax})`,
    code: 'ok',
  };
}

