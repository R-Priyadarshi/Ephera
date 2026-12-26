/**
 * EPHERA — App wiring
 *
 * Connects the transfer engine (transport / sender / receiver / sessions /
 * crypto) to signaling and to the page.
 *
 * ZERO-MEMORY GUARANTEES:
 * - No persistence: nothing here touches browser storage.
 * - No accumulation in the engine. The only place bytes are held is the
 *   opt-in, bounded download sink (see download-sink.js).
 * - Deterministic teardown: cleanup() releases every session resource.
 */

import { englishText, translate } from './i18n.js';
import { EpheraTransport, DEFAULT_ICE_SERVERS, evenSound, inStereo } from './transport.js';
import { readRelayTicket, RELAY_CLOSE_LIMIT } from './relay.js';
import { EpheraSender, sanitizeMeta } from './sender.js';
import {
  EpheraReceiver,
  MSG_ABORT,
  MSG_META,
  MSG_ACK,
  encodeAckFrame,
  encodeAliveFrame,
  decodeAckedChunks,
} from './receiver.js';
import { SessionManager } from './session/SessionManager.js';
import { MeaningReceiver } from './meaning.js';
import {
  sanitizePassphrase,
  LINK_NONCE_BYTES,
  createLinkNonce,
  sameBytes,
  compareBytes,
  concatBytes,
  deriveLinkSecret,
  deriveTransferKey,
  deriveFingerprintKey,
  sealFingerprint,
  openFingerprint,
  SEALED_FINGERPRINT_BYTES,
  decryptChunk,
  decryptMeta,
  encryptMeta,
  encryptReceipt,
  decryptReceipt,
} from './crypto.js';
import {
  buildLocalCapabilities,
  sanitizeCapabilities,
  evaluateCapabilityCompatibility,
  peerSupportsFeature,
  FEATURE_FLOW_CONTROL,
  FEATURE_RESUME,
  FEATURE_TEXT,
  FEATURE_OFFER,
  FEATURE_ALIVE,
  FEATURE_CODE,
  FEATURE_PQ,
  FEATURE_FINGERPRINT,
  FEATURE_LINK_KEY,
  FEATURE_VIEW,
  FEATURE_VIEW_MEDIA,
  FEATURE_SCREEN,
  FEATURE_CALL,
  FEATURE_LIVE_RELAY,
  FEATURE_GROUP,
} from './capabilities.js';
import { makePqOffer, answerPqOffer, finishPqOffer, PQ_OFFER_BYTES, PQ_ANSWER_BYTES } from './pq-link.js';
import { digestBlob } from './sha256.js';
import {
  RESUME_HOLD_MS,
  LINK_RECOVERY_MS,
  MAX_INBOUND_PARTIALS,
  MAX_COMPLETED_FILE_IDS,
  createFileId,
  isFileId,
  readResumeFields,
  planInboundResume,
} from './resume.js';
import { TransferWakeLock } from './wake-lock.js';
import { RunTally, readRunFields, inboundRunState, describeRun, RateMeter } from './tally.js';
import { NearbyClient } from './nearby.js';
import {
  writeOffer,
  readOffer,
  OfferAdmission,
  OFFER_MAX_BYTES,
  OFFER_THUMBS_MAX,
  OFFER_THUMB_MAX_BYTES,
  OFFER_PENDING_MAX,
  jpegDataUrl,
} from './offer.js';
import { findSelectedCandidatePair, readConnectionRoute } from './route.js';
import { cleanFiles } from './hidden-details.js';
import { ArrivalAlerts } from './alerts.js';
import { sanitizeRoomJoinKey, sanitizeLinkKey, parseInvitePackageText } from './invite-package.js';
import { checkReceivedFile, mediaType, photoType, showableText, HEAD_BYTES } from './file-check.js';
import { spokenCode } from './spoken-code.js';
import { Capture, captureSupported } from './capture.js';
import { SealSheet } from './seal-sheet.js';
import { NoteSheet } from './note-sheet.js';
import { NOTE_KEY, readNoteLink } from './sealed-note.js';
import { PhotoEditor, editable, canvasReadsBack } from './photo-edit.js';
import { Pace } from './pace.js';
import { RelayMedia, canCarryLive, holdSound } from './live-relay.js';
import { VoiceMix, PictureWall, bestColumns } from './group-call.js';
import { makeZip, zipName, MAX_ZIP_ENTRIES } from './zip.js';
import { buildInviteQrPayload } from './invite-qr.js';
import { CpaceRun, POINT_BYTES } from './cpace.js';
import { makeJoinCode, formatJoinCode, readJoinCode, joinCodeRun, joinCodesSupported } from './join-code.js';
import { encodeOfferCode, encodeAnswerCode, readOfflineCode } from './offline-code.js';
import {
  DownloadBudget,
  DownloadBudgetExceededError,
  MemoryDownloadSink,
  pickDownloadBudgetBytes,
} from './download-sink.js';

const _dec = new TextDecoder();
const _enc = new TextEncoder();

const PARAMS = new URLSearchParams(location.search);
// Stage 46: Tor Browser has no WebRTC, nor has a browser set up the same way: every
// connection then goes through Ephera's relay, calls and screens too (Stage 49).
const HAS_WEBRTC = typeof RTCPeerConnection === 'function';
// Stage 46: a sealed note that came in this page's own link (client/sealed-note.js). It is
// read here and taken out of the address bar at once (stripNoteFromUrl).
const PAGE_NOTE = readNoteLink(location.hash);
const HASH_PARAMS = (() => {
  try {
    const raw = String(location.hash || '').replace(/^#/, '').trim();
    if (!raw) return new URLSearchParams();
    return new URLSearchParams(raw);
  } catch {
    return new URLSearchParams();
  }
})();
// Relay (STUN/TURN) settings in an invite link travel in the fragment, which browsers
// never send to a server: they can include TURN credentials. The query string is still
// read, for links made by older builds and for local test set-ups.
const ICE_LINK_KEYS = Object.freeze([
  'iceServers',
  'icePolicy',
  'stun',
  'turn',
  'turnUser',
  'turnUsername',
  'turnPass',
  'turnCredential',
]);
for (const key of ICE_LINK_KEYS) {
  if (PARAMS.has(key)) continue;
  for (const value of HASH_PARAMS.getAll(key)) PARAMS.append(key, value);
}

const IS_E2E = PARAMS.get('e2e') === '1' || PARAMS.has('e2e');
const E2E_ROLE = PARAMS.get('role'); // 'create' | 'join'
const E2E_AUTO_READY = PARAMS.get('autoReady') === '1' || PARAMS.has('autoReady');
const FORCE_NO_FOLDER_UPLOAD = PARAMS.get('noFolderUpload') === '1' || PARAMS.has('noFolderUpload');
// Stage 33: the harness takes offered files without asking unless a scenario asks for it,
// so the scenarios written before offers run as they always have.
const E2E_ASK_EACH_BATCH = PARAMS.get('askEachBatch') === '1';
const E2E_RECV_DELAY_MS = (() => {
  if (!IS_E2E) return 0;
  const raw = Number(PARAMS.get('recvDelayMs') || 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(1000, Math.max(0, Math.floor(raw)));
})();
// Test-only: shrink the download-mode memory budget so its limit can be exercised
// without moving gigabytes.
const E2E_DOWNLOAD_LIMIT_BYTES = (() => {
  if (!IS_E2E) return 0;
  const raw = Number(PARAMS.get('downloadLimitMb') || 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(Math.min(4096, raw) * 1024 * 1024);
})();
const QR_SCAN_MODE = (() => {
  const raw = String(PARAMS.get('qrScanMode') || '').trim().toLowerCase();
  if (raw === 'detector' || raw === 'jsqr') return raw;
  return 'auto';
})();

function parseProtocolParam(name, fallback) {
  const raw = PARAMS.get(name);
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const v = Math.floor(n);
  if (v < 1) return fallback;
  return v;
}

function parseFeatureParam(name, fallbackList = []) {
  const raw = PARAMS.get(name);
  if (raw == null) {
    if (Array.isArray(fallbackList)) return Array.from(fallbackList);
    return [];
  }
  const s = String(raw).trim();
  if (!s) return [];
  return s.split(',').map((v) => String(v || '').trim()).filter(Boolean);
}

const localCapabilityOverrides = {};
if (PARAMS.has('protoVersion')) localCapabilityOverrides.protocolVersion = parseProtocolParam('protoVersion', null);
if (PARAMS.has('protoMin')) localCapabilityOverrides.minSupported = parseProtocolParam('protoMin', null);
if (PARAMS.has('protoFeatures')) localCapabilityOverrides.features = parseFeatureParam('protoFeatures');
if (PARAMS.has('protoRequired')) localCapabilityOverrides.requiredFeatures = parseFeatureParam('protoRequired');
const BASE_CAPABILITIES = buildLocalCapabilities(localCapabilityOverrides);
let localCapabilitiesUsed = null;

// Stage 37: quantum-safe keys need X25519 in WebCrypto, as join codes do, and so do the
// invite link checks of Stage 38. Decided once, when there is first another device to
// tell, long after the browser has answered: a browser without it does not offer them, so
// the two devices never disagree about using them. A browser that cannot carry sound and
// pictures through the relay does not offer that either (Stage 49).
function localCapabilities() {
  if (!localCapabilitiesUsed) {
    const missing = [
      ...(joinCodesUsable === true ? [] : [FEATURE_PQ, FEATURE_LINK_KEY]),
      ...(canCarryLive ? [] : [FEATURE_LIVE_RELAY]),
    ];
    localCapabilitiesUsed = missing.length
      ? buildLocalCapabilities({
        ...localCapabilityOverrides,
        features: BASE_CAPABILITIES.features.filter((f) => !missing.includes(f)),
      })
      : BASE_CAPABILITIES;
  }
  return localCapabilitiesUsed;
}

const E2E_STATE = IS_E2E ? (window.__epheraE2E = {
  role: E2E_ROLE || null,
  signalingConnected: false,
  signalingReconnects: 0,
  transportOpen: false,
  peerReady: false,
  capabilitiesCompatible: false,
  compatibilityReason: 'Protocol negotiation pending',
  localProtocolVersion: BASE_CAPABILITIES.protocolVersion,
  peerProtocolVersion: null,
  passphraseVerified: false,
  iceConnectionState: null,
  sentBytes: 0,
  sentTotalBytes: 0,
  sentDone: false,
  sentDoneCount: 0,
  sentAbortCount: 0,
  deliveredCount: 0,
  deliveredSavedCount: 0,
  deliveredDownloadCount: 0,
  deliveredDiscardCount: 0,
  downloadsOffered: 0,
  notice: '',
  guideTitle: '',
  securityState: '',
  recvBytes: 0,
  recvTotalBytes: 0,
  recvDone: false,
  recvDoneCount: 0,
  recvAbortCount: 0,
  recvTitle: null,
  recvTitles: [],
  sessionWeakRefs: [],
  restartCount: 0,
  restartInFlight: false,
  peerId: null,
  roomOwnerPeerId: null,
  localRole: 'none',
  roomKeyRotatedCount: 0,
  roomOwnerChangedCount: 0,
  roomClosedCount: 0,
  flowStep: 1,
  flowReady: false,
  quickSummary: '',
  transferAdvancedOpen: false,
  onboardingHint: '',
  onboardingRole: 'none',
  receiveDestinationMode: 'discard',
  receiveDestinationLabel: '',
  receiveDestinationPath: '',
  lastInboundOutcome: '',
  lastOutboundOutcome: '',
  preflightSecureContext: false,
  preflightDirectoryPicker: false,
  preflightFolderSaveCapable: false,
  preflightSenderFolderUploadCapable: false,
  preflightWebRTC: false,
  preflightClipboard: false,
  preflightSummary: '',
  preflightFix: '',
  preflightOverall: false,
  launchpadState: '',
  launchpadHint: '',
  invitePackageReady: false,
  invitePackageAppliedCount: 0,
  invitePackageParseState: '',
  qrPayload: '',
  qrVisible: false,
  qrScanSupported: false,
  qrScanMode: '',
  qrScanEngine: '',
  qrLastScanSource: '',
  qrLastScanStatus: '',
  error: null,
}) : null;

const SIGNALING_URL = (() => {
  const explicit = PARAMS.get('signalUrl');
  if (explicit) return explicit;

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';

  // Default: same-origin signaling (recommended for deployment).
  // Override:
  // - ?signalUrl=ws(s)://host:port
  // - ?signalPort=8080 (or ?signal=8080)
  const rawPort = PARAMS.get('signalPort') || PARAMS.get('signal');
  if (rawPort) {
    const signalPort = Number(rawPort) || 8080;
    const host = location.hostname || 'localhost';
    return `${proto}://${host}:${signalPort}/signal`;
  }

  const host = location.host || `${location.hostname || 'localhost'}:8080`;
  return `${proto}://${host}/signal`;
})();

// Stage 43: Ephera's relay is on the same server as the rooms that hand out its tickets.
const RELAY_URL = (() => {
  try {
    const url = new URL(SIGNALING_URL);
    url.pathname = '/relay';
    url.search = '';
    return url.href;
  } catch {
    return '';
  }
})();

// The Cloudflare copy pings each socket with a message, as a Worker cannot send a WebSocket
// ping (cloudflare/worker/worker.js); a socket that does not answer is closed. The app server pings
// at the WebSocket level, which the browser answers by itself.
function answerServerPing(socket, msg) {
  if (msg.type !== 'ping') return false;
  try { socket.send(JSON.stringify({ type: 'pong' })); } catch {}
  return true;
}

function stripPassphraseFromUrl() {
  // If a share link contained a passphrase, remove it from the address bar and
  // in-memory param stores to avoid accidental persistence.
  try {
    if (!PARAMS.has('passphrase') && !HASH_PARAMS.has('passphrase')) return;
    const url = new URL(location.href);
    url.searchParams.delete('passphrase');
    const hash = new URLSearchParams(String(url.hash || '').replace(/^#/, ''));
    hash.delete('passphrase');
    url.hash = hash.toString() ? `#${hash.toString()}` : '';
    PARAMS.delete('passphrase');
    HASH_PARAMS.delete('passphrase');
    history.replaceState(null, '', url.toString());
  } catch {}
}

function stripRoomJoinKeyFromUrl() {
  // If a share link contained room auth key material, remove it from the
  // address bar and in-memory params to reduce accidental persistence.
  try {
    const names = ['roomJoinKey', 'joinKey', 'linkKey'];
    if (!names.some((name) => PARAMS.has(name) || HASH_PARAMS.has(name))) return;
    const url = new URL(location.href);
    const hash = new URLSearchParams(String(url.hash || '').replace(/^#/, ''));
    for (const name of names) {
      url.searchParams.delete(name);
      hash.delete(name);
      PARAMS.delete(name);
      HASH_PARAMS.delete(name);
    }
    url.hash = hash.toString() ? `#${hash.toString()}` : '';
    history.replaceState(null, '', url.toString());
  } catch {}
}

// Stage 46: a sealed note's link, gone from the address bar as soon as it is read, so that
// neither a reload nor a look at the screen finds it there. Read from the page itself, as a
// note may also come after the page has opened (a link followed on the same page).
function stripNoteFromUrl() {
  try {
    HASH_PARAMS.delete(NOTE_KEY);
    const url = new URL(location.href);
    const hash = new URLSearchParams(String(url.hash || '').replace(/^#/, ''));
    if (!hash.has(NOTE_KEY)) return;
    hash.delete(NOTE_KEY);
    url.hash = hash.toString() ? `#${hash.toString()}` : '';
    history.replaceState(history.state, '', url.toString());
  } catch {}
}
stripNoteFromUrl();

// Stage 38: an invite link's own secret, read from the fragment only. A test page that makes
// the room (role=create) makes its links with the one it was given; any other page checks
// its connection with it.
function readInviteLinkKey() {
  const key = sanitizeLinkKey(HASH_PARAMS.get('linkKey') || '');
  if (!key) return;
  if (IS_E2E && E2E_ROLE === 'create') hostLinkKey = key;
  else inviteLinkKey = key;
}

function getSecretParam(...names) {
  for (const name of names) {
    if (HASH_PARAMS.has(name)) {
      const v = HASH_PARAMS.get(name);
      if (typeof v === 'string' && v.trim()) return v;
    }
  }
  for (const name of names) {
    if (PARAMS.has(name)) {
      const v = PARAMS.get(name);
      if (typeof v === 'string' && v.trim()) return v;
    }
  }
  return '';
}

function stripIceFromUrl() {
  // If a share link contained ICE/TURN config, remove it from the address bar and
  // from PARAMS to avoid accidental persistence (history, server access logs).
  try {
    let had = false;
    for (const k of ICE_LINK_KEYS) {
      if (PARAMS.has(k)) {
        had = true;
        break;
      }
    }
    if (!had) return;

    const url = new URL(location.href);
    const hash = new URLSearchParams(String(url.hash || '').replace(/^#/, ''));
    for (const k of ICE_LINK_KEYS) {
      try { url.searchParams.delete(k); } catch {}
      try { hash.delete(k); } catch {}
      try { PARAMS.delete(k); } catch {}
    }
    const hashText = hash.toString();
    url.hash = hashText ? `#${hashText}` : '';
    history.replaceState(null, '', url.toString());
  } catch {}
}

function sanitizeIceServers(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;

    let urls = item.urls;
    if (typeof urls === 'string') {
      urls = urls.trim();
      if (!urls) continue;
    } else if (Array.isArray(urls)) {
      const list = [];
      for (const u of urls) {
        if (typeof u === 'string' && u.trim()) list.push(u.trim());
        if (list.length >= 8) break;
      }
      if (list.length === 0) continue;
      urls = list.length === 1 ? list[0] : list;
    } else {
      continue;
    }

    const server = { urls };
    if (typeof item.username === 'string' && item.username) server.username = item.username;
    if (typeof item.credential === 'string' && item.credential) server.credential = item.credential;
    if (typeof item.credentialType === 'string' && item.credentialType) server.credentialType = item.credentialType;

    out.push(server);
    if (out.length >= 8) break;
  }
  return out.length ? out : null;
}

function hasTurnIceServer(servers) {
  if (!Array.isArray(servers)) return false;
  return servers.some((server) => {
    if (!server || typeof server !== 'object') return false;
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.some((url) => /^turns?:/i.test(String(url || '').trim()));
  });
}

function parseIceServersFromParams(params) {
  const raw = params.get('iceServers');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const sanitized = sanitizeIceServers(parsed);
      if (sanitized) return sanitized;
    } catch {}
  }

  const servers = [];
  for (const stun of params.getAll('stun')) {
    if (typeof stun === 'string' && stun.trim()) servers.push({ urls: stun.trim() });
    if (servers.length >= 8) break;
  }

  const turns = params.getAll('turn').filter((u) => typeof u === 'string' && u.trim()).map((u) => u.trim());
  if (turns.length > 0) {
    const username = params.get('turnUser') || params.get('turnUsername') || '';
    const credential = params.get('turnPass') || params.get('turnCredential') || '';
    const turn = { urls: turns.length === 1 ? turns[0] : turns };
    if (username) turn.username = username;
    if (credential) turn.credential = credential;
    servers.push(turn);
  }

  return servers.length ? servers : null;
}

function hasIceServersInParams(params) {
  if (!params) return false;
  return (
    params.has('iceServers') ||
    params.getAll('stun').length > 0 ||
    params.getAll('turn').length > 0 ||
    params.has('turnUser') ||
    params.has('turnUsername') ||
    params.has('turnPass') ||
    params.has('turnCredential')
  );
}

const ICE_SERVERS = parseIceServersFromParams(PARAMS);
// Remembered now: the link's relay settings are removed from PARAMS (and the address
// bar) soon after load, before the server's own defaults have arrived.
const LINK_HAS_ICE_SERVERS = hasIceServersInParams(PARAMS);
const LINK_HAS_ICE_POLICY = PARAMS.has('icePolicy');
const ICE_POLICY = (() => {
  const raw = PARAMS.get('icePolicy');
  if (!raw) return null;
  const v = String(raw).trim().toLowerCase();
  if (v === 'relay') return 'relay';
  return null;
})();

/* ---------- DOM ---------- */

const appRootEl = document.querySelector('.app');
const landingShellEl = document.getElementById('landing-shell');
const dashboardShellEl = document.getElementById('dashboard-shell');
const openDashboardEls = Array.from(document.querySelectorAll('[data-open-dashboard]'));
const returnLandingEls = Array.from(document.querySelectorAll('[data-return-landing]'));
const productSignalLabelEl = document.getElementById('product-signal-label');
const productSignalMetaEl = document.getElementById('product-signal-meta');

// The same decision preloader-boot.js makes before the page is drawn; the two must agree.
// An automated browser is not sent anywhere else: search engines read the page with one.
const defaultDashboardView = (() => {
  if (PARAMS.get('dashboard') === '1') return true;
  if (PARAMS.get('view') === 'dashboard') return true;
  if (PARAMS.get('autojoin') === '1') return true;
  if (String(PARAMS.get('roomId') || '').trim()) return true;
  if (PAGE_NOTE) return true;
  return PARAMS.has('e2e');
})();

const roomIdInput = document.getElementById('room-id');
const generateRoomIdBtn = document.getElementById('generate-room-id');
const roomJoinKeyInput = document.getElementById('room-join-key');
const generateRoomJoinKeyBtn = document.getElementById('generate-room-join-key');
const rotateRoomKeyBtn = document.getElementById('rotate-room-key');
const closeRoomBtn = document.getElementById('close-room');
const roomAuthorityEl = document.getElementById('room-authority');
const createRoomBtn = document.getElementById('create-room');
const joinRoomBtn = document.getElementById('join-room');
const disconnectBtn = document.getElementById('disconnect');
const joinLinkInput = document.getElementById('join-link');
const copyJoinLinkBtn = document.getElementById('copy-join-link');
const shareJoinLinkBtn = document.getElementById('share-join-link');
const launchpadHostBtn = document.getElementById('launchpad-host');
const launchpadJoinBtn = document.getElementById('launchpad-join');
const copyInvitePackageBtn = document.getElementById('copy-invite-package');
const invitePackageInput = document.getElementById('invite-package-input');
const pasteInvitePackageBtn = document.getElementById('paste-invite-package');
const applyInvitePackageBtn = document.getElementById('apply-invite-package');
const applyJoinInvitePackageBtn = document.getElementById('apply-join-invite-package');
const invitePackageStateEl = document.getElementById('invite-package-state');
const showInviteQrBtn = document.getElementById('show-invite-qr');
const clearInviteQrBtn = document.getElementById('clear-invite-qr');
const scanQrImageBtn = document.getElementById('scan-qr-image');
const scanQrImageInput = document.getElementById('scan-qr-image-input');
const startQrCameraBtn = document.getElementById('start-qr-camera');
const stopQrCameraBtn = document.getElementById('stop-qr-camera');
const inviteQrCanvas = document.getElementById('invite-qr-canvas');
const qrCameraPreview = document.getElementById('qr-camera-preview');
// Stage 36: connecting without internet.
const offlineShowBtn = document.getElementById('offline-show');
const offlineScanBtn = document.getElementById('offline-scan');
const offlinePairCardEl = document.getElementById('offline-pair-card');
const offlinePairEyebrowEl = document.getElementById('offline-pair-eyebrow');
const offlinePairTitleEl = document.getElementById('offline-pair-title');
const offlinePairChipTextEl = document.getElementById('offline-pair-chip-text');
const offlineQrCanvas = document.getElementById('offline-qr-canvas');
const offlineCameraEl = document.getElementById('offline-camera');
const offlinePairCopyEl = document.getElementById('offline-pair-copy');
const offlinePairScanBtn = document.getElementById('offline-pair-scan');
const offlinePairShowBtn = document.getElementById('offline-pair-show');
const offlinePairImageBtn = document.getElementById('offline-pair-image');
const offlinePairImageInput = document.getElementById('offline-pair-image-input');
const offlinePairCancelBtn = document.getElementById('offline-pair-cancel');
const offlinePairFineEl = document.getElementById('offline-pair-fine');
const offlinePairStateEl = document.getElementById('offline-pair-state');
const qrPairingStateEl = document.getElementById('qr-pairing-state');

const transferSection = document.getElementById('transfer-controls');
const pickReceiveFolderBtn = document.getElementById('pick-receive-folder');
const readyDiscardBtn = document.getElementById('ready-discard');
const receiveFolderLabel = document.getElementById('receive-folder-label');
const receiveDestinationStateEl = document.getElementById('receive-destination-state');
const peerStateEl = document.getElementById('peer-state');
const fileInput = document.getElementById('file-input');
const folderInput = document.getElementById('folder-input');
const pickSendFolderBtn = document.getElementById('pick-send-folder');
const sendFileBtn = document.getElementById('send-file');
const sendGateReasonEl = document.getElementById('send-gate-reason');
const messageInputEl = document.getElementById('message-input');
const sendMessageBtn = document.getElementById('send-message');
const messageHintEl = document.getElementById('message-hint');
const sendSelectionSummaryEl = document.getElementById('send-selection-summary');
const sendDropzoneEl = document.getElementById('send-dropzone');
const sendDropzoneTitleEl = document.getElementById('send-dropzone-title');
const sendDropzoneHintEl = document.getElementById('send-dropzone-hint');
const sendWeightInput = document.getElementById('send-weight');
const sendWeightValue = document.getElementById('send-weight-value');
const transfersEl = document.getElementById('transfers');
const transfersOverallEl = document.getElementById('transfers-overall');
const overallEls = {
  out: {
    row: document.getElementById('overall-out'),
    label: document.getElementById('overall-out-label'),
    text: document.getElementById('overall-out-text'),
    bar: document.getElementById('overall-out-bar'),
    fill: document.getElementById('overall-out-fill'),
  },
  in: {
    row: document.getElementById('overall-in'),
    label: document.getElementById('overall-in-label'),
    text: document.getElementById('overall-in-text'),
    bar: document.getElementById('overall-in-bar'),
    fill: document.getElementById('overall-in-fill'),
  },
};
const activityTimelineEl = document.getElementById('activity-timeline');
const clearActivityBtn = document.getElementById('clear-activity');
const activitySearchInput = document.getElementById('activity-search');
const activityKindConnInput = document.getElementById('activity-kind-conn');
const activityKindTransferInput = document.getElementById('activity-kind-transfer');
const activityKindReceiptInput = document.getElementById('activity-kind-receipt');
const activityKindWarnInput = document.getElementById('activity-kind-warn');
const activityKindStatusInput = document.getElementById('activity-kind-status');
const activityKindsAllBtn = document.getElementById('activity-kinds-all');
const activityKindsNoneBtn = document.getElementById('activity-kinds-none');
const copyActivityBtn = document.getElementById('copy-activity');
const downloadActivityTxtBtn = document.getElementById('download-activity-txt');
const downloadActivityJsonBtn = document.getElementById('download-activity-json');
const activityCountEl = document.getElementById('activity-count');
const transferLedgerListEl = document.getElementById('transfer-ledger-list');
const clearTransferLedgerBtn = document.getElementById('clear-transfer-ledger');
const transferLedgerActiveCountEl = document.getElementById('transfer-ledger-active-count');
const transferLedgerCompleteCountEl = document.getElementById('transfer-ledger-complete-count');
const transferLedgerAttentionCountEl = document.getElementById('transfer-ledger-attention-count');
const passphraseInput = document.getElementById('passphrase');
const generatePassphraseBtn = document.getElementById('generate-passphrase');
const copyPassphraseBtn = document.getElementById('copy-passphrase');
const sharePassphraseBtn = document.getElementById('share-passphrase');
const clearPassphraseBtn = document.getElementById('clear-passphrase');
const includePassphraseLinkInput = document.getElementById('include-passphrase-link');
const includeIceLinkInput = document.getElementById('include-ice-link');
const cryptoStateEl = document.getElementById('crypto-state');
const statusEl = document.getElementById('status');
const iceServersJsonInput = document.getElementById('ice-servers-json');
const iceRelayOnlyInput = document.getElementById('ice-relay-only');
const hideAddressInput = document.getElementById('hide-address');
const iceStateEl = document.getElementById('ice-state');
const enableDiagnosticsInput = document.getElementById('enable-diagnostics');
const copyDiagnosticsBtn = document.getElementById('copy-diagnostics');
const diagnosticsEl = document.getElementById('diagnostics');
const stateSignalingEl = document.getElementById('state-signaling');
const stateP2PEl = document.getElementById('state-p2p');
const stateReadyEl = document.getElementById('state-ready');
const stateCryptoEl = document.getElementById('state-crypto');
const stateOwnerEl = document.getElementById('state-owner');
const preflightSummaryEl = document.getElementById('preflight-summary');
const preflightSecureStateEl = document.getElementById('preflight-secure-state');
const preflightFolderStateEl = document.getElementById('preflight-folder-state');
const preflightWebrtcStateEl = document.getElementById('preflight-webrtc-state');
const preflightClipboardStateEl = document.getElementById('preflight-clipboard-state');
const preflightFixEl = document.getElementById('preflight-fix');
const transferAdvancedDetailsEl = document.getElementById('transfer-advanced');
const roleOnboardingHintEl = document.getElementById('role-onboarding-hint');

// Guided layout
const connPillEl = document.getElementById('conn-pill');
const noticeEl = document.getElementById('notice');
const noticeTitleEl = document.getElementById('notice-title');
const noticeTextEl = document.getElementById('notice-text');
const noticeDismissBtn = document.getElementById('notice-dismiss');
const guideTitleEl = document.getElementById('guide-title');
const guideDetailEl = document.getElementById('guide-detail');
const stepRoomEl = document.getElementById('step-room');
const stepConnectEl = document.getElementById('step-connect');
const stepVerifyEl = document.getElementById('step-verify');
const stepTransferEl = document.getElementById('step-transfer');
const connectStageEl = document.getElementById('room-controls');
const sealedCardEl = document.getElementById('sealed-card');
const cardPairEl = document.getElementById('card-pair');
const nearbyStatusEl = document.getElementById('nearby-status');
const nearbyListEl = document.getElementById('nearby-list');
const nearbyRequestEl = document.getElementById('nearby-request');
const nearbyRequestTextEl = document.getElementById('nearby-request-text');
const nearbyAcceptBtn = document.getElementById('nearby-accept');
const nearbyDeclineBtn = document.getElementById('nearby-decline');
const nearbyVisibleEl = document.getElementById('nearby-visible');
// Stage 32: nearby devices (client/nearby.js); the functions it calls are further down.
// Nobody nearby is looked for until the end of this file: by then a page opened from an
// invite link has begun to join, where it would have been listed, and its socket cut, first.
let nearbyHeldForStartUp = true;
const nearby = new NearbyClient({
  url: SIGNALING_URL,
  // Its connection is also how the page notices that the server is out of reach (Stage 36).
  onChange: (state) => {
    renderNearby(state);
    renderExperience();
  },
  onAccepted: startNearbyRoom,
  onRoom: joinNearbyRoom,
});
const inviteCardEl = document.getElementById('invite-card');
const inviteChipEl = document.getElementById('invite-chip');
const inviteQrStateEl = document.getElementById('invite-qr-state');
const invitePassphraseNoteEl = document.getElementById('invite-passphrase-note');
const securityCardEl = document.getElementById('security-card');
const securityChipEl = document.getElementById('security-chip');
const securityCopyEl = document.getElementById('security-copy');
const securityCodeEl = document.getElementById('security-code');
const securityPqEl = document.getElementById('security-pq');
const securityCodeValueEl = document.getElementById('security-code-value');
const securityWordsEl = document.getElementById('security-words');
const securityManyEl = document.getElementById('security-many');
const securityWordsValueEl = document.getElementById('security-words-value');
const securityCheckedEl = document.getElementById('security-checked');
const securityScanEl = document.getElementById('security-scan');
const checkShowBtn = document.getElementById('check-show');
const checkScanBtn = document.getElementById('check-scan');
const checkQrEl = document.getElementById('check-qr');
const checkCameraEl = document.getElementById('check-camera');
const checkStateEl = document.getElementById('check-state');
const seenOnceRowEl = document.getElementById('seen-once-row');
const seenOnceInput = document.getElementById('seen-once');
const messageOnceInput = document.getElementById('message-once');
const seenOnceEl = document.getElementById('seen-once-view');
const seenOncePhotoEl = document.getElementById('seen-once-photo');
const seenOnceTextEl = document.getElementById('seen-once-text');
const seenOnceCloseBtn = document.getElementById('seen-once-close');
const seenOnceMediaEl = document.getElementById('seen-once-media');
const seenOnceStateEl = document.getElementById('seen-once-state');
// Stage 45: showing this screen, and watching another's ("Show my screen" below).
const screenBtn = document.getElementById('show-screen');
const screenViewEl = document.getElementById('screen-view');
const screenVideoEl = document.getElementById('screen-video');
const screenAudioEl = document.getElementById('screen-audio');
const screenSoundBtn = document.getElementById('screen-sound');
const screenViewStateEl = document.getElementById('screen-view-state');
const screenFullBtn = document.getElementById('screen-full');
const screenStopWatchingBtn = document.getElementById('screen-stop-watching');
const canShowScreen = window.isSecureContext && (HAS_WEBRTC || canCarryLive) && !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
// This device's screen while it is shown, and each connection's part in a screen: on the
// showing side 'asked' and then 'showing', on the other 'invited' and then 'watching'.
let screenStream = null;
const screenLinks = new Map(); // link -> { transport, role, row, picture, sound }
let screenViewLink = null;
// Stage 46: a live call ("Talk live" below), one at a time, of several devices since Stage 49.
const talkBtn = document.getElementById('talk-live');
const callViewEl = document.getElementById('call-view');
const callMediaEl = document.getElementById('call-media');
const callFacesEl = document.getElementById('call-faces');
const callPeopleEl = document.getElementById('call-people');
const callSelfEl = document.getElementById('call-self');
const callTitleEl = document.getElementById('call-title');
const callClockEl = document.getElementById('call-clock');
const callStateEl = document.getElementById('call-state');
const callAnswerBtn = document.getElementById('call-answer');
const callDeclineBtn = document.getElementById('call-decline');
const callMuteBtn = document.getElementById('call-mute');
const callCameraBtn = document.getElementById('call-camera');
const callFlipBtn = document.getElementById('call-flip');
const callEndBtn = document.getElementById('call-end');
const canTalk = window.isSecureContext && (HAS_WEBRTC || canCarryLive) && captureSupported();
// The Live card: messages, Talk live, and Show my screen or, where this browser cannot show its
// screen live, a recording of it (Stage 48). Before a device is connected it waits, greyed out.
const liveWhyEl = document.getElementById('live-why');
const recordingBtn = document.getElementById('send-recording');
const recordingInput = document.getElementById('recording-input');
const liveSoonEl = document.getElementById('live-soon');
// A recording goes to be seen once: the other device must take videos to see once.
const RECORDING_GATE = Object.freeze({ text: true, view: true, media: true });
const RECORDING_HOW = 'This browser cannot show its screen live: record it with the device’s own screen recorder, then send the recording. They see it once and get no copy.';
let recordingSending = false;
// The call, while there is one: this device's part in it and its legs, one for each other device
// ("Talk live" below).
let call = null;
// The microphone is being asked for, to call or to answer.
let callStarting = false;
// While it is asked for to call: each device to be called, and how many others were in its own
// call to this one, should that come meanwhile; null until it does.
let callWanted = null;
// Stage 46: a sealed note opened from this page's link keeps the page off the network
// (nearby devices) until its sheet closes.
let noteFromLink = !!PAGE_NOTE;
const idleWarningEl = document.getElementById('idle-warning');
const idleWarningTextEl = document.getElementById('idle-warning-text');
const idleKeepBtn = document.getElementById('idle-keep');
const joinCodeBoxEl = document.getElementById('join-code-box');
const joinCodeValueEl = document.getElementById('join-code-value');
const newJoinCodeBtn = document.getElementById('new-join-code');
const joinCodeEntryEl = document.getElementById('join-code-entry');
const joinCodeInput = document.getElementById('join-code-input');
const joinWithCodeBtn = document.getElementById('join-with-code');
const joinCodeStateEl = document.getElementById('join-code-state');
const securityToggleEl = document.getElementById('security-toggle');
const footerRelayEl = document.getElementById('footer-relay');
const togglePassphraseBtn = document.getElementById('toggle-passphrase');
const readyDownloadBtn = document.getElementById('ready-download');
const readyDownloadCopyEl = document.getElementById('ready-download-copy');
const receiveChipEl = document.getElementById('receive-chip');
const receiveCopyEl = document.getElementById('receive-copy');
const sendChipEl = document.getElementById('send-chip');
const stripLocationInput = document.getElementById('strip-location');
const stripDetailsInput = document.getElementById('strip-details');
const plainNamesRowEl = document.getElementById('plain-names-row');
const plainNamesInput = document.getElementById('plain-names');
const openCaptureBtn = document.getElementById('open-capture');
const editPhotosBtn = document.getElementById('edit-photos');
const captureViewEl = document.getElementById('capture-view');
const editorViewEl = document.getElementById('editor-view');
const pauseTransfersBtn = document.getElementById('pause-transfers');
const speedLimitSelect = document.getElementById('speed-limit');
const zipBatchesRowEl = document.getElementById('zip-batches-row');
const zipBatchesInput = document.getElementById('zip-batches');
const askEachBatchInput = document.getElementById('ask-each-batch');
const alertSoundInput = document.getElementById('alert-sound');
const alertPopupsRow = document.getElementById('alert-popups-row');
const alertPopupsInput = document.getElementById('alert-popups');
const devicesEl = document.getElementById('devices');
const devicesLabelEl = document.getElementById('devices-label');
const deviceListEl = document.getElementById('device-list');
const addDeviceBtn = document.getElementById('add-device');
const withdrawSeatBtn = document.getElementById('withdraw-seat');
const inviteEyebrowEl = document.getElementById('invite-eyebrow');
const sendEyebrowEl = document.getElementById('send-eyebrow');

/* ---------- State ---------- */

let ws = null;

// Stage 34: the device that made a room can let more devices in, one seat at a time, and
// holds a connection (createPeerLink below) to each; a guest has one, to the host.
const DEFAULT_ROOM_SEATS = 2;
const MAX_ROOM_SEATS = 9;
const DEVICE_NAME_MAX = 40;

// This device as the others list it: its kind and browser, from the user agent. Nothing in
// it tells one person's phone from another's.
const LOCAL_DEVICE_NAME = (() => {
  const ua = String(navigator.userAgent || '');
  let kind = 'Computer';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) kind = 'iPad';
  else if (/iPhone|iPod/.test(ua)) kind = 'iPhone';
  else if (/Android/.test(ua)) kind = /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  else if (/CrOS/.test(ua)) kind = 'Chromebook';
  else if (/Windows/.test(ua)) kind = 'Windows PC';
  else if (/Macintosh/.test(ua)) kind = 'Mac';
  else if (/Linux/.test(ua)) kind = 'Linux PC';
  let browser = '';
  if (/Edg(?:A|iOS)?\//.test(ua)) browser = 'Edge';
  else if (/OPR\//.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser\//.test(ua)) browser = 'Samsung Internet';
  else if (/Firefox\/|FxiOS\//.test(ua)) browser = 'Firefox';
  else if (/Chrome\/|CriOS\//.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';
  return browser ? `${kind} · ${browser}` : kind;
})();

// The connection to the other device, replaced, not reset, when a session ends. A host with
// several devices has one in `links` for each, and `link` is the one the page shows: the
// first, or one that is connected while the first is not.
let link = createPeerLink();
let links = [link];
// Devices the room holds, this one included, as this device last asked for or was told.
let roomSeats = DEFAULT_ROOM_SEATS;
// The secret that keeps the device that made the room its owner across a reconnect.
let hostKey = null;
let localReady = false;
let isInitiator = false;
let receiveDirHandle = null; // FileSystemDirectoryHandle (optional)
// What happens to bytes received while "ready": 'folder' streams to disk,
// 'download' collects in bounded memory and hands the browser a download,
// 'discard' verifies and keeps nothing.
let receiveSinkMode = 'discard';
// Stage 33: ask before each batch of files is sent here (the Receive box's checkbox).
let askEachBatch = !IS_E2E || E2E_ASK_EACH_BATCH;

// Download mode (Stage 23): one byte budget for everything held in memory.
// The test-only override can make the budget smaller, never larger: it comes from the
// address bar, and a link somebody else wrote must not be able to raise a memory limit.
const DEVICE_DOWNLOAD_BUDGET_BYTES = pickDownloadBudgetBytes(typeof navigator !== 'undefined' ? navigator : null);
const downloadBudget = new DownloadBudget(
  E2E_DOWNLOAD_LIMIT_BYTES ? Math.min(E2E_DOWNLOAD_LIMIT_BYTES, DEVICE_DOWNLOAD_BUDGET_BYTES) : DEVICE_DOWNLOAD_BUDGET_BYTES
);
const heldDownloads = new Set(); // { release(), url }

// Stage 41: the speed limit, one timeline for each direction (client/pace.js); whether this
// device holds its transfers, and the transfers waiting for it not to; and the files of the
// batch coming in that wait to go into one zip (client/zip.js). None of it outlives the page.
const sendPace = new Pace();
const receivePace = new Pace();
let transfersPaused = false;
const pauseWaiters = new Set();
let zipBatch = null;

// Stage 33 join codes (see "Join codes" below). The code this device shows, as { code },
// until a device comes into the room with it; that device's connection then holds it.
let hostJoinCode = null;
// The code typed on this device, until it is checked.
let typedJoinCode = null;
// Stage 38: the secret an invite link carries in its fragment, which never reaches the
// server. On the device that made the room, the one its links carry; on a device that came
// by a link, the one that link carried. The connection is checked with it, the way a join
// code checks it, before anything else goes over it.
let hostLinkKey = null;
let inviteLinkKey = null;
// Whether this browser can check codes at all (X25519 in WebCrypto); null until known.
let joinCodesUsable = null;
let sessionFinishedTransfers = 0;
let liveTransferCount = 0;
let securityPromptShown = false;
// The encryption card folds to one line once both devices are verified; true while the
// person has opened it again.
let securityExpanded = false;

let iceServersOverride = null;
// What was typed under Network is not a list of ICE servers; the defaults stay in use.
let iceServersInvalid = false;
let runtimeIceServers = null;
let iceRelayOnly = false;
// Stage 37: this device's address is kept from the other one (each device decides for itself).
let hideAddress = false;
// Stage 43: the server has a relay of Ephera's own (runtime-config), for devices that cannot
// reach each other directly (client/relay.js).
let relayAvailable = false;

let diagnosticsEnabled = false;
let diagnosticsTimer = null;
let lastDiagnosticsText = '';

let activeRoomId = null;
let signalingReconnectTimer = null;
let signalingReconnectAttempts = 0;
let signalingReconnectInFlight = false;
// Earliest moment the next reconnect attempt may start (the server can ask for a pause).
let signalingReconnectNotBefore = 0;
// Bumped by cleanup(). Asynchronous work that began in an earlier session compares it
// and stands down instead of acting on the session that replaced it.
let sessionEpoch = 0;
// True from the press on Create/Join until that attempt has succeeded or failed.
let roomEntryInFlight = false;
let activeRoomJoinKey = null;
let localPeerId = null;
let roomOwnerPeerId = null;
let localRoomRole = 'none'; // 'none' | 'owner' | 'peer'
let lastInviteQrPayload = '';
// Counts every request to show the invite code or to clear it. What draws the code may
// still be on its way when the room is left or the code is cleared, and must not draw then.
let inviteQrRequest = 0;
let qrCameraStream = null;
let qrScanTimer = null;
let qrScanInFlight = false;
// Stage 36: two devices connecting by swapping QR codes, without the server. Null, or
// { first, step, camera, code, offer, answeredAt }. `first`: this device shows the first
// code. `step`: 'preparing' while its code is made, 'code' while it is on screen, 'scan'
// while the other one is looked for, 'connecting' once the first device has read both.
// `offer` and `answeredAt`, on the second device: the first one's description, and when it
// was read, for a code made again (offlineAttemptFailed).
let offline = null;
let pendingOutboundEntries = [];
let pendingOutboundSource = 'none'; // 'none' | 'files' | 'folder'
// The elements a file drag has entered and not yet left (trackFileDrag).
const fileDragTargets = new Set();
let filesDraggedOver = false;
// A random marker each page makes for a session and sends with its "ready" message. A
// transfer is only ever continued to the device that showed the same marker before the
// drop: somebody else who joins the room in the meantime is sent nothing that was not sent
// to them on purpose. It travels through the signaling server, so it is no defence against
// that server; it tells two devices apart, it does not authenticate them.
let localSessionToken = createFileId();

// Keep the screen on while a transfer runs or waits to resume (client/wake-lock.js).
const transferWakeLock = new TransferWakeLock({
  onChange: (lock) => {
    if (!E2E_STATE) return;
    E2E_STATE.wakeLockRequests = lock.requests;
    E2E_STATE.wakeLockHeld = lock.held;
  },
});

// How far the whole batch has got, one tally per direction (client/tally.js). The sender
// counts its own run; the receiver is told the totals in each file's metadata. The
// sending side counts what the receiver has confirmed, not what it has handed to the
// connection: with several files in flight that can be tens of megabytes ahead.
const outboundTally = new RunTally({
  classify: classifyLedgerStateForTally,
  bytesOf: (transfer) => transfer.confirmedBytes,
});
const inboundTally = new RunTally({ classify: classifyLedgerStateForTally });
const outboundRate = new RateMeter();
const inboundRate = new RateMeter();
let overallRenderTimer = null;
let overallHeartbeatTimer = null;
let inboundRunGraceTimer = null;
let inboundRunGraceOver = false;

function syncTransferWakeLock() {
  // Stage 46: and while a call is live.
  const busy = hasLiveTransfers() || links.some((l) => l.outboundResumables.size > 0 || l.inboundPartials.size > 0)
    || callIsLive();
  transferWakeLock.setActive(busy);
  if (E2E_STATE) {
    E2E_STATE.wakeLockWanted = busy;
    E2E_STATE.wakeLockRequests = transferWakeLock.requests;
    E2E_STATE.wakeLockHeld = transferWakeLock.held;
  }
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => transferWakeLock.handleVisibilityChange());
}
const ACTIVITY_LIMIT = 240;
const activityEntries = [];
let activitySeq = 0;
let lastStatusText = '';
const TRANSFER_LEDGER_LIMIT = 40;
const transferLedgerEntries = [];
let transferLedgerSeq = 0;
const QR_DETECTOR_SUPPORTED = typeof BarcodeDetector === 'function';
// Scanning is always on offer: where the browser has no detector of its own, or the
// detector finds nothing, jsQR reads the code, and jsQR is fetched when it is first needed
// (loadVendorScript).
if (E2E_STATE) {
  E2E_STATE.qrScanSupported = true;
  E2E_STATE.qrScanMode = QR_SCAN_MODE;
}

/* ---------- Runtime Config ---------- */

async function loadRuntimeConfig() {
  if (typeof fetch !== 'function') return;

  let res = null;
  try {
    res = await fetch('/runtime-config', {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch {
    return;
  }

  if (!res || !res.ok) return;

  let cfg = null;
  try {
    cfg = await res.json();
  } catch {
    return;
  }
  if (!cfg || typeof cfg !== 'object') return;
  relayAvailable = cfg.relay === true && !!RELAY_URL;

  // What the invite link brought takes precedence over the server's defaults.
  const hasIcePolicyParam = LINK_HAS_ICE_POLICY;
  const hasIceServersParam = LINK_HAS_ICE_SERVERS;
  let loaded = false;

  if (!hasIceServersParam) {
    const sanitized = sanitizeIceServers(cfg.iceServers);
    if (sanitized) {
      runtimeIceServers = sanitized;
      loaded = true;
      if (iceServersJsonInput && !iceServersJsonInput.value.trim()) {
        try { iceServersJsonInput.value = JSON.stringify(sanitized, null, 2); } catch {}
      }
    }
  }

  if (!hasIcePolicyParam && typeof cfg.icePolicy === 'string' && cfg.icePolicy.trim().toLowerCase() === 'relay') {
    iceRelayOnly = true;
    if (iceRelayOnlyInput) iceRelayOnlyInput.checked = true;
    loaded = true;
  }

  renderIceState();
  // Stage 46: whether there is a relay decides if a browser without WebRTC can connect at all.
  renderPreflight();
  if (loaded) updateJoinLink();
}

const RUNTIME_CONFIG_READY = loadRuntimeConfig().catch(() => {});

/* ---------- UI helpers ---------- */

const CAN_SHARE = !!(navigator.share && typeof navigator.share === 'function');
if (shareJoinLinkBtn) shareJoinLinkBtn.hidden = !CAN_SHARE;
if (sharePassphraseBtn) sharePassphraseBtn.hidden = !CAN_SHARE;
if (sharePassphraseBtn) sharePassphraseBtn.disabled = true;

function formatActivityTime(ts) {
  const d = new Date(Number.isFinite(ts) ? ts : Date.now());
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

// One line of at most 220 characters. A long name is shortened in its middle first, so that
// the line still says how it ended (and still reads in another language, client/i18n.js).
function normalizeActivityMessage(message) {
  const s = typeof message === 'string' ? message.trim() : '';
  if (!s) return '';
  let oneLine = s.replace(/\s+/g, ' ');
  if (oneLine.length > 220) oneLine = oneLine.replace(/\S{61,}/g, (run) => `${run.slice(0, 28)}…${run.slice(-28)}`);
  if (oneLine.length <= 220) return oneLine;
  return `${oneLine.slice(0, 217)}...`;
}

function mapActivityKind(kind) {
  const k = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (k === 'conn' || k === 'transfer' || k === 'receipt' || k === 'warn') return k;
  return 'status';
}

function inferActivityKindFromStatus(text) {
  const t = String(text || '').toLowerCase();
  if (!t) return 'status';
  if (t.includes('error') || t.includes('failed') || t.includes('abort') || t.includes('cancel')) return 'warn';
  if (t.includes('delivery') || t.includes('delivered') || t.includes('receipt')) return 'receipt';
  if (t.includes('send') || t.includes('receive') || t.includes('transfer')) return 'transfer';
  if (t.includes('signaling') || t.includes('p2p') || t.includes('ice') || t.includes('connect') || t.includes('server') || t.includes('joined the room') || t.includes('waiting for peer')) return 'conn';
  return 'status';
}

function isActivityKindEnabled(kind) {
  if (kind === 'conn') return !activityKindConnInput || !!activityKindConnInput.checked;
  if (kind === 'transfer') return !activityKindTransferInput || !!activityKindTransferInput.checked;
  if (kind === 'receipt') return !activityKindReceiptInput || !!activityKindReceiptInput.checked;
  if (kind === 'warn') return !activityKindWarnInput || !!activityKindWarnInput.checked;
  return !activityKindStatusInput || !!activityKindStatusInput.checked;
}

function getActivityQuery() {
  const raw = activitySearchInput ? String(activitySearchInput.value || '') : '';
  return raw.trim().toLowerCase();
}

function isActivityEntryVisible(entry, query) {
  if (!entry || typeof entry !== 'object') return false;
  if (!isActivityKindEnabled(entry.kind)) return false;
  if (!query) return true;
  return String(entry.msg || '').toLowerCase().includes(query);
}

function getVisibleActivityEntries() {
  const query = getActivityQuery();
  const out = [];
  const total = activityEntries.length;
  for (let i = 0; i < total; i++) {
    const entry = activityEntries[i];
    if (!isActivityEntryVisible(entry, query)) continue;
    out.push(entry);
  }
  return out;
}

function buildActivityRow(entry) {
  const row = document.createElement('div');
  row.className = 'activity-item';

  const time = document.createElement('span');
  time.className = 'activity-time';
  time.textContent = formatActivityTime(entry.ts);

  const tag = document.createElement('span');
  tag.className = `activity-kind activity-kind-${entry.kind}`;
  tag.textContent = entry.kind;

  const body = document.createElement('span');
  body.className = 'activity-msg';
  body.textContent = entry.msg;

  row.appendChild(time);
  row.appendChild(tag);
  row.appendChild(body);
  return row;
}

function renderActivityTimeline({ autoScroll = false } = {}) {
  if (!activityTimelineEl) return;

  const visibleEntries = getVisibleActivityEntries();
  activityTimelineEl.textContent = '';

  for (let i = 0; i < visibleEntries.length; i++) {
    const row = buildActivityRow(visibleEntries[i]);
    activityTimelineEl.appendChild(row);
  }

  if (activityCountEl) {
    activityCountEl.textContent = `Showing ${visibleEntries.length}/${activityEntries.length}`;
  }

  if (autoScroll) {
    try {
      activityTimelineEl.scrollTop = activityTimelineEl.scrollHeight;
    } catch {}
  }
}

function clearActivityTimeline() {
  activityEntries.length = 0;
  renderActivityTimeline();
}

function isLedgerTransferFinalOk(state) {
  return (
    state === 'delivered-saved'
    || state === 'delivered-download'
    || state === 'delivered-discarded'
    || state === 'received-saved'
    || state === 'received-download'
    || state === 'received-discarded'
    || state === 'delivered-text'
    || state === 'received-text'
  );
}

function isLedgerTransferAttention(state) {
  return (
    state === 'aborted'
    || state === 'cancelled'
    || state === 'receiver-cancelled'
    || state === 'receiver-aborted'
    || state === 'receipt-abort'
    || state === 'receipt-timeout'
    || state === 'blocked'
  );
}

function computeLedgerEntrySnapshot(entry) {
  const transfers = Array.isArray(entry && entry.transfers) ? entry.transfers : [];
  const payloadCount = Math.max(0, transfers.length || Number(entry && entry.count) || 0);
  const totalBytes = transfers.reduce((sum, item) => sum + Math.max(0, Number(item && item.totalBytes) || 0), 0)
    || Math.max(0, Number(entry && entry.totalBytes) || 0);
  const bytesDone = transfers.reduce((sum, item) => sum + Math.max(0, Number(item && item.bytes) || 0), 0);
  let okCount = 0;
  let attentionCount = 0;

  for (let i = 0; i < transfers.length; i++) {
    const state = String(transfers[i] && transfers[i].state || '').trim();
    if (isLedgerTransferFinalOk(state)) okCount++;
    else if (isLedgerTransferAttention(state)) attentionCount++;
  }

  const activeCount = Math.max(0, payloadCount - okCount - attentionCount);
  let status = 'live';
  if (activeCount > 0) {
    status = attentionCount > 0 ? 'attention' : 'live';
  } else if (attentionCount > 0) {
    status = okCount > 0 ? 'partial' : 'attention';
  } else if (payloadCount > 0) {
    status = 'complete';
  }

  const progress = totalBytes > 0
    ? Math.max(0, Math.min(100, Math.floor((bytesDone / totalBytes) * 100)))
    : (payloadCount > 0 ? Math.max(0, Math.min(100, Math.floor((okCount / payloadCount) * 100))) : 0);

  return {
    payloadCount,
    totalBytes,
    bytesDone,
    okCount,
    attentionCount,
    activeCount,
    status,
    progress,
  };
}

function isLedgerEntryActive(entry) {
  const snap = computeLedgerEntrySnapshot(entry);
  return snap.activeCount > 0;
}

function pruneTransferLedger() {
  if (transferLedgerEntries.length <= TRANSFER_LEDGER_LIMIT) return;

  // Never evict in-flight entries. If overflow contains active transfers only,
  // keep the overflow until those entries settle.
  while (transferLedgerEntries.length > TRANSFER_LEDGER_LIMIT) {
    let removeIndex = -1;
    for (let i = transferLedgerEntries.length - 1; i >= 0; i--) {
      if (!isLedgerEntryActive(transferLedgerEntries[i])) {
        removeIndex = i;
        break;
      }
    }
    if (removeIndex < 0) break;
    transferLedgerEntries.splice(removeIndex, 1);
  }
}

function getLedgerStatusLabel(status) {
  if (status === 'complete') return 'Complete';
  if (status === 'partial') return 'Partial';
  if (status === 'attention') return 'Attention';
  return 'Live';
}

function formatLedgerSource(source) {
  if (source === 'folder') return 'folder batch';
  if (source === 'incoming') return 'inbound';
  if (source === 'text') return 'message';
  return 'file batch';
}

function getLedgerTimeLabel(entry) {
  const ts = Number(entry && entry.updatedAt) || Number(entry && entry.startedAt) || Date.now();
  return formatActivityTime(ts);
}

function trimLedgerTitles(transfers, max = 3) {
  const out = [];
  const list = Array.isArray(transfers) ? transfers : [];
  for (let i = 0; i < list.length; i++) {
    const title = String(list[i] && list[i].title || '').trim();
    if (!title || out.includes(title)) continue;
    out.push(title);
    if (out.length >= max) break;
  }
  return out;
}

// Progress updates arrive once per 64 KiB chunk. Rebuilding the log that often
// costs more than the transfer itself, so progress-only updates are coalesced.
let ledgerRenderTimer = null;
const LEDGER_RENDER_INTERVAL_MS = 150;

function scheduleTransferLedgerRender() {
  if (ledgerRenderTimer) return;
  ledgerRenderTimer = setTimeout(() => {
    ledgerRenderTimer = null;
    renderTransferLedger();
  }, LEDGER_RENDER_INTERVAL_MS);
}

function renderTransferLedger() {
  if (ledgerRenderTimer) {
    clearTimeout(ledgerRenderTimer);
    ledgerRenderTimer = null;
  }
  if (!transferLedgerListEl) return;

  const items = transferLedgerEntries.slice();
  transferLedgerListEl.textContent = '';

  let active = 0;
  let complete = 0;
  let attention = 0;

  if (items.length < 1) {
    const empty = document.createElement('div');
    empty.className = 'transfer-ledger-empty';
    empty.textContent = 'Nothing sent or received in this session yet.';
    transferLedgerListEl.appendChild(empty);
  }

  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    const snap = computeLedgerEntrySnapshot(entry);
    if (snap.status === 'complete') complete++;
    else if (snap.status === 'live') active++;
    else attention++;

    const card = document.createElement('article');
    card.className = `ledger-entry ledger-entry-${snap.status}`;

    const head = document.createElement('div');
    head.className = 'ledger-entry-head';

    const dir = document.createElement('span');
    dir.className = `ledger-chip ledger-chip-${entry.direction === 'in' ? 'in' : 'out'}`;
    dir.textContent = entry.direction === 'in' ? 'Inbound' : 'Outbound';

    const source = document.createElement('span');
    source.className = 'ledger-chip';
    source.textContent = formatLedgerSource(entry.source);

    const count = document.createElement('span');
    count.className = 'ledger-chip';
    count.textContent = `${snap.payloadCount} file${snap.payloadCount === 1 ? '' : 's'}`;

    const status = document.createElement('span');
    status.className = `ledger-status ledger-status-${snap.status}`;
    status.textContent = getLedgerStatusLabel(snap.status);

    head.appendChild(dir);
    head.appendChild(source);
    head.appendChild(count);
    head.appendChild(status);

    const title = document.createElement('h4');
    title.className = 'ledger-entry-title';
    title.textContent = String(entry.title || (entry.direction === 'in' ? 'Inbound transfer' : 'Outbound transfer batch'));

    const detail = document.createElement('p');
    detail.className = 'ledger-entry-detail';
    detail.textContent = String(entry.detail || '');

    const meta = document.createElement('div');
    meta.className = 'ledger-entry-meta';
    meta.innerHTML = [
      `<span>${formatBytes(snap.bytesDone)} / ${formatBytes(snap.totalBytes || snap.bytesDone)}</span>`,
      `<span>done ${snap.okCount}/${snap.payloadCount}</span>`,
      `<span>attention ${snap.attentionCount}</span>`,
      `<span>updated ${getLedgerTimeLabel(entry)}</span>`,
    ].join('');

    const progress = document.createElement('div');
    progress.className = 'ledger-progress';
    const fill = document.createElement('div');
    fill.className = 'ledger-progress-fill';
    fill.style.width = `${Math.max(0, Math.min(100, snap.progress))}%`;
    progress.appendChild(fill);

    const titles = trimLedgerTitles(entry.transfers);
    const strip = document.createElement('div');
    strip.className = 'ledger-title-strip';
    for (let j = 0; j < titles.length; j++) {
      const pill = document.createElement('span');
      pill.className = 'ledger-title-pill';
      pill.translate = false;
      pill.textContent = titles[j];
      strip.appendChild(pill);
    }
    if ((entry.transfers || []).length > titles.length) {
      const more = document.createElement('span');
      more.className = 'ledger-title-pill';
      more.textContent = `+${entry.transfers.length - titles.length} more`;
      strip.appendChild(more);
    }

    card.appendChild(head);
    card.appendChild(title);
    if (detail.textContent) card.appendChild(detail);
    card.appendChild(meta);
    card.appendChild(progress);
    if (strip.childNodes.length > 0) card.appendChild(strip);

    transferLedgerListEl.appendChild(card);
  }

  if (transferLedgerActiveCountEl) transferLedgerActiveCountEl.textContent = `active ${active}`;
  if (transferLedgerCompleteCountEl) transferLedgerCompleteCountEl.textContent = `complete ${complete}`;
  if (transferLedgerAttentionCountEl) transferLedgerAttentionCountEl.textContent = `attention ${attention}`;
}

function touchTransferLedgerEntry(entry, detail = null, { defer = false } = {}) {
  if (!entry || typeof entry !== 'object') return;
  entry.updatedAt = Date.now();
  if (typeof detail === 'string' && detail.trim()) entry.detail = detail.trim();
  pruneTransferLedger();
  if (defer) scheduleTransferLedgerRender();
  else renderTransferLedger();
}

function createTransferLedgerEntry({
  direction = 'out',
  source = 'files',
  count = 1,
  totalBytes = 0,
  title = '',
  detail = '',
} = {}) {
  transferLedgerSeq++;
  const entry = {
    id: transferLedgerSeq,
    direction: direction === 'in' ? 'in' : 'out',
    source,
    count: Math.max(1, Math.floor(Number(count) || 1)),
    totalBytes: Math.max(0, Number(totalBytes) || 0),
    title: String(title || '').trim() || 'Transfer batch',
    detail: String(detail || '').trim(),
    transfers: [],
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };

  transferLedgerEntries.unshift(entry);
  pruneTransferLedger();

  renderTransferLedger();
  return entry;
}

function createTransferLedgerTransfer(entry, {
  title = '',
  totalBytes = 0,
  state = 'queued',
} = {}) {
  if (!entry || typeof entry !== 'object') return null;
  const transfer = {
    entry,
    id: `${entry.id}:${entry.transfers.length + 1}`,
    title: String(title || '').trim() || 'payload',
    totalBytes: Math.max(0, Number(totalBytes) || 0),
    bytes: 0,
    // Outbound: how much of it the receiver has confirmed (flow-control ACKs).
    confirmedBytes: 0,
    state: String(state || 'queued'),
    sink: '',
    outcome: '',
    updatedAt: Date.now(),
  };
  entry.transfers.push(transfer);
  touchTransferLedgerEntry(entry);
  return transfer;
}

function updateTransferLedgerTransfer(transfer, patch = {}) {
  if (!transfer || typeof transfer !== 'object') return;
  const previousState = transfer.state;
  if (typeof patch.title === 'string' && patch.title.trim()) transfer.title = patch.title.trim();
  if (Number.isFinite(patch.totalBytes) && patch.totalBytes >= 0) transfer.totalBytes = Math.floor(patch.totalBytes);
  if (Number.isFinite(patch.bytes) && patch.bytes >= 0) transfer.bytes = Math.floor(patch.bytes);
  if (Number.isFinite(patch.confirmedBytes) && patch.confirmedBytes >= 0) transfer.confirmedBytes = Math.floor(patch.confirmedBytes);
  if (typeof patch.state === 'string' && patch.state.trim()) transfer.state = patch.state.trim();
  if (typeof patch.sink === 'string') transfer.sink = patch.sink.trim();
  if (typeof patch.outcome === 'string') transfer.outcome = patch.outcome.trim();
  transfer.updatedAt = Date.now();

  // A state change, title, detail or outcome is shown immediately; a bare
  // byte-count tick is not worth a full re-render.
  const progressOnly = (
    transfer.state === previousState
    && typeof patch.title !== 'string'
    && typeof patch.detail !== 'string'
    && typeof patch.outcome !== 'string'
    && typeof patch.sink !== 'string'
    && !Number.isFinite(patch.totalBytes)
  );
  touchTransferLedgerEntry(
    transfer.entry,
    typeof patch.detail === 'string' ? patch.detail : null,
    { defer: progressOnly }
  );

  // The run this transfer belongs to, if it belongs to one.
  const tally = transfer.entry && transfer.entry.direction === 'in' ? inboundTally : outboundTally;
  if (tally.touch(transfer)) scheduleOverallRender({ now: !progressOnly });
}

/* ---------- Overall progress of a run (client/tally.js) ---------- */

// Progress arrives once per 64 KiB chunk; the line is repainted at most this often.
const OVERALL_RENDER_INTERVAL_MS = 100;
// The sender stated more files than have arrived and nothing is running: how long the
// next one may take to start before the line stops saying "Receiving".
const INBOUND_RUN_GRACE_MS = 3000;

function classifyLedgerStateForTally(state) {
  if (isLedgerTransferFinalOk(state)) return 'ok';
  if (isLedgerTransferAttention(state)) return 'failed';
  return state === 'interrupted' ? 'paused' : 'open';
}

function clearInboundRunGrace() {
  if (inboundRunGraceTimer) {
    clearTimeout(inboundRunGraceTimer);
    inboundRunGraceTimer = null;
  }
  inboundRunGraceOver = false;
}

// The receiving side cannot see what the sender still has queued. It goes by what the
// sender stated, and gives up on files that do not start.
function isInboundRunSettled(snap) {
  const state = inboundRunState(snap, { linkDown: allLinksDown() });
  if (state === 'over') return true;
  if (state === 'running') {
    clearInboundRunGrace();
    return false;
  }
  if (inboundRunGraceOver) return true;
  if (!inboundRunGraceTimer) {
    inboundRunGraceTimer = setTimeout(() => {
      inboundRunGraceTimer = null;
      inboundRunGraceOver = true;
      renderOverallProgress();
    }, INBOUND_RUN_GRACE_MS);
  }
  return false;
}

function paintOverallRow(els, view) {
  if (!els || !els.row) return;
  els.row.hidden = !view.visible;
  if (!view.visible) return;
  els.row.dataset.tone = view.tone;
  if (els.label) els.label.textContent = view.label;
  // One piece per figure, so a narrow screen wraps between figures and not inside one.
  if (els.text && els.text.dataset.shown !== view.text) {
    els.text.dataset.shown = view.text;
    els.text.textContent = '';
    // The dot between two figures is part of the figure after it (see app.css).
    const list = document.createElement('span');
    list.className = 'overall-parts';
    view.parts.forEach((part, i) => {
      const piece = document.createElement('span');
      piece.className = 'overall-part';
      if (i > 0) {
        const dot = document.createElement('span');
        dot.className = 'overall-sep';
        dot.textContent = ' · ';
        piece.appendChild(dot);
      }
      piece.appendChild(document.createTextNode(part));
      list.appendChild(piece);
    });
    els.text.appendChild(list);
  }
  if (els.bar) {
    els.bar.setAttribute('aria-valuenow', String(view.percent));
    els.bar.setAttribute('aria-valuetext', `${view.label}: ${view.text}`);
  }
  if (els.fill) els.fill.style.width = `${view.percent}%`;
}

function renderOverallProgress() {
  if (overallRenderTimer) {
    clearTimeout(overallRenderTimer);
    overallRenderTimer = null;
  }
  const outSnap = outboundTally.snapshot();
  const inSnap = inboundTally.snapshot();
  // Bytes that waited out a dropped link would read as a burst of speed once it is back.
  if (allLinksDown()) {
    outboundRate.reset();
    inboundRate.reset();
  } else {
    const now = performance.now();
    outboundRate.sample(now, outSnap.movedBytes);
    inboundRate.sample(now, inSnap.movedBytes);
  }
  const hold = holdLabel();
  const outView = describeRun(outSnap, {
    direction: 'out',
    settled: outSnap.open === 0,
    linkDown: allLinksDown(),
    hold,
    rate: outboundRate.rate(),
    formatBytes,
  });
  const inView = describeRun(inSnap, {
    direction: 'in',
    settled: isInboundRunSettled(inSnap),
    linkDown: allLinksDown(),
    hold,
    rate: inboundRate.rate(),
    formatBytes,
  });
  paintOverallRow(overallEls.out, outView);
  paintOverallRow(overallEls.in, inView);
  tellSettled('out', outView);
  tellSettled('in', inView);
  // Speed and time left go stale when nothing moves: look again each second while a run is live.
  clearTimeout(overallHeartbeatTimer);
  overallHeartbeatTimer = outView.tone === 'live' || inView.tone === 'live'
    ? setTimeout(scheduleOverallRender, 1000)
    : null;
  if (transfersOverallEl) transfersOverallEl.hidden = !(outView.visible || inView.visible);
  // Stage 41: Pause while something is on its way, and Continue while paused.
  if (pauseTransfersBtn) {
    pauseTransfersBtn.hidden = !transfersPaused
      && ![outView, inView].some((view) => view.visible && (view.tone === 'live' || view.tone === 'paused'));
  }
  if (E2E_STATE) {
    E2E_STATE.overallOut = { ...outView, files: outSnap.files, ok: outSnap.ok, failed: outSnap.failed, open: outSnap.open };
    E2E_STATE.overallIn = { ...inView, files: inSnap.files, ok: inSnap.ok, failed: inSnap.failed, open: inSnap.open };
  }
}

function scheduleOverallRender({ now = false } = {}) {
  if (now) {
    renderOverallProgress();
    return;
  }
  if (overallRenderTimer) return;
  overallRenderTimer = setTimeout(() => {
    overallRenderTimer = null;
    renderOverallProgress();
  }, OVERALL_RENDER_INTERVAL_MS);
}

/* ---------- Pause and speed limit (Stage 41) ---------- */

// Everything this device sends or takes in waits while paused, and the devices it is
// connected to are told, over the connection, so that their screens say why nothing moves.
// Nothing is dropped and nothing times out: each transfer carries on where it stood.
function setTransfersPaused(paused) {
  if (transfersPaused === paused) return;
  transfersPaused = paused;
  if (!paused) releasePauseWaiters();
  for (const l of links) l.applyPause();
  addActivity('transfer', paused ? 'Transfers paused on this device' : 'Transfers continued');
  renderPauseControl();
  scheduleOverallRender({ now: true });
}

function releasePauseWaiters() {
  for (const wake of pauseWaiters) wake();
  pauseWaiters.clear();
}

// Settles once transfers may move again; null when they may now.
function untilUnpaused() {
  return transfersPaused ? new Promise((resolve) => { pauseWaiters.add(resolve); }) : null;
}

// What the overall lines say while transfers are held: "Paused" on this device, or "Paused
// by …" when every device it is connected to holds them. Empty when they may move.
function holdLabel() {
  if (transfersPaused) return 'Paused';
  const open = links.filter((l) => l.transportOpen);
  if (open.length === 0 || !open.every((l) => l.peerPaused)) return '';
  return open.length === 1 ? `Paused by ${deviceLabel(open[0], 'the other device')}` : 'Paused by the other devices';
}

function renderPauseControl() {
  if (!pauseTransfersBtn) return;
  pauseTransfersBtn.textContent = transfersPaused ? 'Continue' : 'Pause';
  pauseTransfersBtn.title = transfersPaused
    ? 'Let the transfers move again'
    : 'Hold everything this device sends and receives, without losing any of it';
  if (E2E_STATE) E2E_STATE.transfersPaused = transfersPaused;
}

if (pauseTransfersBtn) pauseTransfersBtn.onclick = () => setTransfersPaused(!transfersPaused);

if (speedLimitSelect) {
  speedLimitSelect.onchange = () => {
    const limit = Number(speedLimitSelect.value) || 0;
    sendPace.setLimit(limit);
    receivePace.setLimit(limit);
    addActivity('transfer', limit ? `Speed limit ${formatBytes(limit)}/s each way` : 'No speed limit');
    if (E2E_STATE) E2E_STATE.speedLimit = sendPace.bytesPerSecond;
  };
}

// The session is over: its runs go with it.
function resetOverallProgress() {
  outboundTally.reset('');
  inboundTally.reset('');
  clearInboundRunGrace();
  renderOverallProgress();
}

// A file's metadata named the run it belongs to (receiving side). `transfer` is null
// for a file this device already has. `fileId` makes a second attempt at a file take
// the place of the first instead of counting as another file.
function joinInboundRun(transfer, run, fileId = '') {
  if (!run) return;
  if (inboundTally.runId !== run.id) {
    finishZipBatch();
    inboundTally.reset(run.id);
  }
  inboundTally.expect(run);
  if (transfer) inboundTally.join(transfer, fileId);
  clearInboundRunGrace();
  scheduleOverallRender({ now: true });
}

function clearTransferLedger() {
  const kept = [];
  let removed = 0;
  for (let i = 0; i < transferLedgerEntries.length; i++) {
    const entry = transferLedgerEntries[i];
    if (isLedgerEntryActive(entry)) kept.push(entry);
    else removed++;
  }
  transferLedgerEntries.length = 0;
  if (kept.length > 0) transferLedgerEntries.push(...kept);
  renderTransferLedger();
  return {
    removed,
    activeKept: kept.length,
    totalAfter: transferLedgerEntries.length,
  };
}

function buildActivityExportText(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const lines = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') continue;
    const kind = mapActivityKind(entry.kind);
    const msg = normalizeActivityMessage(entry.msg);
    if (!msg) continue;
    lines.push(`[${formatActivityTime(entry.ts)}] [${kind}] ${msg}`);
  }
  return lines.join('\n');
}

function buildActivityFilterSnapshot() {
  return {
    query: getActivityQuery(),
    kinds: {
      conn: isActivityKindEnabled('conn'),
      transfer: isActivityKindEnabled('transfer'),
      receipt: isActivityKindEnabled('receipt'),
      warn: isActivityKindEnabled('warn'),
      status: isActivityKindEnabled('status'),
    },
  };
}

function buildActivityExportJson(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const list = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') continue;
    const msg = normalizeActivityMessage(entry.msg);
    if (!msg) continue;
    list.push({
      id: Number.isFinite(entry.id) ? entry.id : null,
      timeLocal: formatActivityTime(entry.ts),
      timeIso: new Date(Number(entry.ts) || Date.now()).toISOString(),
      kind: mapActivityKind(entry.kind),
      message: msg,
    });
  }

  if (list.length < 1) return '';

  const payload = {
    exportedAt: new Date().toISOString(),
    filters: buildActivityFilterSnapshot(),
    visibleCount: list.length,
    entries: list,
  };
  return JSON.stringify(payload, null, 2);
}

function buildActivityFileBaseName() {
  const d = new Date();
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  return `ephera-activity-${y}${mo}${da}-${h}${mi}${s}`;
}

function downloadTextFile(filename, text, mimeType = 'text/plain;charset=utf-8') {
  if (!text) return false;

  let url = null;
  let link = null;
  try {
    const blob = new Blob([text], { type: mimeType });
    url = URL.createObjectURL(blob);
    link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (link && link.parentNode) link.parentNode.removeChild(link);
    } catch {}
    if (url) {
      try {
        setTimeout(() => URL.revokeObjectURL(url), 0);
      } catch {}
    }
  }
}

function addActivity(kind, message) {
  const msg = normalizeActivityMessage(message);
  if (!msg) return;
  const normalizedKind = mapActivityKind(kind);
  activitySeq++;
  activityEntries.push({
    id: activitySeq,
    ts: Date.now(),
    kind: normalizedKind,
    msg,
  });

  if (activityEntries.length > ACTIVITY_LIMIT) {
    const overflow = activityEntries.length - ACTIVITY_LIMIT;
    activityEntries.splice(0, overflow);
  }

  renderActivityTimeline({ autoScroll: true });
}

function setStatus(text) {
  const value = typeof text === 'string' ? text : '';
  statusEl.textContent = value;
  const msg = normalizeActivityMessage(value);
  if (!msg) {
    lastStatusText = '';
  } else if (msg !== lastStatusText) {
    addActivity(inferActivityKindFromStatus(msg), msg);
    lastStatusText = msg;
  }
  renderStateStrip();
}

function setIceState(text) {
  if (!iceStateEl) return;
  iceStateEl.textContent = text || '';
}

// The network line under Advanced: how many servers a connection asks and where they come
// from, whether a relay is among them, and whether only a relay may be used (relay only, or
// the address hidden).
function renderIceState() {
  if (iceServersInvalid) {
    setIceState('Invalid ICE servers JSON');
    return;
  }
  if (!HAS_WEBRTC) {
    setIceState(relayAvailable
      ? 'WebRTC is off in this browser: connections go through Ephera’s relay'
      : 'WebRTC is off in this browser, and no relay is available');
    return;
  }
  const servers = getIceServers();
  const relay = hasTurnIceServer(servers);
  if ((iceRelayOnly || hideAddress) && !relay) {
    setIceState(relayAvailable
      ? 'No TURN server: connections go through Ephera’s relay'
      : 'Relay-only policy requires a configured TURN server');
    return;
  }
  const source = iceServersOverride ? 'custom'
    : (ICE_SERVERS ? 'from the invite link' : (runtimeIceServers ? 'server default' : 'built-in default'));
  let through = relay ? 'TURN relay available' : 'STUN only, no TURN relay';
  if (!relay && relayAvailable) through = 'Ephera’s relay when there is no direct route';
  const parts = [`ICE servers: ${Array.isArray(servers) ? servers.length : 0}`, source, through];
  if (iceRelayOnly) parts.push('relay only');
  if (hideAddress) parts.push('address hidden');
  setIceState(parts.join(' · '));
}

function generateRoomId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex.match(/.{1,4}/g).join('-');
}

function sanitizePeerId(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  if (!s) return '';
  if (s.length < 8 || s.length > 64) return '';
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return '';
  return s;
}

// Stage 38: what an invite link checks the connection with: 16 random bytes, base64url.
function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function generateLinkKey() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

function generateRoomJoinKey() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function shortPeerId(peerId) {
  const s = sanitizePeerId(peerId);
  if (!s) return 'unknown';
  if (s.length <= 8) return s;
  return s.slice(0, 8);
}

function isLocalRoomOwner() {
  return !!(localPeerId && roomOwnerPeerId && localPeerId === roomOwnerPeerId);
}

function getIceServers() {
  return iceServersOverride || ICE_SERVERS || runtimeIceServers || DEFAULT_ICE_SERVERS;
}

function getRtcConfig() {
  return iceRelayOnly || hideAddress ? { iceTransportPolicy: 'relay' } : null;
}

// Only relays, so that with the address hidden no STUN server is asked either. Null when
// there is none.
function relaysOnly(servers) {
  if (!Array.isArray(servers)) return null;
  const out = [];
  for (const server of servers) {
    if (!server || typeof server !== 'object') continue;
    const urls = (Array.isArray(server.urls) ? server.urls : [server.urls])
      .filter((url) => /^turns?:/i.test(String(url || '').trim()));
    if (urls.length) out.push({ ...server, urls });
  }
  return out.length ? out : null;
}

function connectionIceServers() {
  return hideAddress ? relaysOnly(getIceServers()) : getIceServers();
}

// Stage 43: a device that hides its address, or takes only relays, and has no TURN server
// connects through Ephera's relay from the start; so does one without WebRTC (Stage 46).
function startsOnEpheraRelay() {
  return relayAvailable && (!HAS_WEBRTC || ((iceRelayOnly || hideAddress) && !relaysOnly(getIceServers())));
}

// Why a device starts on Ephera's relay, for the activity list.
function relayReason() {
  if (!HAS_WEBRTC) return 'WebRTC is off in this browser';
  return hideAddress ? 'your address is hidden' : 'relays only';
}

// A hidden address needs a relay. Without one nothing is started, rather than a direct
// connection that would give the address away.
function hidingNeedsRelay() {
  if (!HAS_WEBRTC && !relayAvailable) {
    showNotice({
      tone: 'warn',
      title: 'No relay to connect through',
      text: 'This browser has WebRTC turned off, so Ephera connects it through its relay, and none is available right now. Try again later, or use a browser with WebRTC on.',
    });
    return true;
  }
  if (!hideAddress || relayAvailable || connectionIceServers()) return false;
  showNotice({
    tone: 'warn',
    title: 'No relay to hide your address behind',
    text: 'Hiding your address sends everything through Ephera’s relay, and none is available right now. Try again later, or turn off Hide my address.',
  });
  return true;
}

function buildJoinLink({ includePassphrase = false, includeIce = false } = {}) {
  const roomId = roomIdInput.value.trim();
  if (!roomId) return '';
  const roomJoinKey = sanitizeRoomJoinKey(roomJoinKeyInput ? roomJoinKeyInput.value : '');
  if (!roomJoinKey) return '';

  const url = new URL(location.origin + location.pathname);

  // Carry connection config forward if it was explicitly set.
  const passthrough = [
    'signalUrl',
    'signalPort',
    'signal',
  ];

  for (const k of passthrough) {
    const v = PARAMS.get(k);
    if (v) url.searchParams.set(k, v);
  }

  url.searchParams.set('roomId', roomId);
  // UX: opening a join link should immediately join the room (no extra clicks).
  url.searchParams.set('autojoin', '1');

  // Everything below goes into the fragment, which is never sent to a server.
  const secret = new URLSearchParams();
  secret.set('roomJoinKey', roomJoinKey);
  // Stage 38: the secret the two devices check their connection with. Only where this
  // browser can do the check.
  if (hostLinkKey && joinCodesUsable === true) secret.set('linkKey', hostLinkKey);

  if (includeIce) {
    if (iceServersOverride) {
      try {
        secret.set('iceServers', JSON.stringify(iceServersOverride));
      } catch {}
    } else {
      const iceKeys = [
        'iceServers',
        'turnUser',
        'turnUsername',
        'turnPass',
        'turnCredential',
      ];
      for (const k of iceKeys) {
        const v = PARAMS.get(k);
        if (v) secret.set(k, v);
      }

      for (const stun of PARAMS.getAll('stun')) secret.append('stun', stun);
      for (const turn of PARAMS.getAll('turn')) secret.append('turn', turn);
    }

    if (iceRelayOnly) {
      secret.set('icePolicy', 'relay');
    }
  }

  if (includePassphrase) {
    const p = getLocalPassphrase();
    if (p) secret.set('passphrase', p);
  }

  const hashText = secret.toString();
  url.hash = hashText ? `#${hashText}` : '';

  return url.toString();
}

function updateJoinLink() {
  if (!joinLinkInput) return;

  const includePassphrase = !!getLocalPassphrase() && !!(includePassphraseLinkInput && includePassphraseLinkInput.checked);
  const includeIce = !!(includeIceLinkInput && includeIceLinkInput.checked);
  const link = buildJoinLink({ includePassphrase, includeIce });
  joinLinkInput.value = link;
  if (copyJoinLinkBtn) copyJoinLinkBtn.disabled = !link;
  if (shareJoinLinkBtn) shareJoinLinkBtn.disabled = !link;
  renderLaunchpad();
}

function buildInvitePackageText() {
  const roomId = roomIdInput ? roomIdInput.value.trim() : '';
  const roomJoinKey = sanitizeRoomJoinKey(roomJoinKeyInput ? roomJoinKeyInput.value : '');
  const joinLink = joinLinkInput ? String(joinLinkInput.value || '').trim() : '';
  if (!roomId || !roomJoinKey || !joinLink) return '';

  const passphrase = getLocalPassphrase();
  const lines = [
    'Ephera Invite Package',
    `Room ID: ${roomId}`,
    `Room Auth Key: ${roomJoinKey}`,
    `Join Link: ${joinLink}`,
    `Passphrase: ${passphrase || 'none'}`,
    'Note: verify passphrase out-of-band before transfer.',
  ];
  return lines.join('\n');
}

function setInvitePackageState(text, ok) {
  if (!invitePackageStateEl) return;
  invitePackageStateEl.textContent = text || '';
  invitePackageStateEl.classList.toggle('is-ok', !!ok);
  invitePackageStateEl.classList.toggle('is-warn', !ok);
}

function resetInvitePackageState() {
  if (!invitePackageStateEl) return;
  invitePackageStateEl.textContent = '';
  invitePackageStateEl.classList.remove('is-ok', 'is-warn');
}

function applyInvitePackage(rawText, { join = false } = {}) {
  // A join code typed or pasted here is taken as one (Stage 33), a mistyped one too.
  const asCode = readJoinCode(rawText);
  if (join && (asCode.ok || asCode.reason === 'typo')) {
    joinWithCode(rawText, setInvitePackageState);
    return true;
  }

  const parsed = parseInvitePackageText(rawText);
  if (!parsed.ok) {
    // The parser's reason goes to the status line and the activity log; the
    // hint next to the box says what to do about it.
    let hint = 'That does not look like an Ephera invite. Paste the whole invite or link.';
    if (parsed.source === 'empty') hint = 'Paste the invite or link first.';
    else if (parsed.roomId && !parsed.roomJoinKey) hint = 'That invite is missing its join key. Paste the whole invite or link, exactly as it was sent.';
    setInvitePackageState(hint, false);
    setStatus(parsed.reason);
    if (E2E_STATE) E2E_STATE.invitePackageParseState = 'invalid';
    return false;
  }

  if (roomIdInput) roomIdInput.value = parsed.roomId;
  if (roomJoinKeyInput) roomJoinKeyInput.value = parsed.roomJoinKey;
  activeRoomJoinKey = parsed.roomJoinKey || null;
  inviteLinkKey = parsed.linkKey || null;

  if (passphraseInput && parsed.passphraseSeen) {
    passphraseInput.value = parsed.passphrase;
    onPassphraseChanged();
  } else {
    updateJoinLink();
    renderPeerState();
  }

  let appliedHint = parsed.source === 'link' ? 'Link read.' : 'Invite read.';
  if (!parsed.passphraseSeen) {
    appliedHint += ' It has no passphrase in it, so you will be asked for one after joining.';
  }

  setInvitePackageState(appliedHint, true);
  if (E2E_STATE) {
    E2E_STATE.invitePackageAppliedCount = (E2E_STATE.invitePackageAppliedCount || 0) + 1;
    E2E_STATE.invitePackageParseState = 'ok';
  }

  if (join) {
    setStatus('Invite read. Joining the room…');
    if (launchpadJoinBtn) launchpadJoinBtn.click();
    else if (joinRoomBtn) joinRoomBtn.click();
  } else {
    setStatus('Invite read');
  }

  return true;
}

function setQrPairingState(text, ok = null) {
  // One message, two places: the join card (scanning) and the invite card
  // (showing a code). Only one of them is ever on screen. Idle is silent.
  const value = typeof text === 'string' ? text : '';
  const shown = value === 'QR pairing idle.' ? '' : value;
  for (const el of [qrPairingStateEl, inviteQrStateEl]) {
    if (!el) continue;
    el.textContent = shown;
    el.classList.toggle('is-ok', ok === true);
    el.classList.toggle('is-warn', ok === false);
  }
}

function updateQrE2EState({ source = '', status = '', engine = '' } = {}) {
  if (!E2E_STATE) return;
  E2E_STATE.qrPayload = lastInviteQrPayload || '';
  E2E_STATE.qrVisible = !!(inviteQrCanvas && !inviteQrCanvas.hidden);
  if (engine) E2E_STATE.qrScanEngine = engine;
  if (source) E2E_STATE.qrLastScanSource = source;
  if (status) E2E_STATE.qrLastScanStatus = status;
}

function clearInviteQr() {
  inviteQrRequest += 1;
  lastInviteQrPayload = '';
  if (inviteQrCanvas) {
    try {
      const ctx = inviteQrCanvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, inviteQrCanvas.width, inviteQrCanvas.height);
    } catch {}
    inviteQrCanvas.hidden = true;
  }
  if (clearInviteQrBtn) clearInviteQrBtn.disabled = true;
  if (showInviteQrBtn) showInviteQrBtn.hidden = false;
  updateQrE2EState();
}

function resetQrPairingUi() {
  clearInviteQr();
  stopQrCamera({ silent: true });
  if (startQrCameraBtn) startQrCameraBtn.disabled = false;
  if (scanQrImageBtn) scanQrImageBtn.disabled = false;
  if (scanQrImageInput) scanQrImageInput.value = '';
  if (E2E_STATE) {
    E2E_STATE.qrLastScanSource = '';
    E2E_STATE.qrLastScanStatus = '';
    E2E_STATE.qrScanEngine = '';
  }
  setQrPairingState('QR pairing idle.', null);
}

function getInviteQrPayload() {
  const roomId = roomIdInput ? roomIdInput.value.trim() : '';
  const roomJoinKey = sanitizeRoomJoinKey(roomJoinKeyInput ? roomJoinKeyInput.value : '');
  const joinLink = joinLinkInput ? String(joinLinkInput.value || '').trim() : '';
  const passphrase = getLocalPassphrase() || '';
  return buildInviteQrPayload({
    roomId,
    roomJoinKey,
    joinLink,
    passphrase,
  });
}

// --- QR libraries, fetched on first use ---
//
// vendor/qrcode-generator.js draws the invite code. vendor/jsQR.js reads a code where the
// browser has no detector of its own or the detector finds nothing. Most visits need
// neither, and together they are almost as large as this file, so they are not part of the
// page: each is fetched from this site, as a script like any other, the first time it is
// wanted, or once the connect screen is up (prefetchForOffline: connecting without internet
// needs both, and the fingerprint worker, when there may be no way to fetch them). A fetch
// that failed is not kept, so asking again tries again.
const VENDOR_QR_GENERATOR = 'vendor/qrcode-generator.js';
const VENDOR_JSQR = 'vendor/jsQR.js';
const VENDOR_RETRY_AFTER_MS = 4000;
const vendorScriptLoads = new Map();
const vendorScriptFailedAt = new Map();

// Resolves true once the script has run and false when it could not be fetched. Never
// rejects. `retryNow: false` is for callers that ask many times a second (the camera): a
// fetch that has just failed is then not repeated for a few seconds.
function loadVendorScript(src, { retryNow = true } = {}) {
  const known = vendorScriptLoads.get(src);
  if (known) return known;
  if (!retryNow) {
    const failedAt = vendorScriptFailedAt.get(src);
    if (failedAt !== undefined && performance.now() - failedAt < VENDOR_RETRY_AFTER_MS) {
      return Promise.resolve(false);
    }
  }

  const pending = new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => resolve(true);
    script.onerror = () => {
      vendorScriptLoads.delete(src);
      vendorScriptFailedAt.set(src, performance.now());
      try { script.remove(); } catch {}
      resolve(false);
    };
    document.head.appendChild(script);
  });
  vendorScriptLoads.set(src, pending);
  return pending;
}

async function ensureQrGenerator(options) {
  if (typeof window.qrcode === 'function') return true;
  await loadVendorScript(VENDOR_QR_GENERATOR, options);
  return typeof window.qrcode === 'function';
}

async function ensureJsQr(options) {
  if (typeof window.jsQR === 'function') return true;
  await loadVendorScript(VENDOR_JSQR, options);
  return typeof window.jsQR === 'function';
}

// true: the code is on screen. false: it could not be drawn, and the page says why.
// null: overtaken by a newer request or by clearing; there is nothing to report.
async function renderInviteQr(payload) {
  if (!(inviteQrCanvas instanceof HTMLCanvasElement)) return false;
  const text = typeof payload === 'string' ? payload.trim() : '';
  if (!text) return false;

  inviteQrRequest += 1;
  const request = inviteQrRequest;
  if (typeof window.qrcode !== 'function') {
    setQrPairingState('Preparing the code…', null);
    const loaded = await ensureQrGenerator();
    if (request !== inviteQrRequest) return null;
    if (!loaded) {
      setQrPairingState('Could not load the QR code generator. Check the connection and try again.', false);
      return false;
    }
  }
  return paintInviteQr(text);
}

function paintInviteQr(text) {
  if (typeof window.qrcode !== 'function') {
    setQrPairingState('Could not load the QR code generator. Check the connection and try again.', false);
    return false;
  }

  try {
    if (!drawQr(inviteQrCanvas, text)) {
      setQrPairingState('The QR code could not be drawn.', false);
      return false;
    }
    lastInviteQrPayload = text;
    if (clearInviteQrBtn) clearInviteQrBtn.disabled = false;
    if (showInviteQrBtn) showInviteQrBtn.hidden = true;
    setQrPairingState('Point the other device’s camera or Google Lens at this code. It opens Ephera and joins the room.', true);
    updateQrE2EState();
    return true;
  } catch {
    setQrPairingState('The QR code could not be drawn. Copy the invite link instead.', false);
    return false;
  }
}

// Draws `text` as a QR code on `canvas` and shows it. Throws for text too long for a code.
function drawQr(canvas, text) {
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();

  const quiet = 4;
  const modules = qr.getModuleCount();
  const cells = modules + (quiet * 2);
  const targetSize = 280;
  const scale = Math.max(2, Math.floor(targetSize / cells));
  const px = cells * scale;

  canvas.width = px;
  canvas.height = px;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, px, px);
  ctx.fillStyle = '#111111';
  for (let y = 0; y < modules; y++) {
    for (let x = 0; x < modules; x++) {
      if (!qr.isDark(y, x)) continue;
      ctx.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
    }
  }
  canvas.hidden = false;
  return true;
}

let qrWorkCanvas = null;

function getSourceDimensions(source) {
  if (!source) return { width: 0, height: 0 };
  if (source instanceof HTMLVideoElement) {
    return {
      width: Math.max(0, Math.floor(source.videoWidth || 0)),
      height: Math.max(0, Math.floor(source.videoHeight || 0)),
    };
  }
  if (typeof source.width === 'number' && typeof source.height === 'number') {
    return {
      width: Math.max(0, Math.floor(source.width || 0)),
      height: Math.max(0, Math.floor(source.height || 0)),
    };
  }
  return { width: 0, height: 0 };
}

function getQrImageData(source) {
  const { width, height } = getSourceDimensions(source);
  if (!width || !height) return null;

  if (!(qrWorkCanvas instanceof HTMLCanvasElement)) {
    qrWorkCanvas = document.createElement('canvas');
  }
  qrWorkCanvas.width = width;
  qrWorkCanvas.height = height;

  const ctx = qrWorkCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  try {
    ctx.drawImage(source, 0, 0, width, height);
    return ctx.getImageData(0, 0, width, height);
  } catch {
    return null;
  }
}

async function decodeQrWithBarcodeDetector(source) {
  if (!QR_DETECTOR_SUPPORTED || QR_SCAN_MODE === 'jsqr') return '';
  let detector = null;
  try {
    detector = new BarcodeDetector({ formats: ['qr_code'] });
  } catch {
    try { detector = new BarcodeDetector(); } catch { return ''; }
  }

  try {
    const results = await detector.detect(source);
    if (!Array.isArray(results) || results.length < 1) return '';
    const raw = results[0] && typeof results[0].rawValue === 'string'
      ? results[0].rawValue.trim()
      : '';
    return raw;
  } catch {
    return '';
  }
}

// `loaded: false` means jsQR could not be fetched, which is not the same as finding no code.
async function decodeQrWithJsQr(source, options) {
  if (!(await ensureJsQr(options))) return { raw: '', loaded: false };
  const imageData = getQrImageData(source);
  if (!imageData || !imageData.data || !imageData.width || !imageData.height) return { raw: '', loaded: true };

  let out = null;
  try {
    out = window.jsQR(imageData.data, imageData.width, imageData.height, {
      inversionAttempts: 'attemptBoth',
    });
  } catch {
    return { raw: '', loaded: true };
  }
  if (!out || typeof out.data !== 'string') return { raw: '', loaded: true };
  return { raw: out.data.trim(), loaded: true };
}

// `unavailable: true` means nothing on this device could look at the picture: the browser
// has no detector (or the test asked for jsQR only) and jsQR could not be fetched.
async function decodeQrFromSource(source, options) {
  if (QR_SCAN_MODE !== 'jsqr') {
    const raw = await decodeQrWithBarcodeDetector(source);
    if (raw) return { raw, engine: 'detector' };
    if (QR_SCAN_MODE === 'detector') return { raw: '', engine: 'detector' };
  }

  const read = await decodeQrWithJsQr(source, options);
  if (read.raw) return { raw: read.raw, engine: 'jsqr' };
  if (!read.loaded && (QR_SCAN_MODE === 'jsqr' || !QR_DETECTOR_SUPPORTED)) {
    return { raw: '', engine: '', unavailable: true };
  }
  if (QR_SCAN_MODE === 'jsqr') return { raw: '', engine: 'jsqr' };
  return { raw: '', engine: '' };
}

// What is said when two pages cannot work together; the activity log has the versions.
const VERSIONS_DIFFER = 'The two devices run different versions of Ephera: reload the page on both';
const QR_READER_UNAVAILABLE_TEXT = 'Could not load the QR code reader. Check the connection and try again, or paste the invite instead.';

// Called when someone is about to scan: the reader is fetched while they pick a picture or
// answer the camera prompt.
function warmUpQrReader() {
  if (QR_SCAN_MODE !== 'detector') ensureJsQr().catch(() => {});
}

async function loadQrImageSourceFromFile(file) {
  if (!file) return null;

  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(file); } catch {}
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try { URL.revokeObjectURL(url); } catch {}
      resolve(img);
    };
    img.onerror = () => {
      try { URL.revokeObjectURL(url); } catch {}
      reject(new Error('image load failed'));
    };
    img.src = url;
  });
}

function applyScannedQrRaw(rawValue, source, engine = '') {
  const raw = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!raw) {
    setQrPairingState('No QR code found in that picture. Try a closer or sharper one.', false);
    updateQrE2EState({ source, status: 'empty', engine: engine || '' });
    return false;
  }

  if (invitePackageInput) invitePackageInput.value = raw;
  const ok = applyInvitePackage(raw, { join: true });
  if (!ok) {
    setQrPairingState('That QR code is not an Ephera invite.', false);
    updateQrE2EState({ source, status: 'invalid', engine: engine || '' });
    return false;
  }

  setQrPairingState('Invite read. Joining the room…', true);
  updateQrE2EState({ source, status: 'ok', engine: engine || '' });
  return true;
}

// Where the camera's picture is shown and what a code read by it, or from a picture, is
// for: joining a room from the Join card, or connecting without internet (Stage 36).
const JOIN_SCAN = {
  video: qrCameraPreview,
  apply: applyScannedQrRaw,
  say: setQrPairingState,
  unavailable: QR_READER_UNAVAILABLE_TEXT,
  report: updateQrE2EState,
  camera(on) {
    if (startQrCameraBtn) startQrCameraBtn.disabled = on;
    if (stopQrCameraBtn) stopQrCameraBtn.disabled = !on;
  },
};
// The target of the camera while it is on.
let qrScan = JOIN_SCAN;

/* ---------- Checking a connection by scanning (Stage 38) ----------
 *
 * Each device works its security code out from the two certificates of its own connection,
 * so a device in the middle, which has a connection to each, makes the two screens show
 * different codes. Instead of reading them, one device shows its codes as a QR code and the
 * other scans it. Nothing in it is secret: the code only has to be the same on both sides.
 */
const CHECK_QR_PREFIX = 'ephera-check:';

const CHECKED_TEXT = Object.freeze({
  code: 'Nobody is in between: checked with the join code.',
  link: 'Nobody is in between: checked with the invite link.',
  scan: 'Nobody is in between: the codes matched when scanned.',
});

const CHECK_SCAN = {
  video: checkCameraEl,
  apply: applyCheckScan,
  say: setCheckState,
  unavailable: QR_READER_UNAVAILABLE_TEXT,
  report() {},
  camera(on) {
    if (checkScanBtn) checkScanBtn.textContent = on ? 'Stop scanning' : 'Scan theirs';
  },
};

// What the QR code carries: the whole digest behind each open connection's code.
function securityDigestsShown() {
  return links.filter((l) => l.transportOpen && l.securityDigest).map((l) => l.securityDigest);
}

function setCheckState(text, ok = null) {
  if (!checkStateEl) return;
  checkStateEl.textContent = text || '';
  checkStateEl.classList.toggle('is-ok', ok === true);
  checkStateEl.classList.toggle('is-warn', ok === false);
  if (E2E_STATE) E2E_STATE.checkState = text || '';
}

function hideCheckQr() {
  if (checkQrEl) checkQrEl.hidden = true;
  if (checkShowBtn) checkShowBtn.textContent = 'Show as QR code';
}

function paintCheckQr() {
  const digests = securityDigestsShown();
  if (!checkQrEl || digests.length === 0 || typeof window.qrcode !== 'function') return;
  const payload = `${CHECK_QR_PREFIX}${digests.join(',')}`;
  if (checkQrEl.hidden || checkQrEl.dataset.payload !== payload) {
    try {
      drawQr(checkQrEl, payload);
    } catch {
      setCheckState('The QR code could not be drawn.', false);
      return;
    }
    checkQrEl.dataset.payload = payload;
  }
  checkQrEl.hidden = false;
  if (checkShowBtn) checkShowBtn.textContent = 'Hide QR code';
  setCheckState('On the other device, press Scan theirs and point its camera here.', null);
  if (E2E_STATE) E2E_STATE.checkQrPayload = payload;
}

async function showCheckQr() {
  if (qrScan === CHECK_SCAN && qrCameraStream) stopQrCamera({ silent: true });
  if (typeof window.qrcode !== 'function' && !(await ensureQrGenerator())) {
    setCheckState('Could not load the QR code generator. Check the connection and try again.', false);
    return;
  }
  paintCheckQr();
}

// What the camera read on the other device's screen. True once there is an answer.
function applyCheckScan(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text.toLowerCase().startsWith(CHECK_QR_PREFIX)) {
    setCheckState('That is not an Ephera security code. Scan the one the other device shows under Show as QR code.', false);
    return false;
  }
  const theirs = text.slice(CHECK_QR_PREFIX.length).split(',');
  const matched = links.filter((l) => l.transportOpen && l.securityDigest && theirs.includes(l.securityDigest));
  if (matched.length === 0) {
    setCheckState('The codes are different: someone may be in between. Disconnect, and connect again.', false);
    showNotice({
      tone: 'error',
      title: 'The security codes are different',
      text: 'The other device shows a code that does not match this one, so someone may be in between. Send nothing: disconnect, and connect again.',
    });
    if (E2E_STATE) E2E_STATE.checkMismatches = (E2E_STATE.checkMismatches || 0) + 1;
    return true;
  }
  for (const l of matched) l.markScanned();
  setCheckState(multiDevice() && links.length > 1
    ? `Same code as ${matched.map((l) => deviceLabel(l, 'that device')).join(', ')}: nobody is in between.`
    : 'Same code on both devices: nobody is in between.', true);
  addActivity('conn', 'The security codes matched when scanned');
  renderDevices();
  return true;
}

// The line saying how the connection was checked, and the QR code while it is up.
function renderSecurityCheck() {
  const codes = securityDigestsShown();
  if (securityScanEl) securityScanEl.hidden = codes.length === 0;
  const many = multiDevice() && links.length > 1;
  const by = !many && link.transportOpen ? link.checkedBy : '';
  if (securityManyEl) securityManyEl.hidden = !many || codes.length === 0;
  if (securityCheckedEl) {
    securityCheckedEl.textContent = by ? CHECKED_TEXT[by] : '';
    securityCheckedEl.hidden = !by;
  }
  if (codes.length === 0) {
    hideCheckQr();
    if (qrScan === CHECK_SCAN && qrCameraStream) stopQrCamera({ silent: true });
    setCheckState('');
  } else if (checkQrEl && !checkQrEl.hidden) {
    // A device that came or went changes what the code has to say.
    paintCheckQr();
  }
  if (E2E_STATE) E2E_STATE.checkedBy = links.map((l) => l.checkedBy || '');
}

if (checkShowBtn) {
  checkShowBtn.onclick = () => {
    if (checkQrEl && !checkQrEl.hidden) {
      hideCheckQr();
      setCheckState('');
      return;
    }
    showCheckQr();
  };
}
if (checkScanBtn) {
  checkScanBtn.onclick = () => {
    if (qrScan === CHECK_SCAN && qrCameraStream) {
      stopQrCamera({ silent: true });
      setCheckState('');
      return;
    }
    hideCheckQr();
    startQrCameraScan(CHECK_SCAN);
  };
}

async function scanQrFromImageFile(file, target = JOIN_SCAN) {
  if (!file) {
    target.say('No picture chosen.', false);
    target.report({ source: 'image', status: 'empty' });
    return false;
  }

  let source = null;
  try {
    source = await loadQrImageSourceFromFile(file);
    const decoded = await decodeQrFromSource(source);
    if (source && typeof source.close === 'function') source.close();
    if (decoded.unavailable) {
      target.say(target.unavailable, false);
      target.report({ source: 'image', status: 'unavailable' });
      return false;
    }
    return await target.apply(decoded.raw, 'image', decoded.engine);
  } catch {
    if (source && typeof source.close === 'function') {
      try { source.close(); } catch {}
    }
    target.say('That picture could not be read.', false);
    target.report({ source: 'image', status: 'error' });
    return false;
  }
}

function stopQrCamera({ silent = false } = {}) {
  if (qrScanTimer) {
    clearInterval(qrScanTimer);
    qrScanTimer = null;
  }
  qrScanInFlight = false;

  if (qrCameraStream) {
    try {
      const tracks = qrCameraStream.getTracks();
      for (const t of tracks) {
        try { t.stop(); } catch {}
      }
    } catch {}
    qrCameraStream = null;
  }

  const video = qrScan.video;
  if (video) {
    try { video.pause(); } catch {}
    try { video.srcObject = null; } catch {}
    video.hidden = true;
  }

  qrScan.camera(false);
  if (!silent) qrScan.say('Camera off.', null);
  qrScan.report();
}

async function startQrCameraScan(target = JOIN_SCAN) {
  // One camera at a time: a scan for the other target stops.
  if (qrCameraStream && qrScan !== target) stopQrCamera({ silent: true });
  qrScan = target;
  const video = target.video;
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    target.say('This browser gives this page no camera.', false);
    target.report({ source: 'camera', status: 'unsupported' });
    return false;
  }
  if (!(video instanceof HTMLVideoElement)) {
    target.say('The camera could not be started.', false);
    target.report({ source: 'camera', status: 'error' });
    return false;
  }
  if (qrCameraStream) return true;

  warmUpQrReader();
  try {
    qrCameraStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: 'environment' },
    });
  } catch {
    target.say('The camera was not allowed, or there is none.', false);
    target.report({ source: 'camera', status: 'denied' });
    return false;
  }
  // Stopped, or turned to the other target, while the browser asked.
  if (qrScan !== target) {
    for (const t of qrCameraStream.getTracks()) {
      try { t.stop(); } catch {}
    }
    qrCameraStream = null;
    return false;
  }

  try {
    video.srcObject = qrCameraStream;
    video.hidden = false;
    await video.play();
  } catch {
    stopQrCamera({ silent: true });
    target.say('The camera could not be started.', false);
    target.report({ source: 'camera', status: 'error' });
    return false;
  }

  target.camera(true);
  target.say('Point the camera at the QR code on the other screen.', null);

  qrScanTimer = setInterval(async () => {
    if (video.hidden || !qrCameraStream || qrScan !== target) return;
    if (qrScanInFlight) return;
    qrScanInFlight = true;
    try {
      const decoded = await decodeQrFromSource(video, { retryNow: false });
      // Stopped while this frame was being read.
      if (!qrCameraStream || qrScan !== target) return;
      if (decoded.unavailable) {
        stopQrCamera({ silent: true });
        target.say(target.unavailable, false);
        target.report({ source: 'camera', status: 'unavailable' });
        return;
      }
      if (!decoded.raw) return;
      const ok = await target.apply(decoded.raw, 'camera', decoded.engine);
      if (ok && qrScan === target) stopQrCamera({ silent: true });
    } finally {
      qrScanInFlight = false;
    }
  }, 350);

  return true;
}

async function copyText(text) {
  if (!text) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return true;
  }

  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '-9999px';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();

  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {}

  try { ta.remove(); } catch {}
  return ok;
}

/* ---------- Diagnostics (Local Only) ---------- */

let diagnosticsInFlight = false;

function setDiagnosticsText(text) {
  if (diagnosticsEl) diagnosticsEl.textContent = text || '';
  lastDiagnosticsText = text || '';
  if (copyDiagnosticsBtn) copyDiagnosticsBtn.disabled = !lastDiagnosticsText;
}

function sanitizeCandidateStats(c) {
  // MUST NOT expose IP addresses / ports / ICE server URLs.
  if (!c || typeof c !== 'object') return null;
  const out = {};
  if (typeof c.candidateType === 'string') out.candidateType = c.candidateType;
  if (typeof c.protocol === 'string') out.protocol = c.protocol;
  if (typeof c.networkType === 'string') out.networkType = c.networkType;
  if (typeof c.relayProtocol === 'string') out.relayProtocol = c.relayProtocol;
  return Object.keys(out).length ? out : null;
}

// The live statistics: this page, then each device it is connected to, numbered in the order
// of the device list. Never a name, an address or a port.
async function collectDiagnosticsSnapshot(shown) {
  const servers = getIceServers();
  return {
    v: 2,
    ts: new Date().toISOString(),
    page: {
      isSecureContext: !!window.isSecureContext,
      hasDirectoryPicker: typeof window.showDirectoryPicker === 'function',
      protocolVersion: BASE_CAPABILITIES.protocolVersion,
      minProtocolVersion: BASE_CAPABILITIES.minSupported,
      signaling: signalingState(),
      withoutInternet: !!offline,
      cryptoMode: getLocalCryptoMode(),
      iceServersCount: Array.isArray(servers) ? servers.length : 0,
      turnRelayConfigured: hasTurnIceServer(servers),
      epheraRelay: !!relayAvailable,
      iceRelayOnly: !!iceRelayOnly,
      addressHidden: !!hideAddress,
      transfersPaused: !!transfersPaused,
      sendLimitBytesPerSecond: sendPace.bytesPerSecond || null,
      receiveLimitBytesPerSecond: receivePace.bytesPerSecond || null,
    },
    devices: await Promise.all(shown.map((l, i) => linkSnapshot(l, i + 1))),
  };
}

async function linkSnapshot(l, device) {
  const t = l.transport || null;
  const pc = t && t.pc ? t.pc : null;
  const ch = t && t.channel ? t.channel : null;
  const sec = l.getSecurityState();

  const snap = {
    device,
    transportOpen: !!l.transportOpen,
    peerReady: !!l.peerReady,
    route: l.connectionRoute || 'unknown',
    security: sec.key,
    quantumSafe: !!l.pqActive,
    passphraseVerified: !!l.passphraseVerified,
    peerCryptoMode: l.peerCryptoMode,
    peerProtocolVersion: l.peerCapabilities ? l.peerCapabilities.protocolVersion : null,
    peerMinProtocolVersion: l.peerCapabilities ? l.peerCapabilities.minSupported : null,
    capabilitiesCompatible: !!l.capabilitiesCompatible,
    compatibilityReason: l.compatibilityReason,
    pausedByPeer: !!l.peerPaused,
  };

  if (!pc) {
    snap.note = t && t.relay ? 'through Ephera’s relay' : 'no RTCPeerConnection';
    if (ch) {
      snap.channel = {
        readyState: ch.readyState,
        bufferedAmount: typeof ch.bufferedAmount === 'number' ? Math.max(0, Math.floor(ch.bufferedAmount)) : 0,
      };
    }
    return snap;
  }

  snap.pc = {
    iceConnectionState: pc.iceConnectionState || null,
    iceGatheringState: pc.iceGatheringState || null,
    signalingState: pc.signalingState || null,
    connectionState: pc.connectionState || null,
  };

  if (ch) {
    snap.channel = {
      readyState: ch.readyState,
      bufferedAmount: typeof ch.bufferedAmount === 'number' ? Math.max(0, Math.floor(ch.bufferedAmount)) : 0,
    };
  }

  let report = null;
  try {
    report = await pc.getStats();
  } catch {
    snap.note = 'getStats failed';
    return snap;
  }

  const byId = new Map();
  try {
    report.forEach((v) => {
      if (v && typeof v.id === 'string') byId.set(v.id, v);
    });
  } catch {}

  let selectedPair = null;
  try {
    selectedPair = findSelectedCandidatePair(byId);
  } catch {}

  if (selectedPair) {
    const rtt = typeof selectedPair.currentRoundTripTime === 'number' ? selectedPair.currentRoundTripTime : null;

    const selected = {
      state: selectedPair.state || null,
      nominated: selectedPair.nominated === true,
      rttMs: rtt != null ? Math.round(rtt * 1000) : null,
      availableOutgoingBitrate: typeof selectedPair.availableOutgoingBitrate === 'number'
        ? Math.floor(selectedPair.availableOutgoingBitrate)
        : null,
      bytesSent: typeof selectedPair.bytesSent === 'number' ? Math.floor(selectedPair.bytesSent) : null,
      bytesReceived: typeof selectedPair.bytesReceived === 'number' ? Math.floor(selectedPair.bytesReceived) : null,
      localCandidate: null,
      remoteCandidate: null,
    };

    const local = selectedPair.localCandidateId ? byId.get(selectedPair.localCandidateId) : null;
    const remote = selectedPair.remoteCandidateId ? byId.get(selectedPair.remoteCandidateId) : null;
    selected.localCandidate = sanitizeCandidateStats(local);
    selected.remoteCandidate = sanitizeCandidateStats(remote);

    snap.selectedCandidatePair = selected;
  }

  // If present, include a minimal data-channel stat block.
  try {
    for (const v of byId.values()) {
      if (!v || v.type !== 'data-channel') continue;
      if (v.label && v.label !== 'ephera') continue;
      snap.dataChannel = {
        state: v.state || null,
        messagesSent: typeof v.messagesSent === 'number' ? Math.floor(v.messagesSent) : null,
        messagesReceived: typeof v.messagesReceived === 'number' ? Math.floor(v.messagesReceived) : null,
        bytesSent: typeof v.bytesSent === 'number' ? Math.floor(v.bytesSent) : null,
        bytesReceived: typeof v.bytesReceived === 'number' ? Math.floor(v.bytesReceived) : null,
      };
      break;
    }
  } catch {}

  return snap;
}

async function updateDiagnosticsNow() {
  if (!diagnosticsEnabled) return;
  if (diagnosticsInFlight) return;
  diagnosticsInFlight = true;

  const shown = diagnosedLinks();
  const transports = shown.map((l) => l.transport);
  try {
    const snap = await collectDiagnosticsSnapshot(shown);
    // Avoid rendering stats from a stale transport after reconnect, or after they were
    // switched off while these were read.
    if (!diagnosticsEnabled || shown.some((l, i) => l.transport !== transports[i])) return;
    const text = JSON.stringify(snap, null, 2);
    setDiagnosticsText(text);
  } catch {
    // Silent: diagnostics must never affect app behaviour.
  } finally {
    diagnosticsInFlight = false;
  }
}

function startDiagnostics() {
  diagnosticsEnabled = true;
  if (diagnosticsTimer) return;
  setDiagnosticsText('');
  updateDiagnosticsNow().catch(() => {});
  diagnosticsTimer = setInterval(() => {
    updateDiagnosticsNow().catch(() => {});
  }, 1000);
}

function stopDiagnostics() {
  diagnosticsEnabled = false;
  if (diagnosticsTimer) {
    clearInterval(diagnosticsTimer);
    diagnosticsTimer = null;
  }
  diagnosticsInFlight = false;
  setDiagnosticsText('');
}

function getLocalPassphrase() {
  if (!passphraseInput) return null;
  return sanitizePassphrase(passphraseInput.value);
}

function getLocalCryptoMode() {
  return getLocalPassphrase() ? 'passphrase' : 'none';
}

function sendLocalCapabilities(reason = '', to = null) {
  try {
    const capabilities = localCapabilities();
    sendApp('capabilities', capabilities, to);
    if (reason) {
      addActivity('conn', `Sent capabilities (${reason}) v${capabilities.protocolVersion}`);
    } else {
      addActivity('conn', `Sent capabilities v${capabilities.protocolVersion}`);
    }
  } catch {
    // Signaling may be down; caller handles reconnect path.
  }
}

function setSendGateReason(gate) {
  if (!sendGateReasonEl) return;
  const enabled = !!(gate && gate.enabled);
  const text = gate && gate.reason ? gate.reason : '';
  sendGateReasonEl.textContent = enabled ? 'Ready to send' : text;
  sendGateReasonEl.classList.toggle('send-gate-reason-ok', enabled);
  // The warning colour is for something that blocks sending, not for an empty selection.
  sendGateReasonEl.classList.toggle('send-gate-reason-warn', !enabled && !(gate && gate.idle));
}

function setStateChip(el, text, ok) {
  if (!el) return;
  el.textContent = text || '';
  el.classList.remove('state-chip-ok', 'state-chip-warn');
  el.classList.add(ok ? 'state-chip-ok' : 'state-chip-warn');
}

function setPreflightPill(el, ok) {
  if (!el) return;
  el.textContent = ok ? 'Yes' : 'No';
  el.classList.remove('preflight-pill-ok', 'preflight-pill-warn');
  el.classList.add(ok ? 'preflight-pill-ok' : 'preflight-pill-warn');
}

function detectSenderFolderUploadCapable() {
  if (FORCE_NO_FOLDER_UPLOAD) return false;
  if (!folderInput) return false;
  return (
    'webkitdirectory' in folderInput
    || 'directory' in folderInput
    || 'mozdirectory' in folderInput
  );
}

function getPreflightState() {
  const secureContext = !!window.isSecureContext;
  const hasDirectoryPicker = typeof window.showDirectoryPicker === 'function';
  const senderFolderUploadCapable = detectSenderFolderUploadCapable();
  const hasWebRTC = HAS_WEBRTC;
  const hasClipboard = !!(navigator.clipboard && typeof navigator.clipboard.writeText === 'function');
  const folderSaveCapable = secureContext && hasDirectoryPicker;

  let summary = '';
  let fix = '';

  if (!hasWebRTC && relayAvailable) {
    // Stage 46: Tor Browser, and any browser with WebRTC turned off.
    summary = 'Ready through Ephera’s relay (WebRTC is off here)';
    fix = 'This browser has WebRTC turned off, as Tor Browser does: every connection goes through Ephera’s relay, sealed end to end, and your address is never sent to the other device.';
  } else if (!hasWebRTC) {
    summary = 'Blocked: WebRTC unavailable';
    fix = 'This browser has WebRTC turned off, and no relay is available to connect through. Try again later, or use a browser with WebRTC on.';
  } else if (!folderSaveCapable) {
    summary = 'Ready (files arrive as downloads)';
    if (!secureContext) {
      fix = 'Saving into a folder needs a secure page (HTTPS). Use Download when finished.';
    } else {
      fix = 'This browser cannot save into a folder. Use Download when finished, or Chrome or Edge on a computer.';
    }
  } else if (!hasClipboard) {
    summary = 'Core ok (clipboard limited)';
    fix = 'Clipboard API unavailable. Copy actions may require manual selection.';
  } else {
    summary = 'All core capabilities available';
    fix = 'No action needed.';
  }

  return {
    secureContext,
    hasDirectoryPicker,
    senderFolderUploadCapable,
    folderSaveCapable,
    hasWebRTC,
    hasClipboard,
    summary,
    fix,
    overallOk: hasWebRTC || relayAvailable,
    folderSaveHint: folderSaveCapable
      ? ''
      : (!secureContext
        ? 'Folder-save requires HTTPS secure context'
        : 'Folder-save API unavailable in this browser'),
  };
}

function renderPreflight() {
  const pf = getPreflightState();

  setPreflightPill(preflightSecureStateEl, pf.secureContext);
  setPreflightPill(preflightFolderStateEl, pf.folderSaveCapable);
  setPreflightPill(preflightWebrtcStateEl, pf.hasWebRTC);
  setPreflightPill(preflightClipboardStateEl, pf.hasClipboard);

  if (preflightSummaryEl) {
    preflightSummaryEl.textContent = pf.summary;
    preflightSummaryEl.classList.remove('preflight-summary-ok', 'preflight-summary-warn');
    preflightSummaryEl.classList.add(pf.overallOk ? 'preflight-summary-ok' : 'preflight-summary-warn');
  }
  if (preflightFixEl) preflightFixEl.textContent = pf.fix;

  if (pickReceiveFolderBtn) {
    pickReceiveFolderBtn.disabled = !pf.folderSaveCapable;
    pickReceiveFolderBtn.title = pf.folderSaveCapable ? '' : (pf.folderSaveHint || 'Folder-save unavailable');
  }
  if (pickSendFolderBtn) {
    pickSendFolderBtn.disabled = !pf.senderFolderUploadCapable;
    pickSendFolderBtn.title = pf.senderFolderUploadCapable
      ? ''
      : 'Folder upload metadata is unavailable in this browser. Use Choose Files or drag-drop.';
  }

  if (E2E_STATE) {
    E2E_STATE.preflightSecureContext = pf.secureContext;
    E2E_STATE.preflightDirectoryPicker = pf.hasDirectoryPicker;
    E2E_STATE.preflightFolderSaveCapable = pf.folderSaveCapable;
    E2E_STATE.preflightSenderFolderUploadCapable = pf.senderFolderUploadCapable;
    E2E_STATE.preflightWebRTC = pf.hasWebRTC;
    E2E_STATE.preflightClipboard = pf.hasClipboard;
    E2E_STATE.preflightSummary = pf.summary;
    E2E_STATE.preflightFix = pf.fix;
    E2E_STATE.preflightOverall = pf.overallOk;
  }
}

/**
 * Sender-side readiness ladder (room, P2P, peer ready, verified, send).
 * The visible stepper is drawn by renderExperience(); this keeps the
 * automation contract that the E2E suites assert on.
 */
function renderFlowGuide(gate) {
  if (!E2E_STATE) return;
  const g = gate || getPageSendGate();

  const stepDone = [
    !!activeRoomId,
    !!activeRoomId && !!link.transportOpen,
    !!activeRoomId && !!link.transportOpen && link.peerAcceptsFiles(),
    !!activeRoomId
      && !!link.transportOpen
      && link.peerAcceptsFiles()
      && !!link.peerCapabilities
      && !!link.capabilitiesCompatible
      && !!(g && g.modeOk)
      && !!(g && g.passOk),
    !!(g && g.enabled),
  ];

  let activeIndex = stepDone.findIndex((v) => !v);
  if (activeIndex < 0) activeIndex = stepDone.length - 1;
  const allDone = stepDone.every(Boolean);

  E2E_STATE.flowStep = allDone ? 5 : (activeIndex + 1);
  E2E_STATE.flowReady = !!stepDone[4];
}

function renderQuickSummary(gate) {
  if (!E2E_STATE) return;
  const g = gate || getPageSendGate();

  let text = 'Create or join a room to start.';
  if (activeRoomId && !link.transportOpen) {
    text = 'Waiting for P2P connection.';
  } else if (activeRoomId && link.transportOpen && !link.peerAcceptsFiles()) {
    text = 'Waiting for peer ready signal.';
  } else if (activeRoomId && link.transportOpen && (!link.peerCapabilities || !link.capabilitiesCompatible)) {
    text = link.compatibilityReason && link.compatibilityReason !== 'Protocol negotiation pending'
      ? link.compatibilityReason
      : 'Waiting for protocol negotiation.';
  } else if (activeRoomId && link.transportOpen && g && !g.modeOk) {
    text = g.reason || 'Crypto mode mismatch.';
  } else if (activeRoomId && link.transportOpen && g && !g.passOk) {
    text = g.reason || 'Verifying passphrase.';
  } else if (activeRoomId && link.transportOpen && g && g.fileCount < 1) {
    text = 'Choose files or a folder to enable Send.';
  } else if (g && g.enabled) {
    text = 'Ready to send.';
  }

  E2E_STATE.quickSummary = text;
  E2E_STATE.transferAdvancedOpen = !!(transferAdvancedDetailsEl && transferAdvancedDetailsEl.open);
}

function renderTransferBay(gate) {
  const g = gate || getPageSendGate();
  const folderUploadCapable = detectSenderFolderUploadCapable();

  renderSendDropzone(g);

  if (pickSendFolderBtn) {
    pickSendFolderBtn.hidden = !folderUploadCapable;
  }
}

function renderLaunchpad() {
  const signalingOpen = !!(ws && ws.readyState === WebSocket.OPEN);
  const signalingBusy = !!(ws && ws.readyState === WebSocket.CONNECTING);

  const inSession = !!(activeRoomId || link.transportOpen || signalingOpen || signalingBusy);
  if (launchpadHostBtn) launchpadHostBtn.disabled = inSession || !!createRoomBtn.disabled;
  if (launchpadJoinBtn) launchpadJoinBtn.disabled = inSession || !!joinRoomBtn.disabled;
  if (applyInvitePackageBtn) applyInvitePackageBtn.disabled = inSession;
  if (applyJoinInvitePackageBtn) applyJoinInvitePackageBtn.disabled = inSession || !!joinRoomBtn.disabled;
  if (joinWithCodeBtn) joinWithCodeBtn.disabled = inSession || !!joinRoomBtn.disabled;

  const inviteReady = !!buildInvitePackageText();
  if (copyInvitePackageBtn) copyInvitePackageBtn.disabled = !inviteReady;
  if (showInviteQrBtn) showInviteQrBtn.disabled = !inviteReady;
  if (scanQrImageBtn) scanQrImageBtn.disabled = inSession;
  const cameraScanSupported = !!(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
  if (startQrCameraBtn) {
    startQrCameraBtn.disabled = inSession || !cameraScanSupported || !!qrCameraStream;
    startQrCameraBtn.hidden = !!qrCameraStream;
  }
  if (stopQrCameraBtn) {
    stopQrCameraBtn.disabled = !qrCameraStream;
    stopQrCameraBtn.hidden = !qrCameraStream;
  }

  if (E2E_STATE) E2E_STATE.invitePackageReady = inviteReady;
}

function getLocalOnboardingRole() {
  if (!activeRoomId) return 'none';
  if (isLocalRoomOwner()) return 'owner';
  if (localRoomRole === 'peer' || localRoomRole === 'owner') return 'peer';
  return 'pending';
}

function renderRoleOnboardingHint(gate) {
  const g = gate || getPageSendGate();
  const role = getLocalOnboardingRole();

  let text = 'Role hint: create a room to become owner, or join as peer.';
  if (role === 'owner' && !link.transportOpen) {
    text = 'Owner hint: share the join link/key and wait for peer connection.';
  } else if (role === 'peer' && !link.transportOpen) {
    text = 'Peer hint: joined room, waiting for owner offer.';
  } else if (role === 'owner' && link.transportOpen && !link.peerAcceptsFiles()) {
    text = 'Owner hint: ask the other device to choose how to receive files.';
  } else if (role === 'peer' && link.transportOpen && !link.peerAcceptsFiles()) {
    text = 'Peer hint: set your receive mode, then wait for owner send.';
  } else if ((role === 'owner' || role === 'peer') && link.transportOpen && (!link.peerCapabilities || !link.capabilitiesCompatible)) {
    const base = role === 'owner'
      ? 'Owner hint: protocol/crypto gate must pass before sending.'
      : 'Peer hint: protocol/crypto verification in progress.';
    text = link.compatibilityReason && link.compatibilityReason !== 'Protocol negotiation pending'
      ? `${base} ${link.compatibilityReason}`
      : base;
  } else if (role === 'owner' && g && g.enabled) {
    text = 'Owner hint: ready to send. You can rotate key or close room.';
  } else if (role === 'peer' && g && g.enabled) {
    text = 'Peer hint: ready to send.';
  } else if (role === 'owner' && g && g.fileCount < 1) {
    text = 'Owner hint: choose files to send.';
  } else if (role === 'peer' && g && g.fileCount < 1) {
    text = 'Peer hint: choose files to send.';
  } else if (role === 'pending') {
    text = 'Role hint: waiting for room authority sync.';
  }

  if (roleOnboardingHintEl) {
    roleOnboardingHintEl.textContent = text;
    const ok = text.toLowerCase().includes('ready to send');
    roleOnboardingHintEl.classList.toggle('onboarding-hint-ok', ok);
    roleOnboardingHintEl.classList.toggle('onboarding-hint-warn', !ok);
  }

  if (E2E_STATE) {
    E2E_STATE.onboardingHint = text;
    E2E_STATE.onboardingRole = role;
  }
}

// "room owner: …" or "this device: …", where a device's id is kept as it is in every language.
function authorityPart(label, peerId, inRoom) {
  const part = document.createElement('span');
  if (!peerId) {
    part.textContent = `${label}: ${inRoom ? 'pending' : 'none'}`;
    return part;
  }
  const id = document.createElement('span');
  id.translate = false;
  id.textContent = shortPeerId(peerId);
  part.append(`${label}: `, id);
  return part;
}

function renderRoomAuthority() {
  const inRoom = !!activeRoomId;
  const owner = isLocalRoomOwner();
  const role = inRoom
    ? (owner ? 'owner' : (localRoomRole === 'owner' || localRoomRole === 'peer' ? localRoomRole : 'pending'))
    : 'none';
  if (roomAuthorityEl) {
    roomAuthorityEl.replaceChildren(`role: ${role}`, ' · ', authorityPart('room owner', roomOwnerPeerId, inRoom),
      ' · ', authorityPart('this device', localPeerId, inRoom));
  }

  const canControl = !!(inRoom && owner && ws && ws.readyState === WebSocket.OPEN);
  if (rotateRoomKeyBtn) rotateRoomKeyBtn.disabled = !canControl;
  if (closeRoomBtn) closeRoomBtn.disabled = !canControl;

  if (stateOwnerEl) {
    if (!inRoom) {
      setStateChip(stateOwnerEl, 'role: none', false);
    } else if (owner) {
      setStateChip(stateOwnerEl, 'role: owner', true);
    } else if (role === 'peer') {
      setStateChip(stateOwnerEl, 'role: peer', true);
    } else {
      setStateChip(stateOwnerEl, 'role: pending', false);
    }
  }
}

function updateAuthorityStateForE2E() {
  if (!E2E_STATE) return;
  E2E_STATE.peerId = localPeerId || null;
  E2E_STATE.roomOwnerPeerId = roomOwnerPeerId || null;
  if (activeRoomId) {
    E2E_STATE.localRole = isLocalRoomOwner() ? 'owner' : (localRoomRole === 'owner' || localRoomRole === 'peer' ? localRoomRole : 'peer');
  } else {
    E2E_STATE.localRole = 'none';
  }
}

function applyRoomAuthorityFromMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;

  let changed = false;
  const t = typeof msg.type === 'string' ? msg.type : '';
  const canSetLocalPeerId = t === 'room-created' || t === 'room-joined';

  if (canSetLocalPeerId) {
    const nextPeerId = sanitizePeerId(msg.peerId);
    if (nextPeerId && nextPeerId !== localPeerId) {
      localPeerId = nextPeerId;
      changed = true;
    }
  }

  if (Object.prototype.hasOwnProperty.call(msg, 'roomOwnerPeerId')) {
    const nextOwner = sanitizePeerId(msg.roomOwnerPeerId);
    const normalizedOwner = nextOwner || null;
    if (normalizedOwner !== roomOwnerPeerId) {
      roomOwnerPeerId = normalizedOwner;
      changed = true;
    }
  }

  if (canSetLocalPeerId && typeof msg.role === 'string') {
    const normalizedRole = msg.role === 'owner' ? 'owner' : (msg.role === 'peer' ? 'peer' : null);
    if (normalizedRole && normalizedRole !== localRoomRole) {
      localRoomRole = normalizedRole;
      changed = true;
    }
  }

  if (activeRoomId) {
    const inferredRole = isLocalRoomOwner() ? 'owner' : 'peer';
    if (inferredRole !== localRoomRole) {
      localRoomRole = inferredRole;
      changed = true;
    }
  }

  if (changed) {
    updateAuthorityStateForE2E();
    renderRoomAuthority();
  }
  return changed;
}

let dashboardRequested = defaultDashboardView;

// --- The landing page, fetched when it is first shown ---
//
// The landing page's HTML is part of index.html, but what makes it work is a script of its
// own (landing-react/). A visit that starts on the dashboard, a join link above all, never
// fetches that unless "About Ephera" is pressed. On a visit that starts on the landing page,
// preloader-boot.js has already asked the browser for the file, so the request made here
// picks that up: there is no second fetch. Once the script has taken the HTML over, it marks
// the root data-ready.
//
// Some browsers keep a module that could not be fetched as failed under its address for as
// long as the page lives; newer ones fetch it again. Every further attempt here uses an
// address of its own, which works with both.
const LANDING_SCRIPT = 'landing-react/landing-react.js';
const LANDING_MOUNT_WAIT_MS = 3000;
const LANDING_RETRY_DELAY_MS = 1500;
let landingLoad = null;
let landingAttempts = 0;

function landingMounted() {
  return !!document.querySelector('#landing-react-root[data-ready]');
}

// Resolves true once the landing page works and false when it could not be fetched. Never
// rejects. A failed fetch is not kept: asking again tries again.
function ensureLandingLoaded() {
  if (landingMounted()) return Promise.resolve(true);
  if (landingLoad) return landingLoad;

  landingLoad = new Promise((resolve) => {
    const script = document.createElement('script');
    script.type = 'module';
    script.src = landingAttempts === 0 ? LANDING_SCRIPT : `${LANDING_SCRIPT}?attempt=${landingAttempts}`;
    landingAttempts += 1;
    script.onerror = () => {
      landingLoad = null;
      try { script.remove(); } catch {}
      resolve(false);
    };
    script.onload = () => {
      // The script has run. The page is ready a moment later.
      if (landingMounted()) {
        resolve(true);
        return;
      }
      const root = document.getElementById('landing-react-root');
      if (!root) {
        resolve(false);
        return;
      }
      let timer = null;
      const observer = new MutationObserver(() => {
        if (!landingMounted()) return;
        observer.disconnect();
        clearTimeout(timer);
        resolve(true);
      });
      timer = setTimeout(() => {
        observer.disconnect();
        resolve(landingMounted());
      }, LANDING_MOUNT_WAIT_MS);
      observer.observe(root, { attributes: true, attributeFilter: ['data-ready'] });
    };
    document.head.appendChild(script);
  });
  return landingLoad;
}

// A visit that starts on the landing page: fetch it now, and once more if that fails. The
// intro stays in front until it is there (preloader.js).
if (!defaultDashboardView) {
  ensureLandingLoaded().then((loaded) => {
    if (!loaded) setTimeout(() => { ensureLandingLoaded(); }, LANDING_RETRY_DELAY_MS);
  });
}

function scrollViewportToTop() {
  try {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch {
    try { window.scrollTo(0, 0); } catch {}
  }
}

// The browser's own bar takes the colour of the page under it: the landing page is dark, and
// the app follows the device.
const themeColorEl = document.querySelector('meta[name="theme-color"]');
const lightDevice = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: light)') : null;
function syncThemeColor() {
  if (!themeColorEl) return;
  const light = !!(lightDevice && lightDevice.matches) && document.body.classList.contains('body-shell-dashboard');
  themeColorEl.content = light ? '#faf9f6' : '#050b14';
}
if (lightDevice && typeof lightDevice.addEventListener === 'function') lightDevice.addEventListener('change', syncThemeColor);

function renderShellView({ inRoom = false, channelLive = false, signalingOpen = false } = {}) {
  const dashboardVisible = !!(dashboardRequested || inRoom || channelLive || signalingOpen);
  const landingVisible = !dashboardVisible;
  const canReturnToLanding = !!(dashboardVisible && !inRoom && !channelLive && !signalingOpen);

  if (appRootEl) {
    appRootEl.classList.toggle('app-shell-landing', landingVisible);
    appRootEl.classList.toggle('app-shell-dashboard', dashboardVisible);
  }
  try {
    document.body.classList.toggle('body-shell-landing', landingVisible);
    document.body.classList.toggle('body-shell-dashboard', dashboardVisible);
  } catch {}
  syncThemeColor();
  if (landingShellEl) landingShellEl.hidden = !landingVisible;
  if (dashboardShellEl) dashboardShellEl.hidden = !dashboardVisible;
  // From here on, the two lines above decide what is seen (preloader-boot.js).
  document.documentElement.classList.remove('ephera-opens-dashboard');

  for (let i = 0; i < returnLandingEls.length; i++) {
    returnLandingEls[i].hidden = !canReturnToLanding;
  }

  if (E2E_STATE) {
    E2E_STATE.shellView = dashboardVisible ? 'dashboard' : 'landing';
  }
  syncNearby();
  if (canReturnToLanding) prefetchForOffline();

  return dashboardVisible;
}

function requestDashboardView() {
  dashboardRequested = true;
  renderProductMode(getPageSendGate());
  scrollViewportToTop();
}

// The landing page is not shown while there is a room: the dashboard is where that is.
function landingViewBlocked() {
  const signalingOpen = !!(ws && ws.readyState === WebSocket.OPEN);
  const inRoom = !!activeRoomId;
  const channelLive = !!(inRoom && link.transportOpen);
  return inRoom || channelLive || signalingOpen;
}

async function requestLandingView() {
  if (landingViewBlocked()) return;

  if (!landingMounted()) {
    // This visit started on the dashboard, so the landing page has to be fetched first. The
    // dashboard stays in place until it is there.
    for (const el of returnLandingEls) {
      el.disabled = true;
      el.setAttribute('aria-busy', 'true');
    }
    const loaded = await ensureLandingLoaded();
    for (const el of returnLandingEls) {
      el.disabled = false;
      el.removeAttribute('aria-busy');
    }
    if (!loaded) {
      setStatus('Could not open the About page. Check the connection and try again.');
      return;
    }
    // A room may have been created or joined while it was on its way.
    if (landingViewBlocked()) return;
  }

  dashboardRequested = false;
  renderProductMode(getPageSendGate());
  scrollViewportToTop();
}

function renderProductMode(gate) {
  const g = gate || getPageSendGate();
  const signalingOpen = !!(ws && ws.readyState === WebSocket.OPEN);
  const inRoom = !!activeRoomId;
  const channelLive = !!(inRoom && link.transportOpen);
  const cockpitReady = !!(
    channelLive
    && link.peerAcceptsFiles()
    && link.peerCapabilities
    && link.capabilitiesCompatible
    && g
    && g.modeOk
    && g.passOk
  );

  let mode = 'onboarding';
  if (inRoom && !link.transportOpen) mode = 'session';
  else if (channelLive && !cockpitReady) mode = 'channel';
  else if (cockpitReady) mode = 'cockpit';

  renderShellView({ inRoom, channelLive, signalingOpen });

  if (appRootEl) {
    appRootEl.classList.remove('app-mode-onboarding', 'app-mode-session', 'app-mode-channel', 'app-mode-cockpit');
    appRootEl.classList.add(`app-mode-${mode}`);
  }

  if (E2E_STATE) E2E_STATE.productMode = mode;
  return mode;
}

/* ---------- Guided experience (what the person actually sees) ---------- */

function showNotice({ tone = 'warn', title = '', text = '' } = {}) {
  if (!noticeEl) return;
  const body = typeof text === 'string' ? text.trim() : '';
  const head = typeof title === 'string' ? title.trim() : '';
  if (!body && !head) {
    clearNotice();
    return;
  }
  noticeEl.dataset.tone = tone === 'error' || tone === 'info' ? tone : 'warn';
  if (noticeTitleEl) noticeTitleEl.textContent = head;
  if (noticeTextEl) noticeTextEl.textContent = body;
  noticeEl.hidden = false;
  if (E2E_STATE) E2E_STATE.notice = head || body;
}

function clearNotice() {
  if (!noticeEl) return;
  noticeEl.hidden = true;
  if (noticeTitleEl) noticeTitleEl.textContent = '';
  if (noticeTextEl) noticeTextEl.textContent = '';
  if (E2E_STATE) E2E_STATE.notice = '';
}

/**
 * Turn a signaling failure into something a person can act on.
 * The raw server message stays in the status line (and the activity log).
 */
function describeRoomFailure(message, { creating = false, code = false } = {}) {
  const raw = typeof message === 'string' ? message : '';
  if (code && raw === 'Join unavailable') {
    return {
      title: 'No room has that code',
      text: 'Check the digits with the other device. A code works once, and only while its room is waiting, so ask for a new one if it was already used.',
    };
  }
  if (raw === 'Join unavailable') {
    return {
      title: 'Could not join that room',
      text: 'The invite may be mistyped or out of date, the room may have been closed, or two devices may already be in it. Ask for a fresh invite and try again.',
    };
  }
  if (raw === 'Room already exists') {
    return {
      title: 'That room ID is already in use',
      text: 'Create the room again to get a new random ID.',
    };
  }
  if (raw.startsWith('Too many')) {
    return {
      title: 'Too many attempts',
      text: 'The server is asking this network to slow down. Wait half a minute and try again.',
    };
  }
  if (raw === 'Server busy') {
    return {
      title: 'The server is full right now',
      text: 'Too many rooms are open at once. Try again in a minute.',
    };
  }
  if (raw === 'Invalid roomId' || raw === 'Invalid roomJoinKey' || raw === 'roomId required') {
    return {
      title: creating ? 'Could not create the room' : 'That invite is not valid',
      text: 'Room IDs and join keys may only contain letters, numbers, hyphens and underscores. Paste the invite again, exactly as it was sent.',
    };
  }
  if (raw === 'Signaling error' || raw === 'Signaling closed') {
    return {
      title: 'Could not reach the Ephera server',
      text: 'Check your internet connection and try again. Nothing was sent.',
    };
  }
  return {
    title: creating ? 'Could not create the room' : 'Could not join the room',
    text: raw || 'Something went wrong. Try again.',
  };
}

function hasLiveTransfers() {
  return liveTransferCount > 0 || links.some((l) => l.hasUnconfirmedOutbound());
}

/* ---------- Direct or through a relay (client/route.js) ---------- */

// The pair ICE settles on can change in the first seconds, and later when a network does:
// read when the connection opens, 1.5 and 5 seconds after that, then every 15 seconds.
const ROUTE_PROBE_DELAYS_MS = [1500, 3500];
const ROUTE_RECHECK_MS = 15000;

// Stage 32: a code both screens show while two devices are connected. It is worked out from
// the certificates of their connection (transport.js certificates), so whoever introduced
// them cannot sit in between without the codes differing. Forty bits: on a direct connection
// a middleman has to give the joining device a certificate before it learns that device's,
// so it can only search one side, for one particular code in about a trillion; through
// Ephera's relay (Stage 43) a commitment leaves it no side to search (client/relay.js).
const SECURITY_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// `code` is what people compare by eye. `digest` is all 256 bits, for the QR code that a
// camera compares (Stage 38): no certificate search gets anywhere near that.
async function deriveSecurityCode(certificates) {
  if (!certificates) return { code: '', digest: '' };
  // Sorted, so that both devices hash the same text.
  const material = _enc.encode(`ephera-security-code-v1\n${[certificates.local, certificates.remote].sort().join('\n')}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', material));
  let bits = 0;
  let held = 0;
  let code = '';
  for (const byte of digest.subarray(0, 5)) {
    bits = (bits << 8) | byte;
    held += 8;
    while (held >= 5) {
      held -= 5;
      code += SECURITY_CODE_ALPHABET[(bits >> held) & 31];
    }
    bits &= (1 << held) - 1;
  }
  return { code: `${code.slice(0, 4)} ${code.slice(4)}`, digest: base64Url(digest) };
}

function renderSecurityCode(code) {
  // With several devices, each line of the device list shows its own code instead.
  if (securityCodeEl) securityCodeEl.hidden = !code || (multiDevice() && links.length > 1);
  if (securityCodeValueEl) securityCodeValueEl.textContent = code;
  // The same 40 bits as four words, for a call (client/spoken-code.js).
  const words = spokenCode(code, SECURITY_CODE_ALPHABET).join(' ');
  if (securityWordsEl) securityWordsEl.hidden = !words || !securityCodeEl || securityCodeEl.hidden;
  if (securityWordsValueEl) securityWordsValueEl.textContent = words;
  if (E2E_STATE) {
    E2E_STATE.securityCode = code;
    E2E_STATE.securityWords = words;
  }
  renderSecurityCheck();
}

function getGuide(g, security) {
  const inRoom = !!activeRoomId;
  const staged = Array.isArray(pendingOutboundEntries) ? pendingOutboundEntries.length : 0;

  if (offline && !link.transportOpen) return getOfflineGuide();
  if (!inRoom) {
    if (serverUnreachable()) {
      return {
        title: navigator.onLine === false ? 'No internet. You can still connect.' : 'Ephera’s server cannot be reached. You can still connect.',
        detail: 'Put both devices on the same Wi\u2011Fi, or one on the other’s hotspot, and use Connect without internet below.',
      };
    }
    return {
      title: 'Connect another device',
      detail: 'Create a room on one device and open the invite on the other. What you send, say or show goes straight between the two browsers and is never stored on a server.',
    };
  }

  if (!link.transportOpen) {
    if (link.linkRecoveryActive) {
      const paused = link.outboundResumables.size + link.inboundPartials.size;
      return {
        title: 'Connection lost. Reconnecting…',
        detail: paused > 0
          ? 'Keep this page open on both devices. The transfer that was running continues from where it stopped once they are connected again.'
          : 'Keep this page open on both devices. They connect again by themselves, for up to two minutes.',
      };
    }
    if (link.transport) {
      return {
        title: 'Connecting the two devices…',
        detail: link.connectSlow
          ? 'This is taking longer than usual. Strict firewalls, VPNs and some mobile networks block direct connections. If it does not connect, try a different network on one of the devices.'
          : 'Finding a direct route between the two browsers. This normally takes a few seconds.',
      };
    }
    if (isInitiator) {
      return {
        title: 'Invite the other device',
        detail: 'Read the join code out, send the invite link, or let the other device scan the QR code. This page connects by itself as soon as they join. Keep this tab open.',
      };
    }
    return {
      title: 'Joined. Waiting for the other device…',
      detail: 'The connection starts as soon as the device that created the room is online. Keep this tab open.',
    };
  }

  if (!link.peerCapabilities) {
    return { title: 'Connected. Checking compatibility…', detail: 'Making sure both devices speak the same version of the transfer protocol.' };
  }
  if (!link.capabilitiesCompatible) {
    return {
      title: 'These two devices cannot talk to each other yet',
      detail: 'They run different versions of Ephera. Reload the page on both.',
    };
  }

  if (security.key === 'code') {
    return {
      title: 'Connected. Checking the join code…',
      detail: 'Both devices show that they hold the same code, without sending it anywhere. This takes a moment.',
    };
  }
  if (security.key === 'needed') {
    return {
      title: 'Enter the passphrase',
      detail: 'This room is protected by a passphrase. Type it into the Passphrase box below. It was sent to you with the invite, or separately by the person who created the room.',
    };
  }
  if (security.key === 'peer-missing') {
    return {
      title: 'Waiting for the other device to enter the passphrase',
      detail: 'Give them the passphrase shown below. Sending stays locked until both devices have the same one.',
    };
  }
  if (security.key === 'mismatch') {
    return {
      title: 'The passphrases do not match',
      detail: 'Check that both devices have exactly the same passphrase, including every dash. Sending stays locked until they match.',
    };
  }
  if (security.key === 'checking') {
    return { title: 'Connected. Checking the passphrase…', detail: 'Proving that both devices hold the same passphrase before anything is sent.' };
  }

  // Stage 33: a batch waiting for an answer, on either device.
  const asked = link.countPendingInboundOffers();
  if (asked > 0) {
    return {
      title: asked === 1 ? 'Files are waiting for your answer' : `${asked} batches of files are waiting for your answer`,
      detail: 'The other device wants to send files. See what they are under Transfers, then accept or decline.',
    };
  }
  const waiting = link.countWaitingOutboundOffers();
  if (waiting > 0 && !hasLiveTransfers()) {
    return {
      title: 'Waiting for the other device to accept',
      detail: 'It sees the names and sizes of the files, with small pictures of the images, and accepts or declines them. Nothing is sent before it accepts.',
    };
  }

  if (hasLiveTransfers() || link.outboundOffers.size > waiting) {
    return {
      title: 'Transferring…',
      detail: 'Keep this tab open on both devices until every file shows as delivered. If the connection drops, a file continues from where it stopped once the two devices are connected again.',
    };
  }

  if (g && g.enabled) {
    return {
      title: staged === 1 ? 'Ready to send 1 file' : `Ready to send ${staged} files`,
      detail: link.peerSupportsOffers()
        ? 'Press Send. The other device sees what is coming and accepts it, then the files go straight there.'
        : 'Press Send. The files go straight to the other device.',
    };
  }

  if (staged > 0 && !link.peerAcceptsFiles()) {
    return {
      title: 'Waiting for the other device',
      detail: 'They need to choose what to do with incoming files, in the Receive box on their screen. Send unlocks as soon as they do.',
    };
  }

  if (link.peerReady) {
    return {
      title: sessionFinishedTransfers > 0 ? 'Done. Send more, or leave the room' : 'The other device is ready',
      detail: 'Choose the files you want to send, then press Send.',
    };
  }

  if (localReady) {
    return {
      title: sessionFinishedTransfers > 0 ? 'Done. Ready for more' : 'Ready to receive',
      detail: 'Waiting for the other device to send. Files appear under Transfers as they arrive.',
    };
  }

  return {
    title: 'Connected. Who is sending?',
    detail: 'To receive, choose what happens to incoming files in the Receive box. To send, choose files in the Send box; the other device then picks where they go.',
  };
}

function setStepState(el, { done = false, active = false } = {}) {
  if (!el) return;
  el.classList.toggle('is-done', !!done);
  el.classList.toggle('is-active', !done && !!active);
  if (!done && active) el.setAttribute('aria-current', 'step');
  else el.removeAttribute('aria-current');
}

function setChip(el, text, tone = '') {
  if (!el) return;
  el.textContent = text || '';
  if (tone) el.dataset.tone = tone;
  else delete el.dataset.tone;
}

function renderExperience(gate) {
  const g = gate || getPageSendGate();
  const signalingOpen = !!(ws && ws.readyState === WebSocket.OPEN);
  const inRoom = !!activeRoomId;
  const security = link.getSecurityState();
  const verified = link.isSessionVerified(security);
  const guide = getGuide(g, security);

  // Guide
  if (guideTitleEl && englishText(guideTitleEl) !== guide.title) guideTitleEl.textContent = guide.title;
  if (guideDetailEl && englishText(guideDetailEl) !== guide.detail) guideDetailEl.textContent = guide.detail;
  // What a relay is gets a sentence only where one can be used.
  if (footerRelayEl) footerRelayEl.hidden = !relayAvailable && !hasTurnIceServer(getIceServers());

  // Stepper
  const steps = [
    [stepRoomEl, inRoom],
    [stepConnectEl, inRoom && link.transportOpen],
    [stepVerifyEl, verified],
    [stepTransferEl, verified && sessionFinishedTransfers > 0 && !hasLiveTransfers()],
  ];
  let activeIndex = steps.findIndex(([, done]) => !done);
  if (activeIndex < 0) activeIndex = steps.length - 1;
  for (let i = 0; i < steps.length; i++) {
    setStepState(steps[i][0], { done: steps[i][1], active: i === activeIndex });
  }

  // Connection pill
  let pillState = 'offline';
  let pillLabel = 'Not connected';
  let pillMeta = 'Start a room or join one';
  if (inRoom && !link.transportOpen) {
    pillState = 'waiting';
    pillLabel = link.transport ? 'Connecting…' : (isInitiator ? 'Waiting for the other device' : 'Waiting for the host');
    pillMeta = signalingOpen ? 'Room is open' : 'Reconnecting to the server…';
    if (link.linkRecoveryActive) {
      pillLabel = 'Reconnecting…';
      pillMeta = signalingOpen ? 'The room is still open' : 'Reconnecting to the server…';
    }
  } else if (link.transportOpen && !verified) {
    pillState = security.key === 'needed' || security.key === 'mismatch' ? 'trouble' : 'checking';
    pillLabel = 'Connected';
    pillMeta = security.key === 'needed' ? 'Passphrase needed' : 'Checking security…';
  } else if (link.transportOpen) {
    pillState = security.key === 'verified' ? 'secure' : 'open';
    // Said only when it is known: a relayed session is not a direct one.
    pillLabel = link.connectionRoute === 'relay'
      ? (hideAddress || !HAS_WEBRTC ? 'Connected, your address hidden' : 'Connected through a relay')
      : (link.connectionRoute === 'direct' ? 'Connected directly' : 'Connected');
    pillMeta = security.key === 'verified'
      ? 'Encrypted with your passphrase'
      : (security.key === 'sealed' ? 'Encrypted, no passphrase set' : 'No passphrase set');
  }
  // Stage 34: with several devices, the pill speaks for all of them.
  const open = links.filter((l) => l.transportOpen);
  if (multiDevice() && links.length > 1 && open.length > 0) {
    const states = open.map((l) => l.getSecurityState());
    const allVerified = open.every((l, i) => l.isSessionVerified(states[i]));
    const allSecure = states.every((st) => st.key === 'verified');
    const allSealed = states.every((st) => st.key === 'verified' || st.key === 'sealed');
    pillState = !allVerified ? 'checking' : (allSecure ? 'secure' : 'open');
    pillLabel = open.length === 1 ? 'Connected to 1 device' : `Connected to ${open.length} devices`;
    pillMeta = !allVerified
      ? 'Checking security…'
      : (allSecure ? 'Encrypted with your passphrase' : (allSealed ? 'Encrypted, no passphrase set' : 'No passphrase set'));
  }
  // Stage 36: without the server.
  if (offline && !link.transportOpen) {
    pillState = 'waiting';
    const connecting = offline.step === 'connecting' || (!offline.first && offline.step === 'code');
    pillLabel = link.linkRecoveryActive ? 'Reconnecting…' : (connecting ? 'Connecting…' : 'Not connected');
    pillMeta = 'Without internet';
  } else if (offline && (pillState === 'secure' || pillState === 'open')) {
    pillLabel = 'Connected without internet';
  } else if (!inRoom && !offline && serverUnreachable()) {
    pillState = 'trouble';
    pillLabel = navigator.onLine === false ? 'No internet' : 'Server unreachable';
    pillMeta = 'Connect without internet below';
  }
  if (connPillEl) connPillEl.dataset.state = pillState;
  if (productSignalLabelEl) productSignalLabelEl.textContent = pillLabel;
  if (productSignalMetaEl) productSignalMetaEl.textContent = pillMeta;

  // Which cards are on screen
  if (connectStageEl) {
    connectStageEl.hidden = inRoom || !!offline;
    // With no way to the server, connecting without it comes first.
    connectStageEl.dataset.noServer = String(!inRoom && serverUnreachable());
  }
  renderOffline();
  // Stage 34: a host with a device connected invites the next one into the seat it added.
  const inviting = isInitiator && anyLinkOpen() && multiDevice();
  if (inviteCardEl) {
    inviteCardEl.hidden = !(inRoom && isInitiator && (inviting
      ? seatFree()
      : (!link.transportOpen && !link.linkRecoveryActive)));
  }
  if (inviteEyebrowEl) inviteEyebrowEl.textContent = inviting ? 'Share this with the next device' : 'Share this with the other device';
  if (withdrawSeatBtn) withdrawSeatBtn.hidden = !inviting;
  // Once a device is connecting, the code has done its part.
  if (joinCodeBoxEl) joinCodeBoxEl.hidden = joinCodesUsable === false || (inviting ? !seatFree() : !!link.transport);
  if (securityCardEl) securityCardEl.hidden = !inRoom;
  if (transferSection) transferSection.hidden = !(anyLinkOpen() || (inRoom && anyLinkRecovering()));
  if (liveSoonEl) liveSoonEl.hidden = !!transferSection && !transferSection.hidden;
  if (sealedCardEl) sealedCardEl.hidden = !!connectStageEl && connectStageEl.hidden;
  if (cardPairEl) cardPairEl.hidden = [sealedCardEl, liveSoonEl].every((card) => !card || card.hidden);

  if (inviteChipEl) {
    const label = inviting ? 'Waiting for the next device' : (link.transport ? 'Connecting…' : 'Waiting for them to join');
    if (inviteChipEl.lastChild && inviteChipEl.lastChild.nodeType === 3) inviteChipEl.lastChild.nodeValue = label;
  }
  if (invitePassphraseNoteEl) {
    const included = !!(includePassphraseLinkInput && includePassphraseLinkInput.checked);
    invitePassphraseNoteEl.textContent = included
      ? 'Anyone who gets this link can join and decrypt. Send it only through a channel you trust.'
      : 'Without it, the other device is asked for the passphrase below. Sending the link and the passphrase through two different apps is the safest option.';
  }

  // Encryption card
  setChip(securityChipEl, security.label, security.tone);
  if (securityCardEl) {
    const attention = security.key === 'needed' || security.key === 'mismatch';
    if (attention) securityCardEl.dataset.attention = 'true';
    else delete securityCardEl.dataset.attention;

    // Bring the box to the person once, when it first becomes the blocker.
    if (security.key === 'needed' && !securityPromptShown) {
      securityPromptShown = true;
      try {
        if (passphraseInput && !IS_E2E) passphraseInput.focus({ preventScroll: false });
      } catch {}
    }
    if (security.key !== 'needed') securityPromptShown = false;

    // Verified: nothing is left to do in this card, so it folds to one line until the
    // person opens it. In every other state it is open.
    const foldable = security.key === 'verified';
    if (!foldable) securityExpanded = false;
    const folded = foldable && !securityExpanded;
    if (folded) securityCardEl.dataset.compact = 'true';
    else delete securityCardEl.dataset.compact;
    if (securityToggleEl) {
      securityToggleEl.hidden = !foldable;
      securityToggleEl.textContent = folded ? 'Details' : 'Hide';
      securityToggleEl.setAttribute('aria-expanded', String(!folded));
    }
  }
  if (securityCopyEl) {
    let copy = 'Files are encrypted on this device with this passphrase before they leave it. Both devices need the same one.';
    if (security.key === 'needed') copy = 'The other device encrypts with a passphrase. Enter the same one here to unlock the transfer.';
    else if (security.key === 'plain' || security.key === 'off') copy = 'No passphrase is set. Files still travel over WebRTC’s built-in encryption, but a passphrase adds protection that does not depend on the server.';
    else if (security.key === 'verified') copy = 'Both devices proved they hold the same passphrase. Every file is encrypted with it before it leaves this device.';
    else if (security.key === 'sealed') copy = 'No passphrase is set, yet every file is still encrypted on this device before it leaves, with keys the two devices agreed just now. Compare the security code to be sure nobody is in between, or add a passphrase.';
    if (englishText(securityCopyEl) !== copy) securityCopyEl.textContent = copy;
  }
  // Stage 37: said only once every connected device has agreed the quantum-safe keys.
  if (securityPqEl) {
    const connected = multiDevice() ? links.filter((l) => l.transportOpen) : [link];
    securityPqEl.hidden = !(connected.length > 0 && connected.every((l) => l.transportOpen && l.pqAgreed));
  }

  // Receive card
  const receiveState = getReceiveDestinationState();
  setChip(receiveChipEl, receiveState.ready ? 'Ready' : 'Not ready', receiveState.ready ? 'ok' : '');
  if (pickReceiveFolderBtn) pickReceiveFolderBtn.setAttribute('aria-pressed', String(receiveState.ready && receiveState.mode === 'saved'));
  if (readyDownloadBtn) readyDownloadBtn.setAttribute('aria-pressed', String(receiveState.ready && receiveState.mode === 'download'));
  if (readyDiscardBtn) readyDiscardBtn.setAttribute('aria-pressed', String(receiveState.ready && receiveState.mode === 'discard'));
  if (readyDownloadCopyEl) {
    const copy = `Works in every browser. Files are held in memory until complete, up to ${formatBytes(downloadBudget.limitBytes)} at a time.`;
    if (englishText(readyDownloadCopyEl) !== copy) readyDownloadCopyEl.textContent = copy;
  }
  if (receiveCopyEl) {
    const pf = getPreflightState();
    const when = askEachBatch
      ? 'Choose where files sent to this device go, now or when the other device offers them. You see each batch first and accept or decline it.'
      : 'Choose where files sent to this device go. Batches are then accepted without asking.';
    const copy = pf.folderSaveCapable
      ? when
      : `${when} This browser cannot write straight into a folder, so files are downloaded when they finish.`;
    if (englishText(receiveCopyEl) !== copy) receiveCopyEl.textContent = copy;
  }

  // Send card
  const staged = Array.isArray(pendingOutboundEntries) ? pendingOutboundEntries.length : 0;
  if (g && g.enabled) setChip(sendChipEl, 'Ready', 'ok');
  else if (verified && link.peerAcceptsFiles()) setChip(sendChipEl, 'Choose files', '');
  else setChip(sendChipEl, 'Locked', 'wait');
  if (sendFileBtn) {
    let label = staged > 1 ? `Send ${staged} files` : (staged === 1 ? 'Send 1 file' : 'Send');
    // Stage 34: and to how many, when it is more than one.
    const targets = multiDevice() ? sendTargets().length : 0;
    if (targets > 1) label += ` to ${targets} devices`;
    if (englishText(sendFileBtn) !== label) sendFileBtn.textContent = label;
  }

  if (E2E_STATE) {
    E2E_STATE.guideTitle = guide.title;
    E2E_STATE.securityState = security.key;
  }
}

if (securityToggleEl) {
  securityToggleEl.addEventListener('click', () => {
    securityExpanded = !securityExpanded;
    renderExperience();
  });
}

function resetRoomAuthority() {
  localPeerId = null;
  roomOwnerPeerId = null;
  localRoomRole = 'none';
  updateAuthorityStateForE2E();
  renderRoomAuthority();
}

// What the connection to the server is doing, for Connection details and the statistics.
function signalingState() {
  if (ws && ws.readyState === WebSocket.OPEN) return 'connected';
  // Stage 36: the two devices swapped codes, and no server is asked.
  if (offline) return 'not used';
  return activeRoomId ? 'reconnecting' : 'offline';
}

// The connections Connection details and the live statistics speak for: each device's when
// there are several (Stage 34), else the one there is.
function diagnosedLinks() {
  const seated = multiDevice() ? seatedLinks() : [];
  return seated.length ? seated : [link];
}

// What encrypts a connection, as its chip says it. With several devices, the least protected
// connection speaks for all of them.
const CRYPTO_CHIPS = {
  mismatch: [0, 'crypto: mismatch'],
  'peer-missing': [0, 'crypto: mismatch'],
  needed: [1, 'crypto: passphrase needed'],
  code: [2, 'crypto: verifying'],
  checking: [2, 'crypto: verifying'],
  off: [3, 'crypto: not connected'],
  plain: [4, 'crypto: plain'],
  set: [5, 'crypto: passphrase set'],
  sealed: [6, 'crypto: quantum-safe, verified'],
  verified: [6, 'crypto: verified'],
};

function cryptoChipOf(l) {
  const sec = l.getSecurityState();
  const [rank, text] = CRYPTO_CHIPS[sec.key] || CRYPTO_CHIPS.off;
  // Since Stage 37 the quantum-safe secret joins every key, the passphrase's too.
  const chip = sec.key === 'verified' && l.pqActive ? 'crypto: passphrase + quantum-safe, verified' : text;
  return { rank, chip, ok: sec.tone === 'ok' };
}

function renderStateStrip(gate) {
  const g = gate || getPageSendGate();
  const signaling = signalingState();
  setStateChip(stateSignalingEl, `signaling: ${signaling}`, signaling === 'connected' || (signaling === 'not used' && anyLinkOpen()));

  const shown = diagnosedLinks();
  const open = shown.filter((l) => l.transportOpen).length;
  const ready = shown.filter((l) => l.peerReady).length;
  if (shown.length > 1) {
    setStateChip(stateP2PEl, `p2p: ${open} of ${shown.length} connected`, open === shown.length);
    setStateChip(stateReadyEl, `peer: ${ready} of ${shown.length} ready`, ready === shown.length);
  } else {
    setStateChip(stateP2PEl, open ? 'p2p: connected' : 'p2p: down', open > 0);
    setStateChip(stateReadyEl, ready ? 'peer: ready' : 'peer: not ready', ready > 0);
  }
  const crypto = shown.map(cryptoChipOf).reduce((least, next) => (next.rank < least.rank ? next : least));
  setStateChip(stateCryptoEl, crypto.chip, crypto.ok);

  renderProductMode(g);
  renderRoomAuthority();
  renderFlowGuide(g);
  renderQuickSummary(g);
  renderTransferBay(g);
  renderLaunchpad();
  renderRoleOnboardingHint(g);
  renderPreflight();
  syncReceiveDestinationUI();
  renderExperience(g);
  syncTransferWakeLock();
}

function updateSendButton() {
  // With several devices the page shows one that is connected, while there is one.
  if (multiDevice() && !link.transportOpen) {
    const open = links.find((l) => l.transportOpen);
    if (open) {
      link = open;
      renderSecurityCode(link.securityCode);
    }
  }
  renderSeenOnceChoice();
  renderScreenButton();
  renderTalkButton();
  renderRecordingButton();
  const gate = seenOnceWanted() ? getPageSendGate(seenOnceGateOptions()) : getPageSendGate();
  sendFileBtn.disabled = !gate.enabled;
  setSendGateReason(gate);
  renderMessageComposer();
  renderStateStrip(gate);
  renderDevices();
  for (const l of links) l.maybeResumeInterrupted();
}

// Connection details: a line for each device, its parts joined by " · " so that each reads in
// another language too. With several devices a line starts with the device's name, kept as
// it is, or with its number while its name is not known yet.
function setDeviceLines(el, lines) {
  if (!el) return;
  el.replaceChildren(...lines.map(({ name, number, text }) => {
    const line = document.createElement('span');
    line.className = 'device-line';
    if (name || number) {
      const label = document.createElement('span');
      label.translate = !name;
      label.textContent = name || `Device ${number}`;
      line.append(label, ': ');
    }
    line.append(text);
    return line;
  }));
}

function peerLine(l) {
  if (!l.transportOpen) return l.linkRecoveryActive ? 'Reconnecting…' : 'Not connected';
  const parts = [l.peerReady ? 'Peer ready' : 'Peer not ready'];
  if (!l.peerCapabilities) {
    parts.push(l.compatibilityReason && l.compatibilityReason !== 'Protocol negotiation pending' ? 'protocol: failed' : 'protocol: pending');
  } else {
    parts.push(l.capabilitiesCompatible ? `protocol: v${l.peerCapabilities.protocolVersion}, compatible` : 'protocol: mismatch');
  }
  if (l.connectionRoute === 'direct') parts.push('route: direct');
  else if (l.connectionRoute === 'relay') parts.push('route: relay');
  if (l.peerPaused) parts.push('paused on its side');
  if (l.peerMeaning) parts.push(`intent: ${l.peerMeaning}`);
  return parts.join(' · ');
}

const CRYPTO_STATES = {
  // Until the join code or the invite link a device came by is checked (Stage 33, Stage 38).
  code: 'checking the join code…',
  link: 'checking the invite link…',
  verified: 'verified on both devices',
  sealed: 'verified on both devices',
  checking: 'verifying…',
  mismatch: 'not matching yet',
  'peer-missing': 'the other device has no passphrase',
  needed: 'type the passphrase the other device uses',
  plain: "only the browser's own encryption",
};

function cryptoLine(l) {
  const here = !!getLocalPassphrase();
  if (!l.transportOpen) return here ? 'Passphrase on this device' : 'No passphrase on this device';
  // What the other device uses is known once it has said so.
  const known = l.peerReady || !!l.peerCapabilities;
  const there = l.peerCryptoMode === 'passphrase';
  let passphrase = here ? 'Passphrase on this device' : 'No passphrase on this device';
  if (known) {
    if (here && there) passphrase = 'Passphrase on both devices';
    else if (here || there) passphrase = here ? 'Passphrase on this device only' : 'Passphrase on the other device only';
    else passphrase = 'No passphrase';
  }
  const parts = [passphrase];
  if (l.pqActive) parts.push('quantum-safe keys (ML-KEM-768 with X25519)');
  else if (l.peerCapabilities) parts.push('no quantum-safe keys');
  const sec = l.getSecurityState();
  const state = CRYPTO_STATES[sec.key === 'code' ? sec.held : sec.key];
  if (state) parts.push(state);
  return parts.join(' · ');
}

function renderPeerState() {
  const shown = diagnosedLinks();
  const several = shown.length > 1;
  const lines = (describe) => shown.map((l, i) => ({
    name: several && l.deviceName ? deviceLabel(l) : '',
    number: several && !l.deviceName ? i + 1 : 0,
    text: describe(l),
  }));
  setDeviceLines(peerStateEl, lines(peerLine));
  setDeviceLines(cryptoStateEl, lines(cryptoLine));
  renderStateStrip();
}

function getReceiveFolderName() {
  if (!receiveDirHandle || typeof receiveDirHandle !== 'object') return '';
  const raw = typeof receiveDirHandle.name === 'string' ? receiveDirHandle.name.trim() : '';
  if (!raw) return 'selected-folder';
  return sanitizeFileName(raw) || raw || 'selected-folder';
}

function getReceiveDestinationState() {
  const folderName = getReceiveFolderName();
  const ready = !!localReady;

  if (folderName) {
    const shortLabel = ready ? `Save: ${folderName} (ready)` : `Save: ${folderName}`;
    const fullLabel = ready
      ? `save to folder "${folderName}" (ready)`
      : `save to folder "${folderName}" (not ready)`;
    const copyLabel = `Save destination: ${folderName}`;
    return { mode: 'saved', ready, folderName, shortLabel, fullLabel, copyLabel };
  }

  if (receiveSinkMode === 'download') {
    return {
      mode: 'download',
      ready,
      folderName: '',
      shortLabel: ready ? 'Download mode (ready)' : 'Download mode',
      fullLabel: ready ? 'download when finished (ready)' : 'download when finished (not ready)',
      copyLabel: 'Download mode',
    };
  }

  return {
    mode: 'discard',
    ready,
    folderName: '',
    shortLabel: ready ? 'Discard mode (ready)' : 'Discard mode',
    fullLabel: ready ? 'discard mode (ready)' : 'discard mode (not ready)',
    copyLabel: 'Discard mode',
  };
}

function buildReceiveDestinationPath(fileName = '') {
  const state = getReceiveDestinationState();
  const safePath = sanitizeRelativeTransferPath(fileName);
  const safeFileName = safePath || (typeof fileName === 'string' ? fileName.trim() : '');
  if (state.mode === 'saved') {
    if (!safeFileName) return state.folderName || 'selected-folder';
    return `${state.folderName || 'selected-folder'}/${safeFileName}`;
  }
  if (state.mode === 'download') {
    if (!safeFileName) return 'browser download';
    return `browser download (${safeFileName})`;
  }
  if (!safeFileName) return 'discard mode';
  return `discarded (${safeFileName})`;
}

const RECEIVE_DOWNLOAD_TEXT = 'Held in this tab’s memory until complete, then offered as a download.';
const RECEIVE_TEST_TEXT = 'Test mode: the file is checked and not kept.';

// Where an arriving file is going, as a sentence for its row, before its name is known.
function describeReceiveDestination() {
  const state = getReceiveDestinationState();
  if (state.mode === 'saved') return `Saving to ${buildReceiveDestinationPath()}`;
  if (state.mode === 'download') return RECEIVE_DOWNLOAD_TEXT;
  return RECEIVE_TEST_TEXT;
}

function syncReceiveDestinationUI() {
  const state = getReceiveDestinationState();

  if (receiveFolderLabel) {
    receiveFolderLabel.textContent = state.shortLabel;
  }

  if (receiveDestinationStateEl) {
    let text = 'Not ready to receive yet.';
    if (state.ready && state.mode === 'saved') {
      text = `Ready. Incoming files are saved into “${state.folderName || 'the chosen folder'}”.`;
    } else if (state.ready && state.mode === 'download') {
      text = 'Ready. Incoming files download to this device when they finish.';
    } else if (state.ready) {
      text = 'Ready in test mode. Incoming files are checked, then discarded.';
    }
    receiveDestinationStateEl.textContent = text;
    receiveDestinationStateEl.classList.toggle('is-ok', !!state.ready);
    receiveDestinationStateEl.classList.toggle('receive-destination-ready', state.mode === 'saved');
    receiveDestinationStateEl.classList.toggle('receive-destination-discard', state.mode === 'discard');
  }
  // Stage 41: only files held for a download can be zipped.
  if (zipBatchesRowEl) zipBatchesRowEl.hidden = !(state.ready && state.mode === 'download');

  if (E2E_STATE) {
    E2E_STATE.receiveDestinationMode = state.mode;
    E2E_STATE.receiveDestinationLabel = state.fullLabel;
    E2E_STATE.receiveDestinationPath = state.mode === 'saved'
      ? (state.folderName || 'selected-folder')
      : (state.mode === 'download' ? 'browser download' : 'discard mode');
  }
}

async function existsInDirectory(dirHandle, name) {
  try {
    await dirHandle.getFileHandle(name, { create: false });
    return true;
  } catch {
    return false;
  }
}

async function getUniqueReceiveFileHandle(dirHandle, proposedName, transferHexId) {
  const short = String(transferHexId || '').slice(0, 8) || 'transfer';
  const wanted = sanitizeFileName(proposedName) || `ephera-${transferHexId}.bin`;

  // The suffix is fitted into the name, not appended to it: a name already at the length
  // limit would otherwise lose the suffix again and collide with the file it must not touch.
  const candidates = [wanted, fitFileName(wanted, ` (${short})`)];
  for (let i = 2; i <= 50; i++) candidates.push(fitFileName(wanted, ` (${short}-${i})`));

  for (const fileName of candidates) {
    // eslint-disable-next-line no-await-in-loop
    if (await existsInDirectory(dirHandle, fileName)) continue;
    // eslint-disable-next-line no-await-in-loop
    const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
    return { fileHandle, fileName };
  }

  // Never fall back to a name that exists: that would overwrite somebody's file.
  throw new Error('No free file name in the receive folder');
}

async function resolveReceiveWriteTarget(rootDirHandle, transferHexId, { relativePath = '', fallbackName = '' } = {}) {
  const safeRelativePath = sanitizeRelativeTransferPath(relativePath);
  const fallbackSafeName = sanitizeFileName(fallbackName) || `ephera-${transferHexId}.bin`;

  let dirHandle = rootDirHandle;
  let parentPath = '';
  let targetName = fallbackSafeName;

  if (safeRelativePath && typeof rootDirHandle.getDirectoryHandle === 'function') {
    const parts = safeRelativePath.split('/');
    const maybeName = parts.pop();
    if (maybeName) targetName = maybeName;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      // eslint-disable-next-line no-await-in-loop
      dirHandle = await dirHandle.getDirectoryHandle(seg, { create: true });
    }
    parentPath = parts.join('/');
  } else if (safeRelativePath) {
    const baseName = getTransferPathBasename(safeRelativePath);
    if (baseName) targetName = baseName;
  }

  const { fileHandle, fileName } = await getUniqueReceiveFileHandle(dirHandle, targetName, transferHexId);
  const savedRelativePath = parentPath ? `${parentPath}/${fileName}` : fileName;
  return { fileHandle, fileName, savedRelativePath, dirHandle };
}

// "Is this name free?" and "create it" are two steps. Incoming files resolve their targets
// one at a time, so two files with the same name arriving together cannot both find the
// name free and then write into one file.
let receiveTargetTail = Promise.resolve();

function resolveReceiveWriteTargetExclusive(rootDirHandle, transferHexId, options) {
  const run = receiveTargetTail.then(() => resolveReceiveWriteTarget(rootDirHandle, transferHexId, options));
  receiveTargetTail = run.then(() => {}, () => {});
  return run;
}

// A transfer that fails leaves the empty file it created; take it away again.
async function removeUnfinishedReceiveFile(target) {
  if (!target || !target.dirHandle || !target.fileName) return;
  try {
    if (typeof target.dirHandle.removeEntry === 'function') await target.dirHandle.removeEntry(target.fileName);
  } catch {}
}

// Stage 50: what has arrived out of sight. New rows are at the end of a long page, so a button at
// the foot of the screen says what is there and goes to it. What needs an answer keeps the button
// until it has one; anything else, until it has been in view.
const wayThereBtn = document.getElementById('way-there');
const awaited = new Map();
let wayThereTo = null;
let awaitedSight = null;

function setAwaited(el, words = '', { answer = false } = {}) {
  if (!el || !wayThereBtn || (awaited.has(el) ? awaited.get(el).words : '') === words) return;
  if (!awaitedSight) {
    // What is under the bar at the top is not in view; on a phone the bar scrolls away.
    const bar = document.querySelector('.topbar');
    const over = getComputedStyle(bar).position === 'sticky' ? bar.offsetHeight : 0;
    awaitedSight = new IntersectionObserver(seeAwaited, { rootMargin: `-${over}px 0px 0px`, threshold: 0.9 });
  }
  if (words) {
    awaited.set(el, { away: false, ...awaited.get(el), words, answer });
    awaitedSight.observe(el);
  } else {
    awaited.delete(el);
    awaitedSight.unobserve(el);
  }
  renderWayThere();
}

function seeAwaited(entries) {
  for (const { target, intersectionRatio } of entries) {
    const it = awaited.get(target);
    if (!it) continue;
    it.away = intersectionRatio < 0.9;
    if (!it.away && !it.answer) setAwaited(target);
  }
  renderWayThere();
}

function renderWayThere() {
  const away = [...awaited].filter(([, it]) => it.away);
  const [el, it] = away.find(([, one]) => one.answer) || away[0] || [null];
  wayThereTo = el;
  wayThereBtn.hidden = !el;
  if (!el) return;
  wayThereBtn.toggleAttribute('data-up', el.getBoundingClientRect().top < 0);
  if (englishText(wayThereBtn) !== it.words) wayThereBtn.textContent = it.words;
}

if (wayThereBtn) {
  wayThereBtn.onclick = () => {
    const at = wayThereTo.closest('.transfer') || wayThereTo;
    at.scrollIntoView({ block: 'start', behavior: motionAllowed() ? 'smooth' : 'instant' });
    // To the row and not its first button: a key still held down would press that.
    at.tabIndex = -1;
    at.focus({ preventScroll: true });
  };
  window.addEventListener('scroll', () => { if (wayThereTo) renderWayThere(); }, { passive: true });
}

// `ours`: the title is Ephera's own words, such as "A photo to see once", to be shown in the
// page's language. Any other title is a file's name and stays as it is.
function addTransferRow({ direction, title, hidden = false, device = null, ours = false }) {
  const row = document.createElement('div');
  row.className = `transfer transfer-${direction}`;
  row.hidden = !!hidden;

  const head = document.createElement('div');
  head.className = 'transfer-head';

  const dir = document.createElement('span');
  dir.className = `transfer-dir transfer-dir-${direction}`;
  dir.textContent = direction === 'out' ? 'OUT' : 'IN';
  dir.title = direction === 'out' ? 'Sent from this device' : 'Received on this device';

  const name = document.createElement('span');
  name.className = 'transfer-title';
  name.translate = ours;
  name.textContent = title;

  const actions = document.createElement('div');
  actions.className = 'transfer-actions';

  let onCancel = null;
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn transfer-cancel';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.hidden = true;
  cancelBtn.disabled = true;
  cancelBtn.onclick = () => {
    if (onCancel) onCancel();
  };
  actions.appendChild(cancelBtn);

  // Extra per-row actions (for example "Save again" in download mode).
  let extraButtons = [];
  const setActions = (list) => {
    for (const btn of extraButtons) {
      try { btn.remove(); } catch {}
    }
    extraButtons = [];
    const items = Array.isArray(list) ? list : [];
    // With nothing left to press, there is nothing left to answer.
    if (!items.length) setAwaited(head);
    for (const item of items) {
      if (!item || typeof item.onClick !== 'function') continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = item.primary ? 'btn btn-primary transfer-action' : 'btn transfer-action';
      btn.textContent = String(item.label || 'Action');
      if (item.title) {
        btn.title = String(item.title);
        btn.setAttribute('aria-label', String(item.title));
      }
      btn.onclick = () => item.onClick();
      actions.appendChild(btn);
      extraButtons.push(btn);
    }
  };

  head.appendChild(dir);
  head.appendChild(name);
  // Stage 34: which device it is with, shown once there is more than one (renderDevices).
  if (device) {
    const peer = document.createElement('span');
    peer.className = 'transfer-device';
    peer.textContent = deviceLabel(device);
    device.labels.add(peer);
    head.appendChild(peer);
  }
  head.appendChild(actions);

  // Stage 32: a small picture of an image file. A Blob gets an address this row owns and
  // gives back; a string address belongs to whoever passed it.
  let thumb = null;
  let thumbUrl = null;
  const setThumbnail = (source) => {
    if (thumbUrl) {
      URL.revokeObjectURL(thumbUrl);
      thumbUrl = null;
    }
    if (!source) {
      if (thumb) thumb.remove();
      thumb = null;
      return;
    }
    if (!thumb) {
      thumb = document.createElement('img');
      thumb.className = 'transfer-thumb';
      thumb.alt = '';
      thumb.decoding = 'async';
      // Not a picture after all: no thumbnail.
      thumb.onerror = () => setThumbnail(null);
      dir.after(thumb);
    }
    if (source instanceof Blob) thumbUrl = URL.createObjectURL(source);
    thumb.src = thumbUrl || source;
  };

  const meta = document.createElement('div');
  meta.className = 'transfer-meta';

  const status = document.createElement('span');
  status.className = 'transfer-status';
  status.textContent = 'Waiting';

  const bytes = document.createElement('span');
  bytes.className = 'transfer-bytes';

  const speed = document.createElement('span');
  speed.className = 'transfer-speed';
  speed.textContent = '';

  meta.appendChild(status);
  meta.appendChild(bytes);
  meta.appendChild(speed);

  row.appendChild(head);
  row.appendChild(meta);

  const progress = document.createElement('div');
  progress.className = 'transfer-progress';
  progress.hidden = true;
  progress.setAttribute('role', 'progressbar');
  progress.setAttribute('aria-valuemin', '0');
  progress.setAttribute('aria-valuemax', '100');

  const progressFill = document.createElement('div');
  progressFill.className = 'transfer-progress-fill';
  progress.appendChild(progressFill);

  row.appendChild(progress);

  const outcome = document.createElement('div');
  outcome.className = 'transfer-outcome';
  outcome.hidden = true;
  row.appendChild(outcome);

  transfersEl.appendChild(row);

  // Stage 37: the file's fingerprint, and whether the other device's is the same.
  let fingerprint = null;
  const setFingerprint = (hex, state) => {
    if (!fingerprint) {
      fingerprint = document.createElement('div');
      fingerprint.className = 'transfer-fingerprint';
      const label = document.createElement('span');
      label.textContent = 'Fingerprint';
      const code = document.createElement('code');
      code.translate = false;
      const note = document.createElement('span');
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'btn btn-quiet';
      copy.textContent = 'Copy';
      copy.title = 'Copy the whole fingerprint (SHA-256)';
      copy.setAttribute('aria-label', copy.title);
      copy.onclick = () => {
        copyText(fingerprint.dataset.hex).then((ok) => {
          if (!ok) return;
          copy.textContent = 'Copied';
          setTimeout(() => { copy.textContent = 'Copy'; }, 2000);
        }).catch(() => {});
      };
      fingerprint.append(label, code, note, copy);
      row.appendChild(fingerprint);
    }
    const [, code, note] = fingerprint.children;
    fingerprint.dataset.hex = hex;
    fingerprint.dataset.state = state;
    code.textContent = shortFingerprint(hex);
    code.title = hex;
    note.textContent = state === 'match'
      ? 'Same on both devices'
      : (state === 'mismatch' ? 'Not the same on the other device' : '');
    note.className = state === 'match' ? 'transfer-outcome-ok' : (state === 'mismatch' ? 'transfer-outcome-warn' : '');
  };

  // Byte counters tick once per 64 KiB chunk; painting each tick is wasted work.
  let pendingBytes = null;
  let bytesFrame = 0;
  const flushBytes = () => {
    bytesFrame = 0;
    if (pendingBytes === null) return;
    bytes.textContent = formatBytes(pendingBytes);
    pendingBytes = null;
  };

  return {
    setTitle: (t, { ours: own = false } = {}) => {
      name.translate = own;
      name.textContent = t;
      progress.setAttribute('aria-label', `Progress of ${t}`);
    },
    setStatus: (t) => {
      status.textContent = t;
      // The two words that mean it arrived, which the row marks with a tick.
      row.toggleAttribute('data-done', t === 'Delivered' || t === 'Received');
    },
    setBytes: (n) => {
      pendingBytes = n;
      if (bytesFrame) return;
      if (typeof requestAnimationFrame === 'function' && document.visibilityState === 'visible') {
        bytesFrame = requestAnimationFrame(flushBytes);
      } else {
        flushBytes();
      }
    },
    setSpeed: (bps) => { speed.textContent = bps ? String(bps) : ''; },
    setProgress: (pct) => {
      const p = Number(pct);
      if (!Number.isFinite(p) || p < 0) {
        progress.hidden = true;
        progressFill.style.width = '0%';
        return;
      }
      const v = Math.max(0, Math.min(100, Math.floor(p)));
      progress.hidden = false;
      progress.setAttribute('aria-valuenow', String(v));
      progressFill.style.width = `${v}%`;
    },
    setCancel: (fn, { label = 'Cancel' } = {}) => {
      onCancel = typeof fn === 'function' ? fn : null;
      cancelBtn.textContent = label;
      cancelBtn.hidden = !onCancel;
      cancelBtn.disabled = !onCancel;
    },
    setActions,
    // Stage 33: what an offered batch holds, under its title.
    setBody: (node) => {
      const previous = row.querySelector(':scope > .offer');
      if (previous) previous.remove();
      if (node) head.after(node);
    },
    reveal: () => {
      row.hidden = false;
    },
    // Stage 32: the text of a message, in full, under its title.
    setMessage: (text) => {
      let body = row.querySelector('.transfer-message');
      if (!body) {
        body = document.createElement('p');
        body.className = 'transfer-message';
        body.translate = false;
        head.after(body);
      }
      body.textContent = text;
    },
    setOutcome: (text, { ok = false, warn = false } = {}) => {
      const t = typeof text === 'string' ? text.trim() : '';
      outcome.classList.remove('transfer-outcome-ok', 'transfer-outcome-warn');
      if (!t) {
        outcome.textContent = '';
        outcome.hidden = true;
        return;
      }
      outcome.textContent = t;
      outcome.hidden = false;
      if (warn) {
        outcome.classList.add('transfer-outcome-warn');
      } else if (ok) {
        outcome.classList.add('transfer-outcome-ok');
      }
    },
    setThumbnail,
    setFingerprint,
    setAwaited: (words, options) => setAwaited(head, words, options),
    destroy: () => {
      setThumbnail(null);
      setAwaited(head);
      try { row.remove(); } catch {}
    },
  };
}

/* ---------- Download mode (Stage 23) ---------- */

function triggerBrowserDownload(url, fileName) {
  let link = null;
  try {
    link = document.createElement('a');
    link.href = url;
    link.download = fileName || 'ephera-download.bin';
    link.rel = 'noopener';
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    return true;
  } catch {
    return false;
  } finally {
    try { if (link) link.remove(); } catch {}
  }
}

/**
 * Hand a finished in-memory file to the browser as a download, and keep it
 * available on the row until the person removes it or the session ends.
 */
// `hold`: a file that is not what its name says waits for "Save anyway" (Stage 38).
function offerHeldDownload(row, held, fileName, { hold = false } = {}) {
  let url = null;
  try {
    url = URL.createObjectURL(held.blob);
  } catch {
    held.release();
    return null;
  }

  const entry = {
    url,
    released: false,
    release() {
      if (entry.released) return;
      entry.released = true;
      try { URL.revokeObjectURL(url); } catch {}
      held.release();
      heldDownloads.delete(entry);
    },
  };
  heldDownloads.add(entry);

  row.setActions([
    {
      label: hold ? 'Save anyway' : 'Save again',
      onClick: () => {
        if (!entry.released) triggerBrowserDownload(url, fileName);
      },
    },
    {
      label: 'Remove',
      title: 'Remove this file from the tab’s memory',
      onClick: () => {
        entry.release();
        row.setThumbnail(null);
        row.setActions([]);
        row.setOutcome('Removed from this tab’s memory. The copy in your downloads is yours to keep.');
      },
    },
  ]);

  if (hold) {
    row.setAwaited('A file to check');
    if (E2E_STATE) E2E_STATE.downloadsHeld = (E2E_STATE.downloadsHeld || 0) + 1;
    return entry;
  }
  triggerBrowserDownload(url, fileName);
  if (E2E_STATE) E2E_STATE.downloadsOffered = (E2E_STATE.downloadsOffered || 0) + 1;
  return entry;
}

function releaseHeldDownloads() {
  for (const entry of Array.from(heldDownloads)) {
    try { entry.release(); } catch {}
  }
  heldDownloads.clear();
  downloadBudget.reset();
}

const DOWNLOAD_STARTED_TEXT = 'The download has started. If your browser asked for permission or blocked it, press Save again. The file stays in this tab’s memory until you press Remove or leave the room.';

/* ---------- A batch as one zip (Stage 41, client/zip.js) ---------- */

// A file of a batch of several that finished in download mode: with the zip option on, it
// waits for the rest of its batch instead of being downloaded on its own. `file` is
// { path, name, held, row }. False when it is not for a zip.
function holdForZip(run, file) {
  if (!run || run.files < 2 || !zipBatchesInput || !zipBatchesInput.checked) return false;
  if (zipBatch && (zipBatch.runId !== run.id || zipBatch.files.length >= MAX_ZIP_ENTRIES)) finishZipBatch();
  if (!zipBatch) zipBatch = { runId: run.id, files: [] };
  zipBatch.files.push(file);
  file.row.setStatus('Received');
  file.row.setOutcome('Goes into one zip with the rest of this batch.', { ok: true });
  if (E2E_STATE) E2E_STATE.zipHeldCount = (E2E_STATE.zipHeldCount || 0) + 1;
  return true;
}

// Zips being made: { files, ending, dropped }. Making one takes a read of every file in it.
const zipJobs = new Set();

// The batch is over, or another has begun: its files go to the browser as one zip, or a lone
// file as it is.
function finishZipBatch() {
  const batch = zipBatch;
  zipBatch = null;
  if (!batch || batch.files.length === 0) return;
  if (batch.files.length > 1) {
    saveZip({ files: batch.files, ending: false, dropped: false }).catch(() => {});
    return;
  }
  const [f] = batch.files;
  offerHeldDownload(f.row, f.held, f.name);
  f.row.setOutcome(DOWNLOAD_STARTED_TEXT, { ok: true });
}

// The session is ending. What came in whole is still handed over, as one zip and without a
// row, as the files would have left one by one; after a quick exit (`drop`) nothing is.
// Either way their memory is given back now, with the rest of the session's.
function endZipWork({ drop }) {
  const batch = zipBatch;
  zipBatch = null;
  const jobs = Array.from(zipJobs);
  if (batch && batch.files.length > 0) jobs.push({ files: batch.files, ending: false, dropped: false, waiting: true });
  for (const job of jobs) {
    if (job.ending) continue;
    job.ending = true;
    job.dropped = drop;
    for (const f of job.files) f.held.release();
    if (!job.waiting || drop) continue;
    if (job.files.length > 1) saveZip(job).catch(() => {});
    else handOverAfterSession(job.files[0].held.blob, job.files[0].name);
  }
}

function handOverAfterSession(blob, name) {
  const url = URL.createObjectURL(blob);
  triggerBrowserDownload(url, name);
  // Long enough for the browser to have started the download.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function saveZip(job) {
  const { files } = job;
  const name = zipName(files.map((f) => f.path));
  const row = job.ending ? null : addTransferRow({ direction: 'in', title: name });
  let lastPct = -1;
  let blob = null;
  zipJobs.add(job);
  try {
    blob = await makeZip(files.map((f) => ({ path: f.path, blob: f.held.blob })), {
      onProgress: (done, total) => {
        const pct = total > 0 ? Math.floor((done / total) * 100) : 100;
        if (!row || job.ending || pct === lastPct) return;
        lastPct = pct;
        row.setStatus(`Making the zip · ${pct}%`);
        row.setProgress(pct);
      },
    });
  } catch (err) {
    addActivity('warn', `Could not make ${name} (${err && err.message ? err.message : 'failed'})`);
  } finally {
    zipJobs.delete(job);
  }

  if (job.dropped) return;
  if (job.ending) {
    if (blob) handOverAfterSession(blob, name);
    else for (const f of files) handOverAfterSession(f.held.blob, f.name);
    return;
  }

  if (!blob) {
    // Each file on its own, as without the zip option.
    for (const f of files) {
      offerHeldDownload(f.row, f.held, f.name);
      f.row.setOutcome(DOWNLOAD_STARTED_TEXT, { ok: true });
    }
    row.setStatus('Could not make the zip');
    row.setProgress(-1);
    row.setOutcome('Each file was downloaded on its own instead.', { warn: true });
    return;
  }

  // The zip holds the files' own bytes: removing it gives back the memory of all of them.
  const offered = offerHeldDownload(row, {
    blob,
    release() {
      for (const f of files) {
        f.row.setThumbnail(null);
        f.held.release();
      }
    },
  }, name);
  if (!offered) return;
  for (const f of files) f.row.setOutcome(`Saved in ${name}.`, { ok: true });
  row.setBytes(blob.size);
  row.setProgress(100);
  row.setStatus(`${files.length} files in one zip`);
  row.setOutcome(DOWNLOAD_STARTED_TEXT, { ok: true });
  addActivity('transfer', `${files.length} files downloaded as ${name} (${formatBytes(blob.size)})`);
  if (E2E_STATE) E2E_STATE.lastZip = { name, files: files.length, bytes: blob.size };
}

function formatBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let x = v;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  const s = i === 0 ? String(Math.floor(x)) : x.toFixed(1);
  return `${s} ${units[i]}`;
}

// A name has to fit every file system it may land on: 255 bytes is the usual limit per
// name, and the limit is in UTF-8 bytes on most of them, so both lengths are bounded.
const MAX_FILE_NAME_UNITS = 120;
const MAX_FILE_NAME_UTF8_BYTES = 200;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function utf8ByteLength(text) {
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    bytes += cp < 0x80 ? 1 : (cp < 0x800 ? 2 : (cp < 0x10000 ? 3 : 4));
  }
  return bytes;
}

// Longest prefix of whole characters that fits both budgets.
function clipText(text, maxUnits, maxUtf8Bytes) {
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    const size = cp < 0x80 ? 1 : (cp < 0x800 ? 2 : (cp < 0x10000 ? 3 : 4));
    if (out.length + ch.length > maxUnits || bytes + size > maxUtf8Bytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

/**
 * Shorten `name` to a length every file system accepts. The extension is kept, and
 * `suffix` (what makes a name unique) goes in front of it, so neither is ever the part
 * that gets cut off.
 */
function fitFileName(name, suffix = '') {
  const dot = name.lastIndexOf('.');
  const hasExt = dot > 0 && dot < name.length - 1 && (name.length - dot) <= 16;
  const ext = hasExt ? name.slice(dot) : '';
  const base = hasExt ? name.slice(0, dot) : name;
  const tail = `${suffix}${ext}`;
  const head = clipText(
    base,
    Math.max(1, MAX_FILE_NAME_UNITS - tail.length),
    Math.max(1, MAX_FILE_NAME_UTF8_BYTES - utf8ByteLength(tail))
  );
  return `${head}${tail}`;
}

function sanitizeFileName(value) {
  if (typeof value !== 'string') return null;
  let s = value.trim();
  if (!s) return null;

  // No path semantics and no control characters. The characters Windows and removable
  // media refuse are replaced as well, so a file can be saved on any device and copied
  // anywhere afterwards.
  s = s.replace(/[\\/]/g, '_');
  s = s.replace(/[\u0000-\u001f\u007f]/g, '_');
  // Stage 38: nor the characters that turn text around, which make a name read as another.
  s = s.replace(/[\u202A-\u202E\u2066-\u2069]/g, '');
  s = s.replace(/[<>:"|?*]/g, '_');
  s = s.replace(/[. ]+$/g, '');

  if (!s || s === '.' || s === '..') return null;
  if (WINDOWS_RESERVED_NAME_RE.test(s)) s = `_${s}`;

  if (s.length > MAX_FILE_NAME_UNITS || utf8ByteLength(s) > MAX_FILE_NAME_UTF8_BYTES) {
    s = fitFileName(s).replace(/[. ]+$/g, '');
    if (!s) return null;
  }

  return s;
}

function sanitizeRelativeTransferPath(value) {
  if (typeof value !== 'string') return null;
  let s = value.trim();
  if (!s) return null;

  s = s.replace(/\\/g, '/');
  s = s.replace(/^\/+/, '');
  s = s.replace(/\/+/g, '/');
  if (!s) return null;

  const rawSegments = s.split('/').filter(Boolean);
  if (rawSegments.length < 1 || rawSegments.length > 24) return null;

  const safeSegments = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (!seg || seg === '.' || seg === '..') return null;
    const safe = sanitizeFileName(seg);
    if (!safe) return null;
    safeSegments.push(safe);
  }

  const out = safeSegments.join('/');
  if (!out || out.length > 768) return null;
  return out;
}

function getTransferPathBasename(value) {
  const safe = sanitizeRelativeTransferPath(value);
  if (!safe) return null;
  const parts = safe.split('/');
  return parts.length > 0 ? parts[parts.length - 1] : null;
}

function getOutboundEntryDisplayName(entry) {
  if (!entry || typeof entry !== 'object') return 'unnamed';
  const safePath = sanitizeRelativeTransferPath(entry.relativePath);
  if (safePath) return safePath;
  const safeName = sanitizeFileName(entry.name || (entry.file && entry.file.name) || '');
  return safeName || 'unnamed';
}

function getOutboundBatchRoot(entries) {
  const list = Array.isArray(entries) ? entries : [];
  for (let i = 0; i < list.length; i++) {
    const safePath = sanitizeRelativeTransferPath(list[i] && list[i].relativePath);
    if (!safePath) continue;
    const parts = safePath.split('/');
    if (parts.length > 1) return parts[0];
  }
  return '';
}

function buildOutboundBatchTitle(entries, source) {
  const list = Array.isArray(entries) ? entries : [];
  const count = list.length;
  if (source === 'folder') {
    const root = getOutboundBatchRoot(list) || 'folder';
    if (count <= 1) return `Folder send · ${getOutboundEntryDisplayName(list[0])}`;
    return `Folder batch · ${root}`;
  }
  if (count <= 1) return `Sent · ${getOutboundEntryDisplayName(list[0])}`;
  return `Sent · ${count} files`;
}

function buildOutboundEntriesFromInput(fileList, { preferRelativePath = false } = {}) {
  const files = Array.from(fileList || []);
  const entries = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!file) continue;
    const relativePath = preferRelativePath
      ? sanitizeRelativeTransferPath(file.webkitRelativePath || '')
      : null;
    const name = sanitizeFileName(file.name || '') || 'unnamed';
    entries.push({
      file,
      name,
      relativePath,
    });
  }

  return entries;
}

function clearOutboundPickerValues() {
  if (fileInput) {
    try { fileInput.value = ''; } catch {}
  }
  if (folderInput) {
    try { folderInput.value = ''; } catch {}
  }
}

function inferOutboundSource(entries) {
  const list = Array.isArray(entries) ? entries : [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (sanitizeRelativeTransferPath(entry && entry.relativePath)) return 'folder';
  }
  return list.length > 0 ? 'files' : 'none';
}

function renderSendDropzone(gate) {
  if (!sendDropzoneEl) return;

  const g = gate || getPageSendGate();
  const folderUploadCapable = detectSenderFolderUploadCapable();
  const count = Array.isArray(pendingOutboundEntries) ? pendingOutboundEntries.length : 0;
  const staged = count > 0;
  const source = inferOutboundSource(pendingOutboundEntries);
  const dragging = filesDraggedOver;
  const ready = !!(g && g.enabled);
  const live = !!activeRoomId;

  let title = folderUploadCapable ? 'Drop files or folders here' : 'Drop files here';
  let hint = 'or tap to choose files';

  if (dragging) {
    title = 'Release to add';
    hint = folderUploadCapable ? 'Folders keep their layout.' : 'Files are added to the list.';
  } else if (staged && source === 'folder') {
    title = `${count} file${count === 1 ? '' : 's'} from a folder`;
    hint = 'Drop or choose again to replace the selection.';
  } else if (staged) {
    title = `${count} file${count === 1 ? '' : 's'} chosen`;
    hint = 'Drop or choose again to replace the selection.';
  }

  if (sendDropzoneTitleEl) sendDropzoneTitleEl.textContent = title;
  if (sendDropzoneHintEl) sendDropzoneHintEl.textContent = hint;

  sendDropzoneEl.classList.toggle('send-dropzone-live', live);
  sendDropzoneEl.classList.toggle('send-dropzone-ready', ready);
  sendDropzoneEl.classList.toggle('send-dropzone-staged', staged);
  sendDropzoneEl.classList.toggle('send-dropzone-drag', dragging);
  // The whole window says so too, wherever the box is scrolled (app.css, body[data-drop]).
  if (dragging) document.body.dataset.drop = title;
  else delete document.body.dataset.drop;
}

function syncOutboundSelectionSummary() {
  if (!sendSelectionSummaryEl) return;
  const count = Array.isArray(pendingOutboundEntries) ? pendingOutboundEntries.length : 0;

  const totalBytes = pendingOutboundEntries.reduce((sum, entry) => {
    const size = Number(entry && entry.file && entry.file.size);
    return sum + (Number.isFinite(size) && size > 0 ? size : 0);
  }, 0);
  const sizeText = totalBytes > 0 ? ` (${formatBytes(totalBytes)})` : '';

  let text = 'No files chosen yet.';
  if (count > 0 && pendingOutboundSource === 'folder') {
    const first = pendingOutboundEntries[0];
    const safePath = sanitizeRelativeTransferPath(first && first.relativePath);
    const root = safePath ? safePath.split('/')[0] : 'folder';
    text = `Folder “${root}” ready: ${count} file${count === 1 ? '' : 's'}${sizeText}. The folder layout is kept.`;
  } else if (count === 1) {
    text = `1 file ready: ${getOutboundEntryDisplayName(pendingOutboundEntries[0])}${sizeText}.`;
  } else if (count > 1) {
    text = `${count} files ready to send${sizeText}.`;
  }
  sendSelectionSummaryEl.textContent = count > 0 ? `${text}${detailsNote()}` : text;
  // A folder's names are its shape: it goes as it is.
  if (plainNamesRowEl) plainNamesRowEl.hidden = pendingOutboundSource === 'folder';
  if (editPhotosBtn) editPhotosBtn.hidden = !editorViewEl || !pendingOutboundEntries.some((entry) => editable(entry.file));
}

function setPendingOutboundEntries(entries, source = 'none') {
  pendingOutboundEntries = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (pendingOutboundEntries.length < 1) {
    pendingOutboundSource = 'none';
  } else {
    // Source is derived from captured metadata; callers cannot force
    // "folder" mode when no relative paths were actually provided.
    const inferred = inferOutboundSource(pendingOutboundEntries);
    pendingOutboundSource = inferred === 'none' ? source : inferred;
  }
  checkDetails(pendingOutboundEntries);
  syncOutboundSelectionSummary();
  renderSendDropzone();
}

/* ---------- Hidden details (Stages 35 and 37, client/hidden-details.js) ---------- */

// Chosen files are checked at once, so the summary says what will go before anything does,
// and again when a tick box changes. Nothing is copied: a cleaned file is the original's
// bytes with the few that told something overwritten.
let detailsCheck = { want: {}, byFile: new Map(), results: [], found: [] };

function wantedDetails() {
  return {
    location: !stripLocationInput || stripLocationInput.checked,
    details: !stripDetailsInput || stripDetailsInput.checked,
  };
}

function checkDetails(entries) {
  const check = startDetailsCheck(entries);
  detailsCheck = check;
  if (check.results) return;
  check.done.then(() => {
    if (detailsCheck !== check) return;
    syncOutboundSelectionSummary();
    updateSendButton();
  });
}

// The look at files about to go, as the boxes under Send ask: `done` settles once each file
// has its result.
function startDetailsCheck(entries) {
  const want = wantedDetails();
  const files = entries.map((entry) => entry.file);
  const check = { want, byFile: new Map(), results: null, found: null, done: null };
  if (!files.length) {
    check.results = [];
    check.found = [];
    check.done = Promise.resolve();
    return check;
  }
  const asIs = () => files.map((file) => ({ file, kind: '', removed: [], failed: false, note: '' }));
  const cleaning = want.location || want.details ? cleanFiles(files, want) : Promise.resolve(asIs());
  // With a box unticked, a look for everything says what is being kept.
  const finding = want.location && want.details ? cleaning : cleanFiles(files, { location: true, details: true });
  check.done = Promise.all([cleaning, finding]).then(([results, found]) => {
    files.forEach((file, i) => check.byFile.set(file, results[i]));
    check.results = results;
    check.found = found;
  });
  return check;
}

// Sending waits for the check.
function detailsPending() {
  return !detailsCheck.results;
}

const countOf = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const listOf = (parts) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`);
const DETAIL_KINDS = [['photo', 'photo'], ['video', 'video'], ['pdf', 'PDF'], ['document', 'document']];
const DETAIL_WORDS = [['device', 'device'], ['people', 'names'], ['time', 'times'], ['history', 'edit history']];
// Files a cleaner leaves as they are, by its note: what they are called, and why.
const SENT_AS_IS = [
  ['signed', 'signed PDF', '', (one) => `so ${one ? 'its signature still holds' : 'their signatures still hold'}`],
  ['encrypted', 'locked file', '', (one) => `as ${one ? 'it' : 'they'} cannot be cleaned without unlocking`],
  ['old-format', 'older Office file', ' (.doc, .xls, .ppt)', () => 'as only the newer formats can be cleaned'],
];

const hasLocation = (r) => r.removed.includes('location');
const hasDetails = (r) => r.removed.some((category) => category !== 'location');
const notFullyChecked = (r) => r.failed && !SENT_AS_IS.some(([note]) => note === r.note);

// "2 photos, 1 PDF and 1 document": the files `test` picks, by kind.
function countKinds(results, test) {
  const picked = results.filter(test);
  const parts = DETAIL_KINDS
    .map(([kind, word]) => countOf(picked.filter((r) => r.kind === kind).length, word))
    .filter((part) => !part.startsWith('0 '));
  return { n: picked.length, text: listOf(parts), picked };
}

// The end of the selection summary: what the chosen files say besides their content.
function detailsNote() {
  const { want, results, found } = detailsCheck;
  if (!results) return '';
  let note = '';

  const located = countKinds(want.location ? results : found, hasLocation);
  if (located.n && want.location) note += ` Location will be removed from ${located.text}.`;
  else if (located.n) note += ` ${located.text} will be sent with where ${located.n === 1 ? 'it was' : 'they were'} taken.`;

  const detailed = countKinds(want.details ? results : found, hasDetails);
  if (detailed.n && want.details) {
    const what = listOf(DETAIL_WORDS.filter(([category]) => detailed.picked.some((r) => r.removed.includes(category))).map(([, word]) => word));
    note += ` ${what[0].toUpperCase()}${what.slice(1)} will be removed from ${detailed.text}.`;
  } else if (detailed.n) {
    note += ` ${detailed.text} will be sent with ${detailed.n === 1 ? 'its' : 'their'} other hidden details.`;
  }

  if (!want.location && !want.details) return note;
  for (const [kind, word, after, why] of SENT_AS_IS) {
    const n = results.filter((r) => r.note === kind).length;
    if (n) note += ` ${countOf(n, word)}${after} ${n === 1 ? 'is' : 'are'} sent as ${n === 1 ? 'it is' : 'they are'}, ${why(n === 1)}.`;
  }
  const unchecked = results.filter(notFullyChecked).length;
  if (unchecked) {
    note += ` ${countOf(unchecked, 'file')} could not be fully checked and may still carry what you chose to remove.`;
  }
  return note;
}

// The chosen files as they go: without the hidden details chosen to be removed.
// What goes, cleaned as the boxes under Send ask: the files chosen there, or a recording from
// the Live card with its own check.
function entriesToSend(entries, check = detailsCheck, source = pendingOutboundSource) {
  const { results, byFile } = check;
  const located = countKinds(results, hasLocation);
  const detailed = countKinds(results, hasDetails);
  const unchecked = results.filter(notFullyChecked).length;
  if (located.n) addActivity('transfer', `Location removed from ${located.text}`);
  if (detailed.n) addActivity('transfer', `Hidden details removed from ${detailed.text}`);
  if (unchecked) addActivity('warn', `${countOf(unchecked, 'file')} could not be fully checked for hidden details`);
  if (E2E_STATE) {
    E2E_STATE.locationsRemoved = (E2E_STATE.locationsRemoved || 0) + located.n;
    E2E_STATE.detailsRemoved = (E2E_STATE.detailsRemoved || 0) + detailed.n;
  }
  const cleaned = entries.map((entry) => {
    const result = byFile.get(entry.file);
    return result && result.file !== entry.file ? { ...entry, file: result.file } : entry;
  });
  if (!plainNamesInput || !plainNamesInput.checked || source === 'folder') return cleaned;
  addActivity('transfer', `${countOf(cleaned.length, 'file')} sent under plain names`);
  return withPlainNames(cleaned);
}

/* ---------- Camera and voice, black out and crop (Stage 40) ----------
 *
 * What is made in the page joins what is already chosen, as a pasted file does; a chosen
 * folder goes as a folder, so a photo starts a new list. An edited photo takes its
 * original's place in the list, under the same name.
 */
function addOutboundFiles(files) {
  const keep = pendingOutboundSource === 'folder' ? [] : pendingOutboundEntries;
  setPendingOutboundEntries([...keep, ...buildOutboundEntriesFromInput(files)], 'files');
  updateSendButton();
}

const capture = captureViewEl && captureSupported()
  ? new Capture(captureViewEl, {
    onFile: (file) => addOutboundFiles([file]),
    onState: (state) => { if (E2E_STATE) E2E_STATE.capture = state; },
  })
  : null;
if (openCaptureBtn && capture) {
  openCaptureBtn.hidden = false;
  openCaptureBtn.onclick = () => capture.open(openCaptureBtn);
}

// Stage 45: sealed files, on the first screen (client/seal-sheet.js). Nothing to do with a room.
const sealViewEl = document.getElementById('seal-view');
const sealSheet = sealViewEl
  ? new SealSheet(sealViewEl, {
    budget: downloadBudget,
    copyText,
    formatBytes,
    safeName: sanitizeFileName,
    warnFor: (name, head) => {
      const d = checkReceivedFile(name, head);
      if (!d) return '';
      const text = describeDisguise(d);
      return `Careful: ${text[0].toUpperCase()}${text.slice(1)}. Open it only if you trust the person who sent it.`;
    },
    download: triggerBrowserDownload,
    onState: (state) => { if (E2E_STATE) E2E_STATE.seal = state; },
  })
  : null;
for (const [id, mode] of [['seal-start', 'seal'], ['seal-open-start', 'open']]) {
  const btn = document.getElementById(id);
  if (btn && sealSheet) btn.onclick = () => sealSheet.show(btn, mode);
}

// Stage 46: sealed notes, from the same card (client/note-sheet.js). A note that comes in the
// page's own link opens at once and asks for its words; nearby devices wait until it closes.
const noteViewEl = document.getElementById('note-view');
const noteSheet = noteViewEl
  ? new NoteSheet(noteViewEl, {
    copyText,
    origin: location.origin,
    onState: (state) => {
      if (state === 'closed' && noteFromLink) {
        noteFromLink = false;
        syncNearby();
      }
      if (E2E_STATE) E2E_STATE.note = state;
    },
  })
  : null;
const noteStartBtn = document.getElementById('note-start');
if (noteStartBtn && noteSheet) noteStartBtn.onclick = () => noteSheet.show(noteStartBtn, 'seal');

function openNoteFromLink(token) {
  if (!noteSheet || !token) return;
  if (sealSheet) sealSheet.close();
  noteFromLink = true;
  syncNearby();
  requestDashboardView();
  noteSheet.show(null, 'open', token);
}
// A note link followed on a page that is already open changes only the fragment.
window.addEventListener('hashchange', () => {
  const token = readNoteLink(location.hash);
  if (!token) return;
  stripNoteFromUrl();
  openNoteFromLink(token);
});

// Stage 46: connecting without internet swaps WebRTC descriptions by QR code: a browser
// without WebRTC is not offered it.
const offlineCardEl = document.getElementById('offline-card');
if (offlineCardEl && !HAS_WEBRTC) offlineCardEl.hidden = true;

const photoEditor = editorViewEl
  ? new PhotoEditor(editorViewEl, {
    onState: (state) => {
      if (!E2E_STATE) return;
      E2E_STATE.editor = state;
      if (state === 'drawn') E2E_STATE.editorDrawn = (E2E_STATE.editorDrawn || 0) + 1;
    },
  })
  : null;
if (editPhotosBtn && photoEditor) {
  editPhotosBtn.onclick = async () => {
    const photos = pendingOutboundEntries.filter((entry) => editable(entry.file)).map((entry) => entry.file);
    if (!photos.length) return;
    // Stage 46: Tor Browser gives the page a blank picture for what it draws. An edited photo
    // made from one would go out blank, so the photos stay as they are.
    if (!canvasReadsBack()) {
      showNotice({
        tone: 'warn',
        title: 'Photos cannot be edited in this browser',
        text: 'This browser gives web pages a blank picture for what they draw, as Tor Browser does against tracking, so photos cannot be blacked out, cropped or made smaller here. They go as they are.',
      });
      return;
    }
    const changed = await photoEditor.edit(photos, editPhotosBtn);
    if (!changed.size) return;
    setPendingOutboundEntries(pendingOutboundEntries.map((entry) => {
      const file = changed.get(entry.file);
      if (!file) return entry;
      const relativePath = entry.relativePath ? entry.relativePath.replace(/[^/]*$/, file.name) : entry.relativePath;
      return { ...entry, file, name: sanitizeFileName(file.name) || entry.name, relativePath };
    }), pendingOutboundSource);
    addActivity('transfer', `${countOf(changed.size, 'photo')} edited before sending`);
    updateSendButton();
  };
}

/* ---------- Plain names (Stage 40) ----------
 *
 * A name can say more than the file: whose it is, where, what it is about. Ticked, each file
 * goes as photo-1.jpg, video-1.mp4, audio-1.m4a or file-1.pdf, by its type, keeping only the
 * ending a device needs to open it. The offer, the transfer and both rows show that name, so
 * the two people talk about the same file. Wrapping a file copies none of its bytes.
 */
const PLAIN_STEMS = [['image/', 'photo'], ['video/', 'video'], ['audio/', 'audio']];

function withPlainNames(entries) {
  const counts = new Map();
  return entries.map((entry) => {
    const { file } = entry;
    const type = String(file.type || '');
    const stem = (PLAIN_STEMS.find(([prefix]) => type.startsWith(prefix)) || [null, 'file'])[1];
    counts.set(stem, (counts.get(stem) || 0) + 1);
    const ending = /\.([a-z0-9]{1,8})$/i.exec(file.name || '');
    const name = `${stem}-${counts.get(stem)}${ending ? `.${ending[1].toLowerCase()}` : ''}`;
    return { ...entry, file: new File([file], name, { type: file.type }), name };
  });
}

/* ---------- Alerts when something arrives (Stage 35, client/alerts.js) ---------- */

const arrivalAlerts = new ArrivalAlerts();
const POPUP_ANSWERS = Object.freeze({
  granted: 'Pop-ups on while Ephera is in the background',
  denied: 'Pop-ups are blocked for this site in the browser’s settings',
  default: 'Pop-ups stay off: the browser’s question was closed',
  unsupported: 'This browser shows no pop-ups from a page',
});

function tellArrival(kind) {
  const done = arrivalAlerts.alert(kind);
  if (!E2E_STATE || !done) return;
  if (!E2E_STATE.alerts) E2E_STATE.alerts = [];
  E2E_STATE.alerts.push({ kind, ...done });
}

// Each run of files is told of once, as it finishes.
const runSettled = { in: true, out: true };

function tellSettled(direction, view) {
  const settled = view.tone === 'done' || view.tone === 'attention';
  const was = runSettled[direction];
  runSettled[direction] = settled || !view.visible;
  if (!settled || was) return;
  const missed = view.tone === 'attention';
  // Stage 41: the batch is in, as far as it will come: its zip can be made.
  if (direction === 'in') finishZipBatch();
  if (direction === 'in') tellArrival(missed ? 'not-received' : 'received');
  else tellArrival(missed ? 'not-delivered' : 'delivered');
}

function readWebkitEntryFile(entry) {
  return new Promise((resolve, reject) => {
    try {
      entry.file(resolve, reject);
    } catch (err) {
      reject(err);
    }
  });
}

function readAllWebkitDirectoryEntries(reader) {
  return new Promise((resolve, reject) => {
    const out = [];
    const pump = () => {
      try {
        reader.readEntries((batch) => {
          if (!Array.isArray(batch) || batch.length < 1) {
            resolve(out);
            return;
          }
          out.push(...batch);
          pump();
        }, reject);
      } catch (err) {
        reject(err);
      }
    };
    pump();
  });
}

async function collectOutboundEntriesFromWebkitEntry(entry, parentPath = '') {
  if (!entry) return [];

  if (entry.isFile) {
    const file = await readWebkitEntryFile(entry);
    const name = sanitizeFileName((file && file.name) || entry.name || '') || 'unnamed';
    return [{
      file,
      name,
      relativePath: parentPath ? sanitizeRelativeTransferPath(`${parentPath}/${name}`) : null,
    }];
  }

  if (!entry.isDirectory || typeof entry.createReader !== 'function') return [];

  const dirName = sanitizeFileName(entry.name || '');
  if (!dirName) return [];

  const nextParent = parentPath ? `${parentPath}/${dirName}` : dirName;
  const reader = entry.createReader();
  const children = await readAllWebkitDirectoryEntries(reader);
  const out = [];

  for (let i = 0; i < children.length; i++) {
    // eslint-disable-next-line no-await-in-loop
    const nested = await collectOutboundEntriesFromWebkitEntry(children[i], nextParent);
    if (nested.length > 0) out.push(...nested);
  }

  return out;
}

async function collectOutboundEntriesFromHandle(handle, parentPath = '') {
  if (!handle || typeof handle !== 'object') return [];

  if (handle.kind === 'file' && typeof handle.getFile === 'function') {
    const file = await handle.getFile();
    const name = sanitizeFileName((file && file.name) || handle.name || '') || 'unnamed';
    return [{
      file,
      name,
      relativePath: parentPath ? sanitizeRelativeTransferPath(`${parentPath}/${name}`) : null,
    }];
  }

  if (handle.kind !== 'directory' || typeof handle.values !== 'function') return [];

  const dirName = sanitizeFileName(handle.name || '');
  if (!dirName) return [];

  const nextParent = parentPath ? `${parentPath}/${dirName}` : dirName;
  const out = [];

  // FileSystemDirectoryHandle is async-iterable in Chromium.
  // eslint-disable-next-line no-restricted-syntax
  for await (const child of handle.values()) {
    // eslint-disable-next-line no-await-in-loop
    const nested = await collectOutboundEntriesFromHandle(child, nextParent);
    if (nested.length > 0) out.push(...nested);
  }

  return out;
}

async function buildOutboundEntriesFromDataTransfer(dataTransfer) {
  const items = dataTransfer ? Array.from(dataTransfer.items || []) : [];
  const files = dataTransfer ? Array.from(dataTransfer.files || []) : [];
  const fileItems = items.filter((item) => item && item.kind === 'file');

  // A drop can only be read while its event is being dispatched. Everything is asked
  // for here, before the first await. Asking item by item further down would find every
  // item after the first one already empty, and only one dropped file would be staged.
  const pendingHandles = [];
  const webkitEntries = [];
  for (const item of fileItems) {
    if (typeof item.getAsFileSystemHandle === 'function') {
      try {
        pendingHandles.push(item.getAsFileSystemHandle());
      } catch {
        pendingHandles.push(null);
      }
    }
    if (typeof item.webkitGetAsEntry === 'function') {
      try {
        webkitEntries.push(item.webkitGetAsEntry());
      } catch {
        webkitEntries.push(null);
      }
    }
  }

  const fromHandles = [];
  let handlesComplete = pendingHandles.length > 0;
  for (const pending of pendingHandles) {
    let handle = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      handle = await pending;
    } catch {}
    if (!handle) {
      handlesComplete = false;
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const nested = await collectOutboundEntriesFromHandle(handle);
    if (nested.length > 0) fromHandles.push(...nested);
  }
  if (handlesComplete && fromHandles.length > 0) return fromHandles;

  const fromEntries = [];
  let entriesComplete = webkitEntries.length > 0;
  for (const entry of webkitEntries) {
    if (!entry) {
      entriesComplete = false;
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const nested = await collectOutboundEntriesFromWebkitEntry(entry);
    if (nested.length > 0) fromEntries.push(...nested);
  }
  if (entriesComplete && fromEntries.length > 0) return fromEntries;

  // Neither way read every item. Use whichever found the most, so nothing that could
  // be read is left behind.
  const fromFiles = buildOutboundEntriesFromInput(files, { preferRelativePath: false });
  return [fromHandles, fromEntries, fromFiles].reduce((best, list) => (list.length > best.length ? list : best), []);
}

function hexId(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i++) {
    s += u8[i].toString(16).padStart(2, '0');
  }
  return s;
}

function hexBytes(hex) {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/* ---------- File fingerprints (Stage 37, client/sha256.js) ---------- */

// One file at a time, so a folder of thousands never reads them all at once; each file
// once, however many devices it went to. In a worker where the browser allows one, started
// with what connecting without internet needs (prefetchForOffline) or on the first file.
const fingerprintsByFile = new WeakMap();
let fingerprintTurn = Promise.resolve();
let fingerprintWorker = null;
let fingerprintAsk = null;
let fingerprintAsks = 0;

function fingerprintFile(blob) {
  let promise = fingerprintsByFile.get(blob);
  if (!promise) {
    promise = fingerprintTurn.then(() => digestAway(blob));
    fingerprintTurn = promise.catch(() => {});
    fingerprintsByFile.set(blob, promise);
    promise.catch(() => fingerprintsByFile.delete(blob));
  }
  return promise;
}

// The worker is loaded once a first, empty file has come back through it.
function warmFingerprints() {
  fingerprintFile(new Blob([])).then(() => {
    if (E2E_STATE) E2E_STATE.fingerprintWorker = fingerprintWorker ? 'ready' : 'page';
  }, () => {});
}

function digestAway(blob) {
  if (fingerprintWorker === null) {
    try {
      fingerprintWorker = new Worker(new URL('./fingerprint-worker.js', import.meta.url), { type: 'module' });
      fingerprintWorker.onmessage = ({ data }) => {
        const ask = fingerprintAsk;
        if (!ask || !data || data.id !== ask.id) return;
        fingerprintAsk = null;
        if (data.digest instanceof Uint8Array) ask.resolve(data.digest);
        else ask.reject(new Error(data.error || 'Fingerprint failed'));
      };
      // No module workers here: the page does it, a slice at a time.
      fingerprintWorker.onerror = () => {
        const ask = fingerprintAsk;
        fingerprintAsk = null;
        try { fingerprintWorker.terminate(); } catch {}
        fingerprintWorker = false;
        if (ask) digestBlob(ask.blob).then(ask.resolve, ask.reject);
      };
    } catch {
      fingerprintWorker = false;
    }
  }
  if (!fingerprintWorker) return digestBlob(blob);
  return new Promise((resolve, reject) => {
    fingerprintAsks += 1;
    fingerprintAsk = { id: fingerprintAsks, blob, resolve, reject };
    fingerprintWorker.postMessage({ id: fingerprintAsks, blob });
  });
}

// Sixteen of the sixty-four characters, in fours: enough to compare by eye.
function shortFingerprint(hex) {
  return hex.slice(0, 16).toUpperCase().match(/.{4}/g).join(' ');
}

/* ---------- Check a file's fingerprint (Stage 40) ----------
 *
 * Any file, with or without a room, read here and sent nowhere. It shows what a transfer
 * shows, so a file that came another way can be held against one that came through Ephera,
 * or against the SHA-256 a download publishes. Pasted, the first 16 characters will do.
 */
const fingerprintFileInput = document.getElementById('fingerprint-file');
const fingerprintResultEl = document.getElementById('fingerprint-result');
const fingerprintNameEl = document.getElementById('fingerprint-name');
const fingerprintCodeEl = document.getElementById('fingerprint-code');
const fingerprintCopyBtn = document.getElementById('fingerprint-copy');
const fingerprintCompareInput = document.getElementById('fingerprint-compare');
const fingerprintVerdictEl = document.getElementById('fingerprint-verdict');
let checkedFingerprint = '';
let fingerprintChecks = 0;

function renderFingerprintVerdict() {
  const wanted = fingerprintCompareInput.value.replace(/[\s:-]/g, '').toLowerCase();
  let text = '';
  let tone = '';
  if (wanted && checkedFingerprint) {
    if (!/^(?:[0-9a-f]{16}|[0-9a-f]{64})$/.test(wanted)) {
      text = 'A fingerprint is 64 characters of 0-9 and A-F, or the first 16 of them.';
    } else if (checkedFingerprint.startsWith(wanted)) {
      tone = 'ok';
      text = `The same: ${wanted.length === 64 ? 'all 64' : 'the first 16'} characters match.`;
    } else {
      tone = 'warn';
      text = 'Not the same: this is a different file, or a changed one.';
    }
  } else if (wanted) {
    text = 'Choose the file to compare.';
  }
  fingerprintVerdictEl.textContent = text;
  fingerprintVerdictEl.className = `hint${tone ? ` transfer-outcome-${tone}` : ''}`;
  if (E2E_STATE) E2E_STATE.fingerprintVerdict = tone || (text ? 'invalid' : '');
}

if (fingerprintFileInput && fingerprintResultEl && fingerprintCompareInput && fingerprintVerdictEl) {
  fingerprintFileInput.onchange = async () => {
    const file = fingerprintFileInput.files && fingerprintFileInput.files[0];
    fingerprintFileInput.value = '';
    if (!file) return;
    const turn = ++fingerprintChecks;
    checkedFingerprint = '';
    fingerprintResultEl.hidden = false;
    fingerprintNameEl.textContent = sanitizeFileName(file.name) || 'The file';
    fingerprintCodeEl.textContent = 'Reading…';
    fingerprintCodeEl.removeAttribute('title');
    fingerprintCopyBtn.hidden = true;
    renderFingerprintVerdict();
    let hex = '';
    try {
      hex = hexId(await fingerprintFile(file));
    } catch {}
    // A newer choice has its own reading.
    if (turn !== fingerprintChecks) return;
    checkedFingerprint = hex;
    fingerprintCodeEl.textContent = hex ? shortFingerprint(hex) : 'Could not be read';
    if (hex) fingerprintCodeEl.title = hex;
    fingerprintCopyBtn.hidden = !hex;
    renderFingerprintVerdict();
    if (E2E_STATE) E2E_STATE.checkedFingerprint = hex;
  };
  fingerprintCompareInput.oninput = renderFingerprintVerdict;
  fingerprintCopyBtn.onclick = () => {
    copyText(checkedFingerprint).then((ok) => {
      if (!ok) return;
      fingerprintCopyBtn.textContent = 'Copied';
      setTimeout(() => { fingerprintCopyBtn.textContent = 'Copy'; }, 2000);
    }).catch(() => {});
  };
}

const META_FLAG_ENCRYPTED = 0x01;
// A reserved-domain META frame with this flag (and not the encrypted one) is a greeting:
// its payload is the sender's link nonce. Older builds ignore unencrypted frames there.
const META_FLAG_HELLO = 0x02;
// Stage 36: a reserved-domain META frame with only this flag carries, as JSON, what the
// server carries on other connections: { type: 'capabilities' | 'ready', payload }.
const META_FLAG_APP = 0x08;
// Stage 37: the quantum-safe offer and answer (client/pq-link.js), and the fingerprint of a
// file, each in a reserved-domain META frame of its own.
const META_FLAG_PQ = 0x10;
const META_FLAG_FINGERPRINT = 0x20;
// Stage 45: what two devices say to each other about a screen, as JSON ("Show my screen"),
// and since Stage 46 about a call ("Talk live"). A description of the connection does not fit
// the 4 KiB of the other frames.
const META_FLAG_LIVE = 0x40;
const LIVE_FRAME_MAX_BYTES = 16 * 1024;
// A file's id in a fingerprint: the 32 hex characters of client/resume.js, as bytes.
const FILE_ID_BYTES = 16;
const MAX_RECEIPT_PLAINTEXT_BYTES = 1024;

/* ---------- One connection to one other device (Stage 34) ----------
 *
 * Everything that belongs to a single peer connection: its transport, the checks made on
 * it, the transfers and offers that travel over it, and what is kept to continue them after
 * a drop. A guest has one; the device that made the room has one for each guest.
 */
function createPeerLink() {
  let transport = null;
  let receiver = null;
  let sessionManager = null;
  let transportOpen = false;
  let everOpen = false;
  let peerReady = false;
  // Stage 33: the other device has said where it stands (its session, its crypto mode and
  // whether it has chosen where files go). Nothing is sent to it before.
  let peerStateKnown = false;
  let peerCapabilities = null;
  let capabilitiesCompatible = false;
  let compatibilityReason = 'Protocol negotiation pending';
  let peerCryptoMode = 'none'; // 'none' | 'passphrase'
  let peerMeaning = null;
  let restartInFlight = false;
  let restartTimer = null;
  // A restart that waits for a description under way to be answered (Stage 46).
  let restartWaiting = null;
  let pendingIce = [];

  // The peer proved (by sending a handshake frame) that it uses a passphrase,
  // even if its crypto mode has not been announced over signaling yet.
  let peerHandshakeSeen = false;
  // This connection's check of the code.
  let codeExchange = null;
  // Stage 38: on the device that made the room, whether this connection's device has shown
  // it holds the room's invite link (by starting the check); whether that check passed on
  // this connection; and how the connection was last shown to have no one in between:
  // 'code', 'link' or 'scan' (client/app.js, "Checking a connection by scanning").
  let linkKeyStarted = false;
  let linkKeyChecked = false;
  let checkedBy = '';

  // Guidance timers: purely presentational, RAM only, cleared on cleanup.
  let connectSlow = false;
  let connectSlowTimer = null;
  let cryptoCheckSlow = false;
  let cryptoCheckTimer = null;
  // How the two devices reach each other: 'direct', 'relay' (through a TURN server) or ''
  // while it is not known. Read from the connection's own statistics (client/route.js).
  let connectionRoute = '';
  let routeProbeTimer = null;
  let routeProbeToken = 0;

  let passphraseVerified = false;
  let handshakeLastSentAt = 0;
  let handshakeSending = false;
  // Bumped whenever the peer link is built or torn down, for work tied to one transport.
  let linkEpoch = 0;
  let connectDeadlineTimer = null;
  // Stage 43: when the device that made the room stops waiting for a direct route
  // (requestRelay), and whether Ephera's relay has carried all it may today.
  let relayFallbackTimer = null;
  let relayLimitReached = false;

  // Allow multiple concurrent outbound transfers (Stage 3/4 engine supports this).
  const activeSenders = new Set();

  // Track outbound transfers by transferId so we can:
  // - abort sending if the receiver requests it (peer ABORT)
  // - mark "delivered" when the receiver sends a receipt META
  const outboundTransfers = new Map(); // Map<string(hexId), { row, sender, receiptTimer, delivered }>
  // Stage 33 (client/offer.js): batches offered and not answered yet, both ways; which
  // transfer carried each offer here, so a withdrawal finds it; the files let in, so one cut
  // off can continue; and the last few ABORTs that named no transfer here.
  const outboundOffers = new Map(); // offer id → { entries, row, sender, ... }
  const inboundOffers = new Map(); // offer id → { state, offer, admission, row, reply, ... }
  const inboundOfferByTransfer = new Map(); // transfer id (hex) → offer id
  const admittedFiles = new Map(); // file id → { offerId, name, size }
  const strayAborts = [];
  let offerReaskTimer = null;
  let legacyRefusalNoticeShown = false;
  // Stage 41: the other device holds its transfers (it said so over the connection), and
  // the transfers here that show a pause, theirs or this device's, on their rows.
  let peerPaused = false;
  const holdWatchers = new Set();
  // When the last pause on this connection ended. A receipt it held back is waited for in
  // full again from then.
  let holdEndedAt = 0;

  // Stage 26: transfers cut off by a dropped connection (client/resume.js). All of it
  // lives in this tab's memory and is let go of after RESUME_HOLD_MS or by cleanup().
  const outboundResumables = new Map(); // fileId -> what is needed to continue sending
  const inboundPartials = new Map(); // fileId -> the half-received file, still open
  const inboundCompleted = new Map(); // fileId -> { totalBytes, sink, expiresAt }
  let linkRecoveryActive = false;
  // Set when the other device announced it is leaving; reset by cleanup().
  let peerLeftDeliberately = false;
  let peerSessionToken = '';
  let linkRecoveryTimer = null;
  let recoveryOfferTimer = null;
  let resumeScheduled = false;
  let lastIceState = null;
  let securityCodeEpoch = 0;

  /* ---------- Link binding (Stage 25) ----------
   *
   * Every connection gets two fresh nonces, one from each device, exchanged in the clear
   * as the first frames on the data channel. All passphrase keys are derived from them
   * (see crypto.js), so a key belongs to one connection and one direction: a frame echoed
   * back to its author, or recorded on an earlier connection, cannot be opened.
   */
  let localLinkNonce = null;
  let peerLinkNonce = null;
  let linkSecretCache = null;
  // Stage 37: this connection's quantum-safe exchange, and an offer that came before the
  // capabilities said it would.
  let pq = null;
  let earlyPqFrame = null;
  // Stage 37: fileId -> { own, peer, row, state }, the fingerprints of this device's files
  // with this one; a fingerprint for any other file is dropped. Keys made for them.
  const fingerprints = new Map();
  let fingerprintKeys = null;

  let handshakeRetryTimer = null;
  let handshakeRetryStep = 0;
  let handshakeTypingTimer = null;
  let handshakeInboundAt = 0;

  /* ---------- Transport ---------- */

  // ABORT and META frames are handled strictly in arrival order. Opening an
  // encrypted receipt takes a key derivation, so without this queue an ABORT
  // sent right after a receipt would overtake it and the reason it carried
  // would be lost.
  let controlFrameTail = Promise.resolve();
  let outboundRunning = 0;
  let outboundQueueEpoch = 0;
  const outboundWaiters = [];
  const inboundAttempts = new Map();
  // Stage 34, on the device that made the room: the guest this connection is with, by its
  // id on the signaling server, and whether it is in the room right now.
  let peerId = null;
  let peerPresent = false;
  // What the other device calls itself, and the join code its guest came with (host side).
  let deviceName = '';
  let joinCode = null;
  let securityCode = '';
  let securityDigest = '';
  // Transfers running on this connection (liveTransferCount counts the page's).
  let ownLiveTransfers = 0;

  function getAdvertisedReadyValue() {
    return !!localReady && !!capabilitiesCompatible;
  }

  function sendReadySignal() {
    sendApp('ready', {
      value: getAdvertisedReadyValue(),
      cryptoMode: getLocalCryptoMode(),
      sid: localSessionToken,
      name: LOCAL_DEVICE_NAME,
    }, peerId);
  }

  // Tells this connection's device, and no other, that it is being left (Stage 26).
  function sendLeaving() {
    try {
      const goodbye = { value: false, cryptoMode: getLocalCryptoMode(), leaving: true };
      if (offline) sendAppFrame({ type: 'ready', payload: goodbye }, { atOnce: true });
      else if (activeRoomId && ws && ws.readyState === WebSocket.OPEN) sendApp('ready', goodbye, peerId);
    } catch {}
  }

  // The code this connection is checked with: the one typed here or, on the device that
  // made the room, the one its guest came with.
  function heldJoinCode() {
    return isInitiator ? joinCode : typedJoinCode;
  }

  // Stage 38: the invite link's secret this connection is still to be checked with. A device
  // that came by a link holds the one it carried; the device that made the room holds its
  // own once the other has started the check. Without X25519 neither can check, and a page
  // that cannot puts no secret in its links.
  function heldLinkKey() {
    if (linkKeyChecked || joinCodesUsable !== true) return null;
    if (!isInitiator) return inviteLinkKey;
    return linkKeyStarted ? hostLinkKey : null;
  }

  // What this connection is still to be checked with, a join code first: { kind, secret }.
  function heldSecret() {
    const code = heldJoinCode();
    if (code) return { kind: 'code', secret: code };
    const key = heldLinkKey();
    return key ? { kind: 'link', secret: key } : null;
  }

  function evaluateCapabilitiesCompatibilityState() {
    const result = evaluateCapabilityCompatibility(localCapabilities(), peerCapabilities);
    capabilitiesCompatible = !!result.ok;
    compatibilityReason = result && typeof result.reason === 'string'
      ? result.reason
      : 'Protocol negotiation pending';

    if (E2E_STATE) {
      E2E_STATE.capabilitiesCompatible = capabilitiesCompatible;
      E2E_STATE.compatibilityReason = compatibilityReason;
      E2E_STATE.peerProtocolVersion = peerCapabilities ? peerCapabilities.protocolVersion : null;
    }

    return result;
  }

  // `ignoreFiles`: is the link ready for transfers at all, whether or not files are chosen
  // (used to continue interrupted transfers).
  // `view`: something to be seen once (Stage 38), which the other device has to know how to
  // show. `photos`: the chosen photos are that something, so they are cleaned first, as files are.
  function getSendGateState({ ignoreFiles = false, text = false, view = false, photos = false, media = false } = {}) {
    const localMode = getLocalCryptoMode();
    const modeOk = peerCryptoMode === localMode;
    const passOk = !linkKeying() || passphraseVerified;
    const fileCount = Array.isArray(pendingOutboundEntries) ? pendingOutboundEntries.length : 0;

    if (!transportOpen) {
      return { enabled: false, reason: 'Waiting for the other device to connect', localMode, modeOk, passOk, fileCount };
    }
    if (!peerCapabilities) {
      const pendingReason = compatibilityReason && compatibilityReason !== 'Protocol negotiation pending'
        ? VERSIONS_DIFFER
        : 'Checking that both devices run compatible versions';
      return { enabled: false, reason: pendingReason, localMode, modeOk, passOk, fileCount };
    }
    if (!capabilitiesCompatible) {
      return { enabled: false, reason: VERSIONS_DIFFER, localMode, modeOk, passOk, fileCount };
    }
    const held = heldSecret();
    if (held && held.kind === 'code') {
      return { enabled: false, reason: 'Checking the join code', localMode, modeOk, passOk, fileCount };
    }
    if (held) {
      // A device holding a link's secret goes on only with a device that can check it.
      const reason = peerSupportsFeature(peerCapabilities, FEATURE_LINK_KEY) || codeExchange
        ? 'Checking the invite link'
        : 'The other device cannot check this invite link: make a new invite there and open it again';
      return { enabled: false, reason, localMode, modeOk, passOk, fileCount };
    }
    if (localMode === 'none' && peerUsesPassphrase()) {
      return { enabled: false, reason: 'Enter the passphrase used by the other device', localMode, modeOk, passOk, fileCount };
    }
    if (!peerAcceptsFiles() && !text) {
      return { enabled: false, reason: 'Waiting for the other device to choose what to do with incoming files', localMode, modeOk, passOk, fileCount };
    }
    if (!modeOk) {
      const reason = localMode === 'passphrase'
        ? 'The other device has not entered the passphrase yet'
        : 'Enter the passphrase used by the other device';
      return { enabled: false, reason, localMode, modeOk, passOk, fileCount };
    }
    if (!passOk) {
      const reason = localMode === 'passphrase' ? 'Checking that both devices have the same passphrase' : 'Setting up encryption';
      return { enabled: false, reason, localMode, modeOk, passOk, fileCount };
    }
    if (text) {
      if (!peerSupportsText()) {
        return { enabled: false, reason: 'The other device runs an older Ephera: reload it there to send messages', localMode, modeOk, passOk, fileCount };
      }
      if (view && !peerSupportsFeature(peerCapabilities, FEATURE_VIEW)) {
        return { enabled: false, reason: 'The other device runs an older Ephera: reload it there to send things to see once', localMode, modeOk, passOk, fileCount };
      }
      // Stage 45: a video, a recording or a text to see once.
      if (media && !peerSupportsFeature(peerCapabilities, FEATURE_VIEW_MEDIA)) {
        return { enabled: false, reason: 'The other device runs an older Ephera: reload it there to show videos, recordings or texts once', localMode, modeOk, passOk, fileCount };
      }
      if (photos && detailsPending()) {
        return { enabled: false, idle: true, reason: 'Checking the files for hidden details', localMode, modeOk, passOk, fileCount };
      }
      return { enabled: true, reason: 'Ready to send', localMode, modeOk, passOk, fileCount };
    }
    if (!ignoreFiles && fileCount < 1) {
      // Nothing is in the way: there is simply nothing chosen yet.
      return { enabled: false, idle: true, reason: 'Choose at least one file to send', localMode, modeOk, passOk, fileCount };
    }
    if (!ignoreFiles && detailsPending()) {
      return { enabled: false, idle: true, reason: 'Checking the files for hidden details', localMode, modeOk, passOk, fileCount };
    }

    return { enabled: true, reason: 'Ready to send', localMode, modeOk, passOk, fileCount };
  }

  // A file that has gone out is still on its way until the other device has confirmed it
  // (or the wait for its confirmation is over).
  function hasUnconfirmedOutbound() {
    for (const entry of outboundTransfers.values()) {
      // An offer waiting for its answer is not a transfer (Stage 33).
      if (entry && !entry.delivered && !entry.offer) return true;
    }
    return false;
  }

  async function probeConnectionRoute() {
    const probed = transport;
    const token = routeProbeToken;
    const pc = probed && probed.pc ? probed.pc : null;
    // Through Ephera's relay there is no candidate pair to read (Stage 43).
    const epheraRelay = !!(probed && probed.relay);
    let route = 'relay';
    if (!epheraRelay) {
      if (!pc || typeof pc.getStats !== 'function') return;
      try {
        const report = await pc.getStats();
        const byId = new Map();
        report.forEach((v) => {
          if (v && typeof v.id === 'string') byId.set(v.id, v);
        });
        route = readConnectionRoute(byId);
        if (E2E_STATE) {
          E2E_STATE.remoteCandidateTypes = [...new Set([...byId.values()]
            .filter((v) => v.type === 'remote-candidate').map((v) => v.candidateType))].sort();
        }
      } catch {
        return;
      }
    }

    // The connection this was read from is gone.
    if (token !== routeProbeToken || probed !== transport || !transportOpen) return;
    if (route === connectionRoute) return;
    connectionRoute = route;
    if (E2E_STATE) E2E_STATE.route = route;
    if (route === 'relay') addActivity('conn', epheraRelay ? 'Route: through Ephera’s relay' : 'Route: through a relay');
    else if (route) addActivity('conn', 'Route: direct');
    renderPeerState();
  }

  // A new connection has new certificates, and a new code.
  function showSecurityCode(t) {
    const epoch = ++securityCodeEpoch;
    if (!t) {
      setSecurityCode('');
      return;
    }
    deriveSecurityCode(t.certificates())
      .then(({ code, digest }) => { if (epoch === securityCodeEpoch) setSecurityCode(code, digest); })
      .catch(() => {});
  }

  function setSecurityCode(code, digest = '') {
    securityCode = code;
    securityDigest = digest;
    if (link === api) renderSecurityCode(code);
    renderDevices();
  }

  function startRouteProbe() {
    stopRouteProbe();
    const token = routeProbeToken;
    let step = 0;
    const tick = () => {
      routeProbeTimer = null;
      if (token !== routeProbeToken || !transportOpen) return;
      probeConnectionRoute().catch(() => {});
      const delay = step < ROUTE_PROBE_DELAYS_MS.length ? ROUTE_PROBE_DELAYS_MS[step] : ROUTE_RECHECK_MS;
      step += 1;
      routeProbeTimer = setTimeout(tick, delay);
    };
    tick();
  }

  // The connection is gone, and what was known about its route with it.
  function stopRouteProbe() {
    routeProbeToken += 1;
    if (routeProbeTimer) {
      clearTimeout(routeProbeTimer);
      routeProbeTimer = null;
    }
    connectionRoute = '';
    if (E2E_STATE) E2E_STATE.route = '';
  }

  // With the quantum-safe secret every device sends proofs, so only what the other one
  // says about itself counts (Stage 37).
  function peerUsesPassphrase() {
    return peerCryptoMode === 'passphrase' || (peerHandshakeSeen && !pqActive());
  }

  /**
   * Where the session stands on the passphrase, from this device's point of view.
   */
  function getSecurityState() {
    // Stage 33: the code a device came in with is checked before anything else, and since
    // Stage 38 the invite link it came by.
    const held = transportOpen ? heldSecret() : null;
    if (held) {
      return { key: 'code', held: held.kind, label: held.kind === 'code' ? 'Checking the join code…' : 'Checking the invite link…', tone: 'wait' };
    }

    const localMode = getLocalCryptoMode();

    if (localMode === 'passphrase') {
      if (!transportOpen) return { key: 'set', label: 'On', tone: 'ok' };
      if (passphraseVerified) return { key: 'verified', label: 'Verified on both devices', tone: 'ok' };
      if (peerStateKnown && peerCryptoMode === 'none') return { key: 'peer-missing', label: 'Other device has none', tone: 'wait' };
      if (cryptoCheckSlow) return { key: 'mismatch', label: 'Not matching yet', tone: 'bad' };
      return { key: 'checking', label: 'Checking…', tone: 'wait' };
    }

    if (transportOpen && peerUsesPassphrase()) return { key: 'needed', label: 'Passphrase needed', tone: 'bad' };
    if (!transportOpen) return { key: 'off', label: 'Off', tone: '' };
    // Stage 37: no passphrase, but the quantum-safe secret encrypts every file all the same.
    if (pqActive()) {
      if (passphraseVerified) return { key: 'sealed', label: 'No passphrase, still encrypted', tone: 'ok' };
      if (cryptoCheckSlow) return { key: 'mismatch', label: 'Not matching yet', tone: 'bad' };
      return { key: 'checking', label: 'Checking…', tone: 'wait' };
    }
    return { key: 'plain', label: 'No passphrase', tone: 'wait' };
  }

  function isSessionVerified(security) {
    const sec = security || getSecurityState();
    return !!(
      transportOpen
      && peerCapabilities
      && capabilitiesCompatible
      && (sec.key === 'verified' || sec.key === 'sealed' || sec.key === 'plain')
    );
  }

  function resetLinkBinding() {
    localLinkNonce = null;
    peerLinkNonce = null;
    linkSecretCache = null;
    codeExchange = null;
    linkKeyStarted = false;
    linkKeyChecked = false;
    checkedBy = '';
    pq = null;
    earlyPqFrame = null;
    fingerprintKeys = null;
  }

  /* ---------- Quantum-safe keys (Stage 37, client/pq-link.js) ---------- */

  // Stage 37 features are used only when both devices said they do them. The other device
  // first, so this one's capabilities are not settled before there is a device to tell.
  function bothDo(feature) {
    return peerSupportsFeature(peerCapabilities, feature) && peerSupportsFeature(localCapabilities(), feature);
  }

  function pqActive() {
    return bothDo(FEATURE_PQ);
  }

  // What this connection's keys are made from: the passphrase, the quantum-safe secret,
  // or both. Null when nothing of Ephera's own encrypts: an older device and no passphrase.
  function linkKeying() {
    const passphrase = getLocalPassphrase();
    return passphrase || pqActive() ? { passphrase } : null;
  }

  function pqNonces() {
    const localFirst = compareBytes(localLinkNonce, peerLinkNonce) < 0;
    return localFirst
      ? { low: localLinkNonce, high: peerLinkNonce }
      : { low: peerLinkNonce, high: localLinkNonce };
  }

  // Once the connection is up, both greetings are in and both devices are known to do it.
  // The capabilities come through the server and the greetings through the connection,
  // so this is tried on each, and an offer that came first waits for the capabilities.
  function startPq() {
    if (pq || !transport || !transportOpen || !localLinkNonce || !peerLinkNonce || !pqActive()) return;
    let resolve;
    let reject;
    const secret = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    secret.catch(() => {});
    const run = { offers: pqNonces().low === localLinkNonce, state: null, done: false, secret, resolve, reject };
    pq = run;
    secret.then(() => {
      if (pq !== run) return;
      run.agreed = true;
      addActivity('conn', 'Quantum-safe keys agreed');
      if (E2E_STATE) E2E_STATE.pqAgreed = true;
      renderPeerState();
    }, (err) => {
      if (pq !== run) return;
      addActivity('warn', `Quantum-safe keys not agreed (${err && err.message ? err.message : 'failed'})`);
      if (E2E_STATE) E2E_STATE.pqFailed = true;
    });
    if (run.offers) {
      makePqOffer().then(({ offer, state }) => {
        if (pq !== run) return;
        run.state = state;
        sendPqFrame(offer);
      }, run.reject);
    }
    if (earlyPqFrame) {
      const frame = earlyPqFrame;
      earlyPqFrame = null;
      handleInboundPq(frame);
    }
  }

  function sendPqFrame(payload) {
    const frame = encodeMetaFrame(makeHandshakeTransferId(), META_FLAG_PQ, payload);
    if (frame && transport) transport.send(frame).catch(() => {});
  }

  // The first offer, or the answer to this device's offer; anything else is dropped.
  async function handleInboundPq(payload) {
    if (!pq) {
      if (transportOpen && !earlyPqFrame && payload.byteLength === PQ_OFFER_BYTES) earlyPqFrame = payload.slice();
      startPq();
      return;
    }
    const run = pq;
    if (run.done || payload.byteLength !== (run.offers ? PQ_ANSWER_BYTES : PQ_OFFER_BYTES)) return;
    if (run.offers && !run.state) return;
    run.done = true;
    try {
      if (run.offers) {
        run.resolve(await finishPqOffer(run.state, payload.slice(), pqNonces()));
      } else {
        const { answer, secret } = await answerPqOffer(payload.slice(), pqNonces());
        if (pq !== run) return;
        sendPqFrame(answer);
        run.resolve(secret);
      }
    } catch (err) {
      run.reject(err);
    }
  }

  // The slow derivation happens once per connection and passphrase; transfers reuse it.
  // With the quantum-safe secret it waits for that too.
  function getLinkSecret(keying) {
    const local = localLinkNonce;
    const peer = peerLinkNonce;
    const passphrase = keying ? keying.passphrase : null;
    // Both devices do it, so a key without the secret would not match the other's.
    if (pqActive()) startPq();
    const run = pq;
    if ((pqActive() ? !run : !passphrase) || !local || !peer) {
      return Promise.reject(new Error('The secure link is not established yet'));
    }

    const cached = linkSecretCache;
    if (cached && cached.passphrase === passphrase && cached.local === local && cached.peer === peer && cached.pq === run) {
      return cached.promise;
    }

    const promise = (run ? run.secret : Promise.resolve(null))
      .then((pqSecret) => deriveLinkSecret(passphrase, local, peer, { pqSecret }));
    linkSecretCache = { passphrase, local, peer, pq: run, promise };
    promise.catch(() => {
      if (linkSecretCache && linkSecretCache.promise === promise) linkSecretCache = null;
    });
    return promise;
  }

  // Key for something this device encrypts first (a file it sends, its passphrase proof).
  async function deriveOutboundKey(keying, transferId) {
    const local = localLinkNonce;
    const peer = peerLinkNonce;
    const secret = await getLinkSecret(keying);
    return deriveTransferKey(secret, local, peer, transferId);
  }

  // Key for something the other device encrypted first.
  async function deriveInboundKey(keying, transferId) {
    const local = localLinkNonce;
    const peer = peerLinkNonce;
    const secret = await getLinkSecret(keying);
    return deriveTransferKey(secret, peer, local, transferId);
  }

  /* ---------- File fingerprints (Stage 37) ---------- */

  function watchFingerprint(fileId, row) {
    if (!fileId || !bothDo(FEATURE_FINGERPRINT)) return;
    const rec = fingerprints.get(fileId);
    if (rec) rec.row = row;
    else fingerprints.set(fileId, { own: null, peer: null, row, state: '' });
  }

  // The fingerprint of what this device sent or kept: shown, and given to the other device.
  function fingerprintOwn(fileId, blob) {
    const rec = fingerprints.get(fileId);
    if (!rec || !blob) return;
    fingerprintFile(blob).then((digest) => {
      if (fingerprints.get(fileId) !== rec) return;
      rec.own = digest;
      showFingerprint(fileId, rec);
      sendFingerprint(fileId, rec);
    }, (err) => addActivity('warn', `Fingerprint not taken (${err && err.message ? err.message : 'failed'})`));
  }

  function showFingerprint(fileId, rec) {
    if (!rec.own) return;
    const hex = hexId(rec.own);
    const state = !rec.peer ? 'own' : (compareBytes(rec.own, rec.peer) === 0 ? 'match' : 'mismatch');
    rec.row.setFingerprint(hex, state);
    if (state === rec.state) return;
    rec.state = state;
    if (state === 'match') addActivity('transfer', `Fingerprints match: ${shortFingerprint(hex)}`);
    if (state === 'mismatch') addActivity('warn', `Fingerprints differ: ${shortFingerprint(hex)} here`);
    if (E2E_STATE) {
      if (!E2E_STATE.fingerprints) E2E_STATE.fingerprints = {};
      E2E_STATE.fingerprints[fileId] = { own: hex, peer: rec.peer ? hexId(rec.peer) : null, state };
    }
  }

  // Sealed with this connection's keys, so only the other device can read or make one.
  function fingerprintKey(direction) {
    const secret = getLinkSecret(linkKeying());
    if (!fingerprintKeys || fingerprintKeys.secret !== secret) {
      const local = localLinkNonce;
      const peer = peerLinkNonce;
      fingerprintKeys = {
        secret,
        out: secret.then((s) => deriveFingerprintKey(s, local, peer)),
        in: secret.then((s) => deriveFingerprintKey(s, peer, local)),
      };
      fingerprintKeys.out.catch(() => {});
      fingerprintKeys.in.catch(() => {});
    }
    return fingerprintKeys[direction];
  }

  async function sendFingerprint(fileId, rec) {
    if (!rec.own || !transport || !transportOpen || !peerLinkNonce || !bothDo(FEATURE_FINGERPRINT)) return;
    try {
      const id = hexBytes(fileId);
      const sealed = await sealFingerprint(await fingerprintKey('out'), id, rec.own);
      const frame = encodeMetaFrame(makeHandshakeTransferId(), META_FLAG_FINGERPRINT | META_FLAG_ENCRYPTED, concatBytes(id, sealed));
      if (frame && transport) await transport.send(frame);
    } catch {
      // Sent again on the next connection.
    }
  }

  // Each connection, once both greetings and the capabilities are in: a fingerprint may
  // have been lost with the one before.
  function sendFingerprints() {
    for (const [fileId, rec] of fingerprints) sendFingerprint(fileId, rec);
  }

  async function handleInboundFingerprint(payload, flags) {
    if (flags !== (META_FLAG_FINGERPRINT | META_FLAG_ENCRYPTED)) return;
    if (payload.byteLength !== FILE_ID_BYTES + SEALED_FINGERPRINT_BYTES) return;
    const id = payload.slice(0, FILE_ID_BYTES);
    const fileId = hexId(id);
    const rec = fingerprints.get(fileId);
    if (!rec) return;
    try {
      rec.peer = await openFingerprint(await fingerprintKey('in'), id, payload.slice(FILE_ID_BYTES));
    } catch {
      addActivity('warn', 'A fingerprint from the other device could not be opened');
      return;
    }
    showFingerprint(fileId, rec);
  }

  function sendLinkHello() {
    if (!transport || !transportOpen || !localLinkNonce) return;
    const frame = encodeMetaFrame(makeHandshakeTransferId(), META_FLAG_HELLO, localLinkNonce);
    if (!frame) return;
    transport.send(frame).catch(() => {});
  }

  function handleInboundLinkHello(payload) {
    if (!(payload instanceof Uint8Array) || payload.byteLength !== LINK_NONCE_BYTES) return;
    if (!localLinkNonce) return;
    // Our own greeting coming back is not a peer.
    if (sameBytes(payload, localLinkNonce)) return;
    // The first greeting stands for the life of the connection.
    if (peerLinkNonce) return;

    peerLinkNonce = payload.slice();
    linkSecretCache = null;
    if (E2E_STATE) E2E_STATE.linkBound = true;
    startPq();
    maybeSendPassphraseHandshake('link established', { force: true }).catch(() => {});
    ensurePassphraseHandshakeLoop();
    startCodeExchange();
    sendFingerprints();
  }

  // Each device starts once the connection is up and both greetings are in, or as soon as
  // the other one's share arrives. On the device that made the room, a share from a device
  // that came without a code is that device showing it holds the room's invite link.
  function startCodeExchange(peerStarted = false) {
    if (codeExchange || !transport || !transportOpen || !localLinkNonce || !peerLinkNonce) return;
    if (peerStarted && isInitiator && !heldJoinCode() && hostLinkKey) linkKeyStarted = true;
    const held = heldSecret();
    const feature = held && held.kind === 'link' ? FEATURE_LINK_KEY : FEATURE_CODE;
    if (!held || !(peerStarted || peerSupportsFeature(peerCapabilities, feature))) return;
    const certificates = transport.certificates();
    if (!certificates) return;

    const byLink = held.kind === 'link';
    const exchange = {
      kind: held.kind,
      host: byLink ? isInitiator : !typedJoinCode,
      run: CpaceRun.start(joinCodeRun({
        code: held.secret,
        localNonce: localLinkNonce,
        peerNonce: peerLinkNonce,
        localCert: certificates.local,
        peerCert: certificates.remote,
        link: byLink,
      })),
      key: null,
      sealed: null,
      opened: false,
    };
    codeExchange = exchange;
    exchange.run.then((run) => {
      if (codeExchange !== exchange) return;
      const frame = encodeMetaFrame(makeHandshakeTransferId(), META_FLAG_CODE, run.share);
      if (frame) transport.send(frame).catch(() => {});
    }, () => {
      if (codeExchange === exchange) joinCodeFailed();
    });
  }

  async function handleInboundCodeFrame(payload, transferId, flags) {
    if ((flags & META_FLAG_ENCRYPTED) === 0) {
      // The other device's share; the first one on a connection is the one used.
      if (payload.byteLength !== POINT_BYTES) return;
      startCodeExchange(true);
      const exchange = codeExchange;
      if (!exchange || exchange.key) return;
      const share = payload.slice();
      exchange.key = exchange.run
        .then((run) => run.finish(share))
        .then((isk) => crypto.subtle.importKey('raw', isk, 'HKDF', false, ['deriveKey']));
      exchange.sealed = exchange.key.then(() => sendCodeSeal(exchange), () => {
        if (codeExchange === exchange) joinCodeFailed();
      });
      return;
    }

    // The other device's seal, which opens only with the key a matching code gives.
    const exchange = codeExchange;
    if (!exchange || !exchange.key || exchange.opened) return;
    exchange.opened = true;
    let body = null;
    try {
      const key = await deriveTransferKey(await exchange.key, peerLinkNonce, localLinkNonce, transferId);
      body = JSON.parse(_dec.decode(await decryptMeta(key, transferId, flags, payload)));
    } catch {
      // This device's own seal goes out first, so the other one finds the mismatch itself
      // rather than only seeing this one leave.
      await exchange.sealed;
      if (codeExchange === exchange) joinCodeFailed();
      return;
    }
    if (codeExchange === exchange) joinCodeMatched(exchange, body);
  }

  async function sendCodeSeal(exchange) {
    if (codeExchange !== exchange || !transport || !transportOpen) return;
    // The host hands its passphrase over with a code; the guest's seal only shows it holds
    // the key. An invite link carries the passphrase itself, when its maker put it in.
    const body = exchange.host && exchange.kind === 'code' ? { v: 1, passphrase: getLocalPassphrase() || '' } : { v: 1 };
    const transferId = makeHandshakeTransferId();
    const flags = META_FLAG_CODE | META_FLAG_ENCRYPTED;
    try {
      const key = await deriveTransferKey(await exchange.key, localLinkNonce, peerLinkNonce, transferId);
      const sealed = await encryptMeta(key, transferId, flags, _enc.encode(JSON.stringify(body)));
      const frame = encodeMetaFrame(transferId, flags, sealed);
      if (frame && codeExchange === exchange) await transport.send(frame);
    } catch {
      // The connection is going; the next one checks the code again.
    }
  }

  function joinCodeMatched(exchange, body) {
    checkedBy = exchange.kind;
    if (exchange.kind === 'link') {
      linkKeyChecked = true;
      addActivity('conn', 'The invite link matched on both devices');
      if (E2E_STATE) E2E_STATE.linkKeyMatched = (E2E_STATE.linkKeyMatched || 0) + 1;
      // Proofs of the passphrase waited for this.
      maybeSendPassphraseHandshake('invite link matched', { force: true }).catch(() => {});
      ensurePassphraseHandshakeLoop();
      renderDevices();
      renderPeerState();
      updateSendButton();
      return;
    }
    joinCode = null;
    typedJoinCode = null;
    addActivity('conn', 'The join code matched on both devices');
    if (E2E_STATE) E2E_STATE.joinCodeMatched = (E2E_STATE.joinCodeMatched || 0) + 1;
    const passphrase = exchange.host ? null : sanitizePassphrase(body && body.passphrase);
    if (exchange.host) {
      // The guest opens this device's seal with the same key, and so has its passphrase.
      if (getLocalPassphrase()) peerCryptoMode = 'passphrase';
    } else if (passphrase && passphraseInput) {
      passphraseInput.value = passphrase;
      onPassphraseChanged();
      // Nobody is typing it: prove it now, not after a typing pause.
      if (handshakeTypingTimer) {
        clearTimeout(handshakeTypingTimer);
        handshakeTypingTimer = null;
      }
      maybeSendPassphraseHandshake('join code matched', { force: true }).catch(() => {});
      ensurePassphraseHandshakeLoop();
    }
    renderJoinCode();
    renderDevices();
    renderPeerState();
    updateSendButton();
  }

  // A wrong code, on either side, ends the session: the code is spent and nothing was sent.
  function joinCodeFailed() {
    if (codeExchange && codeExchange.kind === 'link') {
      linkKeyFailed(codeExchange.host);
      return;
    }
    const host = codeExchange ? codeExchange.host : !typedJoinCode;
    addActivity('warn', 'The join code did not match');
    if (E2E_STATE) E2E_STATE.joinCodeFailed = (E2E_STATE.joinCodeFailed || 0) + 1;
    sendLeaving();
    if (!endLink(api, {
      tone: 'warn',
      title: `${deviceLabel(api, 'A device')} typed a different join code`,
      text: 'Nothing was sent to it, and it was disconnected. The other devices are still connected.',
    })) return;
    showNotice({
      tone: 'error',
      title: 'The join code did not match',
      text: host
        ? 'The device that joined typed a different code, so nothing was sent and the room is closed. Create a room again for a new code.'
        : 'The code typed here is not the one shown on the other device, so nothing was sent. Each code works once: ask for a new one.',
    });
  }

  // Stage 38: a connection that does not pass the invite link's check ends, as one with a
  // wrong code does. Whoever is in between learns nothing it could try the secret against.
  function linkKeyFailed(host) {
    addActivity('warn', 'The invite link did not match');
    if (E2E_STATE) E2E_STATE.linkKeyFailed = (E2E_STATE.linkKeyFailed || 0) + 1;
    sendLeaving();
    if (!endLink(api, {
      tone: 'warn',
      title: `${deviceLabel(api, 'A device')} did not have this room’s invite link`,
      text: 'Nothing was sent to it, and it was disconnected. The other devices are still connected.',
    })) return;
    showNotice({
      tone: 'error',
      title: 'The invite link did not match',
      text: host
        ? 'The device that joined did not have this room’s invite link, so nothing was sent and the room is closed. Someone may have tried to get in between: create a room again.'
        : 'The connection could not be checked with this invite link, so nothing was sent. Someone may be in between: ask for a new invite and open it again.',
    });
  }

  function peerSupportsFlowControl() {
    return peerSupportsFeature(peerCapabilities, FEATURE_FLOW_CONTROL);
  }

  function peerSupportsText() {
    return peerSupportsFeature(peerCapabilities, FEATURE_TEXT);
  }

  function sendFlowAck(transferId, consumedChunks) {
    if (!transport || !transportOpen) return;
    const frame = encodeAckFrame(transferId, consumedChunks);
    if (!frame) return;
    // Best-effort and never awaited: the receive loop must not stall on its own ACK.
    transport.send(frame).catch(() => {});
  }

  function clearOutboundTransfers() {
    for (const v of outboundTransfers.values()) {
      if (v && v.receiptTimer) {
        try { clearTimeout(v.receiptTimer); } catch {}
        v.receiptTimer = null;
      }
    }
    outboundTransfers.clear();
  }

  function sendPeerAbort(transferId) {
    if (!transport || !transportOpen) return;
    const frame = encodeAbortFrame(transferId);
    if (!frame) return;
    transport.send(frame).catch(() => {});
  }

  function clearHandshakeTimers() {
    if (handshakeRetryTimer) {
      clearTimeout(handshakeRetryTimer);
      handshakeRetryTimer = null;
    }
    if (handshakeTypingTimer) {
      clearTimeout(handshakeTypingTimer);
      handshakeTypingTimer = null;
    }
    if (cryptoCheckTimer) {
      clearTimeout(cryptoCheckTimer);
      cryptoCheckTimer = null;
    }
    handshakeRetryStep = 0;
    cryptoCheckSlow = false;
  }

  function resetPassphraseVerification() {
    passphraseVerified = false;
    handshakeLastSentAt = 0;
    handshakeSending = false;
    clearHandshakeTimers();
    if (E2E_STATE) E2E_STATE.passphraseVerified = false;
  }

  function needsPassphraseProof() {
    return !!(transport && transportOpen && linkKeying() && !passphraseVerified);
  }

  /**
   * Keep proving our passphrase until the peer proves theirs. Without this, a
   * person who types the passphrase a few seconds after connecting could be
   * left waiting forever: the one handshake sent at connect time was already
   * rejected and nothing else would trigger another.
   */
  function ensurePassphraseHandshakeLoop() {
    if (!needsPassphraseProof()) {
      if (handshakeRetryTimer) {
        clearTimeout(handshakeRetryTimer);
        handshakeRetryTimer = null;
      }
      if (cryptoCheckTimer) {
        clearTimeout(cryptoCheckTimer);
        cryptoCheckTimer = null;
      }
      handshakeRetryStep = 0;
      cryptoCheckSlow = false;
      return;
    }

    if (!cryptoCheckTimer && !cryptoCheckSlow) {
      cryptoCheckTimer = setTimeout(() => {
        cryptoCheckTimer = null;
        if (!needsPassphraseProof()) return;
        cryptoCheckSlow = true;
        renderStateStrip();
      }, CRYPTO_CHECK_SLOW_MS);
    }

    if (handshakeRetryTimer) return;
    const index = Math.min(handshakeRetryStep, HANDSHAKE_RETRY_STEPS_MS.length - 1);
    handshakeRetryTimer = setTimeout(() => {
      handshakeRetryTimer = null;
      if (!needsPassphraseProof()) return;
      handshakeRetryStep += 1;
      maybeSendPassphraseHandshake('retry', { force: true }).catch(() => {});
      ensurePassphraseHandshakeLoop();
    }, HANDSHAKE_RETRY_STEPS_MS[index]);
  }

  function schedulePassphraseHandshakeAfterTyping() {
    if (handshakeTypingTimer) clearTimeout(handshakeTypingTimer);
    handshakeTypingTimer = setTimeout(() => {
      handshakeTypingTimer = null;
      maybeSendPassphraseHandshake('local passphrase changed', { force: true }).catch(() => {});
      ensurePassphraseHandshakeLoop();
    }, HANDSHAKE_TYPING_SETTLE_MS);
  }

  async function maybeSendPassphraseHandshake(reason, { force = false } = {}) {
    // Best-effort: confirms both peers share the same passphrase so we don't
    // waste time/bandwidth sending a large encrypted transfer that will fail.
    if (!transport || !transportOpen) return;
    // Stage 37: whether the quantum-safe secret goes in is known once the capabilities are.
    if (!peerCapabilities) return;
    // A join code still being checked brings the passphrase: a proof made before it could
    // not match, and would cost the other device a derivation ahead of the code's seal. A
    // proof waits for an invite link's check too: until then, the other end of the
    // connection could be anyone, and a proof is something to guess a passphrase against.
    if (heldSecret()) return;
    const keying = linkKeying();
    if (!keying) return;

    const now = Date.now();
    if (handshakeSending) return;
    const minGap = force ? HANDSHAKE_FORCE_MIN_MS : HANDSHAKE_DEBOUNCE_MS;
    if (handshakeLastSentAt && (now - handshakeLastSentAt) < minGap) return;

    // The proof is bound to the peer's nonce; its greeting triggers this again.
    if (!peerLinkNonce) return;

    handshakeSending = true;
    handshakeLastSentAt = now;

    const transferId = makeHandshakeTransferId();

    try {
      const aesKey = await deriveOutboundKey(keying, transferId);
      const obj = { v: 1, kind: 'handshake', ts: now, reason: String(reason || '') };
      const plain = _enc.encode(JSON.stringify(obj));
      if (plain.byteLength === 0 || plain.byteLength > MAX_HANDSHAKE_PLAINTEXT_BYTES) return;

      const flags = META_FLAG_ENCRYPTED;
      const encrypted = await encryptMeta(aesKey, transferId, flags, plain);
      const frame = encodeMetaFrame(transferId, flags, encrypted);
      if (!frame) return;

      await transport.send(frame);
    } catch {
      // Ignore: handshake is UX-only and must never disrupt the app.
    } finally {
      handshakeSending = false;
    }
  }

  async function handleInboundHandshakeMetaFrame(frame, transferId) {
    if (!(frame instanceof Uint8Array) || frame.byteLength < 12) return;

    const flags = frame[9] & 0xff;
    const metaLen = ((frame[10] << 8) | frame[11]) >>> 0;
    if (metaLen > (flags === META_FLAG_LIVE ? LIVE_FRAME_MAX_BYTES : 4096)) return;
    if (12 + metaLen !== frame.byteLength) return;

    if (flags === META_FLAG_LIVE) {
      await handleLiveFrame(api, frame.subarray(12, 12 + metaLen));
      return;
    }

    if ((flags & META_FLAG_CODE) !== 0) {
      await handleInboundCodeFrame(frame.subarray(12, 12 + metaLen), transferId, flags);
      return;
    }

    if (flags === META_FLAG_APP) {
      handleInboundAppFrame(frame.subarray(12, 12 + metaLen));
      return;
    }

    // Not waited for: its crypto would hold up the frames behind it, such as a join code's
    // seal, and whatever needs the secret waits for it anyway.
    if (flags === META_FLAG_PQ) {
      handleInboundPq(frame.subarray(12, 12 + metaLen)).catch(() => {});
      return;
    }
    if ((flags & ~META_FLAG_ENCRYPTED) === META_FLAG_FINGERPRINT) {
      await handleInboundFingerprint(frame.subarray(12, 12 + metaLen), flags);
      return;
    }

    const encrypted = (flags & META_FLAG_ENCRYPTED) !== 0;
    if (!encrypted) {
      if ((flags & META_FLAG_HELLO) !== 0) handleInboundLinkHello(frame.subarray(12, 12 + metaLen));
      return;
    }

    // A well-formed handshake means the peer encrypts with a passphrase, whether
    // or not we can open it. That is what lets a device that joined without one
    // ask for it straight away (with an older device: see peerUsesPassphrase).
    if (!peerHandshakeSeen) {
      peerHandshakeSeen = true;
      if (getLocalCryptoMode() !== 'passphrase') {
        renderPeerState();
        updateSendButton();
      }
    }

    const keying = linkKeying();
    if (!keying) return;

    // Bound the key-derivation work a peer can make this side do.
    const arrivedAt = Date.now();
    if (handshakeInboundAt && (arrivedAt - handshakeInboundAt) < HANDSHAKE_INBOUND_MIN_MS) return;
    handshakeInboundAt = arrivedAt;

    // Only a proof made for this connection, by the other end of it, opens with this key.
    // This device's own proof sent back to it does not, and neither does an old one.
    let aesKey = null;
    try {
      aesKey = await deriveInboundKey(keying, transferId);
    } catch {
      return;
    }

    let payload = frame.subarray(12, 12 + metaLen);
    try {
      payload = await decryptMeta(aesKey, transferId, flags, payload);
    } catch {
      if (passphraseVerified) {
        passphraseVerified = false;
        if (E2E_STATE) E2E_STATE.passphraseVerified = false;
        renderPeerState();
        updateSendButton();
      }
      ensurePassphraseHandshakeLoop();
      return;
    }

    let obj = null;
    try {
      obj = JSON.parse(_dec.decode(payload));
    } catch {
      return;
    }

    // Any successful decryption of a reserved-domain handshake META proves the passphrase matches.
    // Keep the JSON check for debugging / future-proofing, but don't require it for verification.
    if (!obj || typeof obj !== 'object' || obj.v !== 1 || obj.kind !== 'handshake') {
      // Still accept as verification if decrypt succeeded.
    }

    if (!passphraseVerified) {
      passphraseVerified = true;
      if (E2E_STATE) E2E_STATE.passphraseVerified = true;
      ensurePassphraseHandshakeLoop();
      renderPeerState();
      updateSendButton();
      // The peer just proved itself to us; make sure it has our proof too.
      maybeSendPassphraseHandshake('verified reply', { force: true }).catch(() => {});
    } else if (obj.reason !== 'verified reply') {
      // A device still proving itself has not read this one's proof: the last one may have
      // reached it before it had the passphrase, and this side stopped sending once verified.
      maybeSendPassphraseHandshake('verified reply', { force: true }).catch(() => {});
    }
  }

  async function sendReceipt(transferId, { aesKey = null, status = 'ok', sink = 'discarded', bytes = 0, reason = '' } = {}) {
    if (!transport || !transportOpen) return;
    if (!(transferId instanceof Uint8Array) || transferId.length !== 8) return;

    const b = Number.isFinite(bytes) && bytes >= 0 ? Math.floor(bytes) : 0;
    const receipt = {
      v: 1,
      kind: 'receipt',
      status: status === 'ok' ? 'ok' : 'abort',
      sink: normalizeReceiptSink(sink),
      bytes: b,
    };
    // Optional machine-readable hint so the sender can explain a refusal.
    const why = normalizeReceiptReason(reason);
    if (why && receipt.status === 'abort') receipt.reason = why;

    let plain;
    try {
      plain = _enc.encode(JSON.stringify(receipt));
    } catch {
      return;
    }

    if (plain.byteLength === 0 || plain.byteLength > MAX_RECEIPT_PLAINTEXT_BYTES) return;

    let flags = 0;
    let payload = plain;

    if (aesKey) {
      flags |= META_FLAG_ENCRYPTED;
      try {
        // Receipts have their own nonce + AAD domain: the sender already used
        // this transfer's metadata nonce for the META frame under the same key.
        payload = await encryptReceipt(aesKey, transferId, flags, plain);
      } catch {
        return;
      }
    }

    const frame = encodeMetaFrame(transferId, flags, payload);
    if (!frame) return;

    // Best-effort; never throw.
    transport.send(frame).catch(() => {});
    const short = hexId(transferId).slice(0, 8);
    addActivity('receipt', `Sent receipt ${receipt.status}/${receipt.sink} (${formatBytes(b)}) for ${short}`);
  }

  function onTransportControlFrame(data) {
    // Control frames are rare next to CHUNK frames: filter by type first so the
    // hot path costs one comparison.
    const frame = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (frame.byteLength < 9) return;

    const type = frame[0] & 0xff;

    // Flow-control ACK for one of our outbound transfers: open the send window.
    // Synchronous and order-independent, so it never waits behind the queue.
    if (type === MSG_ACK) {
      if (frame.byteLength !== ACK_FRAME_BYTES) return;
      const flowEntry = outboundTransfers.get(hexId(frame.subarray(1, 9)));
      if (flowEntry && flowEntry.sender) {
        flowEntry.sender.handleAck(decodeAckedChunks(frame));
        // What the receiver has confirmed is what the overall line counts.
        if (flowEntry.ledgerTransfer && flowEntry.resumeInfo) {
          updateTransferLedgerTransfer(flowEntry.ledgerTransfer, {
            confirmedBytes: flowEntry.resumeInfo.resumeFrom + (Number(flowEntry.sender.ackedBytes) || 0),
          });
        }
      } else if (flowEntry && flowEntry.ackTail && flowEntry.ledgerTransfer && flowEntry.resumeInfo) {
        // Everything has been handed over and the receipt is still to come. An ACK now
        // opens no window; it says how much more of the file the receiver has. Counted
        // for the overall line only, and never beyond what was sent.
        const tail = flowEntry.ackTail;
        const acked = decodeAckedChunks(frame);
        let moved = 0;
        while (Number.isInteger(acked) && tail.ackedChunks < acked && tail.sizes.length > 0) {
          moved += Number(tail.sizes.shift()) || 0;
          tail.ackedChunks += 1;
        }
        if (moved > 0) {
          tail.ackedBytes += moved;
          updateTransferLedgerTransfer(flowEntry.ledgerTransfer, {
            confirmedBytes: flowEntry.resumeInfo.resumeFrom + tail.ackedBytes,
          });
        }
      }
      return;
    }

    if (type !== MSG_ABORT && type !== MSG_META) return;

    // A frame still waiting in this queue when its connection is torn down must not be
    // applied to the connection that comes next.
    const epoch = linkEpoch;
    controlFrameTail = controlFrameTail
      .then(() => (epoch === linkEpoch ? handleOutboundControlFrame(frame, type) : null))
      .catch(() => {});
  }

  async function handleOutboundControlFrame(frame, type) {
    const transferId = frame.subarray(1, 9);

    // Passphrase verification handshake (encrypted META in reserved transferId domain).
    if (type === MSG_META && isHandshakeTransferId(transferId)) {
      await handleInboundHandshakeMetaFrame(frame, transferId);
      return;
    }

    const key = hexId(transferId);
    const entry = outboundTransfers.get(key);
    if (!entry) return;

    if (type === MSG_ABORT && entry.offer) {
      handleOfferAnswer(entry, key, 'refused');
      return;
    }

    if (type === MSG_ABORT) {
      if (entry.receiptTimer) {
        try { clearTimeout(entry.receiptTimer); } catch {}
        entry.receiptTimer = null;
      }

      try { if (entry.row) entry.row.setStatus('Stopped by the other device'); } catch {}
      try {
        if (entry.sender) {
          entry.sender.cancel('Receiver cancelled transfer', { notifyPeer: false });
        }
      } catch {}
      if (IS_E2E && E2E_STATE) {
        E2E_STATE.sentAbortCount = (E2E_STATE.sentAbortCount || 0) + 1;
        E2E_STATE.lastOutboundOutcome = 'receiver-cancelled';
      }
      if (entry.ledgerTransfer) {
        updateTransferLedgerTransfer(entry.ledgerTransfer, {
          state: 'receiver-aborted',
          detail: `Peer aborted ${entry.ledgerTransfer.title || key.slice(0, 8)}`,
        });
      }
      addActivity('warn', `Outbound ${key.slice(0, 8)} aborted by peer`);

      outboundTransfers.delete(key);
      renderStateStrip();
      return;
    }

    // META receipt frame: [type(1)] [transferId(8)] [flags(1)] [metaLen(2)] [metaPayload]
    if (frame.byteLength < 12) return;
    const flags = frame[9] & 0xff;
    const metaLen = ((frame[10] << 8) | frame[11]) >>> 0;
    if (metaLen > 4096) return;
    if (12 + metaLen !== frame.byteLength) return;

    let payload = frame.subarray(12, 12 + metaLen);
    const encrypted = (flags & META_FLAG_ENCRYPTED) !== 0;

    // A transfer that went out encrypted is only ever confirmed by an encrypted receipt.
    // A plaintext one is something anybody on the path could have written.
    if (entry.encrypted && !encrypted) {
      addActivity('warn', `Ignored an unauthenticated receipt for ${key.slice(0, 8)}`);
      return;
    }

    if (encrypted) {
      // The key this transfer was sent under, kept with it. Nothing is derived here, so a
      // peer cannot make this side do key derivations by sending receipts.
      const aesKey = entry.keyHolder ? entry.keyHolder.key : null;
      if (!aesKey) return;

      try {
        payload = await decryptReceipt(aesKey, transferId, flags, payload);
      } catch {
        return;
      }
    }

    let obj = null;
    try {
      obj = JSON.parse(_dec.decode(payload));
    } catch {
      return;
    }

    if (!obj || typeof obj !== 'object' || obj.v !== 1 || obj.kind !== 'receipt') return;

    const status = obj.status === 'ok' ? 'ok' : 'abort';
    const sink = normalizeReceiptSink(obj.sink);

    // Stage 33: the answer to an offer.
    if (entry.offer) {
      const reason = normalizeReceiptReason(obj.reason);
      handleOfferAnswer(entry, key, status === 'ok' && sink === 'accepted' ? 'accepted' : (reason || 'refused'));
      return;
    }

    // The receiver refused or stopped a transfer that is still streaming: stop
    // sending now and let startOutboundTransfer() settle the row with the reason.
    if (status !== 'ok' && entry.sender) {
      entry.sender.peerAbortReason = normalizeReceiptReason(obj.reason);
      try { entry.sender.cancel('Receiver cancelled transfer', { notifyPeer: false }); } catch {}
      return;
    }

    if (entry.receiptTimer) {
      try { clearTimeout(entry.receiptTimer); } catch {}
      entry.receiptTimer = null;
    }

    // "ok" has to be about the whole file. A receiver that confirms a different number of
    // bytes did not get what was sent.
    const sentTotal = typeof entry.getSentBytes === 'function' ? entry.getSentBytes() : null;
    const confirmedBytes = Number.isSafeInteger(obj.bytes) ? obj.bytes : -1;
    if (status === 'ok' && sentTotal !== null && confirmedBytes !== sentTotal) {
      try {
        if (entry.row) {
          entry.row.setStatus('Not confirmed · sizes differ');
          entry.row.setProgress(-1);
          entry.row.setOutcome(
            `The other device reported ${formatBytes(Math.max(0, confirmedBytes))}, but ${formatBytes(sentTotal)} was sent. Treat this file as not delivered and send it again.`,
            { warn: true }
          );
        }
      } catch {}
      if (entry.ledgerTransfer) {
        updateTransferLedgerTransfer(entry.ledgerTransfer, {
          state: 'receipt-abort',
          detail: `Receipt size mismatch for ${entry.ledgerTransfer.title || key.slice(0, 8)}`,
        });
      }
      addActivity('warn', `Receipt size mismatch for ${key.slice(0, 8)}: sent ${sentTotal}, confirmed ${confirmedBytes}`);
      if (IS_E2E && E2E_STATE) E2E_STATE.receiptMismatchCount = (E2E_STATE.receiptMismatchCount || 0) + 1;
      outboundTransfers.delete(key);
      renderStateStrip();
      return;
    }

    if (status === 'ok') {
      const deliveredDetail = {
        saved: 'Delivered and saved by peer',
        download: 'Delivered and handed to the peer’s browser as a download',
        shown: 'Delivered and shown by peer',
      }[sink] || 'Delivered and discarded by peer';
      try {
        if (entry.row) {
          entry.row.setStatus('Delivered');
          entry.row.setOutcome(SEEN_ONCE_DELIVERED[entry.seenOnce] || DELIVERED_TEXT[sink] || DELIVERED_TEXT.saved, { ok: sink !== 'discarded', warn: sink === 'discarded' });
        }
      } catch {}
      if (entry.ledgerTransfer) {
        updateTransferLedgerTransfer(entry.ledgerTransfer, {
          state: sink === 'shown' ? 'delivered-text' : `delivered-${sink}`,
          sink,
          detail: deliveredDetail,
        });
      }
      addActivity('receipt', `Receipt ok (${sink}) for ${key.slice(0, 8)}`);
      entry.delivered = true;
      sessionFinishedTransfers += 1;
      if (IS_E2E && E2E_STATE) {
        E2E_STATE.deliveredCount = (E2E_STATE.deliveredCount || 0) + 1;
        if (sink === 'saved') E2E_STATE.deliveredSavedCount = (E2E_STATE.deliveredSavedCount || 0) + 1;
        if (sink === 'download') E2E_STATE.deliveredDownloadCount = (E2E_STATE.deliveredDownloadCount || 0) + 1;
        if (sink === 'discarded') E2E_STATE.deliveredDiscardCount = (E2E_STATE.deliveredDiscardCount || 0) + 1;
        if (sink === 'shown') E2E_STATE.deliveredTextCount = (E2E_STATE.deliveredTextCount || 0) + 1;
      }
      renderStateStrip();
    } else {
      const reason = normalizeReceiptReason(obj.reason);
      const refusal = reason ? describeReceiverRefusal(reason) : null;
      try {
        if (entry.row) {
          entry.row.setStatus(refusal ? refusal.status : 'Stopped by the other device');
          if (refusal) {
            entry.row.setProgress(-1);
            entry.row.setOutcome(refusal.outcome, { warn: true });
          }
        }
      } catch {}
      if (entry.ledgerTransfer) {
        updateTransferLedgerTransfer(entry.ledgerTransfer, {
          state: 'receipt-abort',
          detail: `Receiver aborted ${entry.ledgerTransfer.title || key.slice(0, 8)}`,
        });
      }
      addActivity('receipt', `Receipt abort for ${key.slice(0, 8)}`);
    }

    outboundTransfers.delete(key);
    renderStateStrip();
  }

  // `withoutServer` (Stage 36): the descriptions go by QR code, whole, and only this
  // device's own addresses can be in them, so no ICE server is asked and none is told.
  function createTransport({ withoutServer = false } = {}) {
    linkEpoch += 1;
    peerPaused = false;
    resetLinkBinding();
    localLinkNonce = createLinkNonce();
    if (E2E_STATE) E2E_STATE.transportsMade = (E2E_STATE.transportsMade || 0) + 1;
    transport = withoutServer
      ? new EpheraTransport(null, [])
      : new EpheraTransport({
        sendCandidate: (candidate) => {
          if (!E2E_NO_DIRECT) sendSignal({ candidate }, peerId);
        },
      }, connectionIceServers() || undefined, getRtcConfig() || undefined);
    // Stage 46: once nothing is waiting for an answer, a restart that waited goes, or else a
    // screen's or a call's request that waited for its turn. After the event, so that the
    // answer that made the connection stable is sent first.
    transport.onSignalingStable = () => setTimeout(() => {
      if (restartWaiting) {
        const reason = restartWaiting;
        restartWaiting = null;
        triggerIceRestart(reason).catch(() => {});
        return;
      }
      sendWaitingOffer(api);
    }, 0);
    transport.onOpen = () => {
      transportOpen = true;
      if (transport.relay) relayLimitReached = false;
      if (E2E_STATE) E2E_STATE.epheraRelay = transport.relay;
      if (E2E_STATE && transport.pc) {
        const config = transport.pc.getConfiguration();
        E2E_STATE.connectionConfig = {
          policy: config.iceTransportPolicy,
          urls: (config.iceServers || []).flatMap((server) => [].concat(server.urls || [])),
        };
      }
      if (!everOpen) tellArrival('connected');
      everOpen = true;
      const recovered = linkRecoveryActive;
      endLinkRecovery();
      clearConnectGuidance();
      clearNotice();
      if (recovered && (outboundResumables.size > 0 || inboundPartials.size > 0)) {
        addActivity('transfer', 'Connection back; interrupted transfers continue once both devices are verified');
      }
      if (recovered) scheduleOfferReaskCheck();
      setStatus(transport.relay ? 'Connected through Ephera’s relay' : 'Connected');
      sendLocalCapabilities('transport open', peerId);
      // Announce our crypto mode right away (ready or not) so each side can
      // tell the person whether a passphrase is still missing.
      try { sendReadySignal(); } catch {}
      renderPeerState();
      updateSendButton();
      if (E2E_STATE) E2E_STATE.transportOpen = true;
      startLinkLiveness();
      startRouteProbe();
      showSecurityCode(transport);
      // First frame on the channel: the passphrase proof below is bound to both nonces.
      sendLinkHello();
      // Stage 41: a device that holds its transfers says so to every device it connects to.
      if (transfersPaused) sendAppFrame({ type: 'pause', payload: { on: true } });
      maybeSendPassphraseHandshake('transport open').catch(() => {});
      ensurePassphraseHandshakeLoop();
    };

    transport.onClose = handleTransportEnded;
    transport.onError = handleTransportEnded;
    transport.onState = handleTransportState;

    // Without the server, the attempt starts once both codes are read (acceptAnswer).
    if (!withoutServer) watchConnectAttempt();

    // Drain any candidates that arrived before transport existed.
    if (pendingIce.length > 0) {
      const list = pendingIce;
      pendingIce = [];
      for (const c of list) {
        transport.addIceCandidate(c).catch(() => {});
      }
    }

    initReceiver();

    // Listen for peer control frames (ABORT + META receipt) for outbound transfers.
    transport.addEventListener('chunk', onTransportControlFrame);
  }

  // If no channel appears soon, say why that might be; give up on an attempt that goes on.
  function watchConnectAttempt() {
    clearConnectGuidance();
    connectSlowTimer = setTimeout(() => {
      connectSlowTimer = null;
      if (transportOpen || !transport) return;
      connectSlow = true;
      renderStateStrip();
    }, CONNECT_SLOW_MS);
    connectDeadlineTimer = setTimeout(() => {
      connectDeadlineTimer = null;
      if (transportOpen || !transport) return;
      addActivity('warn', 'No connection before the deadline; giving up on this attempt');
      handleTransportEnded();
    }, E2E_CONNECT_DEADLINE_MS || CONNECT_DEADLINE_MS);
    // Stage 43: the device that made the room moves to Ephera's relay when no direct route
    // has opened by then.
    if (isInitiator && !offline && relayAvailable && transport && !transport.relay) {
      relayFallbackTimer = setTimeout(() => {
        relayFallbackTimer = null;
        requestRelay('no direct route yet');
      }, E2E_RELAY_FALLBACK_MS || RELAY_FALLBACK_MS);
    }
  }

  // Stage 43: the device that made the room stops trying to reach the other one directly and
  // asks the rooms for Ephera's relay. Its own attempt ends first, so the two devices can
  // never be left on different routes; the other device follows the ticket it is given.
  function requestRelay(reason) {
    if (relayFallbackTimer) {
      clearTimeout(relayFallbackTimer);
      relayFallbackTimer = null;
    }
    if (!isInitiator || offline || !relayAvailable || !transport || transportOpen || transport.relay) return;
    if (!requestRelaySession(peerId)) return;
    transport.awaitRelay();
    addActivity('conn', `Connecting through Ephera’s relay: ${reason}`);
    setStatus('Connecting through Ephera’s relay…');
    if (E2E_STATE) E2E_STATE.relayRequests = (E2E_STATE.relayRequests || 0) + 1;
  }

  // The other device cannot reach this one directly, or must not: it asks the device that
  // made the room to move to the relay, since only that one asks the rooms for it.
  function askForRelay(reason) {
    if (isInitiator || offline || !relayAvailable || !transport || transportOpen || transport.relay) return;
    transport.awaitRelay();
    sendSignal({ relay: true }, peerId);
    addActivity('conn', `Connecting through Ephera’s relay: ${reason}`);
    setStatus('Connecting through Ephera’s relay…');
  }

  // A ticket for Ephera's relay. The device that made the room takes the one it asked for, if
  // it is still waiting for it. The other device takes its ticket whatever it was doing: the
  // first device has already let go of everything else.
  function useRelayTicket(ticket) {
    if (offline) return;
    if (ticket.role === 'a') {
      if (!transport || transportOpen || !transport.relay || transport.channel) return;
    } else {
      if (transport && transportOpen) {
        addActivity('conn', 'The other device offered a new connection; replacing the old one');
        beginLinkRecovery({ wasOpen: true });
      }
      if (!transport) createTransport();
    }
    try {
      transport.openRelay(RELAY_URL, ticket);
    } catch {
      handleTransportEnded();
    }
  }

  // The rooms could not give these two devices a relay session: today's allowance is spent
  // ('limit'), the relay is off or busy, or the other device has gone. The device that made
  // the room has already let go of its direct attempt, so the attempt ends on both devices
  // rather than leaving the other one to wait for its deadline.
  function relayUnavailable(reason) {
    if (reason === 'limit') relayLimitReached = true;
    addActivity('warn', reason === 'limit' ? 'Ephera’s relay has carried all it can today' : 'Ephera’s relay is not available right now');
    if (!transport || transportOpen || transport.channel || (isInitiator && !transport.relay)) return;
    handleTransportEnded();
  }

  /* ---------- Without the server (Stage 36) ---------- */

  // The first device's description, for its code. A code shown before and not answered
  // is replaced.
  async function describeOffer() {
    if (transport && !transportOpen) resetPeerLink();
    createTransport({ withoutServer: true });
    await transport.createOffer();
    noteDescriptionRetry();
    return transport ? transport.gatheredDescription() : null;
  }

  // The second device's description, answering the first one's code. After a drop it
  // replaces the connection that was lost, so what was cut off can continue.
  async function describeAnswer(offer) {
    if (transport) {
      if (transportOpen) beginLinkRecovery({ wasOpen: true });
      else resetPeerLink();
    }
    createTransport({ withoutServer: true });
    await transport.handleOffer(offer);
    noteDescriptionRetry();
    return transport ? transport.gatheredDescription() : null;
  }

  // The first device has read the second one's code: the two can find each other now.
  async function acceptAnswer(answer) {
    if (!transport || transportOpen) return false;
    await transport.handleAnswer(answer);
    watchConnectAttempt();
    return true;
  }

  // What the server would carry between the two devices (abilities, readiness, a goodbye)
  // goes over the connection instead.
  function sendAppFrame(app, { atOnce = false } = {}) {
    if (!transport || !transportOpen) return false;
    const frame = encodeMetaFrame(makeHandshakeTransferId(), META_FLAG_APP, _enc.encode(JSON.stringify(app)));
    if (!frame) return false;
    if (atOnce) return transport.sendAtOnce(frame);
    transport.send(frame).catch(() => {});
    return true;
  }

  function handleInboundAppFrame(payload) {
    let app = null;
    try { app = JSON.parse(_dec.decode(payload)); } catch {}
    if (!app) return;
    // Stage 41: only ever over the connection, so the server never learns of a pause.
    if (app.type === 'pause') handlePeerPause(app.payload);
    // Only a connection made without the server has nothing else to carry these.
    else if (offline && (app.type === 'capabilities' || app.type === 'ready')) handleAppSignal(app);
  }

  /* ---------- Pause (Stage 41) ---------- */

  // Why this connection's transfers are held: "Paused" on this device, "Paused by …" on the
  // other one. Empty when they may move.
  function holdText() {
    if (transfersPaused) return 'Paused';
    return peerPaused ? `Paused by ${deviceLabel(api, 'the other device')}` : '';
  }

  function refreshHolds() {
    if (!holdText()) holdEndedAt = performance.now();
    for (const show of holdWatchers) show();
  }

  // This device paused or continued: tell the other one, and show it here.
  function applyPause() {
    sendAppFrame({ type: 'pause', payload: { on: transfersPaused } });
    refreshHolds();
  }

  function handlePeerPause(payload) {
    const paused = !!payload && payload.on === true;
    if (paused === peerPaused) return;
    peerPaused = paused;
    addActivity('transfer', `${deviceLabel(api)} ${paused ? 'paused' : 'continued'} its transfers`);
    refreshHolds();
    renderPeerState();
    scheduleOverallRender({ now: true });
  }

  // A goodbye given to the connection is on its way before the connection is closed under it.
  async function letGoodbyeLeave() {
    if (!transport) return;
    await transport.flushed(300);
    // Handed over is not yet sent: a moment more.
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  function clearConnectGuidance() {
    if (connectSlowTimer) {
      clearTimeout(connectSlowTimer);
      connectSlowTimer = null;
    }
    if (connectDeadlineTimer) {
      clearTimeout(connectDeadlineTimer);
      connectDeadlineTimer = null;
    }
    if (relayFallbackTimer) {
      clearTimeout(relayFallbackTimer);
      relayFallbackTimer = null;
    }
    connectSlow = false;
  }

  /**
   * Throw away a half-built connection but keep the room, so the same invite
   * keeps working. Only meaningful for the device that created the room.
   */
  function resetPeerLink() {
    linkEpoch += 1;
    resetLinkBinding();
    resetOutboundQueue();
    clearConnectGuidance();
    peerReady = false;
    peerStateKnown = false;
    peerSessionToken = '';
    peerCapabilities = null;
    capabilitiesCompatible = false;
    compatibilityReason = 'Protocol negotiation pending';
    peerCryptoMode = 'none';
    peerHandshakeSeen = false;
    peerMeaning = null;
    resetPassphraseVerification();
    restartInFlight = false;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    pendingIce = [];
    lastIceState = null;

    if (sessionManager) {
      sessionManager.handleClose();
      sessionManager.destroy();
      sessionManager = null;
    }
    if (receiver) {
      receiver.destroy();
      receiver = null;
    }
    if (transport) {
      transport.destroy();
      transport = null;
    }

    if (E2E_STATE) {
      E2E_STATE.peerReady = false;
      E2E_STATE.capabilitiesCompatible = false;
      E2E_STATE.compatibilityReason = compatibilityReason;
      E2E_STATE.peerProtocolVersion = null;
      E2E_STATE.iceConnectionState = null;
      E2E_STATE.restartInFlight = false;
      E2E_STATE.liveness = false;
    }

    renderPeerState();
    updateSendButton();
  }

  // Stage 33: with a device that takes the beat, one that vanishes is noticed in seconds
  // (transport.js startLiveness).
  function startLinkLiveness() {
    if (!transport || !transportOpen || !capabilitiesCompatible) return;
    if (!peerSupportsFeature(peerCapabilities, FEATURE_ALIVE)) return;
    transport.startLiveness(encodeAliveFrame());
    if (E2E_STATE) E2E_STATE.liveness = true;
  }

  /**
   * The WebRTC transport closed or errored. Say what happened instead of
   * silently dropping the person back at the start.
   */
  function handleTransportEnded() {
    screenLinkGone(api);
    callLinkGone(api);
    if (transport && transport.wentSilent) {
      addActivity('conn', `Nothing heard from the other device for ${transport.quietMs / 1000} seconds`);
      if (E2E_STATE) E2E_STATE.silentDrops = (E2E_STATE.silentDrops || 0) + 1;
    }
    if (transport && transport.relay && transport.channel && transport.channel.closeCode === RELAY_CLOSE_LIMIT) {
      relayLimitReached = true;
      addActivity('warn', 'Ephera’s relay has carried all it can today');
    }
    const failedText = relayLimitReached ? RELAY_LIMIT_TEXT : CONNECT_FAILED_TEXT;
    const wasOpen = transportOpen;
    const hadLiveTransfers = hasLiveTransfers();
    const hadOwnTransfers = ownLiveTransfers > 0 || hasUnconfirmedOutbound();

    // Without the server, an attempt that did not connect, a first one or one replacing a
    // lost connection, is tried again by swapping codes.
    if (!wasOpen && offline && activeRoomId) {
      resetPeerLink();
      offlineAttemptFailed();
      return;
    }

    // A working connection dropped, or an attempt to replace one did not work out: keep the
    // room and connect again, so interrupted transfers can continue (Stage 26). Not when the
    // other device has said it is leaving.
    if ((wasOpen || linkRecoveryActive) && activeRoomId && !peerLeftDeliberately) {
      beginLinkRecovery({ wasOpen, hadLiveTransfers });
      return;
    }

    if (!wasOpen && isInitiator && activeRoomId && ws && ws.readyState === WebSocket.OPEN) {
      resetPeerLink();
      setStatus('Could not connect to the other device. The room is still open.');
      showNotice({
        tone: 'warn',
        title: 'Could not connect to the other device',
        text: `${failedText} The room is still open, so they can try the same invite again.`,
      });
      return;
    }

    if (!endLink(api, wasOpen ? {
      tone: hadOwnTransfers ? 'error' : 'info',
      title: peerLeftDeliberately ? `${deviceLabel(api)} left` : `${deviceLabel(api)} disconnected`,
      text: hadOwnTransfers
        ? 'What was moving between it and this device was stopped. The other devices are still connected.'
        : 'The other devices are still connected.',
    } : {
      tone: 'warn',
      title: `Could not connect to ${deviceLabel(api, 'the new device')}`,
      text: failedText,
    })) return;

    if (wasOpen) {
      showNotice({
        tone: hadLiveTransfers ? 'error' : 'info',
        title: 'The connection to the other device ended',
        text: hadLiveTransfers
          ? 'A transfer was still running and was stopped. Nothing is kept, so reconnect and send that file again from the start.'
          : 'They left, closed the tab, or the network dropped. Start or join a room to connect again.',
      });
    } else {
      showNotice({
        tone: 'warn',
        title: 'Could not connect to the other device',
        text: failedText,
      });
    }
  }

  /**
   * Stage 26: the peer link is gone but the room is not. Running transfers become
   * interrupted ones (kept in memory), the link is reset, and the device that made the
   * room offers a new connection. Whoever comes back has to pass the same checks as before
   * anything continues. If no connection is back within LINK_RECOVERY_MS, the session ends
   * the way it always did.
   */
  function beginLinkRecovery({ wasOpen = false } = {}) {
    // Senders still running were cut off by the link, not stopped by anybody.
    for (const s of activeSenders) {
      try { s.linkLost = true; } catch {}
    }
    interruptTransfersAwaitingReceipt();
    interruptOutboundOffers();
    interruptInboundOffers();

    resetPeerLink();
    transportOpen = false;
    stopRouteProbe();
    showSecurityCode(null);
    if (E2E_STATE) {
      E2E_STATE.transportOpen = false;
      if (wasOpen) E2E_STATE.linkRecoveries = (E2E_STATE.linkRecoveries || 0) + 1;
    }

    if (!linkRecoveryActive) {
      linkRecoveryActive = true;
      if (E2E_STATE) E2E_STATE.linkRecoveryActive = true;
      linkRecoveryTimer = setTimeout(giveUpLinkRecovery, LINK_RECOVERY_MS);
      addActivity('conn', 'Connection to the other device lost; reconnecting in the same room');
      showNotice(offline ? {
        tone: 'warn',
        title: 'Connection lost. Swap codes again',
        text: 'Transfers that were running continue from where they stopped once the two devices are connected again.',
      } : {
        tone: 'warn',
        title: 'Connection lost. Reconnecting…',
        text: 'The room is still open. Transfers that were running continue from where they stopped once the other device is back.',
      });
    }
    setStatus('Reconnecting to the other device…');

    if (offline) restartOfflinePairing();
    else if (isInitiator) scheduleRecoveryOffer();
    else if (!ws || ws.readyState !== WebSocket.OPEN) scheduleSignalingReconnect();
    updateSendButton();
    scheduleOverallRender({ now: true });
  }

  function endLinkRecovery({ quiet = false } = {}) {
    if (recoveryOfferTimer) {
      clearTimeout(recoveryOfferTimer);
      recoveryOfferTimer = null;
    }
    if (linkRecoveryTimer) {
      clearTimeout(linkRecoveryTimer);
      linkRecoveryTimer = null;
    }
    if (!linkRecoveryActive) return;
    linkRecoveryActive = false;
    if (E2E_STATE) E2E_STATE.linkRecoveryActive = false;
    if (!quiet) addActivity('conn', 'Reconnected to the other device');
    scheduleOverallRender({ now: true });
  }

  function giveUpLinkRecovery({ peerLeft = false } = {}) {
    linkRecoveryTimer = null;
    if (!linkRecoveryActive) return;
    endLinkRecovery({ quiet: true });
    if (transportOpen) return;
    const hadInterrupted = outboundResumables.size > 0 || inboundPartials.size > 0;
    if (!endLink(api, {
      tone: peerLeft ? 'info' : 'error',
      title: peerLeft ? `${deviceLabel(api)} left` : `${deviceLabel(api)} did not come back`,
      text: hadInterrupted
        ? 'Its interrupted transfers were stopped and nothing partial was kept. The other devices are still connected.'
        : 'The other devices are still connected.',
    })) return;
    let text = 'They left, closed the tab, or the network dropped. Start or join a room to connect again.';
    if (peerLeft) {
      text = hadInterrupted
        ? 'They left the room, so the interrupted transfers were stopped and nothing partial was kept.'
        : 'They left the room. Start or join a room to connect again.';
    } else if (hadInterrupted) {
      text = 'It could not be restored within two minutes, so the interrupted transfers were stopped and nothing partial was kept. Start or join a room to connect again.';
    }
    showNotice({
      tone: peerLeft ? 'info' : 'error',
      title: 'The connection to the other device ended',
      text,
    });
  }

  // The device that made the room offers the replacement connection.
  function scheduleRecoveryOffer() {
    if (!isInitiator || recoveryOfferTimer) return;
    recoveryOfferTimer = setTimeout(async () => {
      recoveryOfferTimer = null;
      if (!linkRecoveryActive || !isInitiator || transportOpen) return;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        // Offered again once signaling is back (attemptSignalingReconnect).
        scheduleSignalingReconnect();
        return;
      }
      // An attempt nobody answered is replaced, not stacked.
      if (transport) resetPeerLink();
      try {
        await startConnection();
      } catch {
        addActivity('warn', 'Could not create the connection offer');
        if (transport && !transportOpen) handleTransportEnded();
      }
    }, 750);
  }

  /**
   * A connection offer that is not a renegotiation of the current connection (a new
   * session id in its o= line) means the other device started over after a drop.
   */
  function isFreshConnectionOffer(sdp) {
    try {
      const current = transport && transport.pc && transport.pc.remoteDescription
        ? transport.pc.remoteDescription.sdp
        : '';
      const sessionId = (text) => {
        const m = /^o=\S+\s+(\S+)\s/m.exec(String(text || ''));
        return m ? m[1] : '';
      };
      const next = sessionId(sdp && sdp.sdp);
      const prev = sessionId(current);
      return !!(next && prev && next !== prev);
    } catch {
      return false;
    }
  }

  async function startConnection() {
    createTransport();
    if (startsOnEpheraRelay()) {
      requestRelay(relayReason());
      return;
    }
    const offer = await transport.createOffer();
    noteDescriptionRetry();
    sendSignal({ sdp: offer }, peerId);
  }

  // The browser refused a description it had just made, and the transport made it again on
  // a new peer connection (transport.js _startOver).
  function noteDescriptionRetry() {
    const retries = transport ? transport.takeDescriptionRetries() : 0;
    if (retries === 0) return;
    addActivity('warn', 'This browser refused its own connection description; made it again on a new connection');
    if (E2E_STATE) E2E_STATE.descriptionRetries = (E2E_STATE.descriptionRetries || 0) + retries;
  }

  async function handleSignal(payload) {
    if (!payload || typeof payload !== 'object') return;

    if (payload.app) {
      handleAppSignal(payload.app);
    }

    // Stage 43: the other device asks to move to Ephera's relay (askForRelay).
    if (payload.relay === true) requestRelay('the other device asked for it');

    if (payload.sdp) {
      if (payload.sdp.type === 'offer') {
        // The other device started over after a drop: the old connection is gone even if
        // this side has not noticed yet (Stage 26). An offer is always a new connection to a
        // device on the relay.
        if (transport && (transport.relay || isFreshConnectionOffer(payload.sdp))) {
          addActivity('conn', 'The other device offered a new connection; replacing the old one');
          if (transportOpen) beginLinkRecovery({ wasOpen: true });
          else resetPeerLink();
        }
        if (!transport) createTransport();
        if (startsOnEpheraRelay()) {
          askForRelay(relayReason());
          return;
        }
        // Stage 46: a restart from the device that made the room, while this one waited for an
        // answer to a request of its own: the request is taken back and made again after.
        if (transport.pc && transport.pc.signalingState === 'have-local-offer') liveOfferTakenBack(api);
        const answer = await transport.handleOffer(payload.sdp);
        noteDescriptionRetry();
        sendSignal({ sdp: answer }, peerId);
      } else {
        if (transport) {
          await transport.handleAnswer(payload.sdp);
          if (restartInFlight) {
            restartInFlight = false;
            if (E2E_STATE) E2E_STATE.restartInFlight = false;
            setStatus('Connected');
          }
        }
      }
    }

    if (payload.candidate) {
      if (transport) {
        try {
          await transport.addIceCandidate(payload.candidate);
        } catch {
          // One unusable candidate does not end the attempt; others may still work.
        }
      } else {
        // Candidate can arrive before offer in some networks.
        // Queue it until transport exists.
        if (pendingIce.length < 256) pendingIce.push(payload.candidate);
      }
    }
  }

  function handleAppSignal(app) {
    if (!app || typeof app.type !== 'string') return;

    if (app.type === 'capabilities') {
      const incoming = sanitizeCapabilities(app.payload);
      if (!incoming) {
        peerCapabilities = null;
        capabilitiesCompatible = false;
        compatibilityReason = 'Invalid peer capabilities payload';
        if (E2E_STATE) {
          E2E_STATE.capabilitiesCompatible = false;
          E2E_STATE.compatibilityReason = compatibilityReason;
          E2E_STATE.peerProtocolVersion = null;
        }
        addActivity('warn', compatibilityReason);
        setStatus(VERSIONS_DIFFER);
        renderPeerState();
        updateSendButton();
        if (localReady) {
          try { sendReadySignal(); } catch {}
        }
        return;
      }

      peerCapabilities = incoming;
      const result = evaluateCapabilitiesCompatibilityState();

      if (result.ok) {
        addActivity('conn', `Protocol compatible (negotiated v${result.negotiatedVersion})`);
        startLinkLiveness();
        startCodeExchange();
        // Stage 37: whether keys take the quantum-safe secret is known from here on.
        startPq();
        maybeSendPassphraseHandshake('capabilities', { force: true }).catch(() => {});
        ensurePassphraseHandshakeLoop();
        sendFingerprints();
      } else {
        addActivity('warn', compatibilityReason);
        setStatus(VERSIONS_DIFFER);
      }

      renderPeerState();
      updateSendButton();
      if (localReady) {
        try { sendReadySignal(); } catch {}
      }
      return;
    }

    if (app.type === 'ready') {
      // The other device pressed Leave room: nothing will come back, so a connection that
      // is being restored ends now instead of after LINK_RECOVERY_MS (Stage 26).
      if (app.payload && app.payload.leaving === true) {
        addActivity('conn', 'The other device left the room');
        peerLeftDeliberately = true;
        if (linkRecoveryActive && !transportOpen) {
          giveUpLinkRecovery({ peerLeft: true });
          return;
        }
      }
      peerReady = !!(app.payload && app.payload.value);
      peerStateKnown = true;
      peerSessionToken = isFileId(app.payload && app.payload.sid) ? app.payload.sid : '';
      deviceName = sanitizeDeviceName(app.payload && app.payload.name) || deviceName;
      settleForeignInboundOffers(peerSessionToken);
      peerCryptoMode = (app.payload && app.payload.cryptoMode === 'passphrase')
        ? 'passphrase'
        : 'none';
      addActivity('conn', `Peer readiness update: ${peerReady ? 'ready' : 'not ready'} (crypto=${peerCryptoMode})`);

      renderPeerState();
      updateSendButton();
      maybeSendPassphraseHandshake('peer ready').catch(() => {});
      ensurePassphraseHandshakeLoop();
      if (E2E_STATE) E2E_STATE.peerReady = peerReady;
      return;
    }

    // Inbound only. This build never sends a file's type or size through the
    // signaling server (the encrypted peer-to-peer META frame carries them);
    // an older peer may still send this hint, so it is displayed, not required.
    if (app.type === 'meaning') {
      const mr = new MeaningReceiver();
      mr.onMeaning = (meaning) => {
        const parts = [];
        if (meaning.category) parts.push(meaning.category);
        if (meaning.sizeRange) parts.push(meaning.sizeRange);
        if (meaning.mimeHint) parts.push(meaning.mimeHint);
        peerMeaning = parts.join(' / ') || 'unknown';
        renderPeerState();
      };
      mr.handle(app.payload);
    }
  }

  function handleTransportState(e) {
    const state = e && e.iceConnectionState ? e.iceConnectionState : null;
    if (E2E_STATE) E2E_STATE.iceConnectionState = state;

    if (!state) return;
    if (state !== lastIceState) {
      addActivity('conn', `ICE state: ${state}`);
      lastIceState = state;
    }
    // Stage 36: without the server nothing can carry an ICE restart, so a connection that
    // failed is over now rather than once it has gone quiet. Before it opened, too: Firefox
    // gives up on a second device's attempt about five seconds after its code is shown when
    // it cannot reach the first device by the name that one gave, and the second device then
    // shows a fresh code at once (offlineAttemptFailed).
    if (offline) {
      if (state === 'failed') handleTransportEnded();
      return;
    }
    // Stage 43: an attempt that failed before it opened goes on through Ephera's relay.
    if (!transportOpen) {
      if (state === 'failed') {
        if (isInitiator) requestRelay('no direct route');
        else askForRelay('no direct route');
      }
      return;
    }
    if (!isInitiator) return;

    // Attempt ICE restart if the connection looks unhealthy.
    if (state === 'failed') {
      triggerIceRestart('ice failed').catch(() => {});
      return;
    }

    if (state === 'disconnected') {
      // Give it a short window to self-heal; restart if it stays disconnected.
      if (restartTimer) return;
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (!transport || transport.destroyed) return;
        if (!transport.pc) return;
        if (transport.pc.iceConnectionState !== 'disconnected') return;
        triggerIceRestart('ice disconnected').catch(() => {});
      }, 1500);
    }
  }

  async function triggerIceRestart(reason) {
    if (!isInitiator) return;
    if (restartInFlight) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      // Best-effort: try to regain signaling so ICE restart can happen.
      addActivity('warn', `ICE restart deferred (${reason}): signaling unavailable`);
      scheduleSignalingReconnect();
      return;
    }
    if (!transport || transport.destroyed) return;
    // A screen or a call asked for a description over the connection, and it is not answered
    // yet: the restart waits until it is (transport.onSignalingStable), as two cannot be under
    // way at once.
    if (transport.pc && transport.pc.signalingState !== 'stable') {
      restartWaiting = reason;
      return;
    }

    restartInFlight = true;
    if (E2E_STATE) {
      E2E_STATE.restartInFlight = true;
      E2E_STATE.restartCount = (E2E_STATE.restartCount || 0) + 1;
    }

    try {
      const offer = await transport.createOffer({ iceRestart: true });
      sendSignal({ sdp: offer }, peerId);
      addActivity('conn', `ICE restart triggered (${reason})`);
      setStatus('Reconnecting…');
    } catch (err) {
      restartInFlight = false;
      if (E2E_STATE) E2E_STATE.restartInFlight = false;
      addActivity('warn', `ICE restart failed (${reason})`);
      throw err;
    }
  }

  async function startOutboundTransfer(entry, { weight, keying, markE2E = false, ledgerTransfer = null, resume = null, text = null, view = false, once = false } = {}) {
    const file = entry && entry.file ? entry.file : entry;
    if (!file || !transport) return false;
    // A message, or since Stage 38 a photo to see once (Stage 45: or a video, a recording or
    // a text, `view` saying which): shown on the other device, never kept there, and never
    // continued after a drop.
    const inline = text !== null || !!view;
    const seenOnce = view ? (VIEW_LIMITS[view] ? view : 'photo') : (text !== null && once ? 'message' : '');

    const relativePath = sanitizeRelativeTransferPath(entry && entry.relativePath);
    const displayName = getOutboundEntryDisplayName(entry && entry.file ? entry : { file });
    const totalBytes = Number(file.size) || 0;

    // Stage 26: a resumed transfer is the same file (same id, same row) continuing from
    // the point the receiver confirmed. `sentBytes` below counts this transfer only; the
    // row shows the whole file.
    const fileId = resume && resume.fileId ? resume.fileId : createFileId();
    const resumeFrom = resume
      ? Math.max(0, Math.min(totalBytes, Math.floor(Number(resume.offset) || 0)))
      : 0;
    const startSessionEpoch = sessionEpoch;
    // The device this file is for: the one connected when it was sent.
    const peerToken = resume ? resume.peerToken : peerSessionToken;
    let paused = false;

    liveTransferCount += 1;
    ownLiveTransfers += 1;
    syncTransferWakeLock();
    // The title says "Transferring…" from here on, as it does when a file comes in.
    renderStateStrip();
    addActivity('transfer', resume
      ? `Outbound resume: ${displayName} from ${formatBytes(resumeFrom)} of ${formatBytes(totalBytes)}`
      : `Outbound start: ${displayName} (${formatBytes(file.size || 0)})`);
    if (resume && E2E_STATE) {
      E2E_STATE.resumedOutboundCount = (E2E_STATE.resumedOutboundCount || 0) + 1;
      E2E_STATE.lastOutboundResumeOffset = resumeFrom;
    }
    if (ledgerTransfer) {
      updateTransferLedgerTransfer(ledgerTransfer, {
        title: displayName,
        totalBytes: totalBytes || 0,
        state: 'sending',
        detail: `Streaming ${displayName}`,
      });
    }
    let sentBytes = 0;
    let lastPct = null;
    const speedMeter = new RateMeter();
    let lastSpeedTs = 0;
    let cancelled = false;

    const row = resume && resume.row ? resume.row : addTransferRow({
      direction: 'out',
      title: seenOnce === 'message' ? 'Message to read once' : displayName,
      device: api,
      ours: seenOnce === 'message',
    });
    // What is sent to be seen once is not shown here either.
    if (text !== null && !once) row.setMessage(text);
    else if (!inline && !resume && canPreview(file.type, totalBytes)) row.setThumbnail(file);
    if (!inline) watchFingerprint(fileId, row);

    const srcReader = (resumeFrom > 0 ? file.slice(resumeFrom) : file).stream().getReader();
    const stream = new ReadableStream({
      async pull(controller) {
        let readResult;
        try {
          readResult = await srcReader.read();
        } catch (err) {
          try { controller.error(err); } catch {}
          try { srcReader.releaseLock(); } catch {}
          return;
        }

        const { done, value } = readResult;
        if (done) {
          controller.close();
          try { srcReader.releaseLock(); } catch {}
          return;
        }

        const u8 = value instanceof Uint8Array ? value : new Uint8Array(value);
        sentBytes += u8.byteLength;
        row.setBytes(resumeFrom + sentBytes);
        if (ledgerTransfer) {
          updateTransferLedgerTransfer(ledgerTransfer, {
            bytes: resumeFrom + sentBytes,
            state: cancelled ? 'cancelling' : 'sending',
          });
        }

        if (markE2E && E2E_STATE) E2E_STATE.sentBytes = sentBytes;
        if (IS_E2E && E2E_STATE) E2E_STATE.sentTotalBytes += u8.byteLength;

        const now = performance.now();
        if (now - lastSpeedTs >= 250) {
          lastSpeedTs = now;
          speedMeter.sample(now, sentBytes);
          const bps = speedMeter.rate();
          if (bps > 0) row.setSpeed(`${formatBytes(bps)}/s`);
        }

        if (!cancelled && totalBytes > 0) {
          const pct = Math.min(100, Math.floor(((resumeFrom + sentBytes) / totalBytes) * 100));
          // A message goes in one piece, so its row has no bar, here or on the other device.
          if (text === null) row.setProgress(pct);
          if (pct !== lastPct) {
            lastPct = pct;
            row.setStatus(`${(!inline && holdText()) || (resume ? 'Continuing' : 'Sending')} · ${pct}%`);
          }
        }

        controller.enqueue(u8);
      },

      cancel() {
        try {
          const p = srcReader.cancel();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {}
        try { srcReader.releaseLock(); } catch {}
      },
    });

    // What the receiver needs to show how far the whole run has got (client/tally.js).
    const runNow = ledgerTransfer && outboundTally.has(ledgerTransfer) ? outboundTally.snapshot() : null;

    // Holds this transfer's key so the receipt can be opened with it later.
    const keyHolder = { key: null };
    const localSender = new EpheraSender(transport, {
      weight,
      ...(keying ? {
        deriveKey: async (id) => {
          keyHolder.key = await deriveOutboundKey(keying, id);
          return keyHolder.key;
        },
      } : null),
      // Only apply a window if the peer will actually acknowledge chunks.
      flowWindowChunks: peerSupportsFlowControl() ? FLOW_WINDOW_CHUNKS : 0,
      // Stage 41: a message or a photo to see once is too small to hold back. Stage 49: through
      // the relay, a file leaves a call or a screen its room.
      ...(inline ? null : { paused: !!holdText(), pace: { delay: (bytes) => Math.max(sendPace.delay(bytes), relayPace(transport)?.delay(bytes) ?? 0), get piece() { return relayPace(transport)?.piece; } } }),
      meta: {
        // A photo to see once goes without its name: there is nothing to save it under.
        name: view ? null : (file.name || null),
        type: file.type || null,
        // Always stated, zero included: the receiver checks what it got against it. For a
        // resumed transfer it is what this transfer carries; `total` is the whole file.
        size: totalBytes - resumeFrom,
        path: relativePath || null,
        fid: fileId,
        ...(text !== null ? { kind: 'text', ...(once ? { once: true } : null) } : null),
        ...(view ? { kind: 'view', show: seenOnce } : null),
        // Stage 33: the offer the other device accepted this file under.
        ...(entry && entry.offerId ? { offer: entry.offerId } : null),
        ...(resume ? { off: resumeFrom, total: totalBytes } : null),
        ...(runNow && runNow.runId
          ? { run: runNow.runId, runFiles: runNow.joined, runBytes: runNow.grossBytes }
          : null),
      },
    });
    activeSenders.add(localSender);

    // Stage 41: held on either device, the sender waits and the row says why.
    const showHold = () => {
      const by = holdText();
      localSender.setPaused(!!by);
      if (cancelled) return;
      const pct = totalBytes > 0 ? Math.min(100, Math.floor(((resumeFrom + sentBytes) / totalBytes) * 100)) : 0;
      row.setStatus(`${by || (resume ? 'Continuing' : 'Sending')} · ${pct}%`);
      if (by) row.setSpeed('');
    };
    if (!inline) holdWatchers.add(showHold);

    row.setStatus(resume ? 'Continuing' : 'Sending');
    if (!inline && holdText()) showHold();
    row.setCancel(() => {
      cancelled = true;
      row.setStatus('Stopping');
      addActivity('warn', `Outbound cancel requested: ${displayName}`);
      if (ledgerTransfer) {
        updateTransferLedgerTransfer(ledgerTransfer, {
          state: 'cancelling',
          detail: `Cancelling ${displayName}`,
        });
      }
      try { localSender.cancel('Transfer cancelled by sender'); } catch {}
    });

    // Start immediately so transferId is assigned synchronously.
    const startPromise = localSender.start(stream);
    const transferId = localSender.transferId;
    const transferKey = transferId ? hexId(transferId) : null;
    const clearOutboundTracking = () => {
      if (!transferKey) return;
      const tracked = outboundTransfers.get(transferKey);
      if (tracked && tracked.receiptTimer) {
        try { clearTimeout(tracked.receiptTimer); } catch {}
        tracked.receiptTimer = null;
      }
      outboundTransfers.delete(transferKey);
    };
    if (transferKey) {
      outboundTransfers.set(transferKey, {
        row,
        sender: localSender,
        receiptTimer: null,
        delivered: false,
        ledgerTransfer,
        // What a genuine receipt has to match.
        encrypted: !!keying,
        keyHolder,
        getSentBytes: () => sentBytes,
        // Stage 26: enough to continue this file if the link drops before the receipt.
        // A message is not continued after a drop; it is short enough to send again.
        resumeInfo: !inline ? { fileId, entry, totalBytes, weight, resumeFrom, peerToken } : null,
        seenOnce,
        ackedBytesAtFinish: 0,
        ackTail: null,
      });
      addActivity('transfer', `Outbound transfer id=${transferKey.slice(0, 8)} weight=${Math.max(1, Number(weight) || 1)}`);
    }

    try {
      await startPromise;

      // The receiver refused or stopped this transfer while the last of it was going out.
      // The send finished all the same, but nothing was delivered: settle it below like
      // any other refusal instead of calling it sent.
      if (!cancelled && localSender.cancelReason) throw new Error(String(localSender.cancelReason));

      row.setBytes(totalBytes || sentBytes);
      if (totalBytes > 0 && text === null) row.setProgress(100);
      row.setSpeed('');

      if (cancelled) {
        row.setStatus('Cancelled');
        addActivity('warn', `Outbound cancelled: ${displayName}`);
        if (ledgerTransfer) {
          updateTransferLedgerTransfer(ledgerTransfer, {
            bytes: totalBytes || sentBytes,
            state: 'cancelled',
            detail: `Cancelled ${displayName}`,
          });
        }
        if (E2E_STATE) E2E_STATE.lastOutboundOutcome = 'sender-cancelled';
        clearOutboundTracking();
        return false;
      }

      let awaitingReceipt = false;
      if (transferKey) {
        const entry = outboundTransfers.get(transferKey);
        if (entry) {
          // Release sender reference after successful send; keep row only until receipt or timeout.
          entry.ackedBytesAtFinish = Number(localSender.ackedBytes) || 0;
          // What the receiver had not acknowledged yet, so the overall line keeps moving
          // until the receipt arrives (sizes only; see the ACK branch).
          const tail = localSender.ackTail;
          entry.ackTail = tail && Array.isArray(tail.sizes)
            ? {
              ackedChunks: Math.max(0, Math.floor(Number(tail.ackedChunks) || 0)),
              sizes: tail.sizes.slice(),
              ackedBytes: entry.ackedBytesAtFinish,
            }
            : null;
          entry.sender = null;
          awaitingReceipt = true;

          const receiptTimeoutMs = receiptWaitMs();
          const expire = () => {
            const cur = outboundTransfers.get(transferKey);
            if (!cur) return;
            if (!cur.delivered) {
              // Stage 41: a pause on either device holds the receipt back too.
              const wait = holdText() ? receiptTimeoutMs : holdEndedAt + receiptTimeoutMs - performance.now();
              if (wait > 0) {
                cur.receiptTimer = setTimeout(expire, wait);
                return;
              }
              try { if (cur.row) cur.row.setStatus('Sent · the other device did not confirm'); } catch {}
              if (cur.ledgerTransfer) {
                updateTransferLedgerTransfer(cur.ledgerTransfer, {
                  state: 'receipt-timeout',
                  detail: `Receipt timeout for ${cur.ledgerTransfer.title || transferKey.slice(0, 8)}`,
                });
              }
              addActivity('warn', `Receipt timeout for ${transferKey.slice(0, 8)}`);
            }
            outboundTransfers.delete(transferKey);
            renderStateStrip();
          };
          entry.receiptTimer = setTimeout(expire, receiptTimeoutMs);
        }
      }

      row.setStatus(awaitingReceipt ? 'Sent · waiting for the other device to confirm' : 'Sent');
      if (ledgerTransfer) {
        updateTransferLedgerTransfer(ledgerTransfer, {
          bytes: totalBytes || sentBytes,
          state: awaitingReceipt ? 'awaiting-receipt' : 'sent',
          detail: awaitingReceipt
            ? `Awaiting receiver receipt for ${displayName}`
            : `Sent ${displayName}`,
        });
      }
      addActivity('transfer', awaitingReceipt
        ? `Outbound sent: ${displayName} (awaiting receipt)`
        : `Outbound sent: ${displayName}`);
      if (IS_E2E && E2E_STATE) E2E_STATE.sentDoneCount = (E2E_STATE.sentDoneCount || 0) + 1;
      if (markE2E && E2E_STATE) E2E_STATE.sentDone = true;
      if (!inline) fingerprintOwn(fileId, file);
      return true;
    } catch (err) {
      const cancellationReason = String(localSender.cancelReason || '').trim();
      const receiverCancelled = cancellationReason === 'Receiver cancelled transfer';

      // Stage 26: cut off by the link, not stopped by anybody. Keep what is needed to
      // continue from the point the receiver confirmed, while this session lasts.
      if (!cancelled && !cancellationReason && localSender.linkLost && !inline
        && sessionEpoch === startSessionEpoch && activeRoomId) {
        clearOutboundTracking();
        paused = true;
        registerOutboundResumable({
          fileId,
          entry,
          totalBytes,
          weight,
          row,
          ledgerTransfer,
          offset: resumeFrom + (Number(localSender.ackedBytes) || 0),
          peerToken,
        });
        return false;
      }

      if (cancelled || cancellationReason) {
        const state = receiverCancelled ? 'receiver-cancelled' : 'cancelled';
        const refusal = receiverCancelled ? describeReceiverRefusal(localSender.peerAbortReason) : null;
        const status = refusal ? refusal.status : 'Cancelled';
        row.setStatus(status);
        row.setProgress(-1);
        row.setSpeed('');
        if (refusal) row.setOutcome(refusal.outcome, { warn: true });
        addActivity('warn', `Outbound ${status}: ${displayName}`);
        if (ledgerTransfer) {
          updateTransferLedgerTransfer(ledgerTransfer, {
            bytes: totalBytes || sentBytes,
            state,
            detail: receiverCancelled
              ? `Receiver cancelled ${displayName}`
              : `Cancelled ${displayName}`,
          });
        }
        if (E2E_STATE) {
          E2E_STATE.lastOutboundOutcome = receiverCancelled
            ? 'receiver-cancelled'
            : 'sender-cancelled';
        }
        clearOutboundTracking();
        return false;
      }

      row.setStatus('Failed');
      addActivity('warn', `Outbound aborted: ${displayName} (${err && err.message ? err.message : 'send failed'})`);
      if (ledgerTransfer) {
        updateTransferLedgerTransfer(ledgerTransfer, {
          bytes: totalBytes || sentBytes,
          state: 'aborted',
          detail: `Aborted ${displayName}`,
          outcome: err && err.message ? err.message : 'send failed',
        });
      }
      if (IS_E2E && E2E_STATE) E2E_STATE.sentAbortCount = (E2E_STATE.sentAbortCount || 0) + 1;
      if (IS_E2E && E2E_STATE && !E2E_STATE.error) {
        const detail = err && err.message ? err.message : 'send failed';
        const name = displayName || 'unknown';
        E2E_STATE.error = `send failed (${name}): ${detail}`;
      }

      clearOutboundTracking();
      return false;
    } finally {
      activeSenders.delete(localSender);
      holdWatchers.delete(showHold);
      // A paused transfer keeps the Cancel button registerOutboundResumable() gave it.
      if (!paused) row.setCancel(null);
      liveTransferCount = Math.max(0, liveTransferCount - 1);
      ownLiveTransfers = Math.max(0, ownLiveTransfers - 1);
      renderStateStrip();
    }
  }

  /* ---------- Resume after a dropped connection (Stage 26) ---------- */

  function peerSupportsResume() {
    return peerSupportsFeature(peerCapabilities, FEATURE_RESUME);
  }

  function registerOutboundResumable({ fileId, entry, totalBytes, weight, row = null, ledgerTransfer = null, offset = 0, peerToken = '' }) {
    if (!fileId || !entry) return;
    const previous = outboundResumables.get(fileId);
    if (previous && previous.expiryTimer) clearTimeout(previous.expiryTimer);

    const total = Math.max(0, Number(totalBytes) || 0);
    const rec = {
      fileId,
      entry,
      totalBytes: total,
      weight,
      row,
      ledgerTransfer,
      offset: Math.max(0, Math.min(total, Math.floor(Number(offset) || 0))),
      peerToken: typeof peerToken === 'string' ? peerToken : '',
      expiryTimer: null,
    };
    rec.expiryTimer = setTimeout(() => dropOutboundResumable(fileId, 'expired'), RESUME_HOLD_MS);
    outboundResumables.set(fileId, rec);

    const pct = total > 0 ? Math.floor((rec.offset / total) * 100) : 0;
    if (row) {
      row.setStatus(`Paused at ${pct}% · connection lost`);
      row.setBytes(rec.offset);
      if (total > 0) row.setProgress(pct);
      row.setSpeed('');
      row.setOutcome('Continues from here once the other device is back.', {});
      row.setCancel(() => dropOutboundResumable(fileId, 'cancelled'));
    }
    if (ledgerTransfer) {
      updateTransferLedgerTransfer(ledgerTransfer, {
        bytes: rec.offset,
        confirmedBytes: rec.offset,
        state: 'interrupted',
        detail: `Paused at ${pct}%: waiting for the connection`,
      });
    }
    addActivity('transfer', `Outbound paused at ${formatBytes(rec.offset)} of ${formatBytes(total)} (connection lost)`);
    if (E2E_STATE) E2E_STATE.outboundResumablesCount = outboundResumables.size;
    updateSendButton();
  }

  function dropOutboundResumable(fileId, why) {
    const rec = outboundResumables.get(fileId);
    if (!rec) return;
    outboundResumables.delete(fileId);
    settleDroppedResumable(rec, why);
    if (E2E_STATE) E2E_STATE.outboundResumablesCount = outboundResumables.size;
    renderStateStrip();
  }

  // Transfers that were fully sent but not yet confirmed when the link dropped: the
  // receiver may or may not have the whole file, so they are continued like the others.
  function interruptTransfersAwaitingReceipt() {
    for (const [key, tracked] of Array.from(outboundTransfers.entries())) {
      if (!tracked || tracked.sender || tracked.delivered || !tracked.resumeInfo) continue;
      if (tracked.receiptTimer) {
        try { clearTimeout(tracked.receiptTimer); } catch {}
        tracked.receiptTimer = null;
      }
      outboundTransfers.delete(key);
      const info = tracked.resumeInfo;
      registerOutboundResumable({
        fileId: info.fileId,
        entry: info.entry,
        totalBytes: info.totalBytes,
        weight: info.weight,
        row: tracked.row,
        ledgerTransfer: tracked.ledgerTransfer,
        offset: info.resumeFrom + (Number(tracked.ackedBytesAtFinish) || 0),
        peerToken: info.peerToken,
      });
    }
  }

  // Called whenever the send gate may have changed: continue paused transfers once the new
  // connection has passed every check a new transfer would have to pass.
  function maybeResumeInterrupted() {
    if ((outboundResumables.size === 0 && !hasOffersToResend()) || resumeScheduled) return;
    if (!transportOpen || !getSendGateState({ ignoreFiles: true }).enabled) return;
    resumeScheduled = true;
    setTimeout(() => {
      resumeScheduled = false;
      resumeInterruptedNow();
    }, 0);
  }

  function resumeInterruptedNow() {
    if (!transportOpen || !getSendGateState({ ignoreFiles: true }).enabled) return;
    // Stage 33: offers not answered before the drop are offered again first.
    resendOutboundOffers();
    if (outboundResumables.size === 0) return;
    if (!peerSupportsResume()) {
      for (const fileId of Array.from(outboundResumables.keys())) dropOutboundResumable(fileId, 'unsupported');
      return;
    }

    const keying = linkKeying();
    const records = Array.from(outboundResumables.values());
    outboundResumables.clear();
    if (E2E_STATE) E2E_STATE.outboundResumablesCount = 0;

    // Only for the device they were sent to. Whoever else has joined the room in the
    // meantime gets nothing that was not sent to them on purpose.
    const sameDevice = records.filter((rec) => rec.peerToken && rec.peerToken === peerSessionToken);
    const otherDevice = records.filter((rec) => !sameDevice.includes(rec));
    for (const rec of otherDevice) settleDroppedResumable(rec, 'different');
    if (otherDevice.length > 0) {
      if (E2E_STATE) E2E_STATE.resumeDroppedDifferent = (E2E_STATE.resumeDroppedDifferent || 0) + otherDevice.length;
      showNotice({
        tone: 'warn',
        title: 'A different device connected',
        text: 'Transfers that were paused for the previous device were not continued. Send again if this device should have those files.',
      });
      renderStateStrip();
    }
    if (sameDevice.length === 0) return;
    addActivity('transfer', `Continuing ${sameDevice.length} interrupted transfer(s)`);

    for (const rec of sameDevice) {
      if (rec.expiryTimer) {
        clearTimeout(rec.expiryTimer);
        rec.expiryTimer = null;
      }
      if (rec.row) {
        rec.row.setCancel(null);
        rec.row.setStatus('Waiting to continue');
      }
      setTimeout(async () => {
        const slot = await acquireOutboundSlot();
        if (slot === null || !transport || !transportOpen) {
          // The link dropped again before this one started: it stays paused.
          if (slot !== null) releaseOutboundSlot(slot);
          if (activeRoomId) registerOutboundResumable(rec);
          return;
        }
        try {
          await startOutboundTransfer(rec.entry, {
            weight: rec.weight,
            keying,
            ledgerTransfer: rec.ledgerTransfer,
            resume: rec,
          });
        } catch {
          // startOutboundTransfer settles its own row.
        } finally {
          releaseOutboundSlot(slot);
        }
      }, 0);
    }
  }

  // Resolves with a token once a slot is free, or with null if the connection the file
  // was queued for has gone in the meantime.
  function acquireOutboundSlot() {
    const epoch = outboundQueueEpoch;
    if (outboundRunning < MAX_CONCURRENT_OUTBOUND) {
      outboundRunning += 1;
      return Promise.resolve(epoch);
    }
    return new Promise((resolve) => {
      outboundWaiters.push(() => resolve(epoch === outboundQueueEpoch ? epoch : null));
    });
  }

  function releaseOutboundSlot(token) {
    // A slot from an earlier connection is no longer counted.
    if (token === null || token !== outboundQueueEpoch) return;
    const next = outboundWaiters.shift();
    if (next) next();
    else outboundRunning = Math.max(0, outboundRunning - 1);
  }

  // The peer link is gone: nothing that was waiting may be sent to whoever connects next.
  function resetOutboundQueue() {
    outboundQueueEpoch += 1;
    outboundRunning = 0;
    const waiting = outboundWaiters.splice(0);
    for (const wake of waiting) wake();
  }

  // Sends a batch: a few files at a time, each with its own row, all in one run.
  async function launchOutboundBatch(files, { weight, peerToken }) {
    setStatus(files.length === 1 ? 'Sending 1 file' : `Sending ${files.length} files`);

    const keying = linkKeying();
    const source = inferOutboundSource(files);
    const totalBytes = files.reduce((sum, current) => {
      const file = current && current.file ? current.file : null;
      return sum + Math.max(0, Number(file && file.size) || 0);
    }, 0);
    const batchRoot = source === 'folder' ? getOutboundBatchRoot(files) : '';
    // A new run, unless the previous one is still going: then these files join it.
    if (outboundTally.snapshot().open === 0) outboundTally.reset(createFileId());
    const ledgerEntry = createTransferLedgerEntry({
      direction: 'out',
      source,
      count: files.length,
      totalBytes,
      title: buildOutboundBatchTitle(files, source),
      detail: source === 'folder'
        ? `Streaming folder payloads${batchRoot ? ` from ${batchRoot}` : ''}`
        : `Streaming ${files.length} file payload${files.length === 1 ? '' : 's'}`,
    });

    // Start transfers on a new task so the click handler returns immediately,
    // even when many files are queued.
    const tasks = files.map((entry, i) => new Promise((resolve) => {
      const displayName = getOutboundEntryDisplayName(entry);
      const transfer = createTransferLedgerTransfer(ledgerEntry, {
        title: displayName,
        totalBytes: Number(entry && entry.file && entry.file.size) || 0,
        state: 'queued',
      });
      outboundTally.join(transfer);
      setTimeout(async () => {
        const slot = await acquireOutboundSlot();
        if (slot === null && linkRecoveryActive && activeRoomId) {
          // Queued when the link dropped: it starts once the connection is back.
          registerOutboundResumable({
            fileId: createFileId(),
            entry,
            totalBytes: Number(entry && entry.file && entry.file.size) || 0,
            weight,
            ledgerTransfer: transfer,
            offset: 0,
            peerToken,
          });
          resolve(false);
          return;
        }
        if (slot === null) {
          updateTransferLedgerTransfer(transfer, {
            state: 'cancelled',
            detail: `Not sent: the connection ended before ${displayName} was started`,
          });
          resolve(false);
          return;
        }
        try {
          resolve(await startOutboundTransfer(entry, {
            weight,
            keying,
            markE2E: IS_E2E && i === 0,
            ledgerTransfer: transfer,
          }));
        } catch {
          resolve(false);
        } finally {
          releaseOutboundSlot(slot);
        }
      }, 0);
    }));
    scheduleOverallRender({ now: true });
    const results = await Promise.all(tasks);

    const ok = results.filter(Boolean).length;
    const fail = results.length - ok;
    if (fail > 0 && (linkRecoveryActive || outboundResumables.size > 0)) {
      setStatus('Connection lost. Paused transfers continue once the other device is back.');
      return;
    }
    setStatus(fail === 0 ? 'Sent' : `${ok} sent, ${fail} not sent`);
  }

  function peerSupportsOffers() {
    return peerSupportsFeature(peerCapabilities, FEATURE_OFFER);
  }

  // Whether files can be sent to the other device now. One that is asked before each batch
  // takes an offer whether or not it has chosen where files go; an older one has to choose
  // first. Either way, not before it has said where it stands.
  function peerAcceptsFiles() {
    return peerReady || (peerStateKnown && peerSupportsOffers());
  }

  // Offers whose row shows. For its first OFFER_ROW_DELAY_MS an offer counts as files on
  // their way, so a device that accepts at once never shows a wait.
  function countWaitingOutboundOffers() {
    let n = 0;
    for (const offer of outboundOffers.values()) {
      if (!offer.rowTimer) n += 1;
    }
    return n;
  }

  function countPendingInboundOffers() {
    let n = 0;
    for (const rec of inboundOffers.values()) {
      if (rec.state === 'pending') n += 1;
    }
    return n;
  }

  /* Sending: offer, wait for the answer, then send what was accepted. */

  async function offerBatch(entries, { weight }) {
    const offer = {
      id: createFileId(),
      entries,
      weight,
      // The device it is offered to, and the only one its files go to.
      peerToken: peerSessionToken,
      totalBytes: entries.reduce((sum, entry) => sum + Math.max(0, Number(entry.file && entry.file.size) || 0), 0),
      thumbs: [],
      body: null,
      row: null,
      rowTimer: null,
      sender: null,
      transferId: null,
      transferKey: '',
      // Delivered again once the connection is back.
      resend: false,
    };
    outboundOffers.set(offer.id, offer);
    // Its place among the rows is kept from now; it is shown once the delay is over.
    addOutboundOfferRow(offer);
    offer.rowTimer = setTimeout(() => {
      offer.rowTimer = null;
      if (outboundOffers.get(offer.id) !== offer) return;
      offer.row.reveal();
      renderStateStrip();
    }, OFFER_ROW_DELAY_MS);
    setStatus(entries.length === 1 ? 'Asking the other device to accept 1 file' : `Asking the other device to accept ${entries.length} files`);
    addActivity('transfer', `Offering ${entries.length} file(s) (${formatBytes(offer.totalBytes)})`);
    if (E2E_STATE) E2E_STATE.offersMade = (E2E_STATE.offersMade || 0) + 1;
    renderStateStrip();

    const thumbs = await makeOfferThumbnails(entries);
    if (outboundOffers.get(offer.id) !== offer) return;
    offer.thumbs = thumbs;
    offer.body = writeOffer(entries.map(outboundOfferListing), thumbs);
    if (thumbs.length > 0) offer.row.setBody(buildOfferBody(outboundOfferView(offer)));
    deliverOffer(offer);
  }

  function addOutboundOfferRow(offer) {
    const view = outboundOfferView(offer);
    const row = addTransferRow({
      direction: 'out',
      title: describeOfferTitle(offer.entries.length, view.files[0] && view.files[0].label),
      hidden: true,
      device: api,
      // "3 files" is Ephera's; a single file's name is not.
      ours: offer.entries.length !== 1,
    });
    offer.row = row;
    row.setBytes(offer.totalBytes);
    row.setBody(buildOfferBody(view));
    row.setStatus('Waiting for the other device to accept');
    row.setCancel(() => withdrawOutboundOffer(offer));
  }

  async function deliverOffer(offer) {
    if (outboundOffers.get(offer.id) !== offer || !offer.body) return;
    if (!transport || !transportOpen) {
      offer.resend = true;
      return;
    }
    const keying = linkKeying();
    const keyHolder = { key: null };
    const sender = new EpheraSender(transport, {
      weight: 8,
      ...(keying ? {
        deriveKey: async (id) => {
          keyHolder.key = await deriveOutboundKey(keying, id);
          return keyHolder.key;
        },
      } : null),
      flowWindowChunks: peerSupportsFlowControl() ? FLOW_WINDOW_CHUNKS : 0,
      meta: { name: 'offer', type: 'application/json', size: offer.body.byteLength, kind: 'offer', offer: offer.id },
    });
    activeSenders.add(sender);
    const sending = sender.start(new Blob([offer.body]).stream());
    const key = hexId(sender.transferId);
    offer.sender = sender;
    offer.transferId = sender.transferId;
    offer.transferKey = key;
    offer.resend = false;
    // Test-only: known before its first frame goes out, so the harness can tell an offer's
    // frames from those of the files it tampers with.
    if (IS_E2E && E2E_STATE) E2E_STATE.offerTransferIds = [...(E2E_STATE.offerTransferIds || []), key];
    offer.row.setStatus('Waiting for the other device to accept');
    // Tracked like a transfer, so that flow control, the answer and a refusal find it.
    outboundTransfers.set(key, {
      offer,
      row: null,
      sender,
      receiptTimer: null,
      delivered: false,
      ledgerTransfer: null,
      encrypted: !!keying,
      keyHolder,
      getSentBytes: null,
      resumeInfo: null,
      ackedBytesAtFinish: 0,
      ackTail: null,
    });
    try {
      await sending;
      if (sender.cancelReason) throw new Error(String(sender.cancelReason));
      const tracked = outboundTransfers.get(key);
      if (tracked && tracked.offer === offer) tracked.sender = null;
    } catch {
      const tracked = outboundTransfers.get(key);
      if (tracked && tracked.offer === offer) outboundTransfers.delete(key);
      if (outboundOffers.get(offer.id) !== offer || offer.transferKey !== key) return;
      // Cut off by the link: offered again once it is back.
      if (sender.linkLost && linkRecoveryActive) {
        offer.resend = true;
        return;
      }
      const refused = sender.cancelReason === 'Receiver cancelled transfer';
      settleOutboundOffer(offer, refused && sender.peerAbortReason === 'busy' ? 'busy' : 'failed');
    } finally {
      if (offer.sender === sender) offer.sender = null;
      activeSenders.delete(sender);
    }
  }

  // The other device answered (a receipt), or refused the offer (an ABORT).
  function handleOfferAnswer(entry, key, answer) {
    const offer = entry.offer;
    outboundTransfers.delete(key);
    if (outboundOffers.get(offer.id) !== offer || offer.transferKey !== key) return;
    if (answer === 'accepted') {
      startAcceptedOffer(offer);
      return;
    }
    if (entry.sender) {
      // Refused while still arriving: deliverOffer() settles it once the sender stops.
      entry.sender.peerAbortReason = answer;
      try { entry.sender.cancel('Receiver cancelled transfer', { notifyPeer: false }); } catch {}
      return;
    }
    settleOutboundOffer(offer, answer === 'declined' || answer === 'busy' ? answer : 'failed');
  }

  function startAcceptedOffer(offer) {
    // Only to the device it was offered to, and only while the link passes every check.
    if (offer.peerToken !== peerSessionToken || !getSendGateState({ ignoreFiles: true }).enabled) {
      settleOutboundOffer(offer, 'changed');
      return;
    }
    outboundOffers.delete(offer.id);
    if (offer.rowTimer) {
      clearTimeout(offer.rowTimer);
      offer.rowTimer = null;
    }
    offer.row.destroy();
    addActivity('transfer', `Offer accepted: ${offer.entries.length} file(s)`);
    if (E2E_STATE) E2E_STATE.lastOfferOutcome = 'accepted';
    // Test-only: send other files than the ones accepted, to check they are refused.
    const swap = IS_E2E && Array.isArray(window.__e2eOfferSwap) ? window.__e2eOfferSwap.map((file) => ({ file })) : null;
    const entries = (swap || offer.entries).map((entry) => ({ ...entry, offerId: offer.id }));
    launchOutboundBatch(entries, { weight: offer.weight, peerToken: offer.peerToken });
  }

  function settleOutboundOffer(offer, why) {
    if (outboundOffers.get(offer.id) !== offer) return;
    outboundOffers.delete(offer.id);
    if (offer.rowTimer) {
      clearTimeout(offer.rowTimer);
      offer.rowTimer = null;
    }
    if (offer.transferKey) {
      const tracked = outboundTransfers.get(offer.transferKey);
      if (tracked && tracked.offer === offer) outboundTransfers.delete(offer.transferKey);
    }
    const text = OFFER_SETTLED_TEXT[why] || OFFER_SETTLED_TEXT.failed;
    const { row } = offer;
    row.reveal();
    row.setCancel(null);
    row.setStatus(text.status);
    row.setOutcome(text.outcome, { warn: why !== 'withdrawn' });
    addActivity(why === 'withdrawn' ? 'transfer' : 'warn', `Offer not sent (${why})`);
    if (E2E_STATE) E2E_STATE.lastOfferOutcome = why;
    setStatus(text.status === 'Declined' ? 'The other device declined the files' : text.outcome);
    renderStateStrip();
  }

  function withdrawOutboundOffer(offer) {
    if (outboundOffers.get(offer.id) !== offer) return;
    if (offer.sender) {
      // Still on its way: stopping it tells the other device.
      try { offer.sender.cancel('Transfer cancelled by sender'); } catch {}
    } else if (offer.transferId && !offer.resend) {
      // Arrived: the same ABORT, after the fact, withdraws it there.
      sendPeerAbort(offer.transferId);
    }
    settleOutboundOffer(offer, 'withdrawn');
  }

  // The link dropped: offers not answered yet are delivered again once it is back, to the
  // same device only.
  function interruptOutboundOffers() {
    for (const offer of outboundOffers.values()) {
      if (offer.transferKey) {
        const tracked = outboundTransfers.get(offer.transferKey);
        if (tracked && tracked.offer === offer) outboundTransfers.delete(offer.transferKey);
      }
      if (offer.body) offer.resend = true;
      offer.row.setStatus('Paused · connection lost');
    }
  }

  function hasOffersToResend() {
    for (const offer of outboundOffers.values()) {
      if (offer.resend) return true;
    }
    return false;
  }

  function resendOutboundOffers() {
    for (const offer of Array.from(outboundOffers.values())) {
      if (!offer.resend) continue;
      if (!offer.peerToken || offer.peerToken !== peerSessionToken || !peerSupportsOffers()) {
        settleOutboundOffer(offer, 'different');
        continue;
      }
      deliverOffer(offer);
    }
  }

  /* Receiving: show the offer, take the answer, and keep to it. */

  // An offer read in full. Offered again after the connection came back, it is answered as
  // before; otherwise it is shown, or taken at once when this device does not ask.
  function receiveOffer(id, offer, transferKey, reply) {
    const known = inboundOffers.get(id);
    if (known) {
      if (known.state !== 'pending' && known.state !== 'accepted' && known.state !== 'declined') return;
      known.reply = reply;
      known.transferKey = transferKey;
      known.away = false;
      inboundOfferByTransfer.set(transferKey, id);
      if (known.state === 'accepted') {
        reply({ status: 'ok', sink: 'accepted', bytes: 0 }).catch(() => {});
        if (known.row) {
          known.row.destroy();
          known.row = null;
        }
      } else if (known.state === 'declined') {
        reply({ status: 'abort', reason: 'declined' }).catch(() => {});
      } else {
        renderInboundOfferChoices(known);
      }
      return;
    }
    // Withdrawn before it had been read to the end.
    if (strayAborts.includes(transferKey)) return;
    if (countPendingInboundOffers() >= OFFER_PENDING_MAX) {
      reply({ status: 'abort', reason: 'busy' }).catch(() => {});
      addActivity('warn', 'Refused an offer: too many waiting for an answer');
      return;
    }

    const rec = {
      id,
      offer,
      state: 'pending',
      reply,
      transferKey,
      peerToken: peerSessionToken,
      admission: null,
      row: null,
      // The connection dropped since it arrived; it should be offered again once back.
      away: false,
    };
    inboundOffers.set(id, rec);
    inboundOfferByTransfer.set(transferKey, id);
    addActivity('transfer', `Offer of ${offer.count} file(s) (${formatBytes(offer.totalBytes)})`);
    if (E2E_STATE) E2E_STATE.offersReceived = (E2E_STATE.offersReceived || 0) + 1;
    if (!askEachBatch && localReady) {
      acceptInboundOffer(rec);
      return;
    }
    showInboundOffer(rec);
  }

  function showInboundOffer(rec) {
    const { offer } = rec;
    tellArrival('offer');
    const files = offer.files.map((f) => ({ label: inboundFileName(f.name, f.path) || 'Unnamed file', size: f.size }));
    const row = addTransferRow({ direction: 'in', title: describeOfferTitle(offer.count, files[0] && files[0].label), device: api, ours: offer.count !== 1 });
    rec.row = row;
    // Stage 38: a name made to look like something it is not is told before anything comes.
    rec.careful = describeDisguisedOffer(offer.files.map((f) => checkReceivedFile(f.name)).filter(Boolean));
    row.setBytes(offer.totalBytes);
    row.setBody(buildOfferBody({
      files,
      more: offer.more,
      thumbs: offer.thumbs.map((t) => ({ index: t.index, src: jpegDataUrl(t.bytes) })),
    }));
    renderInboundOfferChoices(rec);
    row.setAwaited('Files to accept or decline', { answer: true });
    setStatus(offer.count === 1 ? 'The other device wants to send a file' : `The other device wants to send ${offer.count} files`);
    if (E2E_STATE) {
      E2E_STATE.offersShown = (E2E_STATE.offersShown || 0) + 1;
      E2E_STATE.lastOfferShown = { count: offer.count, totalBytes: offer.totalBytes, names: files.map((f) => f.label), thumbs: offer.thumbs.length };
    }
    renderStateStrip();
  }

  // Accept and Decline, or the choice of where the files go if none has been made yet.
  function renderInboundOfferChoices(rec) {
    const row = rec.row;
    if (!row || rec.state !== 'pending') return;
    const decline = { label: 'Decline', onClick: () => declineInboundOffer(rec) };
    const pf = getPreflightState();
    const downloading = localReady ? receiveSinkMode === 'download' && !receiveDirHandle : !pf.folderSaveCapable;
    const tooLarge = downloading && !downloadBudget.canHold(rec.offer.totalBytes)
      ? ` Download mode holds ${formatBytes(downloadBudget.limitBytes)} at a time here; a file that does not fit is refused.`
      : '';
    row.setStatus(rec.away ? 'Waiting for your answer · connection lost' : 'Waiting for your answer');
    if (localReady) {
      const state = getReceiveDestinationState();
      let where = 'Test mode: accepted files are checked and not kept.';
      if (state.mode === 'saved') where = `Accepting saves them into “${state.folderName || 'the chosen folder'}”.`;
      else if (state.mode === 'download') {
        where = rec.offer.count > 1 && zipBatchesInput && zipBatchesInput.checked
          ? 'Accepting downloads them as one zip once the last one is complete.'
          : 'Accepting downloads each one when it is complete.';
      }
      row.setActions([{ label: 'Accept', primary: true, onClick: () => acceptInboundOffer(rec) }, decline]);
      row.setOutcome(`${where}${tooLarge}${rec.careful}`, { warn: state.mode === 'discard' || !!tooLarge || !!rec.careful });
      return;
    }
    const actions = [];
    if (pf.folderSaveCapable) {
      actions.push({
        label: 'Save to a folder',
        primary: true,
        onClick: async () => {
          if (await chooseReceiveFolder()) acceptInboundOffer(rec);
        },
      });
    }
    actions.push({
      label: 'Download',
      primary: !pf.folderSaveCapable,
      onClick: () => {
        chooseReceiveDownload();
        acceptInboundOffer(rec);
      },
    });
    actions.push(decline);
    row.setActions(actions);
    row.setOutcome(`Choose where these files go, or decline them.${tooLarge}${rec.careful}`, { warn: !!tooLarge || !!rec.careful });
  }

  function refreshInboundOfferChoices() {
    for (const rec of inboundOffers.values()) renderInboundOfferChoices(rec);
  }

  function acceptInboundOffer(rec) {
    if (rec.state !== 'pending') return;
    rec.state = 'accepted';
    rec.admission = new OfferAdmission(rec.offer, inboundFileName);
    rec.offer = null;
    addActivity('transfer', 'Accepted an offer');
    if (E2E_STATE) E2E_STATE.offersAccepted = (E2E_STATE.offersAccepted || 0) + 1;
    if (transportOpen && !rec.away) {
      rec.reply({ status: 'ok', sink: 'accepted', bytes: 0 }).catch(() => {});
      // The files' own rows follow.
      if (rec.row) {
        rec.row.destroy();
        rec.row = null;
      }
    } else if (rec.row) {
      // Sent when the other device offers it again, once the connection is back.
      rec.row.setActions([]);
      rec.row.setStatus('Accepted · waiting for the connection');
    }
    setStatus('Accepted. The files are on their way.');
    renderStateStrip();
  }

  function declineInboundOffer(rec) {
    if (rec.state !== 'pending') return;
    rec.state = 'declined';
    rec.offer = null;
    if (transportOpen && !rec.away) rec.reply({ status: 'abort', reason: 'declined' }).catch(() => {});
    if (rec.row) {
      rec.row.setActions([]);
      rec.row.setStatus('Declined');
      rec.row.setOutcome('Nothing was sent to this device.', {});
    }
    addActivity('transfer', 'Declined an offer');
    if (E2E_STATE) E2E_STATE.offersDeclined = (E2E_STATE.offersDeclined || 0) + 1;
    setStatus('Declined');
    renderStateStrip();
  }

  // The offer will not be sent after all: withdrawn by the other device, or from a device
  // that is no longer the one connected.
  function withdrawInboundOffer(rec, text) {
    if (rec.state !== 'pending' && rec.state !== 'accepted') return;
    const wasPending = rec.state === 'pending';
    rec.state = 'withdrawn';
    rec.offer = null;
    rec.admission = null;
    for (const [fileId, admitted] of admittedFiles) {
      if (admitted.offerId === rec.id) admittedFiles.delete(fileId);
    }
    if (rec.row) {
      rec.row.setActions([]);
      rec.row.setStatus(wasPending ? 'Withdrawn' : 'Not sent');
      rec.row.setOutcome(text, {});
    }
    addActivity('transfer', 'An offer was withdrawn');
    if (E2E_STATE) E2E_STATE.offersWithdrawn = (E2E_STATE.offersWithdrawn || 0) + 1;
    renderStateStrip();
  }

  // An ABORT for a transfer that is over: the sender withdrawing an offer it made.
  function handleStrayAbort(transferId) {
    const transferKey = hexId(transferId);
    const id = inboundOfferByTransfer.get(transferKey);
    const rec = id ? inboundOffers.get(id) : null;
    if (!rec) {
      strayAborts.push(transferKey);
      if (strayAborts.length > STRAY_ABORTS_KEPT) strayAborts.shift();
      return;
    }
    // An earlier delivery of an offer sent again since: that one is not withdrawn.
    if (rec.transferKey !== transferKey) return;
    withdrawInboundOffer(rec, 'The other device cancelled before anything was sent.');
  }

  // The link dropped: unanswered offers wait for the sender to offer them again.
  function interruptInboundOffers() {
    for (const rec of inboundOffers.values()) {
      if (rec.state !== 'pending' && rec.state !== 'accepted' && rec.state !== 'declined') continue;
      rec.away = true;
      renderInboundOfferChoices(rec);
    }
  }

  // The connection is back. The other device offers again what it still means to send; an
  // offer it does not, it has withdrawn in the meantime.
  function scheduleOfferReaskCheck() {
    if (offerReaskTimer) clearTimeout(offerReaskTimer);
    offerReaskTimer = setTimeout(() => {
      offerReaskTimer = null;
      if (!transportOpen) return;
      for (const rec of inboundOffers.values()) {
        if (!rec.away) continue;
        rec.away = false;
        if (rec.state === 'pending' || (rec.state === 'accepted' && rec.row)) {
          withdrawInboundOffer(rec, 'The other device did not offer these again after the connection came back.');
        }
      }
    }, OFFER_REASK_MS);
  }

  // A different device has connected: what the previous one offered is void.
  function settleForeignInboundOffers(token) {
    if (!token) return;
    for (const rec of inboundOffers.values()) {
      if (rec.peerToken && rec.peerToken !== token) {
        withdrawInboundOffer(rec, 'The device that offered these files is no longer connected.');
      }
    }
  }

  // Whether this device takes an incoming file: one it accepted as part of an offer (each
  // listed file once), or the rest of a file already let in. Without an offer, only when
  // this device does not ask first and has chosen where files go, as with an older Ephera.
  function admitInboundFile({ offerId, name, path, size, fileId }) {
    const label = inboundFileName(name, path);
    const previous = fileId ? admittedFiles.get(fileId) : null;
    if (previous) {
      return previous.offerId === offerId && previous.name === label && previous.size === size;
    }
    if (offerId) {
      const rec = inboundOffers.get(offerId);
      if (!rec || rec.state !== 'accepted' || !rec.admission) return false;
      if (!rec.admission.admit(name, path, size)) return false;
      if (rec.admission.remaining === 0) rec.admission = null;
    } else if (askEachBatch || !localReady) {
      return false;
    }
    if (fileId) admittedFiles.set(fileId, { offerId, name: label, size });
    return true;
  }

  function clearOffers() {
    for (const offer of outboundOffers.values()) {
      if (offer.rowTimer) clearTimeout(offer.rowTimer);
    }
    outboundOffers.clear();
    inboundOffers.clear();
    inboundOfferByTransfer.clear();
    admittedFiles.clear();
    strayAborts.length = 0;
    if (offerReaskTimer) {
      clearTimeout(offerReaskTimer);
      offerReaskTimer = null;
    }
    legacyRefusalNoticeShown = false;
  }

  /* ---------- Receiver ---------- */

  function initReceiver() {
    if (!transport) return;

    // Reset old layers if any (new transport)
    if (receiver) {
      receiver.destroy();
      receiver = null;
    }
    if (sessionManager) {
      sessionManager.handleClose();
      sessionManager.destroy();
      sessionManager = null;
    }

    receiver = new EpheraReceiver(transport);
    const receiverEpoch = linkEpoch;
    receiver.onProtocolError = (reason) => {
      // Decoding has stopped for good. Finish the frame that is being handled, then end
      // the connection: transfers would otherwise wait forever on both devices.
      setTimeout(() => {
        if (receiverEpoch === linkEpoch) handlePeerProtocolError(reason, api);
      }, 0);
    };

    sessionManager = new SessionManager();

    receiver.onSessionEvent = (event) => sessionManager.handleEvent(event);

    // A transfer this side will not take (a transfer id it has already seen, or too many
    // at once) is aborted so the sender does not wait for it.
    let limitNoticeShown = false;
    sessionManager.onRefuse = (transferId, reason) => {
      addActivity('warn', `Refused inbound transfer ${hexId(transferId).slice(0, 8)} (${reason})`);
      if (E2E_STATE) E2E_STATE.refusedInboundCount = (E2E_STATE.refusedInboundCount || 0) + 1;
      sendPeerAbort(transferId);
      if (reason === 'connection_limit' && !limitNoticeShown) {
        limitNoticeShown = true;
        showNotice({
          tone: 'warn',
          title: 'This connection has carried as many files as it can',
          text: 'Disconnect and connect again to keep sending. Files already delivered are not affected.',
        });
      }
    };

    sessionManager.onSession = (session) => {
      handleIncomingSession(session);
    };
    sessionManager.onStrayAbort = handleStrayAbort;

    receiver.start();
  }

  function keepInboundPartial(partial) {
    // Bounded: the oldest is let go of first.
    if (inboundPartials.size >= MAX_INBOUND_PARTIALS) {
      const oldest = inboundPartials.values().next().value;
      discardInboundPartial(oldest, 'limit');
    }
    partial.expiryTimer = setTimeout(() => discardInboundPartial(partial, 'expired'), RESUME_HOLD_MS);
    inboundPartials.set(partial.fileId, partial);

    const pct = partial.totalBytes > 0 ? Math.floor((partial.writtenBytes / partial.totalBytes) * 100) : 0;
    const row = partial.row;
    row.setStatus(`Paused at ${pct}% · connection lost`);
    row.setSpeed('');
    row.setOutcome('Kept open in this tab until the other device is back, then it continues from here.', {});
    row.setCancel(() => discardInboundPartial(partial, 'cancelled'), { label: 'Discard' });
    updateTransferLedgerTransfer(partial.ledgerTransfer, {
      state: 'interrupted',
      detail: `Paused at ${pct}%: waiting for the connection`,
    });
    addActivity('transfer', `Inbound paused at ${formatBytes(partial.writtenBytes)} of ${formatBytes(partial.totalBytes)} (connection lost)`);
    if (E2E_STATE) E2E_STATE.inboundPartialsKept = (E2E_STATE.inboundPartialsKept || 0) + 1;
    renderStateStrip();
  }

  function takeInboundPartial(fileId) {
    const partial = inboundPartials.get(fileId) || null;
    if (!partial) return null;
    inboundPartials.delete(fileId);
    if (partial.expiryTimer) {
      clearTimeout(partial.expiryTimer);
      partial.expiryTimer = null;
    }
    return partial;
  }

  async function discardInboundPartial(partial, why) {
    if (!partial || partial.discarded) return;
    partial.discarded = true;
    if (inboundPartials.get(partial.fileId) === partial) inboundPartials.delete(partial.fileId);
    if (partial.expiryTimer) {
      clearTimeout(partial.expiryTimer);
      partial.expiryTimer = null;
    }
    if (partial.memorySink) {
      try { partial.memorySink.abort(); } catch {}
      partial.memorySink = null;
    }
    if (partial.writable) {
      try { await partial.writable.abort(); } catch {}
      partial.writable = null;
    }
    await removeUnfinishedReceiveFile(partial.createdTarget);
    partial.createdTarget = null;

    const text = why === 'expired'
      ? 'The other device did not come back in time. Nothing partial was kept.'
      : 'Nothing partial was kept.';
    try {
      partial.row.setCancel(null);
      partial.row.setProgress(-1);
      partial.row.setStatus(why === 'cancelled' ? 'Discarded' : 'Stopped');
      partial.row.setOutcome(text, { warn: true });
    } catch {}
    updateTransferLedgerTransfer(partial.ledgerTransfer, { state: 'aborted', detail: text });
    renderStateStrip();
  }

  function rememberCompletedFile(fileId, totalBytes, sink) {
    if (!fileId) return;
    const now = Date.now();
    for (const [key, value] of inboundCompleted) {
      if (value.expiresAt <= now) inboundCompleted.delete(key);
    }
    while (inboundCompleted.size >= MAX_COMPLETED_FILE_IDS) {
      inboundCompleted.delete(inboundCompleted.keys().next().value);
    }
    inboundCompleted.set(fileId, { totalBytes, sink, expiresAt: now + RESUME_HOLD_MS });
  }

  function getCompletedFile(fileId) {
    const value = inboundCompleted.get(fileId) || null;
    if (!value) return null;
    if (value.expiresAt <= Date.now()) {
      inboundCompleted.delete(fileId);
      return null;
    }
    return value;
  }

  // Resolves with this loop's claim on the file once no earlier loop is working on it, or
  // with null if one still is after INBOUND_ATTEMPT_WAIT_MS. Looking and claiming happen in
  // one step, so two loops that waited for the same one cannot both go ahead.
  async function claimInboundAttempt(fileId) {
    const deadline = Date.now() + INBOUND_ATTEMPT_WAIT_MS;
    for (;;) {
      const earlier = inboundAttempts.get(fileId);
      if (!earlier) {
        const attempt = { fileId, settled: null, done: null };
        attempt.settled = new Promise((resolve) => { attempt.done = resolve; });
        inboundAttempts.set(fileId, attempt);
        return attempt;
      }
      const left = deadline - Date.now();
      if (left <= 0) return null;
      if (E2E_STATE) E2E_STATE.inboundAttemptWaits = (E2E_STATE.inboundAttemptWaits || 0) + 1;
      let timer = null;
      // eslint-disable-next-line no-await-in-loop
      await Promise.race([
        earlier.settled,
        new Promise((resolve) => { timer = setTimeout(resolve, left); }),
      ]);
      clearTimeout(timer);
    }
  }

  function releaseInboundAttempt(attempt) {
    if (!attempt) return;
    if (inboundAttempts.get(attempt.fileId) === attempt) inboundAttempts.delete(attempt.fileId);
    attempt.done();
  }

  // The session is over: nothing interrupted outlives it.
  function clearResumeState() {
    endLinkRecovery({ quiet: true });
    for (const rec of outboundResumables.values()) {
      if (rec.expiryTimer) clearTimeout(rec.expiryTimer);
    }
    outboundResumables.clear();
    for (const partial of Array.from(inboundPartials.values())) {
      discardInboundPartial(partial, 'ended');
    }
    inboundPartials.clear();
    inboundCompleted.clear();
    resumeScheduled = false;
    peerLeftDeliberately = false;
    peerSessionToken = '';
    if (E2E_STATE) E2E_STATE.outboundResumablesCount = 0;
  }

  async function handleIncomingSession(session) {
    if (IS_E2E && E2E_STATE && Array.isArray(E2E_STATE.sessionWeakRefs) && typeof WeakRef !== 'undefined') {
      try { E2E_STATE.sessionWeakRefs.push(new WeakRef(session)); } catch {}
    }

    const id = hexId(session.transferId);

    // Shown once its metadata says what it is: an offer gets no row of its own (Stage 33).
    let row = addTransferRow({
      direction: 'in',
      title: id,
      hidden: true,
      device: api,
    });
    const ledgerEntry = createTransferLedgerEntry({
      direction: 'in',
      source: 'incoming',
      count: 1,
      totalBytes: 0,
      title: `Inbound transfer · ${id.slice(0, 8)}`,
      detail: 'Waiting for metadata and destination policy',
    });
    let ledgerTransfer = createTransferLedgerTransfer(ledgerEntry, {
      title: id,
      totalBytes: 0,
      state: 'receiving',
    });
    row.setStatus('Receiving');
    row.setOutcome(describeReceiveDestination(), {
      warn: getReceiveDestinationState().mode === 'discard',
      ok: getReceiveDestinationState().mode === 'saved',
    });
    addActivity('transfer', `Inbound start: ${id.slice(0, 8)}`);

    if (!capabilitiesCompatible) {
      const reason = compatibilityReason || 'Protocol incompatible with peer';
      row.reveal();
      row.setStatus('Failed · the two devices run different versions');
      updateTransferLedgerTransfer(ledgerTransfer, {
        state: 'blocked',
        detail: `Blocked ${id.slice(0, 8)}: ${reason}`,
        outcome: reason,
      });
      addActivity('warn', `Inbound blocked for ${id.slice(0, 8)}: ${reason}`);
      setStatus(VERSIONS_DIFFER);
      sendPeerAbort(session.transferId);
      return;
    }

    // Stage 33: nothing comes in from a device whose join code is not checked yet, nor,
    // since Stage 38, from one whose invite link is not.
    const unchecked = heldSecret();
    if (unchecked) {
      const what = unchecked.kind === 'code' ? 'join code' : 'invite link';
      row.destroy();
      updateTransferLedgerTransfer(ledgerTransfer, {
        state: 'blocked',
        detail: `Blocked ${id.slice(0, 8)}: the ${what} is not checked yet`,
        outcome: `${what} not checked`,
      });
      addActivity('warn', `Inbound blocked for ${id.slice(0, 8)}: the ${what} is not checked yet`);
      sendPeerAbort(session.transferId);
      return;
    }

    const stream = session.getStream();
    if (!stream) {
      row.reveal();
      row.setStatus('Failed');
      updateTransferLedgerTransfer(ledgerTransfer, {
        state: 'aborted',
        detail: `Inbound stream unavailable for ${id.slice(0, 8)}`,
        outcome: 'stream unavailable',
      });
      addActivity('warn', `Inbound aborted before stream open: ${id.slice(0, 8)}`);
      return;
    }

    let cancelled = false;
    let bytes = 0;
    let expectedBytes = null;
    let lastPct = null;
    const speedMeter = new RateMeter();
    let lastSpeedTs = 0;

    const reader = stream.getReader();
    let writable = null;
    let discard = false;
    let aesKey = null;
    let chunkIndex = 0;
    // Stage 22: tell the sender how far this side has actually consumed, but
    // only if it advertised support (an older peer would reject the frame type).
    const ackFlow = peerSupportsFlowControl();
    let consumedChunks = 0;

    let abortSignaled = false;
    const signalAbortOnce = () => {
      if (abortSignaled) return;
      abortSignaled = true;
      sendPeerAbort(session.transferId);
      addActivity('warn', `Sent abort for inbound ${id.slice(0, 8)}`);
    };

    const DEFAULT_NAME = `ephera-${id}.bin`;
    let saveName = DEFAULT_NAME;
    let saveRelativePath = '';
    let outputName = saveName;
    let outputRelativePath = '';
    let metaType = '';
    let memorySink = null;
    let sinkMode = 'discard'; // 'folder' | 'download' | 'discard' | 'text'

    let metaEvent = null;
    // The file this transfer created in the receive folder, until it is complete.
    let createdTarget = null;

    // Stage 26: which file this is, and where this transfer starts in it.
    let resumeFields = null;
    // The run this file belongs to, as the sender stated it (client/tally.js).
    let metaRun = null;
    // Stage 32: a message is collected here and shown, never written anywhere. Stage 33: so
    // is an offer, which is then asked about.
    let isText = false;
    let offerKind = false;
    let offerId = '';
    // Stage 38: a message to read once, or a photo to see once, and the bytes held for it.
    let textOnce = false;
    let isSeenOnce = false;
    // Stage 45: what the sender says it is, for its row while it arrives; the bytes decide.
    let viewHint = 'photo';
    let seenOnceReserved = 0;
    let seenOnceKept = false;
    // Stage 38: what the file really is, from its name and first bytes (client/file-check.js).
    let disguise = null;
    let disguiseChecked = false;
    let inlineParts = null;
    let inlinePending = 0;
    let inlineLimit = 0;
    let inlineError = '';
    // Stage 33: what a file's metadata says it is, and the offer it was accepted under.
    let fileName = null;
    let filePath = null;
    let fileOfferId = '';
    // The file this transfer saved in the receive folder, for its thumbnail.
    let savedFileHandle = null;
    let baseOffset = 0;
    let totalExpected = null;
    let targetReady = false;
    let keptAsPartial = false;
    let alreadyComplete = null;
    let inboundAttempt = null;
    // Stage 41: shows a pause on this file's row while it is coming in.
    let showHold = null;
    const sessionEpochAtStart = sessionEpoch;

    // At most one receipt per transfer: the receipt has a single nonce under the transfer
    // key, so a second one with different content would reuse it.
    let receiptSent = false;
    const sendReceiptOnce = (details) => {
      if (receiptSent) return Promise.resolve();
      receiptSent = true;
      return sendReceipt(session.transferId, { aesKey, ...details });
    };

    /**
     * Read the sender's metadata (name, folder path, size, type). Called once, when the
     * first CHUNK or END has arrived: the sender puts META between START and the first
     * CHUNK, so it is here by then if it exists at all.
     *
     * With a passphrase the metadata is not optional. It is the only authenticated
     * statement of how long the file is, and without it nothing would notice a transfer
     * that was cut short on the way.
     */
    async function applyMeta() {
      const mustBeAuthentic = !!aesKey;

      if (!metaEvent) {
        if (mustBeAuthentic) throw new Error('Encrypted transfer arrived without metadata');
        return;
      }

      const flags = (metaEvent.flags || 0) & 0xff;
      const encrypted = (flags & META_FLAG_ENCRYPTED) !== 0;

      let payload = metaEvent.meta;
      if (!(payload instanceof Uint8Array)) {
        if (mustBeAuthentic) throw new Error('Encrypted transfer arrived without metadata');
        return;
      }

      if (encrypted && !aesKey) throw new Error('Encrypted transfer requires passphrase');
      if (!encrypted && aesKey) throw new Error('Unencrypted metadata on an encrypted transfer');
      if (encrypted) payload = await decryptMeta(aesKey, session.transferId, flags, payload);

      let obj = null;
      try {
        obj = JSON.parse(_dec.decode(payload));
      } catch {
        obj = null;
      }

      if (!obj || typeof obj !== 'object' || obj.v !== 1) {
        if (mustBeAuthentic) throw new Error('Encrypted transfer metadata is unreadable');
        return;
      }

      const safePath = sanitizeRelativeTransferPath(obj.path);
      const safeName = sanitizeFileName(obj.name);
      const displayName = safePath || safeName;
      if (displayName) {
        row.setTitle(displayName);
        ledgerEntry.title = `Inbound transfer · ${displayName}`;
        updateTransferLedgerTransfer(ledgerTransfer, {
          title: displayName,
          detail: `Receiving ${displayName}`,
        });
        if (E2E_STATE) E2E_STATE.recvTitle = displayName;
        if (IS_E2E && E2E_STATE && Array.isArray(E2E_STATE.recvTitles)) {
          E2E_STATE.recvTitles.push(displayName);
        }
      }

      if (safePath) {
        saveRelativePath = safePath;
        const baseName = getTransferPathBasename(safePath);
        if (baseName) saveName = baseName;
      }

      if (safeName) saveName = safeName;

      if (Number.isSafeInteger(obj.size) && obj.size >= 0) {
        expectedBytes = obj.size;
        updateTransferLedgerTransfer(ledgerTransfer, {
          totalBytes: expectedBytes,
        });
      }

      if (mustBeAuthentic && expectedBytes === null) {
        throw new Error('Encrypted transfer metadata does not state the file size');
      }

      if (typeof obj.type === 'string') {
        // Only used to label a download-mode Blob; never trusted beyond that.
        const t = obj.type.trim().toLowerCase();
        if (/^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,60}$/.test(t)) metaType = t;
      }

      // Throws if the resume fields contradict each other or the stated size.
      resumeFields = readResumeFields(obj, expectedBytes);
      metaRun = readRunFields(obj);

      // A message joins no run and is never continued after a drop.
      if (obj.kind === 'text') {
        if (expectedBytes === null || expectedBytes > TEXT_MAX_BYTES) throw new Error('Message too long');
        isText = true;
        textOnce = obj.once === true;
        resumeFields = null;
        metaRun = null;
      } else if (obj.kind === 'view') {
        // Stage 38: a photo to see once, held in this tab until it is seen, and only so much.
        // Stage 45: or a video, a recording or a text.
        if (VIEW_LIMITS[obj.show]) viewHint = obj.show;
        if (expectedBytes === null || expectedBytes > VIEW_LIMITS[viewHint]) throw new Error('Too large to see once');
        if (!reserveSeenOnce(expectedBytes)) throw new Error('Too much waiting to be seen');
        seenOnceReserved = expectedBytes;
        isSeenOnce = true;
        resumeFields = null;
        metaRun = null;
      } else if (obj.kind === 'offer') {
        // Stage 33: neither does an offer.
        offerKind = true;
        if (!isFileId(obj.offer) || expectedBytes === null || expectedBytes > OFFER_MAX_BYTES) throw new Error('Offer unreadable');
        offerId = obj.offer;
        resumeFields = null;
        metaRun = null;
      } else {
        fileName = obj.name;
        filePath = obj.path;
        fileOfferId = isFileId(obj.offer) ? obj.offer : '';
      }
    }

    session.onMeta = (e) => {
      metaEvent = e;
    };

    // META can arrive before app wiring attaches the callback.
    try {
      if (!metaEvent && session && typeof session.getMeta === 'function') {
        metaEvent = session.getMeta();
      }
    } catch {}

    const onInboundCancel = () => {
      cancelled = true;
      row.setStatus('Stopping');
      addActivity('warn', `Inbound cancel requested: ${id.slice(0, 8)}`);
      updateTransferLedgerTransfer(ledgerTransfer, {
        state: 'cancelling',
        detail: `Cancelling ${(ledgerTransfer && ledgerTransfer.title) || id.slice(0, 8)}`,
      });
      signalAbortOnce();
      try {
        if (writable) writable.abort();
      } catch {}
      try {
        const p = reader.cancel();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {}
    };
    row.setCancel(onInboundCancel, { label: 'Stop' });

    liveTransferCount += 1;
    ownLiveTransfers += 1;
    renderStateStrip();

    try {
      const keying = linkKeying();
      if (keying) {
        row.setStatus('Preparing');
        aesKey = await deriveInboundKey(keying, session.transferId);
      }

      // Nothing is named or opened before the first CHUNK (or END) is here. Deciding any
      // earlier would be deciding before the sender's metadata has arrived, and the file
      // would be saved under a placeholder name.
      let next = await reader.read();
      if (cancelled) throw new Error('cancelled');
      await applyMeta();

      if (offerKind) {
        // Stage 33: an offer is a question for this device, not a transfer.
        row.destroy();
        dropTransferLedgerEntry(ledgerEntry);
        row = SILENT_ROW;
        ledgerTransfer = null;
      } else {
        row.reveal();
        // Stage 33: a file is taken only as part of a batch this device accepted.
        const wholeSize = resumeFields && Number.isSafeInteger(resumeFields.total) ? resumeFields.total : expectedBytes;
        if (isSeenOnce) row.setTitle(VIEW_WORDS[viewHint].waiting, { ours: true });
        if (!isText && !isSeenOnce && !admitInboundFile({
          offerId: fileOfferId,
          name: fileName,
          path: filePath,
          size: wholeSize,
          fileId: resumeFields ? resumeFields.fileId : '',
        })) {
          throw new NotAcceptedError();
        }
      }

      // Stage 26: an earlier attempt at this same file may still be finishing here. Let it,
      // before deciding what this transfer is: decided any sooner, a continuation would be
      // refused, or saved as a second copy, while the first attempt completes the file.
      if (resumeFields) {
        inboundAttempt = await claimInboundAttempt(resumeFields.fileId);
        if (cancelled) throw new Error('cancelled');
        if (!inboundAttempt) throw new ResumeRefusedError();
      }

      // Stage 26: the rest of a file that was cut off, a file this device already has, or
      // a new file (client/resume.js).
      const resumePlan = planInboundResume(resumeFields, {
        partial: resumeFields ? (inboundPartials.get(resumeFields.fileId) || null) : null,
        completed: resumeFields ? getCompletedFile(resumeFields.fileId) : null,
      });
      totalExpected = resumeFields && Number.isSafeInteger(resumeFields.total)
        ? resumeFields.total
        : expectedBytes;

      if (resumePlan.action === 'refuse') {
        if (resumePlan.dropPartial) {
          await discardInboundPartial(inboundPartials.get(resumeFields.fileId), 'replaced');
        }
        throw new ResumeRefusedError();
      }

      if (resumePlan.action === 'already') {
        // Completed here before the link dropped; the confirmation was lost with it. Take
        // the bytes without keeping them and confirm again.
        alreadyComplete = getCompletedFile(resumeFields.fileId);
        row.destroy();
        dropTransferLedgerEntry(ledgerEntry);
        row = SILENT_ROW;
        ledgerTransfer = null;
        discard = true;
        sinkMode = 'discard';
        targetReady = true;
        joinInboundRun(null, metaRun);
      } else if (resumePlan.action === 'resume') {
        const partial = takeInboundPartial(resumeFields.fileId);
        row.destroy();
        dropTransferLedgerEntry(ledgerEntry);
        row = partial.row;
        ledgerTransfer = partial.ledgerTransfer;
        joinInboundRun(ledgerTransfer, metaRun, resumeFields.fileId);
        row.setCancel(onInboundCancel, { label: 'Stop' });
        sinkMode = partial.sinkMode;
        discard = partial.discard;
        writable = partial.writable;
        memorySink = partial.memorySink;
        createdTarget = partial.createdTarget;
        savedFileHandle = createdTarget ? createdTarget.fileHandle || null : null;
        outputName = partial.outputName;
        outputRelativePath = partial.outputRelativePath;
        if (partial.metaType) metaType = partial.metaType;
        baseOffset = resumePlan.offset;
        // The sender continues from the last point it knows was stored, which can be a
        // little before what arrived here: everything after it is written again.
        if (writable) await writable.seek(baseOffset);
        if (memorySink) memorySink.truncate(baseOffset);
        targetReady = true;
        const pct = totalExpected > 0 ? Math.floor((baseOffset / totalExpected) * 100) : 0;
        row.setStatus(`Continuing from ${pct}%`);
        row.setOutcome('Continuing after the connection came back.', {});
        updateTransferLedgerTransfer(ledgerTransfer, {
          state: 'receiving',
          detail: `Resumed at ${formatBytes(baseOffset)}`,
        });
        addActivity('transfer', `Inbound resume: ${outputRelativePath || outputName} from ${formatBytes(baseOffset)}`);
        if (E2E_STATE) {
          E2E_STATE.resumedInboundCount = (E2E_STATE.resumedInboundCount || 0) + 1;
          E2E_STATE.lastResumeOffset = baseOffset;
          E2E_STATE.recvBytes = 0;
        }
      } else {
        joinInboundRun(ledgerTransfer, metaRun, resumeFields ? resumeFields.fileId : '');
        if (resumeFields && !isText && !offerKind) watchFingerprint(resumeFields.fileId, row);
        outputName = saveName || DEFAULT_NAME;
        outputRelativePath = saveRelativePath || outputName;

        if (isText || offerKind || isSeenOnce) {
          // Shown whatever this device chose for files: nothing is saved.
          inlineParts = [];
          // A photo to see once holds no more than it said it would: that is what was set aside.
          inlineLimit = isText ? TEXT_MAX_BYTES : (isSeenOnce ? seenOnceReserved : OFFER_MAX_BYTES);
          inlineError = isText ? 'Message too long' : (isSeenOnce ? 'Too large to see once' : 'Offer unreadable');
          sinkMode = isText ? 'text' : (isSeenOnce ? 'view' : 'offer');
          row.setStatus('Receiving');
          updateTransferLedgerTransfer(ledgerTransfer, {
            state: 'receiving',
            detail: isSeenOnce ? `Receiving: ${VIEW_LEDGER_TITLES[viewHint]}` : 'Receiving a message',
          });
        } else if (receiveDirHandle && typeof receiveDirHandle.getFileHandle === 'function') {
          const target = await resolveReceiveWriteTargetExclusive(receiveDirHandle, id, {
            relativePath: saveRelativePath,
            fallbackName: saveName || DEFAULT_NAME,
          });
          createdTarget = target;
          outputName = target.fileName;
          outputRelativePath = target.savedRelativePath || target.fileName;
          const fileHandle = target.fileHandle;
          savedFileHandle = fileHandle;
          writable = await fileHandle.createWritable();
          row.setTitle(outputRelativePath);
          row.setStatus('Receiving');
          row.setOutcome(`Saving to ${buildReceiveDestinationPath(outputRelativePath)}`, { ok: true });
          updateTransferLedgerTransfer(ledgerTransfer, {
            title: outputRelativePath,
            state: 'receiving',
            detail: `Saving into ${buildReceiveDestinationPath(outputRelativePath)}`,
          });
          sinkMode = 'folder';
        } else if (receiveSinkMode === 'download') {
          // Download mode: collect in bounded memory, then hand the browser a file.
          sinkMode = 'download';
          if (Number.isFinite(expectedBytes) && expectedBytes > 0 && !downloadBudget.canHold(expectedBytes)) {
            throw new DownloadBudgetExceededError(downloadBudget.limitBytes);
          }
          memorySink = new MemoryDownloadSink(downloadBudget);
          row.setTitle(outputRelativePath || outputName);
          row.setStatus('Receiving');
          row.setOutcome(RECEIVE_DOWNLOAD_TEXT, {});
          updateTransferLedgerTransfer(ledgerTransfer, {
            title: outputRelativePath || outputName,
            state: 'receiving',
            detail: `Receiving ${outputRelativePath || outputName} for download`,
          });
        } else {
          discard = true;
          sinkMode = 'discard';
          row.setTitle(outputRelativePath || outputName);
          row.setStatus('Receiving · test mode');
          row.setOutcome(RECEIVE_TEST_TEXT, { warn: true });
          updateTransferLedgerTransfer(ledgerTransfer, {
            title: outputRelativePath || outputName,
            state: 'receiving',
            detail: `Discarding ${outputRelativePath || outputName} after verification`,
          });
        }
        targetReady = true;
      }

      const modeNote = sinkMode !== 'download' && discard ? ' · test mode' : '';

      // Stage 41: held on either device, the row says why. A message, an offer or a photo to
      // see once is never held.
      const holdable = !inlineParts;
      if (holdable) {
        showHold = () => {
          if (cancelled) return;
          const by = holdText();
          const pct = totalExpected > 0 ? Math.min(100, Math.floor(((baseOffset + bytes) / totalExpected) * 100)) : 0;
          row.setStatus(`${by || 'Receiving'} · ${pct}%${modeNote}`);
          if (by) row.setSpeed('');
        };
        holdWatchers.add(showHold);
        if (holdText()) showHold();
      }

      while (true) {
        const { done, value } = next;
        if (done) break;
        if (cancelled) break;

        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        let out = chunk;
        if (aesKey) {
          out = await decryptChunk(aesKey, session.transferId, chunkIndex, chunk);
          chunkIndex++;
        }

        bytes += out.byteLength;
        row.setBytes(baseOffset + bytes);
        updateTransferLedgerTransfer(ledgerTransfer, {
          bytes: baseOffset + bytes,
          state: 'receiving',
        });
        if (E2E_STATE && !offerKind) E2E_STATE.recvBytes = bytes;
        if (IS_E2E && E2E_STATE && !offerKind) E2E_STATE.recvTotalBytes += out.byteLength;

        const now = performance.now();
        if (now - lastSpeedTs >= 250) {
          lastSpeedTs = now;
          speedMeter.sample(now, bytes);
          const bps = speedMeter.rate();
          if (bps > 0) row.setSpeed(`${formatBytes(bps)}/s`);
        }

        // Stage 38: from its first bytes on, what the file really is.
        if (!disguiseChecked && !inlineParts && baseOffset === 0) {
          disguiseChecked = true;
          disguise = checkReceivedFile(fileName, out.subarray(0, HEAD_BYTES));
        }

        if (inlineParts) {
          if (bytes > inlineLimit) throw new Error(inlineError);
          inlineParts.push(out);
          // A video to see once can be large: what came is handed to the browser as a Blob
          // every few megabytes, so the page itself holds only the newest part.
          inlinePending += out.byteLength;
          if (inlinePending >= INLINE_FOLD_BYTES) {
            inlineParts = [new Blob(inlineParts)];
            inlinePending = 0;
          }
        } else if (memorySink) {
          // Throws DownloadBudgetExceededError once the shared limit is hit.
          memorySink.write(out);
        } else if (!discard && writable) {
          await writable.write(out);
        }

        if (totalExpected && totalExpected > 0) {
          const pct = Math.min(100, Math.floor(((baseOffset + bytes) / totalExpected) * 100));
          if (!isText) row.setProgress(pct);
          if (pct !== lastPct) {
            lastPct = pct;
            row.setStatus(`${(holdable && holdText()) || 'Receiving'} · ${pct}%${modeNote}`);
          }
        }

        if (IS_E2E && E2E_RECV_DELAY_MS > 0 && !alreadyComplete) {
          // Test-only slow consumer simulation. With flow control negotiated the
          // sender is paced to this rate; without it the bounded receive queue
          // overflows and the transfer aborts by design.
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, E2E_RECV_DELAY_MS));
        }

        consumedChunks++;
        if (ackFlow && (consumedChunks % FLOW_ACK_EVERY_CHUNKS) === 0) {
          sendFlowAck(session.transferId, consumedChunks);
        }

        // Stage 41: the speed limit, and a pause on this device, slow down what this side
        // takes in, and the flow window carries that back to the sender. Without the window
        // the sender would not slow down and the receive queue would overflow.
        if (ackFlow && holdable) {
          const wait = receivePace.delay(out.byteLength);
          // eslint-disable-next-line no-await-in-loop
          if (wait > 0) await new Promise((resolve) => { setTimeout(resolve, wait); });
          const held = untilUnpaused();
          // Stopped or cut off while paused: the read below says which.
          // eslint-disable-next-line no-await-in-loop
          if (held) await Promise.race([held, reader.closed.then(() => {}, () => {})]);
        }

        // eslint-disable-next-line no-await-in-loop
        next = await reader.read();
      }
      // Nothing more comes in: what the row says from here on is how it ended.
      if (showHold) holdWatchers.delete(showHold);

      // The sender said how long the file is. Anything else is not the file: keep nothing.
      if (!cancelled && expectedBytes !== null && bytes !== expectedBytes) {
        throw new Error(`Incomplete transfer: received ${bytes} of ${expectedBytes} bytes`);
      }

      if (writable && !cancelled) {
        await writable.close();
        writable = null;
        createdTarget = null;
      }

      if (cancelled) {
        if (memorySink) {
          memorySink.abort();
          memorySink = null;
        }
        if (writable) {
          try { await writable.abort(); } catch {}
          writable = null;
        }
        await removeUnfinishedReceiveFile(createdTarget);
        createdTarget = null;
        row.setStatus('Stopped');
        row.setProgress(-1);
        row.setSpeed('');
        row.setOutcome('Stopped before the file was complete. Nothing partial was kept.', { warn: true });
        addActivity('warn', `Inbound cancelled: ${id.slice(0, 8)}`);
        updateTransferLedgerTransfer(ledgerTransfer, {
          bytes: baseOffset + bytes,
          state: 'cancelled',
          detail: `Cancelled ${(ledgerTransfer && ledgerTransfer.title) || id.slice(0, 8)}`,
        });
        return;
      }

      if (alreadyComplete) {
        sendReceiptOnce({ status: 'ok', sink: alreadyComplete.sink, bytes }).catch(() => {});
        addActivity('receipt', `Confirmed again a file that was already complete (${id.slice(0, 8)})`);
        return;
      }

      if (offerKind) {
        const offer = readOffer(new Uint8Array(await new Blob(inlineParts).arrayBuffer()));
        inlineParts = null;
        receiveOffer(offerId, offer, id, sendReceiptOnce);
        return;
      }

      if (isSeenOnce) {
        const blob = new Blob(inlineParts);
        inlineParts = null;
        // Only what this page can show is shown, whatever it was called: the bytes decide.
        const shown = await readShown(blob, viewHint);
        if (!shown) throw new Error('Not something that can be shown');
        seenOnceKept = true;
        offerSeenOnce(row, { ...shown, bytes: seenOnceReserved });
        row.setProgress(100);
        row.setSpeed('');
        updateTransferLedgerTransfer(ledgerTransfer, {
          bytes,
          state: 'received-text',
          sink: 'shown',
          detail: VIEW_LEDGER_TITLES[shown.kind],
          outcome: VIEW_LEDGER_TITLES[shown.kind],
        });
        addActivity('transfer', `Inbound: ${VIEW_LEDGER_TITLES[shown.kind]} (${formatBytes(bytes)})`);
        sessionFinishedTransfers += 1;
        sendReceiptOnce({ status: 'ok', sink: 'shown', bytes }).catch(() => {});
        return;
      }

      if (isText) {
        const text = await new Blob(inlineParts).text();
        inlineParts = null;
        if (textOnce) offerSeenOnce(row, { kind: 'message', text, bytes: 0 });
        else showReceivedMessage(row, text);
        row.setSpeed('');
        updateTransferLedgerTransfer(ledgerTransfer, {
          bytes,
          state: 'received-text',
          sink: 'shown',
          detail: textOnce ? 'Message to read once' : 'Message shown',
          outcome: textOnce ? 'Message to read once' : 'Message shown',
        });
        addActivity('transfer', `Inbound message (${formatBytes(bytes)})`);
        sessionFinishedTransfers += 1;
        sendReceiptOnce({ status: 'ok', sink: 'shown', bytes }).catch(() => {});
        if (E2E_STATE && !textOnce) E2E_STATE.receivedMessages = [...(E2E_STATE.receivedMessages || []), text];
        return;
      }

      // An empty file, or one that continued after a drop: its name says what it can.
      if (!disguiseChecked) disguise = checkReceivedFile(fileName);
      const finalLabel = outputRelativePath || outputName;
      const receiptSink = sinkMode === 'download' ? 'download' : (discard ? 'discarded' : 'saved');
      let outcomeText = discard
        ? `discarded -> ${finalLabel}`
        : `saved -> ${buildReceiveDestinationPath(finalLabel)}`;

      if (sinkMode === 'download') {
        const held = memorySink.finish(metaType);
        memorySink = null;
        const downloadName = sanitizeFileName(getTransferPathBasename(finalLabel) || finalLabel) || DEFAULT_NAME;
        if (resumeFields) fingerprintOwn(resumeFields.fileId, held.blob);
        // Stage 41: a file that is not what its name says is never zipped: it waits for
        // "Save anyway" on its own row.
        if (!disguise && holdForZip(metaRun, { path: finalLabel, name: downloadName, held, row })) {
          if (canPreview(metaType, bytes)) row.setThumbnail(held.blob);
          outcomeText = `held for zip -> ${downloadName}`;
        } else {
          const offered = offerHeldDownload(row, held, downloadName, { hold: !!disguise });
          if (!offered) throw new Error('Could not hand the file to the browser');
          if (canPreview(metaType, bytes)) row.setThumbnail(offered.url);
          outcomeText = `${disguise ? 'held' : 'downloaded'} -> ${downloadName}`;
          // Received in full; whether the browser has saved it is for the line below to say.
          row.setStatus('Received');
          row.setOutcome(DOWNLOAD_STARTED_TEXT, { ok: true });
        }
      } else {
        row.setStatus(discard ? 'Checked · test mode' : 'Saved');
        // What was written, read back: the fingerprint is of the file as kept.
        if (savedFileHandle && !discard && (resumeFields || canPreview(metaType, bytes))) {
          savedFileHandle.getFile().then((saved) => {
            if (canPreview(metaType, bytes)) row.setThumbnail(saved);
            if (resumeFields) fingerprintOwn(resumeFields.fileId, saved);
          }).catch(() => {});
        }
      }
      updateTransferLedgerTransfer(ledgerTransfer, {
        bytes: baseOffset + bytes,
        state: sinkMode === 'download' ? 'received-download' : (discard ? 'received-discarded' : 'received-saved'),
        sink: receiptSink,
        detail: outcomeText,
        outcome: outcomeText,
      });
      if (sinkMode !== 'download') {
        row.setOutcome(
          discard
            ? 'Checked and not kept: this device receives in test mode.'
            : `Saved to ${buildReceiveDestinationPath(finalLabel)}`,
          { ok: !discard, warn: discard }
        );
      }
      if (disguise) warnDisguised(row, disguise, sinkMode === 'download' ? 'held' : (discard ? 'discarded' : 'saved'));
      addActivity('transfer', `Inbound complete: ${finalLabel} (${formatBytes(baseOffset + bytes)}) [${outcomeText}]`);
      if (totalExpected && totalExpected > 0) row.setProgress(100);
      row.setSpeed('');
      sessionFinishedTransfers += 1;
      // A resumed copy of this file that arrives after a lost confirmation is confirmed
      // again instead of being saved twice.
      if (resumeFields) rememberCompletedFile(resumeFields.fileId, totalExpected, receiptSink);
      // The receipt counts the bytes of this transfer: that is what the sender checks.
      sendReceiptOnce({
        status: 'ok',
        sink: receiptSink,
        bytes,
      }).catch(() => {});
      if (IS_E2E && E2E_STATE) E2E_STATE.recvDoneCount = (E2E_STATE.recvDoneCount || 0) + 1;
      if (E2E_STATE) E2E_STATE.recvDone = true;
      if (E2E_STATE) E2E_STATE.lastInboundOutcome = outcomeText;
    } catch (err) {
      if (offerKind) {
        // Stage 33: an offer that cannot be read is refused whole, and leaves no row.
        row.destroy();
        dropTransferLedgerEntry(ledgerEntry);
        try {
          const p = reader.cancel();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {}
        if (!isLinkLossError(err)) {
          signalAbortOnce();
          if (E2E_STATE) E2E_STATE.offersRefused = (E2E_STATE.offersRefused || 0) + 1;
        }
        addActivity('warn', `Offer ${id.slice(0, 8)} not read (${err && err.message ? err.message : 'failed'})`);
        return;
      }
      row.reveal();

      const cutOffByLink = !cancelled && isLinkLossError(err)
        && sessionEpoch === sessionEpochAtStart && !!activeRoomId;

      // Stage 26: cut off before anything of this transfer was stored (or while re-reading a
      // file this device already has). Nothing to keep and nothing to report: once the
      // devices are connected again the sender starts it again.
      if (cutOffByLink && (alreadyComplete || (!targetReady && !writable && !memorySink && !createdTarget))) {
        if (!alreadyComplete) {
          row.destroy();
          dropTransferLedgerEntry(ledgerEntry);
        }
        addActivity('transfer', `Inbound ${id.slice(0, 8)} cut off before it started`);
        return;
      }

      // Stage 26: cut off by the link, not stopped by anybody. Keep the file open in this
      // tab so the sender can continue it once the connection is back.
      if (cutOffByLink && targetReady && resumeFields) {
        keepInboundPartial({
          fileId: resumeFields.fileId,
          totalBytes: totalExpected,
          writtenBytes: baseOffset + bytes,
          sinkMode,
          discard,
          writable,
          memorySink,
          createdTarget,
          outputName,
          outputRelativePath,
          metaType,
          row,
          ledgerTransfer,
          expiryTimer: null,
          discarded: false,
        });
        writable = null;
        memorySink = null;
        createdTarget = null;
        keptAsPartial = true;
        return;
      }

      const overLimit = err instanceof DownloadBudgetExceededError;
      const refused = err instanceof ResumeRefusedError;
      const notAccepted = err instanceof NotAcceptedError;
      if (memorySink) {
        memorySink.abort();
        memorySink = null;
      }
      row.setProgress(-1);
      row.setSpeed('');
      if (overLimit) {
        const limitText = formatBytes(downloadBudget.limitBytes);
        row.setStatus('Too large for download mode');
        row.setOutcome(
          `Download mode can hold ${limitText} at a time in this tab’s memory, and this file does not fit. Choose “Save to a folder” (Chrome or Edge on a computer), or remove finished downloads, then ask for the file again.`,
          { warn: true }
        );
        showNotice({
          tone: 'warn',
          title: 'That file is too large for download mode',
          text: `This browser can hold ${limitText} of incoming files in memory at a time. Switch to “Save to a folder” to receive larger files, then ask the other device to send it again.`,
        });
        // Tell the sender why. The receipt has to be queued before the abort
        // below (frames are sent in order), or the sender would stop tracking
        // this transfer before the explanation arrives.
        try {
          await sendReceiptOnce({ status: 'abort', reason: 'too_large' });
        } catch {}
      } else if (refused) {
        row.setStatus('Could not continue');
        row.setOutcome('The other device tried to continue a file this device does not have the first part of. Ask them to send it again.', { warn: true });
        // Queued before the abort below, so the sender learns why.
        try {
          await sendReceiptOnce({ status: 'abort', reason: 'cannot_resume' });
        } catch {}
      } else if (notAccepted) {
        row.setStatus('Refused · not accepted');
        row.setOutcome(
          askEachBatch
            ? 'Not part of a batch you accepted, so it was not taken. Nothing was kept.'
            : 'Not taken: choose where incoming files go in the Receive box first. Nothing was kept.',
          { warn: true }
        );
        try {
          await sendReceiptOnce({ status: 'abort', reason: 'not_accepted' });
        } catch {}
        // An older Ephera cannot offer its files first.
        if (askEachBatch && !fileOfferId && !peerSupportsOffers() && !legacyRefusalNoticeShown) {
          legacyRefusalNoticeShown = true;
          showNotice({
            tone: 'warn',
            title: 'The other device runs an older Ephera',
            text: 'It cannot show you its files before sending them, so they were not taken. Ask them to reload the page, or untick “Ask me before each batch of files” to take their files without being asked.',
          });
        }
      } else {
        row.setStatus(cancelled ? 'Stopped' : 'Failed');
        row.setOutcome(
          cancelled ? 'Stopped before the file was complete.' : 'The transfer failed before the file was complete.',
          { warn: true }
        );
      }
      try {
        if (writable) await writable.abort();
      } catch {}
      writable = null;
      await removeUnfinishedReceiveFile(createdTarget);
      createdTarget = null;
      try {
        const p = reader.cancel();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {}
      if (!cancelled) signalAbortOnce();
      if (!cancelled && IS_E2E && E2E_STATE) E2E_STATE.recvAbortCount = (E2E_STATE.recvAbortCount || 0) + 1;
      if (!cancelled && !refused && !notAccepted && E2E_STATE) E2E_STATE.error = err && err.message ? err.message : 'receive failed';
      if (refused && E2E_STATE) E2E_STATE.resumeRefusedCount = (E2E_STATE.resumeRefusedCount || 0) + 1;
      if (notAccepted && E2E_STATE) E2E_STATE.notAcceptedCount = (E2E_STATE.notAcceptedCount || 0) + 1;
      if (E2E_STATE && !cancelled) E2E_STATE.lastInboundOutcome = 'inbound aborted';
      const ledgerLabel = (ledgerTransfer && ledgerTransfer.title) || id.slice(0, 8);
      updateTransferLedgerTransfer(ledgerTransfer, {
        bytes: baseOffset + bytes,
        state: cancelled ? 'cancelled' : 'aborted',
        detail: cancelled ? `Cancelled ${ledgerLabel}` : `Aborted ${ledgerLabel}`,
        outcome: err && err.message ? err.message : 'receive failed',
      });
      addActivity('warn', `Inbound ${cancelled ? 'cancelled' : 'aborted'}: ${id.slice(0, 8)} (${err && err.message ? err.message : 'receive failed'})`);
    } finally {
      // Whatever this attempt leaves behind is in place by now: a continuation may decide.
      releaseInboundAttempt(inboundAttempt);
      if (showHold) holdWatchers.delete(showHold);
      if (seenOnceReserved && !seenOnceKept) releaseSeenOnce(seenOnceReserved);
      try { reader.releaseLock(); } catch {}
      // A paused file keeps the Discard button keepInboundPartial() gave its row.
      if (!keptAsPartial) row.setCancel(null);
      liveTransferCount = Math.max(0, liveTransferCount - 1);
      ownLiveTransfers = Math.max(0, ownLiveTransfers - 1);
      renderStateStrip();
    }
  }

  // The session is over for this connection: stop everything it runs and let go of what
  // it holds.
  function destroy() {
    screenLinkGone(api);
    callLinkGone(api);
    linkEpoch += 1;
    resetLinkBinding();
    resetOutboundQueue();
    transportOpen = false;
    stopRouteProbe();
    showSecurityCode(null);
    peerReady = false;
    peerStateKnown = false;
    peerCapabilities = null;
    capabilitiesCompatible = false;
    compatibilityReason = 'Protocol negotiation pending';
    peerCryptoMode = 'none';
    resetPassphraseVerification();
    peerMeaning = null;
    lastIceState = null;
    restartInFlight = false;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    pendingIce = [];
    peerHandshakeSeen = false;
    clearConnectGuidance();
    clearOutboundTransfers();
    clearResumeState();
    clearOffers();

    // Structured layers first: channel death aborts every session at once.
    if (sessionManager) {
      sessionManager.handleClose();
      sessionManager.destroy();
      sessionManager = null;
    }
    // The protocol layer detaches from the transport.
    if (receiver) {
      receiver.destroy();
      receiver = null;
    }
    // Every sender still running (several transfers can be in flight).
    for (const s of activeSenders) {
      try { s.destroy(); } catch {}
    }
    activeSenders.clear();
    // Last, the transport itself, which closes the data channel.
    if (transport) {
      transport.destroy();
      transport = null;
    }
  }

  const api = {
    // Whether files and messages chosen on the host go to this device (its tick box).
    ticked: true,
    // Row labels that name this device (addTransferRow).
    labels: new Set(),
    destroy,
    get peerId() { return peerId; },
    get peerPresent() { return peerPresent; },
    get deviceName() { return deviceName; },
    get securityCode() { return securityCode; },
    get securityDigest() { return securityDigest; },
    bindPeer(id) {
      peerId = id;
      peerPresent = true;
    },
    markPeerGone() { peerPresent = false; },
    useJoinCode(code) { joinCode = code; },
    get checkedBy() { return checkedBy; },
    // The other device's code, read by the camera, is this connection's own.
    markScanned() {
      if (transportOpen && securityCode) checkedBy = 'scan';
    },
    sendLeaving,
    describeOffer,
    describeAnswer,
    acceptAnswer,
    useRelayTicket,
    relayUnavailable,
    sendAppFrame,
    letGoodbyeLeave,
    get activeSenders() { return activeSenders; },
    get capabilitiesCompatible() { return capabilitiesCompatible; },
    get compatibilityReason() { return compatibilityReason; },
    get connectSlow() { return connectSlow; },
    get connectionRoute() { return connectionRoute; },
    get inboundPartials() { return inboundPartials; },
    get linkRecoveryActive() { return linkRecoveryActive; },
    get peerPaused() { return peerPaused; },
    applyPause,
    get outboundOffers() { return outboundOffers; },
    get outboundResumables() { return outboundResumables; },
    get passphraseVerified() { return passphraseVerified; },
    get peerCapabilities() { return peerCapabilities; },
    get peerCryptoMode() { return peerCryptoMode; },
    get peerMeaning() { return peerMeaning; },
    get peerReady() { return peerReady; },
    get peerSessionToken() { return peerSessionToken; },
    get receiver() { return receiver; },
    get restartTimer() { return restartTimer; },
    get sessionManager() { return sessionManager; },
    get transport() { return transport; },
    get transportOpen() { return transportOpen; },
    clearConnectGuidance,
    clearOffers,
    clearOutboundTransfers,
    clearResumeState,
    countPendingInboundOffers,
    countWaitingOutboundOffers,
    getSecurityState,
    getSendGateState,
    handleSignal,
    handleTransportEnded,
    hasUnconfirmedOutbound,
    isSessionVerified,
    launchOutboundBatch,
    maybeResumeInterrupted,
    offerBatch,
    peerAcceptsFiles,
    peerSupportsOffers,
    refreshInboundOfferChoices,
    resetLinkBinding,
    resetOutboundQueue,
    resetPassphraseVerification,
    resetPeerLink,
    schedulePassphraseHandshakeAfterTyping,
    scheduleRecoveryOffer,
    sendReadySignal,
    showSecurityCode,
    startConnection,
    startOutboundTransfer,
    linkKeying,
    get pqAgreed() { return !!(pq && pq.agreed); },
    get pqActive() { return pqActive(); },
    stopRouteProbe,
    triggerIceRestart,
  };
  return api;
}

/* ---------- Several devices at once (Stage 34) ----------
 *
 * The device that made a room can add seats to it, one device at a time, and holds a
 * connection to each device that takes one. What it sends goes to the devices ticked in its
 * list, and each of them can send back. Guests never connect to each other: a guest's page
 * has one connection, to the host, as it always had. A seat a device drops out of stays its
 * seat, so an invite that leaks gets nobody in that it would not have got in before.
 */

// The host of a room it has opened to more than one guest.
function multiDevice() {
  return !!isInitiator && (roomSeats > DEFAULT_ROOM_SEATS || links.length > 1);
}

// The connections that have a device, and whether the room has a seat for one more.
function seatedLinks() {
  return links.filter((l) => l.peerId);
}

function seatFree() {
  return !!isInitiator && seatedLinks().length + 1 < roomSeats;
}

function anyLinkOpen() {
  return links.some((l) => l.transportOpen);
}

function anyLinkRecovering() {
  return links.some((l) => l.linkRecoveryActive);
}

// Every connection is being restored: nothing can move until one is back.
function allLinksDown() {
  return links.length > 0 && links.every((l) => l.linkRecoveryActive);
}

function sanitizeDeviceName(value) {
  if (typeof value !== 'string') return '';
  // No control or direction characters: a name has to read as what it is.
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '')
    .trim()
    .slice(0, DEVICE_NAME_MAX);
}

// What a device is called in the list, its rows and its notices: its own name, numbered
// when two have the same one.
function deviceLabel(l, fallback = 'The other device') {
  const name = l && l.deviceName;
  if (!name) return fallback;
  const same = links.filter((x) => x.deviceName === name);
  return same.length > 1 && same.includes(l) ? `${name} (${same.indexOf(l) + 1})` : name;
}

// The connection a message from the signaling server is about: the guest's one, or the
// host's to the device it names.
function linkOfPeer(peerId) {
  if (!isInitiator) return link;
  const id = sanitizePeerId(peerId);
  return (id && links.find((l) => l.peerId === id)) || null;
}

// A device entered the room: the connection it had, if it is coming back; else one waiting
// for a device; else a new one. A room that takes one guest has one connection, whoever
// comes.
function linkForArrival(peerId, sid) {
  let l = (sid && links.find((x) => x.peerSessionToken === sid))
    || links.find((x) => !x.peerPresent && !x.transportOpen && !x.linkRecoveryActive)
    || (multiDevice() ? null : link);
  if (!l) {
    l = createPeerLink();
    links.push(l);
  }
  l.bindPeer(peerId);
  return l;
}

// One device's connection is over for good. While others are connected only it goes and
// `gone` says so; its seat goes with it unless `keepSeat`. True when it was the last one:
// then the session ends as it always has, and the caller says why.
function endLink(l, gone, { keepSeat = false } = {}) {
  if (!links.includes(l)) return false;
  if (links.length < 2) {
    cleanup();
    return true;
  }
  l.destroy();
  links = links.filter((x) => x !== l);
  if (link === l) {
    link = links[0];
    renderSecurityCode(link.securityCode);
  }
  if (!keepSeat && l.peerId) releaseSeat(l.peerId);
  addActivity('conn', 'One device left the session; the others stay connected');
  if (gone) showNotice(gone);
  renderPeerState();
  updateSendButton();
  scheduleOverallRender({ now: true });
  return false;
}

function requestSeats(seats) {
  const wanted = Math.min(MAX_ROOM_SEATS, Math.max(DEFAULT_ROOM_SEATS, seats));
  if (!isInitiator || !ws || ws.readyState !== WebSocket.OPEN || !isLocalRoomOwner()) return false;
  try {
    ws.send(JSON.stringify({ type: 'room-seats', seats: wanted }));
  } catch {
    return false;
  }
  roomSeats = wanted;
  return true;
}

// A device gone for good gives its seat up, so that an invite or code somebody else holds
// does not get a device in where it was. The server takes the device out as well, if it is
// still in the room, and says how many seats are left.
function releaseSeat(peerId) {
  roomSeats = Math.max(DEFAULT_ROOM_SEATS, roomSeats - 1);
  if (!ws || ws.readyState !== WebSocket.OPEN || !isLocalRoomOwner()) return false;
  try {
    ws.send(JSON.stringify({ type: 'remove-peer', peerId }));
  } catch {
    return false;
  }
  return true;
}

function addDevice() {
  if (seatedLinks().length >= MAX_ROOM_SEATS - 1 || seatFree()) return;
  if (!requestSeats(seatedLinks().length + 2)) {
    setStatus('Adding a device needs the connection to the server. Try again in a moment.');
    return;
  }
  addActivity('conn', 'Added a seat for one more device');
  renderPeerState();
  updateSendButton();
}

// The seat offered to one more device is taken back: its invite and code stop working.
function withdrawSeat() {
  if (!seatFree() || !anyLinkOpen()) return;
  requestSeats(seatedLinks().length + 1);
  hostJoinCode = null;
  renderJoinCode();
  renderPeerState();
  updateSendButton();
}

// The host sends one device out of the room; the others stay.
function removeDevice(l) {
  if (!links.includes(l) || links.length < 2) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    setStatus('Removing a device needs the connection to the server. Try again in a moment.');
    return;
  }
  addActivity('conn', `Removed ${deviceLabel(l)} from the session`);
  endLink(l, null);
}

// Where files and messages go: the ticked devices that are connected. A guest sends to the
// host, and a host with one device to that device, as always.
function sendTargets() {
  if (!multiDevice()) return [link];
  return links.filter((l) => l.ticked && l.transportOpen);
}

// The send gate for the page: every device a send goes to has to pass its own.
function getPageSendGate(opts = {}) {
  if (!multiDevice()) return link.getSendGateState(opts);
  const targets = sendTargets();
  if (targets.length === 0) {
    const base = link.getSendGateState(opts);
    const waiting = links.find((l) => l.ticked && !l.transportOpen);
    return {
      ...base,
      enabled: false,
      idle: false,
      reason: waiting ? `Waiting for ${deviceLabel(waiting)} to connect` : 'Tick at least one device to send to',
    };
  }
  let gate = null;
  for (const l of targets) {
    const g = l.getSendGateState(opts);
    if (!g.enabled && !g.idle) return { ...g, reason: `${deviceLabel(l)}: ${g.reason}` };
    if (!gate || !g.enabled) gate = g;
  }
  return gate;
}

// A device's line in the list: what it is waiting for, if anything.
function deviceStatus(l) {
  if (!l.transportOpen) return { text: l.linkRecoveryActive ? 'Reconnecting…' : 'Connecting…', tone: 'wait' };
  const g = l.getSendGateState({ ignoreFiles: true });
  if (!g.enabled) return { text: g.reason, tone: 'wait' };
  return { text: l.connectionRoute === 'relay' ? 'Ready · through a relay' : 'Ready', tone: 'ok' };
}

// Each device's line, kept from one render to the next so that a tick box keeps its focus.
const deviceRows = new WeakMap();

function deviceRow(l) {
  let row = deviceRows.get(l);
  if (row) return row;
  const item = document.createElement('li');
  item.className = 'device';
  const pick = document.createElement('label');
  pick.className = 'device-pick';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.onchange = () => {
    l.ticked = box.checked;
    updateSendButton();
  };
  const text = document.createElement('span');
  text.className = 'device-text';
  const name = document.createElement('span');
  name.className = 'device-name';
  name.translate = false;
  const meta = document.createElement('span');
  meta.className = 'device-meta';
  const state = document.createElement('span');
  state.className = 'device-status';
  // Each connection has its own code: the same code on the device it names shows that nobody
  // sits between the two.
  const code = document.createElement('span');
  code.className = 'device-code';
  const digits = document.createElement('b');
  digits.translate = false;
  code.append('Security code ', digits);
  meta.append(state, code);
  text.append(name, meta);
  pick.append(box, text);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'btn device-remove';
  remove.textContent = 'Remove';
  remove.onclick = () => removeDevice(l);
  item.append(pick, remove);
  row = { item, box, name, state, code, remove };
  deviceRows.set(l, row);
  return row;
}

function renderDevices() {
  if (!devicesEl || !deviceListEl) return;
  const shown = !!activeRoomId && anyLinkOpen();
  const many = multiDevice() && links.length > 1;
  devicesEl.hidden = !shown;
  document.body.classList.toggle('multi-device', many);
  if (devicesLabelEl) devicesLabelEl.textContent = many ? 'Send to' : 'Connected to';
  renderSecurityCode(link.securityCode);
  if (sendEyebrowEl) sendEyebrowEl.textContent = many ? 'Files going to the devices you tick' : 'Files going to the other device';
  if (addDeviceBtn) {
    addDeviceBtn.hidden = !isInitiator;
    addDeviceBtn.disabled = seatFree() || seatedLinks().length >= MAX_ROOM_SEATS - 1
      || !ws || ws.readyState !== WebSocket.OPEN || !isLocalRoomOwner();
  }
  const items = [];
  for (const [i, l] of links.entries()) {
    const label = deviceLabel(l, `Device ${i + 1}`);
    for (const el of l.labels) el.textContent = label;
    if (!shown || (!many && !l.transportOpen)) continue;
    const row = deviceRow(l);
    const status = deviceStatus(l);
    row.item.dataset.tone = status.tone;
    row.name.textContent = label;
    row.box.hidden = !many;
    row.box.checked = l.ticked;
    row.box.setAttribute('aria-label', `Send to ${label}`);
    row.state.textContent = status.text;
    row.code.lastChild.textContent = many ? l.securityCode : '';
    row.code.hidden = !many || !l.securityCode;
    // Stage 38: checked with a code, an invite link or by scanning.
    row.code.toggleAttribute('data-checked', !!(l.transportOpen && l.checkedBy));
    row.remove.hidden = !many;
    row.remove.setAttribute('aria-label', `Remove ${label}`);
    items.push(row.item);
  }
  const current = Array.from(deviceListEl.children);
  if (current.length !== items.length || current.some((el, i) => el !== items[i])) {
    deviceListEl.replaceChildren(...items);
  }
  if (E2E_STATE) {
    E2E_STATE.roomSeats = roomSeats;
    E2E_STATE.devices = links.map((l) => ({
      peerId: l.peerId,
      name: l.deviceName,
      ticked: l.ticked,
      transportOpen: !!l.transportOpen,
      verified: l.isSessionVerified(),
      peerReady: !!l.peerReady,
      recovering: !!l.linkRecoveryActive,
      securityCode: l.securityCode,
    }));
  }
}

/* ---------- Join codes (Stage 33) ----------
 *
 * A room waiting for its guest can be entered with a code read out loud (join-code.js).
 * The server knows only the code's first group of digits, which names the room. Both
 * devices put the whole code into CPace (cpace.js), bound to this connection's two
 * certificates and greetings: each sends one share, and the two arrive at the same key
 * only if they hold the same code. A device with a wrong code learns nothing it could test
 * other guesses against. The key carries the host's passphrase across, and from there on
 * it is an ordinary passphrase session.
 */
const META_FLAG_CODE = 0x04;

function renderJoinCode() {
  const code = hostJoinCode ? hostJoinCode.code : '';
  if (joinCodeEntryEl) joinCodeEntryEl.hidden = joinCodesUsable === false;
  if (joinCodeValueEl) {
    joinCodeValueEl.textContent = code ? formatJoinCode(code) : '';
    joinCodeValueEl.hidden = !code;
  }
  if (newJoinCodeBtn) newJoinCodeBtn.textContent = code ? 'New code' : 'Get a code';
  if (E2E_STATE) E2E_STATE.joinCode = code;
}

// The server's answer replaces any code shown before, which then stops working.
function requestJoinCode() {
  if (joinCodesUsable !== true || !activeRoomId || !isLocalRoomOwner()) return;
  if (multiDevice() ? !seatFree() : link.transportOpen) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(JSON.stringify({ type: 'room-code' })); } catch {}
}

function handleRoomCode(msg) {
  const nameplate = typeof msg.nameplate === 'string' && /^[0-9]{3,8}$/.test(msg.nameplate) ? msg.nameplate : '';
  if (!nameplate || msg.roomId !== activeRoomId) return;
  hostJoinCode = { code: makeJoinCode(nameplate) };
  renderJoinCode();
}

// A device that came with the code is checked with it on its own connection. Whoever comes
// in uses the code up, unless the room still has a seat for it.
function noteRoomEntered(byCode, l) {
  if (!hostJoinCode) return;
  if (byCode) l.useJoinCode(hostJoinCode.code);
  if (byCode || !seatFree()) hostJoinCode = null;
  // The next free seat gets a code of its own.
  if (byCode && seatFree()) requestJoinCode();
  renderJoinCode();
}
const RECEIPT_TIMEOUT_MS = 120 * 1000;

function receiptWaitMs() {
  const t = IS_E2E ? window.__e2eReceiptTimeoutMs : null;
  return Number.isFinite(t) && t > 0 ? t : RECEIPT_TIMEOUT_MS;
}

// Stage 22 flow control. The sender keeps at most FLOW_WINDOW_CHUNKS chunks
// (~3 MiB) unacknowledged, which stays below the receiver's 4 MiB bounded
// queue, so a slow receiver slows the sender down instead of overflowing.
const FLOW_WINDOW_CHUNKS = 48;
const FLOW_ACK_EVERY_CHUNKS = 8;
const ACK_FRAME_BYTES = 13;

// Control-only META frames (not associated with a TransferSession) MUST use
// a transferId from a disjoint domain so they can never be routed as session META.
// Reserved domain: transferId[0] high bit set.
const HANDSHAKE_DOMAIN_BIT = 0x80;
const MAX_HANDSHAKE_PLAINTEXT_BYTES = 256;
const HANDSHAKE_DEBOUNCE_MS = 1500;
// A forced send (answering a peer, or the person just finished typing) still
// respects a floor so nothing can make this side derive keys in a tight loop.
const HANDSHAKE_FORCE_MIN_MS = 400;
// While this side holds a passphrase but has no proof the peer does, keep
// offering proof: the peer may still be typing theirs.
const HANDSHAKE_RETRY_STEPS_MS = [1500, 2000, 3000, 4000, 5000];
const HANDSHAKE_TYPING_SETTLE_MS = 600;
// Each inbound handshake costs a PBKDF2 derivation; never do more than this.
const HANDSHAKE_INBOUND_MIN_MS = 300;
// After this long without proof, tell the person the passphrases differ.
const CRYPTO_CHECK_SLOW_MS = 6000;
const CONNECT_SLOW_MS = 12000;

function encodeAbortFrame(transferId) {
  if (!(transferId instanceof Uint8Array) || transferId.length !== 8) return null;
  const msg = new Uint8Array(9);
  msg[0] = MSG_ABORT;
  msg.set(transferId, 1);
  return msg;
}

function encodeMetaFrame(transferId, flags, metaPayload) {
  if (!(transferId instanceof Uint8Array) || transferId.length !== 8) return null;
  const payload = metaPayload instanceof Uint8Array ? metaPayload : new Uint8Array(metaPayload);
  const len = payload.byteLength;
  if (len > 0xffff) return null;
  const msg = new Uint8Array(12 + len);
  msg[0] = MSG_META;
  msg.set(transferId, 1);
  msg[9] = flags & 0xff;
  msg[10] = (len >>> 8) & 0xff;
  msg[11] = len & 0xff;
  msg.set(payload, 12);
  return msg;
}

function makeHandshakeTransferId() {
  const id = new Uint8Array(8);
  crypto.getRandomValues(id);
  id[0] |= HANDSHAKE_DOMAIN_BIT;
  return id;
}

function isHandshakeTransferId(transferId) {
  return (
    (transferId instanceof Uint8Array) &&
    transferId.length === 8 &&
    (transferId[0] & HANDSHAKE_DOMAIN_BIT) === HANDSHAKE_DOMAIN_BIT
  );
}

// 'accepted' answers an offer (Stage 33).
const RECEIPT_SINKS = new Set(['saved', 'download', 'discarded', 'shown', 'accepted']);
// Stage 32: a message is held in memory to be shown, so it stays small.
const TEXT_MAX_BYTES = 64 * 1024;
// How much of something shown, not saved, the page holds before it goes into a Blob.
const INLINE_FOLD_BYTES = 8 * 1024 * 1024;
// Pictures shown as thumbnails: common photo formats (no SVG), small enough to decode
// without a spike in memory.
const PREVIEW_TYPE_RE = /^image\/(?:png|jpeg|gif|webp|avif|bmp)$/;
const PREVIEW_MAX_BYTES = 32 * 1024 * 1024;

function canPreview(type, size) {
  return PREVIEW_TYPE_RE.test(String(type || '')) && Number(size) > 0 && Number(size) <= PREVIEW_MAX_BYTES;
}
const RECEIPT_REASON_RE = /^[a-z][a-z_]{0,31}$/;

function normalizeReceiptSink(value) {
  return RECEIPT_SINKS.has(value) ? value : 'discarded';
}

function normalizeReceiptReason(value) {
  return typeof value === 'string' && RECEIPT_REASON_RE.test(value) ? value : '';
}

/* ---------- Signaling ---------- */

function clearSignalingReconnect() {
  if (signalingReconnectTimer) {
    clearTimeout(signalingReconnectTimer);
    signalingReconnectTimer = null;
  }
  signalingReconnectAttempts = 0;
  signalingReconnectInFlight = false;
  signalingReconnectNotBefore = 0;
}

/**
 * A host that is still waiting for its peer (room open, no negotiation yet)
 * can lose signaling without losing anything else. Its room must come back,
 * because the invite it already shared points at it.
 */
function canRecoverWaitingRoom() {
  return !!(isInitiator && activeRoomId && !links.some((l) => l.transport || l.transportOpen));
}

function sessionWantsSignaling() {
  return !!(!offline && activeRoomId && (anyLinkOpen() || anyLinkRecovering() || canRecoverWaitingRoom()));
}

function scheduleSignalingReconnect() {
  if (!sessionWantsSignaling()) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (signalingReconnectTimer || signalingReconnectInFlight) return;

  const attempt = Math.max(0, Math.floor(signalingReconnectAttempts));
  const base = 250;
  const max = 10_000;
  const backoff = Math.min(max, base * (2 ** attempt)) + Math.floor(Math.random() * 200);
  const delay = Math.max(backoff, signalingReconnectNotBefore - Date.now());
  addActivity('conn', `Signaling reconnect scheduled (attempt ${attempt + 1}) in ${delay}ms`);

  signalingReconnectTimer = setTimeout(() => {
    signalingReconnectTimer = null;
    attemptSignalingReconnect().then((ok) => {
      if (ok) {
        signalingReconnectAttempts = 0;
        return;
      }
      addActivity('warn', 'Signaling reconnect attempt failed; retrying');
      signalingReconnectAttempts = Math.min(30, Math.max(0, Math.floor(signalingReconnectAttempts)) + 1);
      scheduleSignalingReconnect();
    }).catch(() => {
      addActivity('warn', 'Signaling reconnect attempt errored; retrying');
      signalingReconnectAttempts = Math.min(30, Math.max(0, Math.floor(signalingReconnectAttempts)) + 1);
      scheduleSignalingReconnect();
    });
  }, delay);
}

/**
 * Messages that mean the same thing on the first signaling socket and on a
 * reconnected one. Returns true when the message was handled.
 */
async function handleRoomMessage(msg) {
  if (msg.type === 'room-code') {
    handleRoomCode(msg);
    return true;
  }

  if (msg.type === 'peer-joined') {
    if (!isInitiator) return true;
    const peerId = sanitizePeerId(msg.peerId);
    if (!peerId) return true;
    const l = linkForArrival(peerId, isFileId(msg.sid) ? msg.sid : '');
    noteRoomEntered(msg.code === true, l);
    applyRoomAuthorityFromMessage(msg);
    // A device that has just (re)joined cannot have seen an offer made before it was
    // here: replace an attempt that is still waiting for an answer.
    if (l.transport && !l.transportOpen) l.resetPeerLink();
    // Only negotiate a new connection if we don't already have one.
    if (!l.transport) {
      try {
        await l.startConnection();
      } catch {
        addActivity('warn', 'Could not create the connection offer');
        if (l.transport && !l.transportOpen) l.handleTransportEnded();
      }
    } else {
      setStatus('The other device is in touch with the server again');
    }
    renderPeerState();
    updateSendButton();
    return true;
  }

  // Stage 43: a ticket for Ephera's relay, or why there is none.
  if (msg.type === 'relay' || msg.type === 'relay-unavailable') {
    const l = linkOfPeer(msg.peer);
    if (!l) return true;
    if (msg.type === 'relay-unavailable') {
      l.relayUnavailable(msg.reason);
    } else {
      const ticket = readRelayTicket(msg);
      if (ticket) l.useRelayTicket(ticket);
    }
    return true;
  }

  if (msg.type === 'signal') {
    const l = linkOfPeer(msg.from);
    if (!l) return true;
    try {
      await l.handleSignal(msg.payload);
    } catch {
      // An offer or answer this browser cannot apply: the attempt cannot succeed.
      addActivity('warn', 'Could not apply the other device\'s connection description');
      if (l.transport && !l.transportOpen) l.handleTransportEnded();
    }
    return true;
  }

  if (msg.type === 'peer-left') {
    applyRoomAuthorityFromMessage(msg);
    const l = linkOfPeer(msg.peerId);
    if (!l) return true;
    if (isInitiator) l.markPeerGone();
    if (l.transportOpen) {
      // Signaling presence is not authoritative once P2P is established.
      // Transport close is the source of truth.
      setStatus('The other device lost the server; the two stay connected');
      return true;
    }

    if (isInitiator) {
      // The host keeps the room: the invite it shared must stay valid if
      // the other device reloads or drops out before a channel exists.
      l.resetPeerLink();
      // With other devices in the session, one that left before it was connected leaves
      // nothing behind but its seat, which waits for it.
      if (links.length > 1 && !l.linkRecoveryActive) {
        endLink(l, null, { keepSeat: true });
        return true;
      }
      setStatus(l.linkRecoveryActive
        ? 'The other device dropped off. Waiting for it to come back…'
        : 'The other device left before connecting. Still waiting for it to join.');
      renderPeerState();
      return true;
    }

    if (link.linkRecoveryActive) {
      // Its network may have dropped with ours; it rejoins the room when it is back.
      // LINK_RECOVERY_MS bounds the wait.
      setStatus('The other device dropped off. Waiting for it to come back…');
      return true;
    }

    cleanup();
    showNotice({
      tone: 'warn',
      title: 'The other device left the room',
      text: 'The room closed before a connection was made. Ask for a new invite, or create a room yourself.',
    });
    return true;
  }

  if (msg.type === 'room-key-rotated') {
    if (typeof msg.roomJoinKey === 'string') {
      const nextJoinKey = sanitizeRoomJoinKey(msg.roomJoinKey);
      if (nextJoinKey) {
        activeRoomJoinKey = nextJoinKey;
        if (roomJoinKeyInput) roomJoinKeyInput.value = nextJoinKey;
        updateJoinLink();
      }
    }
    applyRoomAuthorityFromMessage(msg);
    if (E2E_STATE) E2E_STATE.roomKeyRotatedCount = (E2E_STATE.roomKeyRotatedCount || 0) + 1;
    const rotatedBy = sanitizePeerId(msg.rotatedByPeerId);
    if (rotatedBy && localPeerId && rotatedBy === localPeerId) {
      setStatus('Room auth key rotated');
    } else {
      setStatus('Room auth key rotated by owner');
    }
    return true;
  }

  if (msg.type === 'room-seats') {
    if (Number.isInteger(msg.seats) && msg.roomId === activeRoomId) roomSeats = msg.seats;
    // A seat nobody has taken gets a code, as a new room does; one taken back loses it.
    if (!seatFree()) hostJoinCode = null;
    else if (!hostJoinCode) requestJoinCode();
    renderJoinCode();
    renderPeerState();
    updateSendButton();
    return true;
  }

  if (msg.type === 'room-removed') {
    if (msg.roomId !== activeRoomId) return true;
    cleanup();
    showNotice({
      tone: 'info',
      title: 'The host removed this device',
      text: 'The device that made the room disconnected this one. Ask it for a new invite to connect again.',
    });
    return true;
  }

  if (msg.type === 'room-owner-changed') {
    applyRoomAuthorityFromMessage(msg);
    if (E2E_STATE) E2E_STATE.roomOwnerChangedCount = (E2E_STATE.roomOwnerChangedCount || 0) + 1;
    setStatus(isLocalRoomOwner() ? 'You are now room owner' : 'Room owner changed');
    return true;
  }

  if (msg.type === 'room-closed') {
    const closedBy = sanitizePeerId(msg.closedByPeerId);
    const closedByMe = !!(closedBy && localPeerId && closedBy === localPeerId);
    if (E2E_STATE) E2E_STATE.roomClosedCount = (E2E_STATE.roomClosedCount || 0) + 1;
    cleanup();
    setStatus('Room closed by owner');
    if (!closedByMe) {
      showNotice({
        tone: 'info',
        title: 'The room was closed',
        text: 'The device that created the room closed it for everyone. Ask for a new invite to connect again.',
      });
    }
    return true;
  }

  return false;
}

/**
 * The live signaling socket closed after the room had been entered.
 */
function handleSignalingSocketClosed() {
  ws = null;
  if (E2E_STATE) E2E_STATE.signalingConnected = false;

  // After P2P is established, signaling must not be able to kill an active
  // transfer. Keep the WebRTC transport alive; only renegotiation (ICE
  // restart) waits until signaling returns.
  if (anyLinkOpen()) {
    setStatus('The server is out of reach; the devices stay connected');
    scheduleSignalingReconnect();
    return;
  }

  // Still waiting for the other device: bring the room back so the invite
  // that was already shared keeps working.
  if (canRecoverWaitingRoom()) {
    setStatus('Lost the connection to the server. Reconnecting…');
    renderStateStrip();
    scheduleSignalingReconnect();
    return;
  }

  // The peer link is being restored (Stage 26). A network change usually takes this
  // socket down as well, a little later; restoring the link needs it back, whichever
  // device this is. LINK_RECOVERY_MS bounds the wait.
  if (anyLinkRecovering() && activeRoomId) {
    setStatus('Lost the connection to the server. Reconnecting…');
    renderStateStrip();
    scheduleSignalingReconnect();
    return;
  }

  cleanup();
  showNotice({
    tone: 'warn',
    title: 'Lost the connection to the server',
    text: 'The connection dropped before the two devices were linked, so the room is gone. Check your internet connection, then create or join a room again.',
  });
}

const SIGNALING_RECONNECT_ATTEMPT_MS = 15_000;
const SIGNALING_RETRY_AFTER_MAX_MS = 60_000;

async function attemptSignalingReconnect() {
  if (!sessionWantsSignaling()) return false;
  if (ws && ws.readyState === WebSocket.OPEN) return true;
  if (signalingReconnectInFlight) return false;

  signalingReconnectInFlight = true;
  addActivity('conn', 'Attempting signaling reconnect');

  try {
    const epoch = sessionEpoch;
    const roomId = activeRoomId;
    const roomJoinKey = sanitizeRoomJoinKey(
      activeRoomJoinKey || (roomJoinKeyInput ? roomJoinKeyInput.value : '')
    );
    if (!roomJoinKey) {
      addActivity('warn', 'Signaling reconnect blocked: missing room auth key');
      return false;
    }
    const initiator = !!isInitiator;
    // The host comes back as the owner with its key; a guest names its session.
    const rejoin = initiator && hostKey
      ? { type: 'join-room', roomId, roomJoinKey, hostKey }
      : { type: 'join-room', roomId, roomJoinKey, sid: localSessionToken };

    // The session this attempt belongs to can end, or be replaced by a new room, while
    // the socket is still connecting. Then it must not be adopted.
    const stale = () => epoch !== sessionEpoch || activeRoomId !== roomId || !sessionWantsSignaling();

    const socket = new WebSocket(SIGNALING_URL);
    let settled = false;
    let triedCreate = false;

    const ok = await new Promise((resolve) => {
      // Every attempt ends: adopted, refused, closed, or out of time. An attempt that
      // could stay open forever would block all later ones.
      let finished = false;
      const finish = (result) => {
        if (finished) return;
        finished = true;
        clearTimeout(attemptTimer);
        if (!result) {
          try { socket.close(); } catch {}
        }
        resolve(result);
      };
      const attemptTimer = setTimeout(() => {
        if (settled) return;
        addActivity('warn', 'Signaling reconnect attempt timed out');
        finish(false);
      }, SIGNALING_RECONNECT_ATTEMPT_MS);

      socket.onopen = () => {
        if (stale()) {
          finish(false);
          return;
        }

        try {
          socket.send(JSON.stringify(rejoin));
        } catch {
          finish(false);
        }
      };

      socket.onmessage = async (e) => {
        // Before this socket is adopted it only matters while its session is still
        // the current one; afterwards only while it is the live socket.
        if (settled) {
          if (ws !== socket) return;
        } else if (stale()) {
          finish(false);
          return;
        }

        let msg = null;
        try {
          msg = JSON.parse(e.data);
        } catch {
          return;
        }
        if (msg && answerServerPing(socket, msg)) return;

        if (!msg || typeof msg.type !== 'string') return;

        if (!settled && (msg.type === 'room-joined' || msg.type === 'room-created')) {
          settled = true;
          if (typeof msg.roomJoinKey === 'string') {
            activeRoomJoinKey = sanitizeRoomJoinKey(msg.roomJoinKey) || roomJoinKey;
            if (roomJoinKeyInput && activeRoomJoinKey) roomJoinKeyInput.value = activeRoomJoinKey;
            updateJoinLink();
          }
          applyRoomAuthorityFromMessage(msg);
          ws = socket;
          if (E2E_STATE) {
            E2E_STATE.signalingConnected = true;
            E2E_STATE.signalingReconnects = (E2E_STATE.signalingReconnects || 0) + 1;
          }

          // Re-announce readiness state after reconnect so the peer UI remains correct.
          try {
            sendLocalCapabilities('signaling reconnected');
            for (const l of links) l.sendReadySignal();
          } catch {}

          // A room made again holds two devices: ask for the seats it had.
          if (initiator && roomSeats > DEFAULT_ROOM_SEATS) requestSeats(roomSeats);
          for (const l of links) {
            // A connection lost while signaling was down is offered again now (Stage 26).
            if (initiator && l.linkRecoveryActive && !l.transportOpen) l.scheduleRecoveryOffer();
            // If the transport is unhealthy, try an ICE restart now that signaling is back.
            try {
              if (initiator && l.transport && l.transport.pc) {
                const state = l.transport.pc.iceConnectionState;
                if (state === 'failed' || state === 'disconnected') {
                  l.triggerIceRestart('signaling reconnected').catch(() => {});
                }
              }
            } catch {}
          }
          // A room made again has no room number: the code shown gets a new one.
          if (hostJoinCode) requestJoinCode();

          setStatus('In touch with the server again');
          addActivity('conn', 'Signaling reconnect succeeded');
          finish(true);
          return;
        }

        if (msg.type === 'error') {
          const message = typeof msg.message === 'string' ? msg.message : 'Signaling error';

          if (settled) {
            setStatus(message);
            return;
          }

          const joinUnavailable = (
            message === 'Join unavailable'
            || message === 'Room not found'
            || message === 'Room full'
          );

          // During reconnect, join can fail if signaling restarted or if the room has
          // reached peer capacity. For initiators, attempt recreate once as a repair path.
          if (joinUnavailable && initiator && !triedCreate) {
            triedCreate = true;
            addActivity('conn', 'Could not rejoin the room; making it again');
            try {
              socket.send(JSON.stringify({ type: 'create-room', roomId, roomJoinKey, ...(hostKey ? { hostKey } : null) }));
              return;
            } catch {}
          }

          if (!joinUnavailable && initiator && message === 'Room already exists') {
            // Race: if the peer recreated the room, try join.
            try {
              socket.send(JSON.stringify(rejoin));
              return;
            } catch {}
          }

          // Anything else ends this attempt. The server may say how long to wait
          // (a rate limit, a full server); the next attempt respects that.
          const retryAfterMs = Number(msg.retryAfterMs);
          if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
            signalingReconnectNotBefore = Date.now() + Math.min(retryAfterMs, SIGNALING_RETRY_AFTER_MAX_MS);
          }
          addActivity('warn', `Signaling reconnect refused: ${message}`);
          finish(false);
          return;
        }

        if (settled) await handleRoomMessage(msg);
      };

      socket.onerror = () => {
        // onclose will follow; keep logic deterministic.
        addActivity('warn', 'Signaling reconnect socket error');
      };

      socket.onclose = () => {
        if (ws === socket) {
          // This was the live socket: same handling as the first one.
          handleSignalingSocketClosed();
          return;
        }

        // If we never settled, this attempt failed.
        if (!settled) {
          addActivity('warn', 'Signaling reconnect closed before success');
          finish(false);
        }
      };
    });

    return ok;
  } finally {
    signalingReconnectInFlight = false;
  }
}

// With a nameplate, the room is the one a join code names (Stage 33).
function connectSignaling(roomId, initiator, roomJoinKey, nameplate = null) {
  return new Promise((resolve, reject) => {
    // One signaling socket at a time. A socket left over from an earlier attempt would
    // still enter the room when it opens, and take the seat the other device needs.
    if (ws) {
      const previous = ws;
      ws = null;
      try { previous.close(); } catch {}
    }

    const socket = new WebSocket(SIGNALING_URL);
    ws = socket;
    isInitiator = !!initiator;
    if (initiator) hostKey = generateRoomJoinKey();
    let settled = false;
    const normalizedRoomJoinKey = sanitizeRoomJoinKey(roomJoinKey);

    // This socket was replaced by a newer attempt, or the session was torn down while it
    // was still connecting. Settle the caller, and leave alone the state that now
    // belongs to whatever replaced it.
    const standDown = () => {
      if (settled) return;
      settled = true;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try { socket.close(); } catch {}
      const err = new Error('Signaling closed');
      err.superseded = true;
      reject(err);
    };

    // The room was never entered: drop this socket so the page returns to a
    // clean "not connected" state and the person can simply try again.
    // (Leaving it open used to strand the UI as "connected" with every
    // start/join control disabled.)
    const failBeforeRoom = (message) => {
      if (settled) return;
      settled = true;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try { socket.close(); } catch {}
      if (ws === socket) ws = null;
      isInitiator = false;
      if (E2E_STATE) E2E_STATE.signalingConnected = false;
      reject(new Error(message || 'Signaling error'));
    };

    socket.onopen = () => {
      if (ws !== socket) {
        standDown();
        return;
      }
      try {
        // A guest names its session, so that the host knows it again after a drop.
        socket.send(JSON.stringify(nameplate ? { type: 'join-code', nameplate, sid: localSessionToken } : {
          type: initiator ? 'create-room' : 'join-room',
          roomId,
          roomJoinKey: normalizedRoomJoinKey,
          ...(initiator ? { hostKey } : { sid: localSessionToken }),
        }));
      } catch {
        failBeforeRoom('Signaling error');
      }
    };

    socket.onmessage = async (e) => {
      if (ws !== socket) {
        standDown();
        return;
      }

      let msg = null;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      if (answerServerPing(socket, msg)) return;

      if (!settled && (msg.type === 'room-created' || msg.type === 'room-joined')) {
        const enteredRoomId = nameplate ? msg.roomId : roomId;
        if (typeof enteredRoomId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(enteredRoomId)) {
          failBeforeRoom('Signaling error');
          return;
        }
        settled = true;
        activeRoomId = enteredRoomId;
        if (nameplate && roomIdInput) roomIdInput.value = enteredRoomId;
        activeRoomJoinKey = sanitizeRoomJoinKey(msg.roomJoinKey) || normalizedRoomJoinKey;
        if (roomJoinKeyInput && activeRoomJoinKey) roomJoinKeyInput.value = activeRoomJoinKey;
        applyRoomAuthorityFromMessage(msg);
        updateJoinLink();
        signalingReconnectAttempts = 0;
        if (E2E_STATE) E2E_STATE.signalingConnected = true;
        sendLocalCapabilities('signaling connected');
        resolve();
        return;
      }

      if (msg.type === 'error') {
        const message = typeof msg.message === 'string' && msg.message ? msg.message : 'Signaling error';
        if (!settled) {
          failBeforeRoom(message);
          return;
        }
        // Already connected. Keep transport alive; surface message.
        setStatus(message);
        return;
      }

      if (settled) await handleRoomMessage(msg);
    };

    socket.onerror = () => {
      if (ws !== socket) {
        standDown();
        return;
      }
      if (!settled) failBeforeRoom('Signaling error');
    };

    socket.onclose = () => {
      if (ws !== socket) {
        standDown();
        return;
      }

      if (!settled) {
        failBeforeRoom('Signaling closed');
        return;
      }

      handleSignalingSocketClosed();
    };
  });
}

// `to`: the guest a signal is for, on the device that made the room (Stage 34). Without it
// a guest's goes to the host, and the host's to every guest.
function sendSignal(payload, to = null) {
  // Stage 36: without the server, descriptions go by QR code, whole, and what the devices
  // tell each other goes over their connection.
  if (offline) {
    if (payload && payload.app) link.sendAppFrame(payload.app);
    return;
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(to ? { type: 'signal', to, payload } : { type: 'signal', payload }));
  }
}

function sendApp(type, payload, to = null) {
  sendSignal({ app: { type, payload } }, to);
}

// Stage 43: asks the rooms for a relay session with the device `to` (client/relay.js).
function requestRelaySession(to) {
  if (offline || !ws || ws.readyState !== WebSocket.OPEN || !to) return false;
  ws.send(JSON.stringify({ type: 'relay', to }));
  return true;
}

// How long a connection attempt may stay without an open channel. Network failures are
// reported by the transport itself; this covers the case where nothing happens at all,
// such as an offer that is never answered.
const CONNECT_DEADLINE_MS = 45_000;
// Test-only: a shorter deadline so the gate does not have to wait 45 s. It can only
// shorten the deadline, never extend it.
const E2E_CONNECT_DEADLINE_MS = (() => {
  if (!IS_E2E) return 0;
  const raw = Number(PARAMS.get('connectDeadlineMs') || 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(CONNECT_DEADLINE_MS, Math.max(1000, Math.floor(raw)));
})();

const CONNECT_FAILED_TEXT = 'The two browsers could not find a direct route to each other. A strict firewall, a VPN or a mobile carrier is usually what blocks it. Try a different network on one of the devices, or turn the VPN off.';
const RELAY_LIMIT_TEXT = 'The two browsers could not find a direct route to each other, and Ephera’s relay has carried all it can for today. It is back at midnight UTC. Until then, try a different network on one of the devices, or turn the VPN off.';

// Stage 43: how long the device that made the room waits for a direct route before it moves
// to Ephera's relay. Most direct connections open within a few seconds.
const RELAY_FALLBACK_MS = 8000;
// Test-only: no direct route at all, and a shorter wait for one.
const E2E_NO_DIRECT = IS_E2E && PARAMS.get('noDirect') === '1';
const E2E_RELAY_FALLBACK_MS = (() => {
  if (!IS_E2E) return 0;
  const raw = Number(PARAMS.get('relayFallbackMs') || 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(RELAY_FALLBACK_MS, Math.max(500, Math.floor(raw)));
})();

function handlePeerProtocolError(reason, l) {
  const hadLiveTransfers = hasLiveTransfers();
  addActivity('warn', `Closing the connection: the other device sent an invalid frame (${reason})`);
  if (E2E_STATE) E2E_STATE.protocolErrorCount = (E2E_STATE.protocolErrorCount || 0) + 1;
  if (!endLink(l, {
    tone: 'error',
    title: `The connection to ${deviceLabel(l)} was closed`,
    text: 'It sent data this version of Ephera does not understand. Reload the page there and connect it again. The other devices are still connected.',
  })) return;
  showNotice({
    tone: 'error',
    title: 'The connection was closed',
    text: hadLiveTransfers
      ? 'The other device sent data this version of Ephera does not understand, so the connection was closed and the running transfer was stopped. Reload the page on both devices and connect again.'
      : 'The other device sent data this version of Ephera does not understand. Reload the page on both devices and connect again.',
  });
}

/* ---------- Sender ---------- */

// What a transfer looks like on the sending device once the receiver has refused or
// stopped it, by the reason the receiver gave.
// What the sending device says once the receipt is in, by what the receiver did with the
// file.
const DELIVERED_TEXT = {
  saved: 'The other device confirmed it has the complete file and saved it to its folder.',
  download: 'The other device confirmed it has the complete file and offered it as a download in its browser.',
  discarded: 'The other device received it in test mode and kept nothing.',
  shown: 'The other device received the message and shows it.',
};

// Stage 38: what was sent to be seen once.
const SEEN_ONCE_DELIVERED = Object.freeze({
  photo: 'The other device has it to see once. It keeps no copy, and the photo is gone once seen.',
  message: 'The other device has it to read once. It keeps no copy, and the message is gone once read.',
  video: 'The other device has it to see once. It keeps no copy, and the video is gone once seen.',
  recording: 'The other device has it to hear once. It keeps no copy, and the recording is gone once heard.',
  text: 'The other device has it to read once. It keeps no copy, and the text is gone once read.',
});

function describeReceiverRefusal(reason) {
  if (reason === 'too_large') {
    return {
      status: 'Refused · too large for the other device',
      outcome: 'The other device receives in download mode, which holds files in memory and has a size limit. Ask them to choose “Save to a folder” (Chrome or Edge on a computer) for a file this large.',
    };
  }
  if (reason === 'cannot_resume') {
    return {
      status: 'Could not continue',
      outcome: 'The other device no longer has the first part of this file, so it could not continue. Send the file again.',
    };
  }
  if (reason === 'not_accepted') {
    return {
      status: 'Refused · not accepted',
      outcome: 'The other device only takes files from a batch it has accepted, and this file was not part of one. Send it again.',
    };
  }
  return {
    status: 'Stopped by the other device',
    outcome: 'The other device stopped this transfer. Nothing was kept on their side.',
  };
}

const RESUME_DROP_TEXT = Object.freeze({
  cancelled: 'Cancelled while paused.',
  unsupported: 'The other device runs a version of Ephera that cannot continue a file. Send it again.',
  different: 'A different device connected, so this file was not continued. Send it again if that device should have it.',
  expired: 'The connection did not come back in time. Send the file again.',
});

// A paused transfer that will not be continued: say why on its row.
function settleDroppedResumable(rec, why) {
  if (rec.expiryTimer) {
    clearTimeout(rec.expiryTimer);
    rec.expiryTimer = null;
  }
  const text = RESUME_DROP_TEXT[why] || RESUME_DROP_TEXT.expired;
  try {
    if (rec.row) {
      rec.row.setCancel(null);
      rec.row.setProgress(-1);
      rec.row.setStatus(why === 'cancelled' ? 'Cancelled' : 'Not sent');
      rec.row.setOutcome(text, { warn: true });
    }
  } catch {}
  if (rec.ledgerTransfer) {
    updateTransferLedgerTransfer(rec.ledgerTransfer, { state: 'cancelled', detail: text });
  }
  addActivity('warn', `Paused transfer not continued (${why})`);
}

// Files are sent a few at a time; the rest wait their turn. One data channel is no
// faster with more of them in flight, every running transfer holds a window of memory
// on the other device, and that device refuses more than 64 at once.
const MAX_CONCURRENT_OUTBOUND = 8;

function sendWeight() {
  return Number(sendWeightInput?.value || 1) || 1;
}

async function sendSelectedFile() {
  const targets = sendTargets();
  if (!targets.length || targets.some((l) => !l.transport)) return;

  if (!Array.isArray(pendingOutboundEntries) || pendingOutboundEntries.length === 0) return;

  const seenOnce = seenOnceWanted();
  const gate = seenOnce ? getPageSendGate(seenOnceGateOptions()) : getPageSendGate();
  if (!gate.enabled) {
    setStatus(gate.reason || 'Not ready to send');
    return;
  }
  const shown = seenOnce ? await showKinds(pendingOutboundEntries) : null;
  if (seenOnce && !shown) return;

  const all = entriesToSend(pendingOutboundEntries.slice());
  const weight = sendWeight();
  if (E2E_STATE) E2E_STATE.lastSendWeight = weight;
  setPendingOutboundEntries([], 'none');
  clearOutboundPickerValues();
  updateSendButton();

  if (seenOnce) {
    sendSeenOnce(all.map((entry, i) => ({ ...entry, show: shown[i] })), targets, weight);
    return;
  }

  // Stage 33: a device that can accept or decline a batch is asked first. Test-only: a
  // scenario can send without asking, or under an offer that was never made, to check
  // that the other device refuses what it did not accept.
  const skipOffer = IS_E2E ? window.__e2eSkipOffer : undefined;
  const forged = typeof skipOffer === 'string' && isFileId(skipOffer) ? skipOffer : '';
  // Each device gets the batch on its own connection: the same files, read once per device.
  await Promise.all(targets.map((l) => {
    const entries = all.map((entry) => (forged ? { ...entry, offerId: forged } : { ...entry }));
    if (l.peerSupportsOffers() && !skipOffer) return l.offerBatch(entries, { weight });
    return l.launchOutboundBatch(entries, { weight, peerToken: l.peerSessionToken });
  }));
}

/* ---------- Seen once (Stage 38) ----------
 *
 * A photo or a message can be sent to be seen once. It travels like a message: whatever the
 * other device chose for files, it is held in that tab's memory, never written anywhere,
 * and shown once, when the person there asks. Closing it, or leaving the tab, lets it go.
 * Nothing stops a screenshot or a second camera: what goes is the copy.
 *
 * Stage 45: a video, a recording (a voice note, a song) or a text file goes the same way, to
 * a device that takes them (view-media-v1). A video or a recording plays once, from the
 * page's memory, with nothing to download; a text is shown like a message to read once.
 */
const VIEW_MAX_BYTES = 25 * 1024 * 1024;
const VIEW_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
const VIEW_TEXT_MAX_BYTES = 1024 * 1024;
// What a page holds of them, unseen, at most; and how many one press sends.
const VIEW_HELD_MAX_BYTES = 200 * 1024 * 1024;
const VIEW_MAX_FILES = 10;
const VIEW_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const VIEW_MEDIA_TYPE_RE = /^(?:video\/(?:mp4|webm|quicktime)|audio\/(?:mpeg|mp3|mp4|x-m4a|aac|ogg|opus|wav|x-wav|wave|webm|flac|x-flac))$/;
const VIEW_TEXT_TYPE_RE = /^text\/(?:plain|markdown|x-markdown|csv)$/;
const VIEW_TEXT_ENDING_RE = /\.(?:txt|md|markdown|csv|log)$/i;
const VIEW_LIMITS = Object.freeze({ photo: VIEW_MAX_BYTES, video: VIEW_MEDIA_MAX_BYTES, recording: VIEW_MEDIA_MAX_BYTES, text: VIEW_TEXT_MAX_BYTES });
// Each kind's row, on the device it goes to: while it waits, its button, and once it is gone.
const VIEW_WORDS = Object.freeze({
  photo: { waiting: 'A photo to see once', action: 'See', hint: 'See the photo once', done: 'A photo, seen once', after: 'Seen once. Nothing of it was kept.' },
  video: { waiting: 'A video to see once', action: 'Play', hint: 'Play the video once', done: 'A video, seen once', after: 'Watched once. Nothing of it was kept.' },
  recording: { waiting: 'A recording to hear once', action: 'Play', hint: 'Play the recording once', done: 'A recording, heard once', after: 'Heard once. Nothing of it was kept.' },
  text: { waiting: 'A text to read once', action: 'Read', hint: 'Read the text once', done: 'A text, read once', after: 'Read once. Nothing of it was kept.' },
  message: { waiting: 'A message to read once', action: 'Read', hint: 'Read the message once', done: 'A message, read once', after: 'Read once. Nothing of it was kept.' },
});

const seenOnceHeld = new Set();
let seenOnceBytes = 0;
let seenOnceOpen = null;

function reserveSeenOnce(bytes) {
  if (seenOnceBytes + bytes > VIEW_HELD_MAX_BYTES) return false;
  seenOnceBytes += bytes;
  return true;
}

function releaseSeenOnce(bytes) {
  seenOnceBytes = Math.max(0, seenOnceBytes - bytes);
}

// What a chosen file would be shown as, by its type ('photo', 'video', 'recording' or
// 'text'), or ''. Its bytes are checked before it goes (showKinds).
function viewKindOfFile(file) {
  const type = String(file.type || '').toLowerCase();
  if (VIEW_TYPES.has(type)) return 'photo';
  if (VIEW_MEDIA_TYPE_RE.test(type)) return type.startsWith('audio/') ? 'recording' : 'video';
  if (VIEW_TEXT_TYPE_RE.test(type) || ((!type || type.startsWith('text/')) && VIEW_TEXT_ENDING_RE.test(file.name || ''))) return 'text';
  return '';
}

// The files chosen can go to be seen once: few enough, small enough, and each a kind that can.
function seenOnceEligible(entries) {
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > VIEW_MAX_FILES) return false;
  let total = 0;
  for (const entry of entries) {
    const file = entry && entry.file;
    const size = file ? Number(file.size) || 0 : 0;
    const kind = file ? viewKindOfFile(file) : '';
    if (!kind || size < 1 || size > VIEW_LIMITS[kind]) return false;
    total += size;
  }
  return total <= VIEW_HELD_MAX_BYTES;
}

function seenOnceWanted() {
  return !!(seenOnceInput && seenOnceInput.checked && seenOnceEligible(pendingOutboundEntries));
}

// Anything but photos needs a device that takes it (Stage 45).
function seenOnceGateOptions() {
  const media = pendingOutboundEntries.some((entry) => viewKindOfFile(entry.file) !== 'photo');
  return { text: true, view: true, photos: true, media };
}

function renderSeenOnceChoice() {
  if (!seenOnceRowEl) return;
  const eligible = seenOnceEligible(pendingOutboundEntries);
  seenOnceRowEl.hidden = !eligible;
  if (!eligible && seenOnceInput) seenOnceInput.checked = false;
}

// What each file is, by its own bytes, as the other device checks it: the kinds, in order,
// or null once one cannot be shown (and the line under Send says which).
async function showKinds(entries) {
  const kinds = [];
  for (const entry of entries) {
    const kind = await showKind(entry.file).catch(() => '');
    if (!kind) {
      setStatus(`${entry.file.name || 'A file'} cannot be shown once as it is: untick Show only to send it as a file`);
      return null;
    }
    kinds.push(kind);
  }
  return kinds;
}

async function showKind(file) {
  const wanted = viewKindOfFile(file);
  if (wanted === 'text') return showableText(new Uint8Array(await file.arrayBuffer())) !== null ? 'text' : '';
  const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
  if (photoType(head)) return 'photo';
  const media = mediaType(head);
  if (!media) return '';
  // A WebM or MP4 can hold sound alone: what it was chosen as says which.
  return media.startsWith('audio/') || wanted === 'recording' ? 'recording' : 'video';
}

const VIEW_LEDGER_TITLES = Object.freeze({
  photo: 'Photo to see once',
  video: 'Video to see once',
  recording: 'Recording to hear once',
  text: 'Text to read once',
});

// One after another on each connection, so the other device holds as little as it can.
function sendSeenOnce(entries, targets, weight) {
  const ledgerEntry = createTransferLedgerEntry({
    direction: 'out',
    source: 'files',
    count: entries.length * targets.length,
    totalBytes: entries.reduce((sum, entry) => sum + (Number(entry.file.size) || 0), 0) * targets.length,
    title: entries.length === 1 ? VIEW_LEDGER_TITLES[entries[0].show] : `${entries.length} things to see once`,
    detail: 'Sending to see once',
  });
  addActivity('transfer', `Sending ${entries.length === 1 ? 'one thing' : `${entries.length} things`} to be seen once`);
  for (const l of targets) {
    (async () => {
      for (const entry of entries) {
        const ledgerTransfer = createTransferLedgerTransfer(ledgerEntry, {
          title: VIEW_LEDGER_TITLES[entry.show],
          totalBytes: Number(entry.file.size) || 0,
          state: 'queued',
        });
        await l.startOutboundTransfer({ file: entry.file }, { weight, keying: l.linkKeying(), ledgerTransfer, view: entry.show }).catch(() => false);
      }
    })();
  }
}

// What arrived to be seen once, by its bytes alone: { kind, blob }, { kind: 'text', text },
// or null when it is nothing this page can show. `hint` is what the sender said it is: it
// only tells a recording in a WebM or MP4 from a video.
async function readShown(blob, hint) {
  const head = new Uint8Array(await blob.slice(0, HEAD_BYTES).arrayBuffer());
  const photo = photoType(head);
  if (photo) return blob.size <= VIEW_MAX_BYTES ? { kind: 'photo', blob: new Blob([blob], { type: photo }) } : null;
  const media = mediaType(head);
  if (media) {
    return { kind: media.startsWith('audio/') || hint === 'recording' ? 'recording' : 'video', blob: new Blob([blob], { type: media }) };
  }
  if (blob.size > VIEW_TEXT_MAX_BYTES) return null;
  const text = showableText(new Uint8Array(await blob.arrayBuffer()));
  return text === null ? null : { kind: 'text', text };
}

// Something to see once has arrived: its row offers it, once.
function offerSeenOnce(row, item) {
  const words = VIEW_WORDS[item.kind];
  tellArrival(item.kind === 'message' ? 'message' : 'seen-once');
  item.row = row;
  seenOnceHeld.add(item);
  row.setTitle(words.waiting, { ours: true });
  row.setStatus('Received');
  row.setOutcome('Shown here once and never saved: it is gone as soon as you close it.', { ok: true });
  row.setActions([{
    label: words.action,
    title: words.hint,
    primary: true,
    onClick: () => { openSeenOnce(item); },
  }]);
  row.setAwaited(words.waiting);
  if (E2E_STATE) E2E_STATE.seenOnceWaiting = seenOnceHeld.size;
}

// The address a video or a recording plays from while it is open; revoked when it closes.
let seenOnceMediaUrl = '';

async function openSeenOnce(item) {
  if (!seenOnceHeld.has(item) || !seenOnceEl) return;
  closeSeenOnce();
  seenOnceHeld.delete(item);
  seenOnceOpen = item;
  item.row.setActions([]);
  if (seenOnceStateEl) seenOnceStateEl.textContent = '';
  if (item.kind === 'message' || item.kind === 'text') {
    seenOnceTextEl.textContent = item.text;
    seenOnceTextEl.hidden = false;
  } else if (item.kind === 'video' || item.kind === 'recording') {
    seenOnceMediaUrl = URL.createObjectURL(item.blob);
    seenOnceMediaEl.classList.toggle('is-sound', item.kind === 'recording');
    seenOnceMediaEl.src = seenOnceMediaUrl;
    seenOnceMediaEl.hidden = false;
    // Pressed Play: it starts at once.
    seenOnceMediaEl.play().catch(() => {});
  } else {
    const url = URL.createObjectURL(item.blob);
    seenOncePhotoEl.src = url;
    seenOncePhotoEl.hidden = false;
    // Once it is drawn, nothing on the page leads back to the bytes.
    try { await seenOncePhotoEl.decode(); } catch {}
    URL.revokeObjectURL(url);
  }
  item.blob = null;
  item.text = null;
  if (seenOnceOpen !== item) return;
  seenOnceEl.hidden = false;
  if (seenOnceCloseBtn) seenOnceCloseBtn.focus();
  if (E2E_STATE) {
    E2E_STATE.seenOnceOpened = (E2E_STATE.seenOnceOpened || 0) + 1;
    E2E_STATE.seenOnceWaiting = seenOnceHeld.size;
  }
}

function closeSeenOnce() {
  const item = seenOnceOpen;
  if (!item) return;
  seenOnceOpen = null;
  if (seenOnceEl) {
    seenOnceEl.hidden = true;
    // A dissolve that was under way ends with it.
    if (typeof seenOnceEl.getAnimations === 'function') for (const a of seenOnceEl.getAnimations()) a.cancel();
  }
  if (seenOnceCloseBtn) seenOnceCloseBtn.disabled = false;
  if (seenOncePhotoEl) {
    seenOncePhotoEl.removeAttribute('src');
    seenOncePhotoEl.hidden = true;
  }
  if (seenOnceMediaEl) {
    seenOnceMediaEl.pause();
    seenOnceMediaEl.removeAttribute('src');
    // Lets the browser drop what it decoded.
    seenOnceMediaEl.load();
    seenOnceMediaEl.hidden = true;
  }
  if (seenOnceMediaUrl) {
    URL.revokeObjectURL(seenOnceMediaUrl);
    seenOnceMediaUrl = '';
  }
  if (seenOnceTextEl) {
    seenOnceTextEl.textContent = '';
    seenOnceTextEl.hidden = true;
  }
  if (seenOnceStateEl) seenOnceStateEl.textContent = '';
  releaseSeenOnce(item.bytes);
  item.row.setTitle(VIEW_WORDS[item.kind].done, { ours: true });
  item.row.setOutcome(VIEW_WORDS[item.kind].after, { ok: true });
  if (E2E_STATE) E2E_STATE.seenOnceClosed = (E2E_STATE.seenOnceClosed || 0) + 1;
}

// The session is over: what was not seen goes unseen.
function dropSeenOnce() {
  closeSeenOnce();
  for (const item of seenOnceHeld) {
    item.blob = null;
    item.text = null;
  }
  seenOnceHeld.clear();
  seenOnceBytes = 0;
  if (E2E_STATE) E2E_STATE.seenOnceWaiting = 0;
}

if (seenOnceInput) seenOnceInput.onchange = () => { updateSendButton(); };
// Motion is for those who have not asked their device for less of it, as in app.css.
const lessMotion = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
function motionAllowed() {
  return !(lessMotion && lessMotion.matches);
}

// Closed with its button, it dissolves first, so that what was shown is seen to go; Esc,
// another tab and the end of the session close it at once, as does a device set to less motion.
function dissolveSeenOnce() {
  const item = seenOnceOpen;
  if (!item || !seenOnceEl) return;
  if (!motionAllowed() || typeof seenOnceEl.animate !== 'function') {
    closeSeenOnce();
    return;
  }
  if (seenOnceCloseBtn) seenOnceCloseBtn.disabled = true;
  const fade = seenOnceEl.animate(
    [{ opacity: 1 }, { opacity: 0, filter: 'blur(6px)', transform: 'scale(0.98)' }],
    { duration: 260, easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards' },
  );
  const done = () => {
    if (seenOnceOpen === item) closeSeenOnce();
  };
  fade.finished.then(done, done);
}

if (seenOnceCloseBtn) seenOnceCloseBtn.onclick = dissolveSeenOnce;
if (seenOnceEl) {
  // No "save image" or "save video" from a menu, and nothing to drag out.
  seenOnceEl.addEventListener('contextmenu', (event) => event.preventDefault());
  seenOnceEl.addEventListener('dragstart', (event) => event.preventDefault());
}
if (seenOnceMediaEl) {
  // A video that turns out to hold only sound is shown as a recording.
  seenOnceMediaEl.addEventListener('loadedmetadata', () => {
    if (!seenOnceMediaEl.videoWidth) seenOnceMediaEl.classList.add('is-sound');
    if (E2E_STATE) E2E_STATE.seenOnceMedia = { width: seenOnceMediaEl.videoWidth, duration: seenOnceMediaEl.duration };
  });
  seenOnceMediaEl.addEventListener('error', () => {
    if (!seenOnceOpen || !seenOnceMediaUrl) return;
    seenOnceMediaEl.hidden = true;
    if (seenOnceStateEl) seenOnceStateEl.textContent = 'This browser cannot play it. Nothing of it was kept.';
    if (E2E_STATE) E2E_STATE.seenOnceMediaError = true;
  });
}
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !seenOnceOpen) return;
  // This Esc was for the photo, not for a quick exit.
  event.preventDefault();
  closeSeenOnce();
});
// Turning to another tab or app is leaving it.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && seenOnceOpen) closeSeenOnce();
});

/* ---------- Calls and screens, whichever way they go (Stage 49) ----------
 *
 * Over a direct connection sound and pictures are the browser's work, and this page gives it a
 * transceiver for each. Through Ephera's relay they are this page's: sealed messages, whose lines
 * (live-relay.js) have a `sender` and a `receiver` as a transceiver has, so that both are used
 * alike. Three things differ there: the two devices have no description to agree on, a picture
 * comes on a canvas of its own, and a line is given back when it is no longer used.
 */
const relayMedias = new WeakMap(); // RelayChannel → RelayMedia
const RELAY_LIVE_WHY = 'Through Ephera’s relay this needs an up-to-date browser and Ephera on both devices';

function relayMedia(transport) {
  const { channel } = transport;
  if (!relayMedias.has(channel)) relayMedias.set(channel, new RelayMedia(channel));
  return relayMedias.get(channel);
}

// What a file on this connection keeps to beside a call or a screen.
const relayPace = (transport) => relayMedias.get(transport.channel)?.pace;

// Whether the connection to this device can carry a call or a screen.
function carriesLive(l) {
  const { transport } = l;
  if (!transport) return false;
  return transport.relay ? canCarryLive && peerSupportsFeature(l.peerCapabilities, FEATURE_LIVE_RELAY) : !!transport.pc;
}

// Nothing more goes on this line, a transceiver or one of the relay's.
function letGo(line) {
  if (!line) return;
  if (line.release) line.release();
  else line.sender.replaceTrack(null).catch(() => {});
}

/* ---------- Show my screen (Stage 45) ----------
 *
 * A computer shows its screen, live, to the devices it is connected to, and nothing of it is
 * recorded anywhere. Each device is asked first and nothing is sent until it presses Watch:
 * it then asks for the picture with a description of its own, over the connection itself,
 * and the showing device answers with its screen. No server takes part. The picture goes in
 * the connection whose certificates the security code is worked out from, encrypted by it
 * end to end, or, through Ephera's relay, sealed as everything there is. Its sound goes along
 * when the browser can take it (Stage 49).
 */
const SCREEN_MESSAGES = new Set(['ask', 'watch', 'answer', 'no', 'end', 'busy', 'redraw']);

// The devices this one can show its screen to now: not one that is showing this one its own,
// or offering to, as a connection carries one screen at a time.
function screenTargets() {
  return sendTargets().filter((l) => carriesLive(l)
    && peerSupportsFeature(l.peerCapabilities, FEATURE_SCREEN)
    && l.getSendGateState({ ignoreFiles: true }).enabled
    && !screenLinks.has(l));
}

function screenBusy() {
  return !!screenStream || [...screenLinks.values()].some((st) => st.role === 'watching');
}

function renderScreenButton() {
  if (!screenBtn) return;
  screenBtn.hidden = !canShowScreen || !links.some((l) => l.transportOpen);
  if (screenStream) {
    screenBtn.textContent = 'Stop showing my screen';
    screenBtn.disabled = false;
    screenBtn.title = '';
  } else {
    screenBtn.textContent = 'Show my screen';
    const ready = screenTargets().length > 0;
    screenBtn.disabled = !ready;
    screenBtn.title = ready ? 'Show your screen live, once the other device presses Watch' : screenWhyNot();
  }
  renderLiveCard();
}

// A phone shows no tooltip, so the line under the Live card's buttons says why one is greyed
// out (not while the browser asks for the microphone, which is no fault), and otherwise how
// to show a screen this browser cannot show live.
function renderLiveCard() {
  if (!liveWhyEl) return;
  const shown = [talkBtn, screenBtn, recordingBtn].filter((b) => b && !b.hidden);
  const off = shown.find((b) => b.disabled && b.title && !(b === talkBtn && callStarting));
  const text = off ? off.title : shown.includes(recordingBtn) ? RECORDING_HOW : '';
  liveWhyEl.textContent = text;
  liveWhyEl.hidden = !text;
}

// Stage 48: where this browser cannot show its screen live, as on a phone, a recording made
// with the device's own recorder goes in its place: to be seen once, cleaned as the boxes
// under Send ask, and without touching what is chosen there.
function renderRecordingButton() {
  if (!recordingBtn) return;
  recordingBtn.hidden = canShowScreen || !links.some((l) => l.transportOpen);
  const gate = getPageSendGate(RECORDING_GATE);
  recordingBtn.disabled = recordingSending || !gate.enabled;
  recordingBtn.title = recordingSending ? '' : gate.enabled ? 'Choose a recording of your screen: they see it once and get no copy' : gate.reason;
  renderLiveCard();
}

async function sendRecording(file) {
  const size = Number(file.size) || 0;
  if (viewKindOfFile(file) !== 'video' || size < 1) {
    setStatus('Choose a video: the recording of your screen');
    return;
  }
  if (size > VIEW_MEDIA_MAX_BYTES) {
    setStatus(`That recording is ${formatBytes(size)}: one to see once can be up to ${formatBytes(VIEW_MEDIA_MAX_BYTES)}, so send it as a file, under Send`);
    return;
  }
  const targets = sendTargets();
  const gate = getPageSendGate(RECORDING_GATE);
  if (recordingSending || !gate.enabled || !targets.length || targets.some((l) => !l.transport)) {
    if (!recordingSending) setStatus(gate.reason || 'Not ready to send');
    return;
  }
  recordingSending = true;
  renderRecordingButton();
  try {
    const kind = await showKind(file).catch(() => '');
    if (kind !== 'video') {
      setStatus('That recording cannot be shown once as it is: send it as a file, under Send');
      return;
    }
    const entries = buildOutboundEntriesFromInput([file], { preferRelativePath: false });
    const check = startDetailsCheck(entries);
    await check.done;
    // The look takes a moment: it goes only to devices still there and ready.
    const ready = getPageSendGate(RECORDING_GATE);
    const now = sendTargets().filter((l) => l.transport);
    if (!ready.enabled || !now.length) {
      setStatus(ready.reason || 'Not ready to send');
      return;
    }
    sendSeenOnce(entriesToSend(entries, check, 'files').map((entry) => ({ ...entry, show: kind })), now, sendWeight());
  } finally {
    recordingSending = false;
    renderRecordingButton();
  }
}

function screenWhyNot() {
  const open = sendTargets().filter((l) => l.transportOpen);
  if (open.length && open.every((l) => l.transport && l.transport.relay && !carriesLive(l))) return RELAY_LIVE_WHY;
  if (open.length && open.every((l) => !peerSupportsFeature(l.peerCapabilities, FEATURE_SCREEN))) return 'The other device runs an older Ephera: reload it there to watch a screen';
  if (open.length && open.every((l) => screenLinks.has(l))) return 'The other device is showing you its screen';
  return 'Once the two devices are connected and checked';
}

function sendLiveMessage(l, message) {
  // While this device answers a request of that device's, what else it says goes after the
  // answer (holdLiveMessages).
  const held = liveHeld.get(l);
  if (held) {
    held.push(message);
    return true;
  }
  return sendLiveFrame(l, message);
}

function sendLiveFrame(l, message) {
  if (!l.transport || !l.transportOpen) return false;
  const frame = encodeMetaFrame(makeHandshakeTransferId(), META_FLAG_LIVE, _enc.encode(JSON.stringify(message)));
  if (!frame) return false;
  // Small and urgent: ahead of any file waiting to go.
  if (l.transport.sendAtOnce(frame)) return true;
  l.transport.send(frame).catch(() => {});
  return true;
}

// The one transceiver a connection uses for a screen's picture, or its sound, whichever way it
// goes: never one that carries a call (Stage 46), nor one left by a request that was taken back,
// which the other device knows nothing of (Stage 48).
function screenTransceiver(pc, kind) {
  const calls = callTransceivers(pc);
  return pc.getTransceivers().find((t) => !t.stopped && t.mid !== null && !calls.has(t) && t.receiver.track.kind === kind) || null;
}

// The same, to watch or hear a screen with: made when the connection has none.
function toReceive(pc, kind) {
  const kept = screenTransceiver(pc, kind);
  if (!kept) return pc.addTransceiver(kind, { direction: 'recvonly' });
  kept.direction = 'recvonly';
  return kept;
}

/* Stage 48: a picture that arrives and is not drawn. A decoder can begin to draw at a whole
 * frame only, as the one GStreamer has for NVIDIA's chips does in WebKit's Linux build. It misses
 * that frame when the video is not ready in time, or when a picture went over this connection
 * before: a second screen, or the camera in a second call. So when frames come and none is drawn,
 * this device asks for a whole one ('redraw'), waiting twice as long before each next time, and
 * the other starts its encoder anew, which begins with one. A browser that draws the picture as
 * it comes never asks.
 */
const REDRAW_MS = 500;

async function askUntilDrawn(l, video, receiver, wanted) {
  const decoded = async () => {
    let frames = 0;
    (await receiver.getStats()).forEach((stat) => { frames += stat.framesDecoded || 0; });
    return frames;
  };
  try {
    let before = await decoded();
    for (let wait = REDRAW_MS; ;) {
      await new Promise((resolve) => { setTimeout(resolve, wait); });
      if (!wanted() || video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return;
      const now = await decoded();
      if (now > before && sendLiveMessage(l, { t: 'redraw' })) {
        wait *= 2;
        if (E2E_STATE) E2E_STATE.redraws = (E2E_STATE.redraws || 0) + 1;
      }
      before = now;
    }
  } catch {}
}

// The other device asked: what this one shows it begins again with a whole frame.
function redrawFor(l) {
  const st = screenLinks.get(l);
  if (st && st.role === 'showing') restartEncoder(st.picture.sender);
  const leg = legOf(l);
  if (leg && leg.picture) restartEncoder(leg.video.sender);
}

const encodersRestarting = new WeakSet();
async function restartEncoder(sender) {
  // One at a time, and not again at once, however often it is asked.
  if (encodersRestarting.has(sender)) return;
  encodersRestarting.add(sender);
  try {
    for (const active of [false, true]) {
      const parameters = sender.getParameters();
      for (const encoding of parameters.encodings) encoding.active = active;
      await sender.setParameters(parameters);
    }
  } catch {}
  setTimeout(() => encodersRestarting.delete(sender), REDRAW_MS / 2);
}

function screenRow(l, direction, title) {
  const row = addTransferRow({ direction, title, device: l, ours: true });
  row.setProgress(-1);
  return row;
}

// The browser's screen picker is open: a second press waits for it.
let screenPicking = false;

// What the person picks, with its sound where the browser can take it (Chrome and Edge). This
// page's own sound, such as the voice of the other person, would go back to them: a browser that
// cannot leave it out is not asked for the sound of the whole computer.
async function takeScreen() {
  const { mediaDevices } = navigator;
  const picture = {
    video: { frameRate: { ideal: 30, max: 30 } },
    // Not this tab: it would show itself showing itself.
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
  };
  try {
    return await mediaDevices.getDisplayMedia({
      ...picture,
      audio: { restrictOwnAudio: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: mediaDevices.getSupportedConstraints().restrictOwnAudio ? 'include' : 'exclude',
      windowAudio: 'window',
    });
  } catch (err) {
    // Refused by the person, or not known to the browser, which is then asked for the picture alone.
    if (!['TypeError', 'NotSupportedError', 'OverconstrainedError'].includes(err.name)) throw err;
    return mediaDevices.getDisplayMedia({ ...picture, audio: false });
  }
}

async function startScreen() {
  if (screenStream) {
    stopScreen();
    return;
  }
  if (screenPicking || !screenTargets().length) return;
  screenPicking = true;
  let stream = null;
  try {
    // Asked at once, while the press still counts as the person's own.
    stream = await (IS_E2E && typeof window.__e2eScreen === 'function' ? window.__e2eScreen() : takeScreen());
  } catch {
    setStatus('The screen was not shared');
    return;
  } finally {
    screenPicking = false;
  }
  const track = stream && stream.getVideoTracks()[0];
  // Nothing to show, or nobody left to show it to while the picker was open.
  const targets = screenTargets();
  if (!track || !targets.length) {
    for (const t of stream ? stream.getTracks() : []) t.stop();
    renderScreenButton();
    return;
  }
  // Text and lines stay sharp, at the cost of frames when the connection is slow.
  try { track.contentHint = 'detail'; } catch {}
  const [sound] = stream.getAudioTracks();
  try { if (sound) sound.contentHint = 'music'; } catch {}
  // The browser's own "Stop sharing" ends it as well.
  track.addEventListener('ended', () => { if (screenStream === stream) stopScreen(); });
  screenStream = stream;
  for (const l of targets) {
    const row = screenRow(l, 'out', 'Your screen');
    row.setStatus('Asked to watch');
    row.setOutcome('Nothing is sent until they press Watch.');
    screenLinks.set(l, { transport: l.transport, role: 'asked', row, picture: null, sound: null });
    sendLiveMessage(l, sound ? { t: 'ask', sound: true } : { t: 'ask' });
  }
  addActivity('transfer', 'Showing this screen');
  if (E2E_STATE) E2E_STATE.screenShowing = true;
  renderScreenButton();
}

// Stops showing the screen to every device, and the browser stops taking it.
function stopScreen() {
  const stream = screenStream;
  screenStream = null;
  for (const [l, st] of screenLinks) {
    if (st.role !== 'asked' && st.role !== 'showing') continue;
    sendLiveMessage(l, { t: 'end' });
    endShowing(l, st, 'Stopped. Nothing of it was kept.');
  }
  if (stream) {
    for (const t of stream.getTracks()) t.stop();
    addActivity('transfer', 'Stopped showing this screen');
  }
  if (E2E_STATE) E2E_STATE.screenShowing = false;
  renderScreenButton();
}

function endShowing(l, st, outcome) {
  letGo(st.picture);
  letGo(st.sound);
  st.row.setStatus('Ended');
  st.row.setOutcome(outcome, { ok: true });
  st.row.setActions([]);
  screenLinks.delete(l);
  // Nobody is left to show it to: the browser stops taking the screen.
  if (screenStream && ![...screenLinks.values()].some((o) => o.role === 'asked' || o.role === 'showing')) stopScreen();
}

// The descriptions sent over the connection carry no addresses: the picture goes the way
// the connection already does, and nothing new is learned about either network. Nor do they let
// anybody on the way tell what is said (evenSound).
function overTheLink(sdp) {
  return evenSound(sdp.replace(/^a=(?:candidate|end-of-candidates)\b.*\r?\n/gm, ''));
}

// This device's own description of the connection, set, and as it goes to the other device. A
// browser that refuses the changed one sets its own.
async function describe(pc, type) {
  const own = type === 'offer' ? await pc.createOffer() : await pc.createAnswer();
  const sdp = inStereo(own.sdp);
  try {
    await pc.setLocalDescription({ type, sdp });
  } catch (err) {
    if (sdp === own.sdp) throw err;
    await pc.setLocalDescription(own);
  }
  return overTheLink(sdp);
}

/* Stage 46: a screen and a call share the connection, and each asks for a new description of
 * it over the connection itself: 'watch' for a screen, 'pickup' for a call.
 *
 * Each request is answered once: with a description ('answer', 'connect'), or with a word that
 * it was not taken ('end', 'hangup'). The device that asked takes its request back only on
 * that word, and never on its own when it stops the screen or the call meanwhile: the other
 * device may be answering it at that very moment, and the two would then describe the
 * connection differently, which a later restart of the connection would trip over. While a
 * device answers, whatever else it says to that device waits for the answer to go first, so
 * that the order alone says whether the request was taken. A request left unanswered for long
 * is taken back all the same.
 *
 * Two requests can cross. The device that made the room (without a server, the one that showed
 * its code first) keeps its own and leaves the other's unanswered; the other device takes its
 * own back, answers, and asks again once the connection is stable. A restart of the connection
 * waits for a request under way (triggerIceRestart), and one that arrives through the rooms is
 * treated as the other device's. */
const LIVE_ASK_MS = 15 * 1000;
// Per connection: this device's request not yet answered ({ transport, kind, timer }), and the
// messages held back while this device answers one of the other's.
const liveAsks = new Map();
const liveHeld = new Map();

function givesWay() {
  return offline ? !offline.first : !isInitiator;
}

// A request was just made: it waits for its answer (askSettled).
function askSent(l, kind) {
  forgetAsk(l);
  const ask = { transport: l.transport, kind, timer: null };
  ask.timer = setTimeout(() => {
    if (liveAsks.get(l) !== ask) return;
    liveAsks.delete(l);
    takeBackOffer(ask.transport);
    const st = screenLinks.get(l);
    if (kind === 'watch' && st && st.transport === ask.transport && st.role === 'watching' && !st.answered) {
      stopWatching(l, 'The screen could not be shown here.');
    }
  }, LIVE_ASK_MS);
  liveAsks.set(l, ask);
}

// The other device answered this device's request of this kind, or said it was not taken:
// true when such a request was waiting for it on this connection.
function askSettled(l, kind) {
  const ask = liveAsks.get(l);
  if (!ask) return false;
  forgetAsk(l);
  return ask.kind === kind && ask.transport === l.transport && !!l.transport.pc
    && l.transport.pc.signalingState === 'have-local-offer';
}

function forgetAsk(l) {
  const ask = liveAsks.get(l);
  if (!ask) return;
  clearTimeout(ask.timer);
  liveAsks.delete(l);
}

// This device answers a request of the other's: until releaseLiveMessages, whatever else it
// says to that device is held back.
function holdLiveMessages(l) {
  liveHeld.set(l, []);
}

function releaseLiveMessages(l) {
  const held = liveHeld.get(l) || [];
  liveHeld.delete(l);
  for (const message of held) sendLiveFrame(l, message);
}

// An offer from the other device: true when it can be answered now. With one of this device's
// own under way, the device that gives way takes its own back first; the other keeps its own,
// and the other device's offer goes unanswered, to be taken back when it sees this one's.
async function makeRoomForOffer(l, pc) {
  if (pc.signalingState === 'have-local-offer' && givesWay()) {
    await pc.setLocalDescription({ type: 'rollback' });
    liveOfferTakenBack(l);
  }
  return pc.signalingState === 'stable';
}

// This device's own request was taken back for the other device's: whatever made it asks again
// once the connection is stable (sendWaitingOffer).
function liveOfferTakenBack(l) {
  const ask = liveAsks.get(l);
  forgetAsk(l);
  if (!ask) return;
  const st = screenLinks.get(l);
  if (ask.kind === 'watch' && st && st.role === 'watching' && !st.answered) st.needsOffer = true;
  const leg = legOf(l);
  if (ask.kind === 'pickup' && leg && leg.role === 'answering') leg.offered = false;
}

// The connection is stable again: a request that waited for that goes now, one at a time.
async function sendWaitingOffer(l) {
  const pc = l.transport && l.transport.pc;
  if (!pc || pc.signalingState !== 'stable') return;
  const st = screenLinks.get(l);
  if (st && st.role === 'watching' && st.needsOffer && st.transport === l.transport) {
    st.needsOffer = false;
    try {
      dropUnagreed(pc);
      const sdp = await describe(pc, 'offer');
      if (screenLinks.get(l) !== st) {
        takeBackOffer(st.transport);
        return;
      }
      askSent(l, 'watch');
      sendLiveMessage(l, { t: 'watch', sdp });
    } catch {
      takeBackOffer(st.transport);
      stopWatching(l, 'The screen could not be shown here.');
    }
    return;
  }
  const leg = legOf(l);
  if (leg) await sendPickup(leg);
}

// This device's own request that will not be answered is taken back, so the connection can
// be described again (a restart, a later Watch or call).
// `transport`: the connection the request was made on, which may since have been replaced.
function takeBackOffer(transport) {
  const pc = transport && transport.pc;
  if (pc && pc.signalingState === 'have-local-offer') pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
}

// Before this device asks for a description: what earlier requests of its own added and the
// two devices never agreed on, and no screen or call under way still wants, goes, so that it
// is not offered again for nothing.
function dropUnagreed(pc) {
  for (const t of pc.getTransceivers()) {
    if (t.stopped || t.mid !== null) continue;
    if (call && call.legs.some((leg) => t === leg.audio || t === leg.video)) continue;
    if ([...screenLinks.values()].some((st) => t === st.picture || t === st.sound)) continue;
    try { t.stop(); } catch {}
  }
}

// The other device pressed Watch: its description asks for the picture, and for the sound if this
// device said there is one.
const SCREEN_SOUND_BITS = 128e3;

async function answerWatch(l, st, sdp) {
  const { pc, relay } = l.transport;
  const [track] = screenStream ? screenStream.getVideoTracks() : [];
  const [sound] = screenStream ? screenStream.getAudioTracks() : [];
  if (!track || !(pc || relay)) {
    sendLiveMessage(l, { t: 'end' });
    endShowing(l, st, 'Your screen could not be shown to this device.');
    return;
  }
  if (relay) {
    sendLiveMessage(l, { t: 'answer' });
    const media = relayMedia(l.transport);
    st.picture = media.line('screen-picture');
    st.picture.sender.replaceTrack(track);
    if (sound) {
      st.sound = media.line('screen-sound');
      st.sound.sender.replaceTrack(sound).catch(() => {});
    }
    screenWatched(st);
    return;
  }
  holdLiveMessages(l);
  let applied = false;
  let answered = false;
  try {
    // Both devices asked for a description at once: this one may have to wait for it.
    if (!(await makeRoomForOffer(l, pc))) {
      if (pc.signalingState !== 'have-local-offer') throw new Error('Not now');
      return;
    }
    await pc.setRemoteDescription({ type: 'offer', sdp: overTheLink(sdp) });
    applied = true;
    const picture = screenTransceiver(pc, 'video');
    if (!picture) throw new Error('No picture was asked for');
    const heard = sound ? screenTransceiver(pc, 'audio') : null;
    const showing = screenLinks.get(l) === st;
    for (const [line, given] of [[picture, track], [heard, sound]]) {
      if (!line) continue;
      line.direction = 'sendonly';
      // Of one stream: the other browser then keeps picture and sound in step.
      if (showing && line.sender.setStreams) line.sender.setStreams(screenStream);
      await line.sender.replaceTrack(showing ? given : null);
    }
    const answer = await describe(pc, 'answer');
    // Answered even when the screen stopped meanwhile: the other device's request is settled.
    answered = true;
    sendLiveFrame(l, { t: 'answer', sdp: answer });
    if (screenLinks.get(l) !== st) {
      letGo(picture);
      letGo(heard);
      return;
    }
    st.picture = picture;
    st.sound = heard;
    if (heard) giveBits(heard.sender, SCREEN_SOUND_BITS);
    screenWatched(st);
  } catch {
    if (!answered) {
      if (applied && pc.signalingState === 'have-remote-offer') await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
      sendLiveMessage(l, { t: 'end' });
    }
    if (screenLinks.get(l) === st) endShowing(l, st, 'Your screen could not be shown to this device.');
  } finally {
    releaseLiveMessages(l);
  }
}

async function giveBits(sender, bits) {
  try {
    const parameters = sender.getParameters();
    for (const encoding of parameters.encodings) encoding.maxBitrate = bits;
    await sender.setParameters(parameters);
  } catch {}
}

function screenWatched(st) {
  st.role = 'showing';
  st.row.setStatus('Watching');
  st.row.setOutcome(st.sound
    ? 'They see your screen now, live, and hear its sound. Nothing of it is recorded.'
    : 'They see your screen now, live. Nothing of it is recorded.', { ok: true });
  addActivity('transfer', 'The other device is watching this screen');
}

/* The other side: a device asked to watch. */

function inviteToWatch(l, hasSound) {
  const st = { transport: l.transport, role: 'invited', row: screenRow(l, 'in', 'A screen to watch'), hasSound, picture: null, sound: null };
  screenLinks.set(l, st);
  st.row.setStatus('Waiting for you');
  st.row.setOutcome(hasSound
    ? 'The other device wants to show you its screen, live, with its sound. Nothing is sent until you press Watch, and nothing of it is kept.'
    : 'The other device wants to show you its screen, live. Nothing is sent until you press Watch, and nothing of it is kept.');
  st.row.setActions([
    { label: 'Watch', title: 'Watch the other device’s screen', primary: true, onClick: () => { watchScreen(l); } },
    { label: 'No thanks', title: 'Do not watch', onClick: () => { declineScreen(l); } },
  ]);
  st.row.setAwaited('A screen to watch', { answer: true });
  tellArrival('screen');
  if (E2E_STATE) E2E_STATE.screenInvited = (E2E_STATE.screenInvited || 0) + 1;
  renderScreenButton();
}

async function watchScreen(l) {
  const st = screenLinks.get(l);
  if (!st || st.role !== 'invited' || l.transport !== st.transport || !carriesLive(l)) return;
  const { pc, relay } = st.transport;
  if (!relay && pc.signalingState !== 'stable') {
    st.row.setOutcome('The connection is busy for a moment. Press Watch again.', { warn: true });
    return;
  }
  // One screen at a time.
  for (const [other, o] of screenLinks) if (other !== l && o.role === 'watching') stopWatching(other);
  st.row.setActions([]);
  try {
    if (relay) {
      const media = relayMedia(st.transport);
      st.picture = media.line('screen-picture');
      if (st.hasSound) st.sound = media.line('screen-sound');
      st.role = 'watching';
      openScreenView(l, st);
      sendLiveMessage(l, { t: 'watch' });
    } else {
      dropUnagreed(pc);
      st.picture = toReceive(pc, 'video');
      if (st.hasSound) st.sound = toReceive(pc, 'audio');
      const sdp = await describe(pc, 'offer');
      if (screenLinks.get(l) !== st) {
        takeBackOffer(st.transport);
        return;
      }
      st.role = 'watching';
      st.answered = false;
      askSent(l, 'watch');
      sendLiveMessage(l, { t: 'watch', sdp });
      openScreenView(l, st);
      askUntilDrawn(l, screenVideoEl, st.picture.receiver, () => screenLinks.get(l) === st);
    }
    st.row.setStatus('Watching');
    st.row.setOutcome('Live, and never recorded.', { ok: true });
  } catch {
    takeBackOffer(st.transport);
    sendLiveMessage(l, { t: 'no' });
    endWatching(l, st, 'The screen could not be shown here.', { warn: true });
  }
}

// What was watched here, or offered, is over.
function endWatching(l, st, outcome, options = { ok: true }) {
  closeScreenView(l);
  letGo(st.picture);
  letGo(st.sound);
  st.row.setActions([]);
  st.row.setStatus('Ended');
  st.row.setOutcome(outcome, options);
  screenLinks.delete(l);
  renderScreenButton();
}

function declineScreen(l) {
  const st = screenLinks.get(l);
  if (!st || st.role !== 'invited') return;
  sendLiveMessage(l, { t: 'no' });
  st.row.setActions([]);
  st.row.setStatus('Declined');
  st.row.setOutcome('Not watched. Nothing was sent.');
  screenLinks.delete(l);
  renderScreenButton();
}

function stopWatching(l, outcome) {
  const st = screenLinks.get(l);
  if (!st) return;
  if (st.role === 'watching' || st.role === 'invited') sendLiveMessage(l, { t: 'no' });
  // A request still unanswered waits for its answer (askSettled).
  endWatching(l, st, outcome || 'You stopped watching. Nothing of it was kept.');
}

function openScreenView(l, { picture, sound }) {
  if (!screenViewEl || !screenVideoEl) return;
  screenViewLink = l;
  const { track, canvas } = picture.receiver;
  if (canvas) {
    canvas.className = screenVideoEl.className;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'The other device’s screen');
    picture.receiver.onpicture = screenPictureCame;
    screenVideoEl.after(canvas);
  } else {
    screenVideoEl.srcObject = new MediaStream([track]);
  }
  screenVideoEl.hidden = !!canvas;
  screenViewEl.classList.remove('has-picture');
  if (screenViewStateEl) screenViewStateEl.textContent = 'Waiting for the picture…';
  screenViewEl.hidden = false;
  if (!canvas) screenVideoEl.play().catch(() => {});
  if (sound) {
    screenAudioEl.srcObject = new MediaStream([sound.receiver.track]);
    playScreenSound();
  }
  renderScreenSound();
  if (screenStopWatchingBtn) screenStopWatchingBtn.focus();
  if (E2E_STATE) E2E_STATE.screenWatching = true;
}

// The first picture of a screen is there, or one of another size.
function screenPictureCame(width, height) {
  screenViewEl.classList.add('has-picture');
  if (screenViewStateEl) screenViewStateEl.textContent = '';
  if (E2E_STATE) E2E_STATE.screenPicture = { width, height };
}

// A browser that starts no sound without a press of its own leaves it off, for the button.
function playScreenSound() {
  screenAudioEl.muted = false;
  screenAudioEl.play().catch(() => {
    screenAudioEl.muted = true;
    renderScreenSound();
  });
}

function renderScreenSound() {
  if (!screenSoundBtn) return;
  screenSoundBtn.hidden = !screenAudioEl.srcObject;
  screenSoundBtn.textContent = screenAudioEl.muted ? 'Sound on' : 'Sound off';
}

function closeScreenView(l) {
  if (!screenViewEl || screenViewLink !== l) return;
  screenViewLink = null;
  if (document.fullscreenElement === screenViewEl) document.exitFullscreen().catch(() => {});
  screenVideoEl.srcObject = null;
  screenAudioEl.srcObject = null;
  renderScreenSound();
  screenViewEl.hidden = true;
  if (screenViewStateEl) screenViewStateEl.textContent = '';
  if (E2E_STATE) E2E_STATE.screenWatching = false;
}

// A screen frame from the other device. Only over a connection that is checked, as files are.
async function handleLiveFrame(l, payload) {
  let message = null;
  try { message = JSON.parse(_dec.decode(payload)); } catch {}
  if (!message || !(SCREEN_MESSAGES.has(message.t) || CALL_MESSAGES.has(message.t))) return;
  if (message.sdp !== undefined && (typeof message.sdp !== 'string' || !message.sdp.startsWith('v=0') || message.sdp.length > LIVE_FRAME_MAX_BYTES)) return;
  if (!carriesLive(l) || !l.getSendGateState({ ignoreFiles: true }).enabled) return;
  if (CALL_MESSAGES.has(message.t)) {
    await handleCallMessage(l, message);
    return;
  }
  const st = screenLinks.get(l);
  // What belonged to a connection that has since been replaced is gone with it.
  if (st && st.transport !== l.transport) screenLinkGone(l);
  const now = screenLinks.get(l);
  const { relay } = l.transport;

  if (message.t === 'ask') {
    if (now && (now.role === 'asked' || now.role === 'showing')) sendLiveMessage(l, { t: 'busy' });
    else if (!now) inviteToWatch(l, message.sound === true);
  } else if (message.t === 'watch') {
    // Every request is answered: here, by a word that it was not taken.
    if (now && now.role === 'asked' && (message.sdp || relay)) await answerWatch(l, now, message.sdp);
    else sendLiveMessage(l, { t: 'end' });
  } else if (message.t === 'answer') {
    // Applied even when this device stopped watching meanwhile, so both describe the
    // connection alike.
    if (!message.sdp || !askSettled(l, 'watch')) return;
    try {
      await l.transport.pc.setRemoteDescription({ type: 'answer', sdp: overTheLink(message.sdp) });
      if (screenLinks.get(l) === now && now && now.role === 'watching') now.answered = true;
    } catch {
      takeBackOffer(l.transport);
      if (screenLinks.get(l) === now && now) stopWatching(l, 'The screen could not be shown here.');
    }
  } else if (message.t === 'no') {
    if (now && (now.role === 'asked' || now.role === 'showing')) {
      endShowing(l, now, now.role === 'showing' ? 'They stopped watching.' : 'They chose not to watch. Nothing was sent.');
    }
  } else if (message.t === 'end') {
    // A request of this device's that was waiting was not taken.
    if (askSettled(l, 'watch')) takeBackOffer(l.transport);
    if (now && (now.role === 'invited' || now.role === 'watching')) {
      endWatching(l, now, 'The other device stopped showing its screen. Nothing of it was kept.');
    }
  } else if (message.t === 'busy') {
    if (now && now.role === 'asked') endShowing(l, now, 'The other device was showing you its screen at the same moment. Ask again once it stops.');
  } else if (message.t === 'redraw') redrawFor(l);
}

// A connection ended or was replaced: whatever screen it carried goes with it.
function screenLinkGone(l) {
  const st = screenLinks.get(l);
  if (!st) return;
  if (st.role === 'asked' || st.role === 'showing') {
    endShowing(l, st, 'The connection to this device ended.');
    return;
  }
  if (liveAsks.has(l) && liveAsks.get(l).transport === st.transport) forgetAsk(l);
  takeBackOffer(st.transport);
  endWatching(l, st, 'The connection ended. Nothing of it was kept.', {});
}

if (screenBtn && canShowScreen) screenBtn.onclick = startScreen;
// Tests read how much of a screen has left this device, on every connection it has.
if (E2E_STATE) {
  E2E_STATE.screenBytesSent = async () => {
    let bytes = 0;
    for (const { transport } of links) {
      const media = transport && relayMedias.get(transport.channel);
      if (media) for (const { name, out } of media.counts) if (name === 'screen-picture') bytes += out;
      if (!transport || !transport.pc) continue;
      (await transport.pc.getStats()).forEach((stat) => { if (stat.type === 'outbound-rtp' && stat.kind === 'video') bytes += stat.bytesSent || 0; });
    }
    return bytes;
  };
}
if (screenSoundBtn) {
  screenSoundBtn.onclick = () => {
    if (screenAudioEl.muted) playScreenSound();
    else screenAudioEl.muted = true;
    renderScreenSound();
  };
}
if (screenStopWatchingBtn) screenStopWatchingBtn.onclick = () => { if (screenViewLink) stopWatching(screenViewLink); };
if (screenFullBtn) {
  screenFullBtn.hidden = typeof screenViewEl?.requestFullscreen !== 'function';
  screenFullBtn.onclick = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else screenViewEl.requestFullscreen().catch(() => {});
  };
}
if (screenVideoEl) {
  // The picture is there once its first frame is.
  screenVideoEl.addEventListener('loadeddata', () => screenPictureCame(screenVideoEl.videoWidth, screenVideoEl.videoHeight));
  screenVideoEl.addEventListener('contextmenu', (event) => event.preventDefault());
}
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !screenViewLink || document.fullscreenElement) return;
  // This Esc was for the screen, not for a quick exit.
  event.preventDefault();
  stopWatching(screenViewLink);
});

/* ---------- Talk live (Stage 46; several devices, and through the relay, since Stage 49) ----------
 *
 * A call between this device and those it is connected to: voice, and each person's camera once
 * they turn it on. A device is asked first, and nothing is sent until it presses Answer: it then
 * asks for the call with a description of its own, over the connection itself, as Watch does for
 * a screen, and this device answers with its microphone. No server takes part. The sound and the
 * pictures go in the connection whose certificates the security code is worked out from,
 * encrypted by it end to end, or, through Ephera's relay, sealed as everything there is. Nothing
 * is recorded anywhere. One call at a time; a screen can be shown during one.
 *
 * The devices in a room are connected to the one that made it, so that one alone can talk with
 * several: it joins them (group-call.js). Each is told how many others will hear it before it
 * answers, and again whenever that changes, before anything of its own reaches somebody new.
 *
 * `call.legs` has one leg for each device in the call: { link, transport, role, ... }. `role`
 * goes 'calling' then 'live' on the device that called; 'ringing', 'answering', then 'live' on
 * the other. A direct connection keeps one sound and one picture transceiver for calls, made by
 * the device that answers the first call on it and used again for every later one. A camera
 * turned on or off, or switched, changes what one of them sends; the connection is not
 * described again.
 */
const CALL_MESSAGES = new Set(['ring', 'pickup', 'connect', 'decline', 'engaged', 'hangup', 'mic', 'cam', 'group']);
const CALL_RING_MS = 45 * 1000;
// The device called gives up a little later than the one calling, which says when it does.
const CALL_RING_GRACE_MS = 5 * 1000;
const CALL_CONNECT_MS = 15 * 1000;
const CALL_MID_RE = /^[\x21-\x7e]{1,64}$/;
// The transceivers that carry calls, never a screen's, for as long as their connection lasts.
// Held, not only marked: Safari forgets the object of one that nothing holds, makes another the
// next time, and a mark on the first would be lost with it.
const callTransceiversOf = new WeakMap(); // RTCPeerConnection → Set
function callTransceivers(pc) {
  if (!callTransceiversOf.has(pc)) callTransceiversOf.set(pc, new Set());
  return callTransceiversOf.get(pc);
}

// Stage 49: Firefox's packets of sound are made of one size in a worker (even-sound.js), loaded
// with what connecting without internet needs (prefetchForOffline) or by the first call. Until it
// is there, or where it cannot be loaded, the sound goes as Firefox makes it.
let evenSoundWorker = null;
let evenSoundWanted = false;

function loadEvenSound() {
  if (evenSoundWanted || !/Firefox\//.test(navigator.userAgent) || !('RTCRtpScriptTransform' in window)) return;
  evenSoundWanted = true;
  const worker = new Worker(new URL('./even-sound.js', import.meta.url), { type: 'module' });
  worker.onmessage = () => {
    evenSoundWorker = worker;
    if (call) call.legs.forEach(sendEvenly);
  };
  worker.onerror = () => {
    evenSoundWorker = null;
    evenSoundWanted = false;
    if (call) call.legs.forEach(sendEvenly);
  };
}

function sendEvenly({ audio, transport }) {
  if (!audio || transport.relay || !(evenSoundWorker || audio.sender.transform)) return;
  audio.sender.transform = evenSoundWorker && new RTCRtpScriptTransform(evenSoundWorker);
}

function legOf(l) {
  return (call && call.legs.find((leg) => leg.link === l)) || null;
}

function liveLegs() {
  return call ? call.legs.filter((leg) => leg.role === 'live') : [];
}

function callIsLive() {
  return liveLegs().length > 0;
}

function canCall(l) {
  return carriesLive(l) && peerSupportsFeature(l.peerCapabilities, FEATURE_CALL)
    && l.getSendGateState({ ignoreFiles: true }).enabled;
}

// Whether a device can be told that others are in the call: only such a one is called with others.
function takesGroups(l) {
  return peerSupportsFeature(l.peerCapabilities, FEATURE_GROUP);
}

// The devices Talk live would call now: the ones ticked, connected and checked.
function callTargets() {
  const able = sendTargets().filter(canCall);
  return able.length > 1 ? able.filter(takesGroups) : able;
}

function renderTalkButton() {
  if (!talkBtn) return;
  talkBtn.hidden = !canTalk || !links.some((l) => l.transportOpen);
  if (call) {
    talkBtn.textContent = 'Hang up';
    talkBtn.disabled = false;
    talkBtn.title = '';
  } else {
    talkBtn.textContent = 'Talk live';
    const { length } = callTargets();
    talkBtn.disabled = !length || callStarting;
    if (!length) talkBtn.title = talkWhyNot();
    else if (length > 1) talkBtn.title = 'Talk with all the devices you ticked, live: nothing is sent to one until it answers';
    else talkBtn.title = 'Talk with the other device, live: nothing is sent until they answer';
  }
  renderPeople();
  renderLiveCard();
}

function talkWhyNot() {
  const open = sendTargets().filter((l) => l.transportOpen);
  if (open.filter(canCall).length > 1) return 'Tick one device to talk live with: these run an older Ephera';
  if (open.length && open.every((l) => l.transport && l.transport.relay && !carriesLive(l))) return RELAY_LIVE_WHY;
  if (open.length && open.every((l) => !peerSupportsFeature(l.peerCapabilities, FEATURE_CALL))) return 'The other device runs an older Ephera: reload it there to talk live';
  return 'Once the two devices are connected and checked';
}

function stopTracks(stream) {
  for (const track of stream ? stream.getTracks() : []) track.stop();
}

// Asked for at once, while the press still counts as the person's own.
function getMicrophone() {
  if (IS_E2E && typeof window.__e2eMic === 'function') return window.__e2eMic();
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  });
}

function getCamera(facing) {
  if (IS_E2E && typeof window.__e2eCamera === 'function') return window.__e2eCamera(facing);
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
  });
}

// "4:07", or "1:02:09" past an hour.
function callClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// `sound`: the page's sound (holdSound), held while the call goes through the relay or has
// several in it.
function newCall(mic = null, sound = null) {
  loadEvenSound();
  return {
    legs: [],
    wanting: new Set(), // devices that called during it
    mic,
    camera: null,
    facing: 'user',
    cameras: 0,
    cameraBusy: false,
    muted: false,
    startedAt: 0,
    clock: null,
    sound,
    mix: null,
    wall: null,
  };
}

function newLeg(l, role) {
  const row = addTransferRow({ direction: role === 'calling' ? 'out' : 'in', title: 'Live call', device: l, ours: true });
  row.setProgress(-1);
  const leg = {
    link: l,
    transport: l.transport,
    role,
    row,
    timer: null,
    offered: false,
    startedAt: 0,
    // How many others are in the call, as that device says and as it has been told.
    others: 0,
    told: 0,
    peerMuted: false,
    peerCamera: false,
    // What carries it, what it is given to send, and what plays and shows it.
    audio: null,
    video: null,
    voice: null,
    picture: null,
    speaker: null,
    face: null,
  };
  call.legs.push(leg);
  return leg;
}

function armLegTimer(leg, ms, onTimeout) {
  clearTimeout(leg.timer);
  leg.timer = setTimeout(() => { if (legOf(leg.link) === leg) onTimeout(); }, ms);
}

// How long a call rings before the device that called gives up; tests ring for less.
function callRingMs() {
  const t = IS_E2E ? window.__e2eRingMs : null;
  return Number.isFinite(t) && t > 0 ? t : CALL_RING_MS;
}

async function startCall() {
  if (call) {
    hangUp();
    return;
  }
  const targets = callTargets();
  if (callStarting || !targets.length) return;
  callStarting = true;
  callWanted = new Map(targets.map((l) => [l, null]));
  // Browsers start a page's sound only from a press: this one.
  const sound = targets.length > 1 || targets[0].transport.relay ? holdSound() : null;
  renderTalkButton();
  let mic = null;
  try {
    mic = await getMicrophone();
  } catch {
    setStatus('The microphone was not allowed, so no call was made');
  } finally {
    callStarting = false;
  }
  // A call that came from a device this one is about to call.
  const [rung, others] = [...callWanted].find(([, n]) => n !== null) || [];
  callWanted = null;
  const ready = targets.filter((l) => links.includes(l) && canCall(l));
  // One with others in it is for the person to answer.
  if (!mic || !mic.getAudioTracks()[0] || call || !ready.length || others) {
    stopTracks(mic);
    if (sound) sound.release();
    renderTalkButton();
    if (rung && !call && rung.transportOpen) ringIn(rung, others);
    return;
  }
  call = newCall(mic, sound);
  for (const l of ready) newLeg(l, 'calling');
  for (const leg of call.legs) ringOut(leg);
  addActivity('transfer', ready.length > 1 ? `Calling ${ready.length} devices` : 'Calling the other device');
  renderCall();
  // Both pressed Talk live at once, and the other device's call came while this one asked for
  // the microphone: one call is made of the two, as in handleCallMessage.
  if (rung && givesWay()) await answerNow(call.legs[0]);
}

function ringOut(leg) {
  leg.row.setStatus('Ringing');
  leg.row.setOutcome('Nothing is sent until they answer.');
  const others = call.legs.length - 1;
  leg.told = others;
  sendLiveMessage(leg.link, others ? { t: 'ring', others } : { t: 'ring' });
  armLegTimer(leg, callRingMs(), () => {
    sendLiveMessage(leg.link, { t: 'hangup', why: 'unanswered' });
    endLeg(leg, 'No answer. Nothing was sent.');
  });
}

// The device that made the room asks one more into the call, one that called meanwhile or not.
function canBringIn(l) {
  return !!call && !!call.mic && !legOf(l) && canCall(l) && takesGroups(l) && call.legs.every((leg) => takesGroups(leg.link));
}

function bringIn(l) {
  if (!canBringIn(l)) return;
  call.sound ||= holdSound();
  call.wanting.delete(l);
  ringOut(newLeg(l, 'calling'));
  tellCounts();
  renderCall();
}

// `others`: how many are in that device's call besides it and this one.
function ringIn(l, others) {
  // A call from the very device this one is about to call: taken up once the microphone is
  // there (startCall).
  if (callWanted && callWanted.has(l)) {
    callWanted.set(l, others);
    return;
  }
  if (call || callStarting) {
    sendLiveMessage(l, { t: 'engaged' });
    if (call) {
      call.wanting.add(l);
      tellArrival('call');
      renderCall();
    }
    return;
  }
  // A browser with no microphone for the page, such as some apps' own: the caller is told.
  if (!canTalk) {
    sendLiveMessage(l, { t: 'decline', why: 'unable' });
    const row = addTransferRow({ direction: 'in', title: 'Live call', device: l, ours: true });
    row.setStatus('Not possible here');
    row.setOutcome('The other device wanted to talk live, which this browser cannot do. Nothing was sent.');
    return;
  }
  call = newCall();
  askToAnswer(newLeg(l, 'ringing'), others);
}

// The person is asked to answer; until then nothing is sent.
function askToAnswer(leg, others) {
  leg.role = 'ringing';
  leg.others = others;
  leg.row.setStatus('Waiting for you');
  leg.row.setOutcome('The other device wants to talk live. Nothing is sent until you answer, and nothing of it is kept.');
  armLegTimer(leg, callRingMs() + CALL_RING_GRACE_MS, () => {
    sendLiveMessage(leg.link, { t: 'hangup' });
    endLeg(leg, 'Missed. Nothing was sent.');
  });
  tellArrival('call');
  if (E2E_STATE) E2E_STATE.callsRung = (E2E_STATE.callsRung || 0) + 1;
  renderCall();
}

async function answerCall() {
  const c = call;
  const leg = c && c.legs[0];
  if (!leg || leg.role !== 'ringing' || callStarting) return;
  if (leg.transport.relay) c.sound ||= holdSound();
  if (!c.mic) {
    callStarting = true;
    renderCall();
    let mic = null;
    try {
      mic = await getMicrophone();
    } catch {} finally {
      callStarting = false;
    }
    if (legOf(leg.link) !== leg || leg.role !== 'ringing') {
      stopTracks(mic);
      renderCall();
      return;
    }
    if (!mic || !mic.getAudioTracks()[0]) {
      stopTracks(mic);
      sendLiveMessage(leg.link, { t: 'hangup' });
      endLeg(leg, 'The microphone was not allowed, so the call could not start.');
      return;
    }
    c.mic = mic;
  }
  await answerNow(leg);
}

// The device that answers asks for the call; it waits for the connection's answer.
async function answerNow(leg) {
  leg.role = 'answering';
  leg.offered = false;
  armLegTimer(leg, CALL_CONNECT_MS, () => {
    sendLiveMessage(leg.link, { t: 'hangup' });
    endLeg(leg, 'The call could not be connected.');
  });
  renderCall();
  await sendPickup(leg);
}

// The two lines of a call through the relay.
function takeRelayLines(leg) {
  const media = relayMedia(leg.transport);
  leg.audio = media.line('call-sound');
  leg.video = media.line('call-picture');
}

// The two transceivers this connection keeps for calls: those of an earlier call on it, or
// new ones.
function callPair(pc, leg) {
  const kept = [...callTransceivers(pc)].filter((t) => !t.stopped);
  const audio = (leg.audio && !leg.audio.stopped && leg.audio) || kept.find((t) => t.receiver.track.kind === 'audio');
  const video = (leg.video && !leg.video.stopped && leg.video) || kept.find((t) => t.receiver.track.kind === 'video');
  return [
    audio || pc.addTransceiver('audio', { direction: 'sendrecv' }),
    video || pc.addTransceiver('video', { direction: 'sendrecv' }),
  ];
}

function useForCall(pc, leg, pair) {
  for (const t of pair) {
    callTransceivers(pc).add(t);
    t.direction = 'sendrecv';
  }
  if (legOf(leg.link) !== leg) return;
  [leg.audio, leg.video] = pair;
  sendEvenly(leg);
  shareOut();
}

async function sendPickup(leg) {
  const { link: l, transport } = leg;
  if (legOf(l) !== leg || leg.role !== 'answering' || leg.offered) return;
  const { pc, relay } = transport;
  if (l.transport !== transport || !(pc || relay)) {
    endLeg(leg, 'The connection to this device ended.');
    return;
  }
  if (relay) {
    leg.offered = true;
    sendLiveMessage(l, { t: 'pickup' });
    takeRelayLines(leg);
    shareOut();
    return;
  }
  // Another description is under way: this one goes once it is answered (sendWaitingOffer).
  if (pc.signalingState !== 'stable') return;
  try {
    dropUnagreed(pc);
    leg.offered = true;
    useForCall(pc, leg, callPair(pc, leg));
    const sdp = await describe(pc, 'offer');
    // Ended before the request went: nobody else has seen it.
    if (legOf(l) !== leg || leg.role !== 'answering') {
      takeBackOffer(transport);
      return;
    }
    askSent(l, 'pickup');
    sendLiveMessage(l, { t: 'pickup', sdp, mids: [leg.audio.mid, leg.video.mid] });
  } catch {
    takeBackOffer(transport);
    legFailed(leg);
  }
}

// On the device that called: the other one answered, and asks for the call. The request is
// answered once, whatever happens meanwhile (see liveAsks).
async function takePickup(l, message) {
  const leg = legOf(l);
  const { pc, relay } = l.transport;
  const mids = Array.isArray(message.mids) && message.mids.length === 2 && message.mids.every((mid) => typeof mid === 'string' && CALL_MID_RE.test(mid)) ? message.mids : null;
  const ours = !!leg && leg.role === 'calling';
  if (!ours || (!relay && (!message.sdp || !mids || mids[0] === mids[1]))) {
    sendLiveMessage(l, { t: 'hangup' });
    if (ours) endLeg(leg, 'The call could not be connected.');
    return;
  }
  // Answered: the call no longer rings out.
  clearTimeout(leg.timer);
  leg.timer = null;
  if (relay) {
    sendLiveMessage(l, { t: 'connect' });
    takeRelayLines(leg);
    goLive(leg);
    return;
  }
  holdLiveMessages(l);
  let applied = false;
  let answered = false;
  try {
    if (!(await makeRoomForOffer(l, pc))) {
      if (pc.signalingState !== 'have-local-offer') throw new Error('Not now');
      return;
    }
    await pc.setRemoteDescription({ type: 'offer', sdp: overTheLink(message.sdp) });
    applied = true;
    const all = pc.getTransceivers();
    const audio = all.find((t) => !t.stopped && t.mid === mids[0] && t.receiver.track.kind === 'audio');
    const video = all.find((t) => !t.stopped && t.mid === mids[1] && t.receiver.track.kind === 'video');
    if (!audio || !video) throw new Error('No call was asked for');
    useForCall(pc, leg, [audio, video]);
    const sdp = await describe(pc, 'answer');
    // Answered even when the call ended meanwhile: the other device's request is settled.
    answered = true;
    sendLiveFrame(l, { t: 'connect', sdp });
    if (legOf(l) === leg) goLive(leg);
    else for (const t of [audio, video]) letGo(t);
  } catch {
    if (!answered) {
      if (applied && pc.signalingState === 'have-remote-offer') await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
      sendLiveMessage(l, { t: 'hangup' });
    }
    endLeg(leg, 'The call could not be connected.');
  } finally {
    releaseLiveMessages(l);
  }
}

// On the device that answered: the connection is described for the call. Applied even when
// the call ended here meanwhile, so both describe the connection alike.
async function takeConnect(l, message) {
  const leg = legOf(l);
  const waiting = () => !!leg && legOf(l) === leg && leg.role === 'answering' && leg.offered;
  if (l.transport.relay) {
    if (waiting()) goLive(leg);
    return;
  }
  if (!message.sdp || !askSettled(l, 'pickup')) return;
  try {
    await l.transport.pc.setRemoteDescription({ type: 'answer', sdp: overTheLink(message.sdp) });
    if (waiting()) goLive(leg);
  } catch {
    takeBackOffer(l.transport);
    if (waiting()) legFailed(leg);
  }
}

function legFailed(leg) {
  if (legOf(leg.link) !== leg) return;
  sendLiveMessage(leg.link, { t: 'hangup' });
  endLeg(leg, 'The call could not be connected.');
}

function goLive(leg) {
  clearTimeout(leg.timer);
  leg.timer = null;
  leg.role = 'live';
  leg.startedAt = Date.now();
  if (!call.startedAt) {
    call.startedAt = leg.startedAt;
    call.clock = setInterval(renderCallClock, 1000);
  }
  const speaker = new Audio();
  speaker.srcObject = new MediaStream([leg.audio.receiver.track]);
  const { track, canvas } = leg.video.receiver;
  const face = canvas || document.createElement('video');
  if (!canvas) {
    face.muted = true;
    face.playsInline = true;
    face.disablePictureInPicture = true;
    face.srcObject = new MediaStream([track]);
    face.onresize = arrangeFaces;
  } else leg.video.receiver.onpicture = arrangeFaces;
  face.className = 'call-remote';
  face.setAttribute('aria-label', 'The other device’s camera');
  face.hidden = true;
  callFacesEl.append(face, speaker);
  speaker.play().catch(() => {});
  if (!canvas) face.play().catch(() => {});
  Object.assign(leg, { speaker, face });
  leg.row.setStatus('Talking');
  leg.row.setOutcome('Live, and never recorded.', { ok: true });
  addActivity('transfer', 'Talking live with the other device');
  shareOut();
  if (call.muted) sendLiveMessage(leg.link, { t: 'mic', on: false });
  if (leg.peerCamera) expectFace(leg);
  syncTransferWakeLock();
  renderCall();
}

// Tells each device how many others hear it: one in the call, those in it with it; one still
// asked, everyone asked, as any of them may be in the call by the time it answers.
function tellCounts() {
  const inIt = call.legs.filter((leg) => leg.audio).length;
  for (const leg of call.legs) {
    const others = (leg.audio ? inIt : call.legs.length) - 1;
    if (leg.told === others) continue;
    leg.told = others;
    sendLiveMessage(leg.link, { t: 'group', others });
  }
}

/* Gives every device in the call what it is to be sent. With one, that is this device's own
 * microphone and camera; with more, the voices of all but itself, mixed into one, and their
 * cameras side by side. Each is told how many others there are before any of it changes. */
function shareOut() {
  tellCounts();
  const legs = call.legs.filter((leg) => leg.audio);
  const others = legs.length - 1;
  const [voice] = call.mic.getAudioTracks();
  if (others > 0 && !call.mix) {
    call.mix = new VoiceMix(call.sound.ctx, voice);
    // A browser that scrambles what a page reads off a canvas passes no pictures on: each device
    // is sent this one's camera alone.
    call.wall = canvasReadsBack() ? new PictureWall() : null;
  }
  if (call.wall) {
    const pictures = new Map(legs.filter((leg) => leg.face && leg.peerCamera).map((leg) => [leg, leg.face]));
    if (call.camera) pictures.set(call, callSelfEl);
    call.wall.show(pictures);
  }
  for (const leg of legs) {
    give(leg, 'voice', leg.audio, others > 0 ? call.mix.without(leg, leg.audio.receiver.track) : voice);
    const picture = others > 0 && call.wall ? call.wall.without(leg) : call.camera;
    if (!!picture !== !!leg.picture) sendLiveMessage(leg.link, { t: 'cam', on: !!picture });
    give(leg, 'picture', leg.video, picture);
  }
  if (others < 1) endMix();
}

function give(leg, what, line, track) {
  if (leg[what] === track) return;
  leg[what] = track;
  // Without the voice there is no call; without a picture there still is.
  line.sender.replaceTrack(track).catch(() => { if (what === 'voice' && leg.voice === track) legFailed(leg); });
}

function endMix() {
  if (call.mix) call.mix.close();
  if (call.wall) call.wall.close();
  call.mix = null;
  call.wall = null;
}

// The other device's camera is on: its picture is waited for. One through the relay comes whole.
function expectFace(leg) {
  if (leg.transport.relay) return;
  askUntilDrawn(leg.link, leg.face, leg.video.receiver, () => legOf(leg.link) === leg && leg.peerCamera);
}

// Ends the whole call, for every device in it, on the device that made the room.
function hangUp() {
  if (!call) return;
  for (const leg of call.legs) {
    sendLiveMessage(leg.link, { t: leg.role === 'ringing' ? 'decline' : 'hangup' });
    if (leg.role === 'live') closeLeg(leg, `You ended the call after ${callClock(Date.now() - leg.startedAt)}. Nothing of it was kept.`);
    else closeLeg(leg, leg.role === 'ringing' ? 'Declined. Nothing was sent.' : 'You ended the call. Nothing was sent.');
  }
  finishCall();
}

// Takes one device out of a call; the others go on talking.
function takeOut(l) {
  const leg = legOf(l);
  if (!leg) return;
  sendLiveMessage(l, { t: 'hangup' });
  endLeg(leg, leg.role === 'live'
    ? `You took this device out of the call after ${callClock(Date.now() - leg.startedAt)}. Nothing of it was kept.`
    : 'You stopped calling. Nothing was sent.');
}

// One device is no longer in the call, whoever ended that. With none left, neither is this one.
function endLeg(leg, outcome) {
  if (legOf(leg.link) !== leg) return;
  closeLeg(leg, outcome);
  call.legs = call.legs.filter((other) => other !== leg);
  if (!call.legs.length) {
    finishCall();
    return;
  }
  if (call.mic) shareOut();
  syncTransferWakeLock();
  renderCall();
}

function closeLeg(leg, outcome) {
  clearTimeout(leg.timer);
  if (call.mix) call.mix.remove(leg);
  if (call.wall) call.wall.remove(leg);
  // A request for the call still unanswered waits for its answer (askSettled).
  letGo(leg.audio);
  letGo(leg.video);
  for (const el of [leg.speaker, leg.face]) {
    if (!el) continue;
    if (el.srcObject) el.srcObject = null;
    el.remove();
  }
  leg.row.setStatus('Ended');
  leg.row.setOutcome(outcome, { ok: true });
  leg.row.setActions([]);
}

// The call is over: the microphone and the camera are let go at once.
function finishCall() {
  endMix();
  clearInterval(call.clock);
  stopTracks(call.mic);
  if (call.camera) call.camera.stop();
  if (call.sound) call.sound.release();
  callSelfEl.srcObject = null;
  call = null;
  syncTransferWakeLock();
  renderCall();
}

function toggleMute() {
  const live = liveLegs();
  if (!live.length) return;
  call.muted = !call.muted;
  for (const track of call.mic.getAudioTracks()) track.enabled = !call.muted;
  for (const leg of live) sendLiveMessage(leg.link, { t: 'mic', on: !call.muted });
  renderCall();
}

// Turns the camera to `facing` on, or off when it is null; the one in use goes first, as a phone
// gives one camera at a time.
async function setCamera(facing) {
  const c = call;
  if (!callIsLive() || c.cameraBusy) return;
  c.cameraBusy = true;
  const last = c.camera;
  if (last) last.stop();
  try {
    if (!facing) {
      c.camera = null;
      return;
    }
    renderCall();
    const stream = await getCamera(facing);
    const [track] = stream.getVideoTracks();
    // The call ended while the camera was being turned on: it goes off at once.
    if (call !== c || !track) {
      stopTracks(stream);
      return;
    }
    try { track.contentHint = 'motion'; } catch {}
    c.camera = track;
    c.facing = facing;
    // A phone's front and back cameras: offered to switch between once there is more than one.
    navigator.mediaDevices.enumerateDevices().then((devices) => {
      c.cameras = devices.filter((d) => d.kind === 'videoinput').length;
      if (call === c) renderCall();
    }).catch(() => {});
  } catch {
    if (!last) setStatus('The camera was not allowed');
    c.camera = null;
  } finally {
    c.cameraBusy = false;
    if (call === c) {
      renderCall();
      if (c.camera !== last) shareOut();
    }
  }
}

function renderCallClock() {
  if (!callClockEl) return;
  const live = callIsLive();
  callClockEl.hidden = !live;
  callClockEl.textContent = live ? callClock(Date.now() - call.startedAt) : '';
}

function renderCall() {
  if (E2E_STATE) E2E_STATE.call = call ? (callIsLive() && 'live') || call.legs[0].role : 'ended';
  renderTalkButton();
  if (openCaptureBtn) {
    // The camera and the microphone are the call's while it lasts.
    openCaptureBtn.disabled = !!call;
    openCaptureBtn.title = call ? 'Not during a live call' : '';
  }
  if (!callViewEl) return;
  callViewEl.hidden = !call;
  renderCallClock();
  if (!call) {
    callViewEl.classList.remove('is-ringing');
    syncCallRoom();
    return;
  }
  const live = liveLegs();
  const [leg] = live.length ? live : call.legs;
  const { role } = leg;
  const several = (live.length || call.legs.length) > 1;
  const name = leg.link.deviceName ? deviceLabel(leg.link) : '';
  callViewEl.classList.toggle('is-ringing', role === 'ringing');
  if (role === 'calling') {
    if (several) callTitleEl.textContent = `Calling ${call.legs.length} devices…`;
    else callTitleEl.textContent = name ? `Calling ${name}…` : 'Calling the other device…';
  } else if (role === 'ringing') callTitleEl.textContent = name ? `${name} wants to talk live` : 'The other device wants to talk live';
  else if (several) callTitleEl.textContent = `Talking live with ${live.length} devices`;
  else callTitleEl.textContent = name ? `Talking live with ${name}` : 'Talking live with the other device';
  let state;
  if (role === 'calling') state = 'Ringing. Nothing is sent until they answer.';
  else if (role === 'ringing' && callStarting) state = 'Asking for the microphone…';
  else if (role === 'ringing') state = `${othersText(leg)}Nothing is sent until you answer, and nothing of it is kept.`;
  else if (role === 'answering') state = 'Connecting…';
  else {
    const parts = ['Live, and never recorded'];
    if (call.muted) parts.push('your microphone is off');
    if (leg.peerMuted && !several && !leg.others) parts.push('their microphone is off');
    state = othersText(leg) + parts.join(' · ');
  }
  if (callStateEl.textContent !== state) callStateEl.textContent = state;

  callAnswerBtn.hidden = role !== 'ringing';
  callAnswerBtn.disabled = callStarting;
  callDeclineBtn.hidden = role !== 'ringing';
  callMuteBtn.hidden = !live.length;
  callMuteBtn.textContent = call.muted ? 'Unmute' : 'Mute';
  callMuteBtn.setAttribute('aria-pressed', String(call.muted));
  callCameraBtn.hidden = !live.length;
  callCameraBtn.disabled = call.cameraBusy;
  callCameraBtn.textContent = call.camera ? 'Camera off' : 'Camera on';
  callCameraBtn.setAttribute('aria-pressed', String(!!call.camera));
  callFlipBtn.hidden = !live.length || !call.camera || call.cameras < 2;
  callFlipBtn.disabled = call.cameraBusy;
  callEndBtn.hidden = role === 'ringing';
  callEndBtn.textContent = live.length > 1 ? 'End for everyone' : 'Hang up';

  // The cameras of the others share the space.
  const seen = live.filter((one) => one.peerCamera).length;
  for (const one of live) one.face.hidden = !one.peerCamera;
  callFacesEl.hidden = !seen;
  arrangeFaces();
  const self = live.length > 0 && !!call.camera;
  callMediaEl.hidden = !(seen || self);
  callMediaEl.classList.toggle('is-self-only', self && !seen);
  callSelfEl.hidden = !self;
  callSelfEl.classList.toggle('is-mirrored', call.facing === 'user');
  const shown = callSelfEl.srcObject && callSelfEl.srcObject.getVideoTracks()[0];
  if (self && shown !== call.camera) {
    callSelfEl.srcObject = new MediaStream([call.camera]);
    callSelfEl.play().catch(() => {});
  } else if (!self && shown) {
    callSelfEl.srcObject = null;
  }
  syncCallRoom();
}

// As large as they can be side by side: again once a camera's shape is known, or changes.
function arrangeFaces() {
  const sizes = [...callFacesEl.children].filter((el) => el.className === 'call-remote' && !el.hidden)
    .map((el) => [el.videoWidth || el.width || 4, el.videoHeight || el.height || 3]);
  callFacesEl.style.setProperty('--across', bestColumns(sizes, 4, 3));
}

// A person asked into a call of several, or in one, is always told who else hears them.
function othersText({ role, others }) {
  if (!others) return '';
  if (role === 'ringing') return others === 1 ? 'With 1 more device, which will hear you too. ' : `With ${others} more devices, which will hear you too. `;
  return others === 1 ? '1 more device is in this call and hears you too. ' : `${others} more devices are in this call and hear you too. `;
}

// On the device that made the room, with several in it: who is in the call, and who can be
// brought in. Each line is kept from one time to the next, so that a button keeps its focus.
const personRows = new WeakMap();

function personRow(l) {
  if (personRows.has(l)) return personRows.get(l);
  const item = document.createElement('li');
  item.className = 'call-person';
  const name = document.createElement('span');
  name.className = 'call-person-name';
  name.translate = false;
  const state = document.createElement('span');
  state.className = 'call-person-state';
  const act = document.createElement('button');
  act.type = 'button';
  act.className = 'btn';
  act.onclick = () => (legOf(l) ? takeOut(l) : bringIn(l));
  item.append(name, state, act);
  const row = { item, name, state, act };
  personRows.set(l, row);
  return row;
}

function personState(l, leg) {
  if (!leg) {
    const gate = l.getSendGateState({ ignoreFiles: true });
    if (!gate.enabled) return gate.reason;
    if (!takesGroups(l)) return 'Runs an older Ephera: reload it there to talk';
    if (!carriesLive(l)) return RELAY_LIVE_WHY;
    if (!canBringIn(l)) return 'Cannot join: the device you are talking with runs an older Ephera';
    return call.wanting.has(l) ? 'Wants to join' : 'Not in the call';
  }
  if (leg.role !== 'live') return leg.role === 'calling' ? 'Ringing…' : 'Connecting…';
  return leg.peerMuted ? 'In the call, microphone off' : 'In the call';
}

function renderPeople() {
  if (!callPeopleEl) return;
  const people = call && call.mic && multiDevice() ? links.filter((l) => l.transportOpen) : [];
  callPeopleEl.hidden = people.length < 2;
  const items = callPeopleEl.hidden ? [] : people.map((l) => {
    const row = personRow(l);
    const leg = legOf(l);
    const label = deviceLabel(l, `Device ${links.indexOf(l) + 1}`);
    row.name.textContent = label;
    row.state.textContent = personState(l, leg);
    row.item.classList.toggle('is-wanting', !leg && call.wanting.has(l));
    row.act.textContent = leg ? 'Remove' : 'Bring in';
    row.act.setAttribute('aria-label', leg ? `Take ${label} out of the call` : `Bring ${label} into the call`);
    row.act.disabled = !leg && !canBringIn(l);
    return row.item;
  });
  if (callPeopleEl.children.length !== items.length || items.some((item, i) => callPeopleEl.children[i] !== item)) {
    callPeopleEl.replaceChildren(...items);
  }
}

// The page keeps room at its foot for the call, so that nothing stays under it.
function syncCallRoom() {
  const room = callViewEl && !callViewEl.hidden ? callViewEl.offsetHeight + 24 : 0;
  document.documentElement.style.setProperty('--call-room', `${room}px`);
}

// A call frame from the other device. Only over a checked connection (handleLiveFrame).
async function handleCallMessage(l, message) {
  const leg = legOf(l);
  // What belonged to a connection that has since been replaced is gone with it.
  if (leg && leg.transport !== l.transport) {
    callLinkGone(l);
    return;
  }
  const others = Number.isInteger(message.others) && message.others > 0 && message.others < MAX_ROOM_SEATS ? message.others : 0;
  switch (message.t) {
    case 'ring':
      if (!leg) ringIn(l, others);
      else if (leg.role === 'calling' && givesWay()) {
        // Both pressed Talk live at once: this device answers the other's call with the
        // microphone it already has. One with others in it is for the person to answer.
        if (others) askToAnswer(leg, others);
        else await answerNow(leg);
      }
      break;
    case 'pickup':
      await takePickup(l, message);
      break;
    case 'connect':
      await takeConnect(l, message);
      break;
    case 'decline':
      if (!leg || leg.role !== 'calling') break;
      endLeg(leg, message.why === 'unable'
        ? 'The other device cannot talk live from the browser it uses. Nothing was sent.'
        : 'They chose not to answer. Nothing was sent.');
      break;
    case 'engaged':
      if (leg && leg.role === 'calling') {
        endLeg(leg, takesGroups(l)
          ? 'The other device is on another call. It sees that you called, and can bring you in.'
          : 'The other device is on another call. Try again later.');
      }
      break;
    case 'hangup':
      // A request for the call that was waiting was not taken.
      if (askSettled(l, 'pickup')) takeBackOffer(l.transport);
      if (!leg) break;
      if (leg.role === 'live') endLeg(leg, `The other device ended the call after ${callClock(Date.now() - leg.startedAt)}. Nothing of it was kept.`);
      else if (leg.role === 'ringing') endLeg(leg, message.why === 'unanswered' ? 'Missed. Nothing was sent.' : 'The other device stopped calling. Nothing was sent.');
      else endLeg(leg, 'The call ended. Nothing was sent.');
      break;
    case 'mic':
    case 'cam':
      if (!leg || (leg.role !== 'live' && leg.role !== 'answering') || typeof message.on !== 'boolean') break;
      if (message.t === 'mic') leg.peerMuted = !message.on;
      else leg.peerCamera = message.on;
      renderCall();
      if (message.t === 'mic' || !leg.face) break;
      if (call.wall) shareOut();
      if (message.on) expectFace(leg);
      break;
    case 'group':
      if (!leg) break;
      leg.others = others;
      renderCall();
      break;
    default:
      break;
  }
}

// A connection ended or was replaced: its part in a call ends with it.
function callLinkGone(l) {
  forgetAsk(l);
  if (!call) return;
  call.wanting.delete(l);
  const leg = legOf(l);
  if (leg) endLeg(leg, 'The connection to this device ended. Nothing of it was kept.');
}

if (talkBtn && canTalk) talkBtn.onclick = startCall;
if (recordingBtn && recordingInput && !canShowScreen) {
  recordingBtn.onclick = () => {
    try { recordingInput.click(); } catch {}
  };
  recordingInput.onchange = () => {
    const file = recordingInput.files && recordingInput.files[0];
    recordingInput.value = '';
    if (file) sendRecording(file);
  };
}
// The greyed-out Live card shows what this browser will offer once a device is connected.
for (const [id, offered] of [['live-soon-talk', canTalk], ['live-soon-screen', canShowScreen], ['live-soon-recording', !canShowScreen]]) {
  const button = document.getElementById(id);
  if (button) button.hidden = !offered;
}
if (callAnswerBtn) callAnswerBtn.onclick = answerCall;
if (callDeclineBtn) callDeclineBtn.onclick = hangUp;
if (callEndBtn) callEndBtn.onclick = hangUp;
if (callMuteBtn) callMuteBtn.onclick = toggleMute;
if (callCameraBtn) callCameraBtn.onclick = () => { setCamera(call.camera ? null : call.facing); };
if (callFlipBtn) callFlipBtn.onclick = () => { setCamera(call.facing === 'user' ? 'environment' : 'user'); };
if (callMediaEl) callMediaEl.addEventListener('contextmenu', (event) => event.preventDefault());
if (callViewEl && typeof ResizeObserver === 'function') new ResizeObserver(syncCallRoom).observe(callViewEl);
// Tests read what has gone each way for the call, on its connections.
if (E2E_STATE) {
  E2E_STATE.callStats = async () => {
    const out = { audioIn: 0, audioOut: 0, videoIn: 0, videoOut: 0, soundPackets: 0, loudness: false };
    for (const { transport } of call ? call.legs : []) {
      if (transport.relay) {
        const [sound, picture] = relayMedia(transport).counts;
        out.audioIn += sound.in;
        out.audioOut += sound.out;
        out.videoIn += picture.in;
        out.videoOut += picture.out;
        continue;
      }
      (await transport.pc.getStats()).forEach((stat) => {
        if (stat.type === 'inbound-rtp') out[stat.kind === 'audio' ? 'audioIn' : 'videoIn'] += stat.bytesReceived || 0;
        if (stat.type === 'outbound-rtp') out[stat.kind === 'audio' ? 'audioOut' : 'videoOut'] += stat.bytesSent || 0;
        if (stat.type === 'outbound-rtp' && stat.kind === 'audio') out.soundPackets += stat.packetsSent || 0;
      });
      out.loudness ||= transport.pc.remoteDescription.sdp.includes('audio-level');
    }
    return out;
  };
  // ...and how many transceivers each connection keeps, which later calls use again.
  E2E_STATE.transceivers = () => links.map((l) => (l.transport && l.transport.pc
    ? l.transport.pc.getTransceivers().filter((t) => !t.stopped).length
    : 0));
}

/* ---------- What a received file really is (Stage 38, client/file-check.js) ---------- */

function describeDisguise(d) {
  if (d.looks) return `it looks like ${d.looks} but is ${d.real}`;
  const real = d.real ? `, ${d.real}` : '';
  return `its name was made to read differently: it is really “${d.name}”${real}`;
}

// A line for a batch still to be accepted, '' when nothing in it is disguised.
function describeDisguisedOffer(found) {
  if (found.length === 0) return '';
  if (found.length > 1) {
    return ` Careful: ${found.length} of these files are not what their names say. Accept only if you trust the person sending them.`;
  }
  return ` Careful: “${found[0].name}”: ${describeDisguise(found[0])}. Accept only if you trust the person sending it.`;
}

// `kept`: 'saved', 'held' (download mode, waiting for Save anyway) or 'discarded'.
function warnDisguised(row, d, kept) {
  const after = {
    saved: ' Open it only if you trust the person who sent it.',
    held: ' It has not been downloaded: press Save anyway to keep it, only if you trust the person who sent it.',
    discarded: ' Nothing of it was kept.',
  }[kept] || '';
  const text = describeDisguise(d);
  row.setOutcome(`Careful: ${text[0].toUpperCase()}${text.slice(1)}.${after}`, { warn: true });
  addActivity('warn', `A received file is not what its name says${d.real ? `: it is ${d.real}` : ''}`);
  if (E2E_STATE) E2E_STATE.disguised = [...(E2E_STATE.disguised || []), { ...d, kept }];
}

/* ---------- Offers: each batch is accepted first (Stage 33, client/offer.js) ---------- */

// The sender's waiting row appears only if no answer has come by then, so a batch the
// other device takes without asking does not flash a row on the way.
const OFFER_ROW_DELAY_MS = 300;
// Pictures take at most this long in all, so a batch of large photos is not held up.
const OFFER_THUMBS_BUDGET_MS = 1200;
const OFFER_THUMB_PX = 112;
// Names shown in an offer's row before "more files", and at most under it.
const OFFER_ROW_NAMES = 4;
const OFFER_ROW_NAMES_MAX = 1000;
// After the connection is back, how long an offer still unanswered here waits to be sent
// again before it counts as withdrawn.
const OFFER_REASK_MS = 15_000;
const STRAY_ABORTS_KEPT = 8;

const OFFER_SETTLED_TEXT = Object.freeze({
  declined: { status: 'Declined', outcome: 'The other device declined these files. Nothing was sent.' },
  busy: { status: 'Not sent', outcome: 'The other device already has several batches waiting for an answer. Send these again once it has answered them.' },
  withdrawn: { status: 'Cancelled', outcome: 'Cancelled before the other device answered. Nothing was sent.' },
  different: { status: 'Not sent', outcome: 'A different device connected, so these files were not offered to it. Send them again if it should have them.' },
  failed: { status: 'Not sent', outcome: 'The other device could not take the offer. Send the files again.' },
  changed: { status: 'Not sent', outcome: 'The connection changed before the other device answered, so nothing was sent. Send the files again.' },
});

// The name this device gives an incoming file: its folder path, or else its name. Applied
// alike to a file's metadata and to the list in an offer, so that the two compare.
function inboundFileName(name, path) {
  return sanitizeRelativeTransferPath(path) || sanitizeFileName(name) || '';
}

// A file as its metadata will name it (sender.js sanitizeMeta), for the list in an offer.
function outboundOfferListing(entry) {
  const file = entry.file;
  const size = Math.max(0, Number(file.size) || 0);
  const meta = sanitizeMeta({
    name: file.name || null,
    path: sanitizeRelativeTransferPath(entry.relativePath) || null,
    size,
  });
  return { name: (meta && meta.name) || '', path: (meta && meta.path) || null, size };
}

// A small square picture of an image file, as JPEG bytes, or null.
async function makeOfferThumbnail(file) {
  // Tor Browser hands back a blank picture: better none than a white square.
  if (!canvasReadsBack()) return null;
  const bitmap = await createImageBitmap(file, { resizeHeight: OFFER_THUMB_PX * 2, resizeQuality: 'medium' });
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    if (!side) return null;
    const canvas = document.createElement('canvas');
    canvas.width = OFFER_THUMB_PX;
    canvas.height = OFFER_THUMB_PX;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    // The middle square, with anything transparent on white.
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, OFFER_THUMB_PX, OFFER_THUMB_PX);
    ctx.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      OFFER_THUMB_PX,
      OFFER_THUMB_PX,
    );
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.72));
    if (!blob || blob.size > OFFER_THUMB_MAX_BYTES) return null;
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

// Pictures of the first images in a batch, as many as are made in the time allowed.
async function makeOfferThumbnails(entries) {
  const thumbs = [];
  if (typeof createImageBitmap !== 'function') return thumbs;
  const deadline = performance.now() + OFFER_THUMBS_BUDGET_MS;
  for (let i = 0; i < entries.length && thumbs.length < OFFER_THUMBS_MAX; i++) {
    const file = entries[i].file;
    if (!canPreview(file.type, file.size)) continue;
    if (performance.now() > deadline) break;
    try {
      // eslint-disable-next-line no-await-in-loop
      const bytes = await makeOfferThumbnail(file);
      if (bytes) thumbs.push({ index: i, bytes });
    } catch {}
  }
  return thumbs;
}

function describeOfferTitle(count, firstLabel) {
  return count === 1 ? (firstLabel || '1 file') : `${count.toLocaleString()} files`;
}

function buildOfferNames(files, from, to) {
  const list = document.createElement('ul');
  list.className = 'offer-names';
  for (let i = from; i < to; i++) {
    const item = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'offer-name';
    name.translate = false;
    name.textContent = files[i].label;
    const size = document.createElement('span');
    size.className = 'offer-size';
    size.textContent = formatBytes(files[i].size);
    item.append(name, size);
    list.appendChild(item);
  }
  return list;
}

function offerNote(text) {
  const note = document.createElement('p');
  note.className = 'offer-note';
  note.textContent = text;
  return note;
}

// What a batch holds, for its row: pictures, the first names with their sizes, the other
// names behind "more files", and a count of any the offer could not name.
function buildOfferBody({ files, more = null, thumbs = [] }) {
  const body = document.createElement('div');
  body.className = 'offer';
  if (thumbs.length > 0) {
    const strip = document.createElement('div');
    strip.className = 'offer-thumbs';
    for (const t of thumbs) {
      const img = document.createElement('img');
      img.className = 'offer-thumb';
      img.alt = files[t.index] ? files[t.index].label : '';
      img.decoding = 'async';
      img.onerror = () => img.remove();
      img.src = t.src;
      strip.appendChild(img);
    }
    body.appendChild(strip);
  }
  const first = files.length > OFFER_ROW_NAMES + 1 ? OFFER_ROW_NAMES : files.length;
  body.appendChild(buildOfferNames(files, 0, first));
  const rest = files.length - first;
  if (rest > 0) {
    const all = document.createElement('details');
    all.className = 'offer-rest';
    const summary = document.createElement('summary');
    summary.textContent = `${rest.toLocaleString()} more ${rest === 1 ? 'file' : 'files'}`;
    all.appendChild(summary);
    // Listed when opened, not before: a batch can name thousands of files.
    all.addEventListener('toggle', () => {
      if (!all.open || all.childElementCount > 1) return;
      const to = Math.min(files.length, first + OFFER_ROW_NAMES_MAX);
      all.appendChild(buildOfferNames(files, first, to));
      if (to < files.length) all.appendChild(offerNote(`and ${(files.length - to).toLocaleString()} more`));
    });
    body.appendChild(all);
  }
  if (more && more.count > 0) {
    body.appendChild(offerNote(
      `and ${more.count.toLocaleString()} more ${more.count === 1 ? 'file' : 'files'}, too many to name (${formatBytes(more.bytes)})`,
    ));
  }
  return body;
}

function outboundOfferView(offer) {
  return {
    files: offer.entries.map((entry) => ({
      label: getOutboundEntryDisplayName(entry),
      size: Math.max(0, Number(entry.file && entry.file.size) || 0),
    })),
    thumbs: offer.thumbs.map((t) => ({ index: t.index, src: jpegDataUrl(t.bytes) })),
  };
}

class NotAcceptedError extends Error {
  constructor() {
    super('Not part of an accepted batch');
    this.name = 'NotAcceptedError';
  }
}

/* ---------- Interrupted inbound files (Stage 26) ---------- */

class ResumeRefusedError extends Error {
  constructor() {
    super('Cannot continue: this device does not have the first part of that file');
    this.name = 'ResumeRefusedError';
  }
}

// Stands in for a row when a transfer should leave no trace on screen.
const SILENT_ROW = Object.freeze({
  setTitle() {},
  setStatus() {},
  setBytes() {},
  setSpeed() {},
  setProgress() {},
  setCancel() {},
  setActions() {},
  setMessage() {},
  setBody() {},
  setThumbnail() {},
  setFingerprint() {},
  setOutcome() {},
  reveal() {},
  destroy() {},
});

// The errors a receive loop sees when its connection is torn down under it.
function isLinkLossError(err) {
  const message = err && typeof err.message === 'string' ? err.message : '';
  return message === 'channel closed' || message === 'destroyed';
}

function dropTransferLedgerEntry(entry) {
  const i = transferLedgerEntries.indexOf(entry);
  if (i >= 0) transferLedgerEntries.splice(i, 1);
  renderTransferLedger();
  // It never happened, for the run as well.
  let counted = false;
  for (const transfer of (entry && Array.isArray(entry.transfers) ? entry.transfers : [])) {
    if (inboundTally.remove(transfer)) counted = true;
    if (outboundTally.remove(transfer)) counted = true;
  }
  if (counted) scheduleOverallRender({ now: true });
}

// Stage 26: one receive loop per file at a time. An earlier attempt at a file can still be
// running here when its continuation arrives: it had the rest of the file queued when the
// link dropped, or it is in the middle of a write. What it leaves behind (the complete
// file, a partial one, or nothing) decides what the continuation is, so the continuation
// waits for it. Bounded by the number of transfers that can be open at once.
const INBOUND_ATTEMPT_WAIT_MS = 60 * 1000;

/* ---------- Without internet (Stage 36) ----------
 *
 * Two devices on one network swap QR codes (client/offline-code.js): the first device
 * shows its offer, the second reads it and shows its answer, the first reads that. No
 * server introduces them, and nothing in the session reaches for one. Everything else is
 * the session as it is with a room: the same checks, transfers and recovery.
 */

// Stands in for a room, so that the page shows the session as it shows one.
const OFFLINE_ROOM_ID = 'offline';
// How long a second device makes its code again while the first one has not used it.
const OFFLINE_ANSWER_LIFE_MS = 2 * 60 * 1000;
const OFFLINE_FAILED_TEXT = 'Check that both devices are on the same Wi\u2011Fi, or one on the other’s hotspot. Some public Wi\u2011Fi keeps devices apart; a phone’s hotspot does not. Then swap codes again.';
const OFFLINE_SCAN = {
  video: offlineCameraEl,
  apply: readScannedOfflineCode,
  say: setOfflineState,
  unavailable: 'Could not load the QR code reader. It is fetched while the page is online: reload the page once there is internet.',
  report() {},
  camera(on) {
    if (offline) offline.camera = on;
    renderOffline();
  },
};

let offlinePrefetchTimer = null;
let offlinePrefetched = false;

// What connecting without the server needs: what draws and reads the codes, and every font
// the page draws with. Fetched while the connect screen is up, when the server can most
// likely still be reached, so that none of it is missing once it cannot.
function prefetchForOffline() {
  if (offlinePrefetched || offlinePrefetchTimer) return;
  offlinePrefetchTimer = setTimeout(() => {
    offlinePrefetchTimer = null;
    // A join link went on into a room: asked again once the room is left.
    if (activeRoomId || ws) return;
    offlinePrefetched = true;
    ensureQrGenerator({ retryNow: false }).catch(() => {});
    if (!QR_DETECTOR_SUPPORTED || QR_SCAN_MODE === 'jsqr') ensureJsQr({ retryNow: false }).catch(() => {});
    if (document.fonts) for (const face of document.fonts) face.load().catch(() => {});
    warmFingerprints();
    loadEvenSound();
  }, 1500);
}

// Whether the server is out of reach, as far as this page can tell: the browser has no
// network at all, or the search for nearby devices has tried and failed.
function serverUnreachable() {
  return navigator.onLine === false || (nearby.wanted && nearby.failures > 0 && !nearby.state.on);
}

function setOfflineState(text, ok = null) {
  if (!offlinePairStateEl) return;
  offlinePairStateEl.textContent = text || '';
  offlinePairStateEl.classList.toggle('is-ok', ok === true);
  offlinePairStateEl.classList.toggle('is-warn', ok === false);
}

function beginOfflinePairing(first) {
  if (offline || activeRoomId || ws || roomEntryInFlight || !HAS_WEBRTC) return false;
  if (hideAddress) {
    showNotice({
      tone: 'warn',
      title: 'Hide my address is on',
      text: 'Without internet there is no relay to hide behind: the other device would see this device’s address on your network. Turn off Hide my address to connect this way.',
    });
    return false;
  }
  clearNotice();
  offline = { first, step: '', camera: false, code: '', offer: null, answeredAt: 0 };
  syncNearby();
  return true;
}

function enterOfflineSession() {
  activeRoomId = OFFLINE_ROOM_ID;
  createRoomBtn.disabled = true;
  joinRoomBtn.disabled = true;
  disconnectBtn.disabled = false;
}

// The first device holds the passphrase: the one set here, or a new one.
async function startOfflineAsFirst() {
  if (!beginOfflinePairing(true)) return;
  if (!getLocalPassphrase() && passphraseInput) {
    passphraseInput.value = generateEphemeralPassphrase();
    onPassphraseChanged();
  }
  enterOfflineSession();
  await showOfflineCode();
}

// The second device's session starts once it has read the first code.
function startOfflineAsSecond() {
  if (!beginOfflinePairing(false)) return;
  offline.step = 'scan';
  renderExperience();
  startQrCameraScan(OFFLINE_SCAN);
}

async function paintOfflineCode(code) {
  if (!(await ensureQrGenerator())) {
    setOfflineState('Could not load the QR code generator. It is fetched while the page is online: reload the page once there is internet.', false);
    return;
  }
  try {
    drawQr(offlineQrCanvas, code);
  } catch {
    setOfflineState('This code is too long to draw.', false);
  }
}

// A fresh offer each time: a code seen before is never the one that connects.
async function showOfflineCode() {
  const epoch = sessionEpoch;
  if (qrScan === OFFLINE_SCAN) stopQrCamera({ silent: true });
  offline.step = 'preparing';
  offline.code = '';
  renderExperience();
  let code = null;
  try {
    const description = await link.describeOffer();
    code = description && encodeOfferCode(description, getLocalPassphrase());
  } catch {}
  if (epoch !== sessionEpoch || !offline) return;
  if (!code) {
    failOffline();
    return;
  }
  offline.code = code;
  offline.step = 'code';
  renderExperience();
  await paintOfflineCode(code);
}

// The camera stays on while the answer is made: a page using the camera may name its real
// address, which the first device can reach where it cannot look up a made-up name.
async function makeOfflineAnswer() {
  const epoch = sessionEpoch;
  offline.step = 'preparing';
  offline.code = '';
  renderExperience();
  let code = null;
  try {
    const description = await link.describeAnswer(offline.offer);
    code = description && encodeAnswerCode(description);
  } catch {}
  if (qrScan === OFFLINE_SCAN) stopQrCamera({ silent: true });
  if (epoch !== sessionEpoch || !offline) return;
  if (!code) {
    failOffline();
    return;
  }
  offline.code = code;
  offline.step = 'code';
  renderExperience();
  await paintOfflineCode(code);
}

// A code read on this device, by the camera or from a picture.
async function readScannedOfflineCode(raw) {
  if (!offline || offline.step !== 'scan') return false;
  if (!raw) {
    setOfflineState('No QR code found in this picture. Take it closer, with the whole code in it.', false);
    return false;
  }
  const read = readOfflineCode(raw);
  if (!read) {
    setOfflineState('This is not a code for connecting without internet. Scan the one on the other device.', false);
    return false;
  }
  if (read.kind !== (offline.first ? 'answer' : 'offer')) {
    setOfflineState(offline.first
      ? 'This is a first device’s code. Scan the one the other device shows once it has scanned yours.'
      : 'This code is for the first device. Scan the code the first device shows.', false);
    return false;
  }
  setOfflineState('', null);

  if (offline.first) {
    const epoch = sessionEpoch;
    offline.step = 'connecting';
    stopQrCamera({ silent: true });
    renderExperience();
    let accepted = false;
    try { accepted = await link.acceptAnswer(read.description); } catch {}
    if (epoch === sessionEpoch && offline && !accepted && !link.transportOpen) {
      link.resetPeerLink();
      offlineAttemptFailed();
    }
    return true;
  }

  if (!activeRoomId) enterOfflineSession();
  if (read.passphrase && read.passphrase !== getLocalPassphrase() && passphraseInput) {
    passphraseInput.value = read.passphrase;
    onPassphraseChanged();
  }
  offline.offer = read.description;
  offline.answeredAt = Date.now();
  await makeOfflineAnswer();
  return true;
}

// An attempt that did not connect. A second device whose code the first one may still
// scan makes it again; otherwise the codes are swapped again.
function offlineAttemptFailed() {
  if (!offline) return;
  if (!offline.first && offline.step === 'code' && offline.offer
    && Date.now() - offline.answeredAt < OFFLINE_ANSWER_LIFE_MS) {
    addActivity('conn', 'This device’s code had not been used yet; made it again');
    makeOfflineAnswer();
    return;
  }
  addActivity('warn', 'Could not connect without the server');
  showNotice({ tone: 'warn', title: 'Could not connect to the other device', text: OFFLINE_FAILED_TEXT });
  restartOfflinePairing();
}

// After a drop, or an attempt that did not connect: the first device shows a fresh code,
// the second waits to read it.
function restartOfflinePairing() {
  if (!offline) return;
  if (offline.first) {
    showOfflineCode();
    return;
  }
  if (qrScan === OFFLINE_SCAN) stopQrCamera({ silent: true });
  offline.step = 'scan';
  offline.code = '';
  renderExperience();
}

// A browser that cannot describe its side of the connection cannot take part.
function failOffline() {
  cleanup();
  showNotice({
    tone: 'error',
    title: 'Could not make a code',
    text: 'This browser could not describe its side of the connection. Reload the page and try again.',
  });
}

async function leaveOfflinePairing() {
  if (!offline) return;
  clearNotice();
  if (!activeRoomId) {
    endOfflinePairing();
    syncNearby();
    renderExperience();
    return;
  }
  announceLeaving();
  await link.letGoodbyeLeave();
  cleanup();
}

function endOfflinePairing() {
  if (!offline) return;
  offline = null;
  if (qrScan === OFFLINE_SCAN) stopQrCamera({ silent: true });
  if (offlineQrCanvas) offlineQrCanvas.hidden = true;
  setOfflineState('', null);
}

function getOfflineGuide() {
  const { first, step } = offline;
  if (link.linkRecoveryActive) {
    const paused = link.outboundResumables.size + link.inboundPartials.size > 0;
    return {
      title: 'Connection lost. Swap codes again',
      detail: `${first
        ? 'Let the other device scan your new code, then scan the one it shows.'
        : 'Scan the first device’s new code, then let it scan the one this device shows.'} ${paused
        ? 'The transfer that was running continues from where it stopped.'
        : 'Keep this page open on both devices.'}`,
    };
  }
  if (step === 'preparing') return { title: 'Preparing the code…', detail: 'This takes a moment.' };
  if (step === 'scan') {
    return first
      ? { title: 'Scan the other device’s code', detail: 'It shows one once it has scanned yours.' }
      : { title: 'Scan the first device’s code', detail: 'Point this camera at it, or pick a photo of it.' };
  }
  if (first && step === 'code') return { title: 'Let the other device scan your code', detail: 'Then scan the code it shows in return.' };
  if (!first) return { title: 'Now let the first device scan this code', detail: 'The two connect as soon as it has.' };
  return {
    title: 'Connecting the two devices…',
    detail: link.connectSlow
      ? `This is taking longer than usual. ${OFFLINE_FAILED_TEXT.replace(' Then swap codes again.', '')}`
      : 'They are finding each other on this network. This takes a few seconds.',
  };
}

// The code card, from where the pairing stands.
function renderOffline() {
  const shown = !!offline && !link.transportOpen && offline.step !== '';
  if (E2E_STATE) {
    E2E_STATE.offline = offline
      ? { first: offline.first, step: offline.step, camera: offline.camera, code: offline.code }
      : null;
  }
  if (offlinePairCardEl) offlinePairCardEl.hidden = !shown;
  if (!shown) return;

  const { first, step, camera } = offline;
  const again = link.linkRecoveryActive;
  const stepNumber = (first ? step === 'code' || step === 'preparing' : step === 'scan') ? 1 : 2;
  const text = {
    eyebrow: `${again ? 'Connection lost' : 'Without internet'} · step ${stepNumber} of 2`,
    title: '',
    chip: '',
    copy: '',
    fine: '',
  };
  if (step === 'preparing') {
    text.title = first ? (again ? 'Your new code' : 'Your code') : 'This device’s code';
    text.chip = 'Preparing…';
    text.copy = 'Making this device’s code…';
  } else if (step === 'code') {
    text.title = first ? (again ? 'Your new code' : 'Your code') : 'This device’s code';
    text.chip = first ? 'Waiting for the other device' : 'Waiting for the first device';
    text.copy = first
      ? `On the other device, press ${again ? 'Scan a new code' : 'Scan a code'} and point its camera here.`
      : 'On the first device, press Scan their code and point its camera here.';
    text.fine = first
      ? 'The code works once, for this connection only. It carries the passphrase: show it only to the device you are connecting.'
      : 'The files go straight across this network. No server takes part in connecting.';
  } else if (step === 'scan') {
    text.title = first ? 'Scan their code' : (again ? 'Scan the first device’s new code' : 'Scan the first device’s code');
    text.chip = camera ? 'Camera on' : 'Camera off';
    text.copy = first
      ? 'Point this camera at the code the other device shows once it has scanned yours.'
      : 'Point this camera at the code on the first device.';
    text.fine = 'No camera, or it will not focus? Take a photo of the code and use QR from a picture.';
  } else {
    text.eyebrow = 'Without internet';
    text.title = 'Connecting…';
    text.chip = 'Connecting…';
    text.copy = 'The two devices are finding each other on this network. This takes a few seconds.';
  }
  if (offlinePairEyebrowEl) offlinePairEyebrowEl.textContent = text.eyebrow;
  if (offlinePairTitleEl) offlinePairTitleEl.textContent = text.title;
  if (offlinePairChipTextEl) offlinePairChipTextEl.textContent = text.chip;
  if (offlinePairCopyEl) offlinePairCopyEl.textContent = text.copy;
  if (offlinePairFineEl) {
    offlinePairFineEl.textContent = text.fine;
    offlinePairFineEl.hidden = !text.fine;
  }

  if (offlineQrCanvas) offlineQrCanvas.hidden = step !== 'code';
  if (offlineCameraEl && !(step === 'scan' && camera)) offlineCameraEl.hidden = true;
  if (offlinePairScanBtn) {
    const label = step === 'code' ? (first ? 'Scan their code' : 'Scan a new code') : 'Turn the camera on';
    offlinePairScanBtn.hidden = !(step === 'code' || (step === 'scan' && !camera));
    offlinePairScanBtn.textContent = label;
    // The first device's next step leads; the second device's is there if it is needed.
    offlinePairScanBtn.classList.toggle('btn-primary', first || step === 'scan');
  }
  if (offlinePairShowBtn) offlinePairShowBtn.hidden = !(first && step === 'scan');
  if (offlinePairImageBtn) offlinePairImageBtn.hidden = step !== 'scan';
}

if (offlineShowBtn) offlineShowBtn.onclick = () => { startOfflineAsFirst(); };
if (offlineScanBtn) offlineScanBtn.onclick = startOfflineAsSecond;
if (offlinePairScanBtn) {
  offlinePairScanBtn.onclick = () => {
    if (!offline) return;
    if (offline.step === 'code') {
      offline.step = 'scan';
      setOfflineState('', null);
      renderExperience();
    }
    if (offline.step === 'scan') startQrCameraScan(OFFLINE_SCAN);
  };
}
if (offlinePairShowBtn) {
  // Back to the code already shown: the other device may have read it.
  offlinePairShowBtn.onclick = () => {
    if (!offline || !offline.first || !offline.code) return;
    if (qrScan === OFFLINE_SCAN) stopQrCamera({ silent: true });
    offline.step = 'code';
    setOfflineState('', null);
    renderExperience();
  };
}
if (offlinePairImageBtn && offlinePairImageInput) {
  offlinePairImageBtn.onclick = () => {
    warmUpQrReader();
    offlinePairImageInput.click();
  };
  offlinePairImageInput.onchange = async () => {
    const file = offlinePairImageInput.files && offlinePairImageInput.files[0];
    offlinePairImageInput.value = '';
    if (file && offline && offline.step === 'scan') await scanQrFromImageFile(file, OFFLINE_SCAN);
  };
}
if (offlinePairCancelBtn) offlinePairCancelBtn.onclick = () => { leaveOfflinePairing(); };
window.addEventListener('online', () => renderExperience());
window.addEventListener('offline', () => renderExperience());

/* ---------- Cleanup ---------- */

function cleanup() {
  addActivity('conn', 'Session cleanup');
  sessionEpoch += 1;
  endOfflinePairing();
  if (E2E_STATE) E2E_STATE.linkBound = false;
  localReady = false;
  isInitiator = false;
  activeRoomId = null;
  activeRoomJoinKey = null;
  resetRoomAuthority();
  clearSignalingReconnect();
  if (E2E_STATE) {
    E2E_STATE.signalingConnected = false;
    E2E_STATE.transportOpen = false;
    E2E_STATE.peerReady = false;
    E2E_STATE.capabilitiesCompatible = false;
    E2E_STATE.compatibilityReason = 'Protocol negotiation pending';
    E2E_STATE.peerProtocolVersion = null;
    E2E_STATE.iceConnectionState = null;
    E2E_STATE.restartInFlight = false;
  }
  receiveDirHandle = null;
  receiveSinkMode = 'discard';
  hostJoinCode = null;
  typedJoinCode = null;
  hostLinkKey = null;
  inviteLinkKey = null;
  renderJoinCode();
  securityPromptShown = false;
  sessionFinishedTransfers = 0;
  liveTransferCount = 0;
  // Stage 41: what came in whole is handed over before the memory is given back; after a
  // quick exit, nothing is.
  endZipWork({ drop: quickExiting });
  releaseHeldDownloads();
  dropSeenOnce();
  // Stage 45: the screen stops being taken, and any screen watched here closes.
  stopScreen();
  for (const l of links) l.destroy();
  link = createPeerLink();
  links = [link];
  roomSeats = DEFAULT_ROOM_SEATS;
  hostKey = null;
  renderDevices();
  // The next session is not linkable to this one by its marker.
  localSessionToken = createFileId();
  resetOverallProgress();
  // Stage 41: a pause belongs to the session; the speed limit stays with the page.
  transfersPaused = false;
  releasePauseWaiters();
  renderPauseControl();

  if (ws) {
    // Its handlers see that it is no longer the live socket and stand down; an attempt
    // that was still connecting is settled that way instead of being left hanging.
    const socket = ws;
    ws = null;
    try { socket.close(); } catch {}
  }

  createRoomBtn.disabled = false;
  joinRoomBtn.disabled = false;
  disconnectBtn.disabled = true;

  // Files chosen for this session are not carried into the next one: whoever connects
  // next may be somebody else.
  setPendingOutboundEntries([], 'none');
  clearOutboundPickerValues();
  fileInput.value = '';
  if (sendWeightInput) sendWeightInput.value = '1';
  if (sendWeightValue) sendWeightValue.textContent = '1';
  if (transfersEl) {
    for (const el of [...awaited.keys()]) if (transfersEl.contains(el)) setAwaited(el);
    transfersEl.textContent = '';
  }
  updateSendButton();
  syncReceiveDestinationUI();
  if (passphraseInput) {
    passphraseInput.value = '';
    passphraseInput.type = 'password';
  }
  if (togglePassphraseBtn) {
    togglePassphraseBtn.textContent = 'Show';
    togglePassphraseBtn.setAttribute('aria-pressed', 'false');
  }
  if (roomJoinKeyInput) roomJoinKeyInput.value = '';
  if (invitePackageInput) invitePackageInput.value = '';
  resetInvitePackageState();
  resetQrPairingUi();
  if (sharePassphraseBtn) sharePassphraseBtn.disabled = true;
  if (includePassphraseLinkInput) includePassphraseLinkInput.checked = false;
  if (includeIceLinkInput) includeIceLinkInput.checked = false;
  iceServersOverride = null;
  iceServersInvalid = false;
  if (iceServersJsonInput) iceServersJsonInput.value = '';
  renderIceState();
  renderPeerState();
  setStatus('');
  if (E2E_STATE) E2E_STATE.lastInboundOutcome = '';
  if (E2E_STATE) E2E_STATE.invitePackageParseState = '';

  // Ensure join link no longer contains any prior secret-bearing params.
  updateJoinLink();
}

/* ---------- Events ---------- */

if (clearTransferLedgerBtn) {
  clearTransferLedgerBtn.onclick = () => {
    const result = clearTransferLedger();
    if (result.removed > 0 && result.activeKept > 0) {
      addActivity('status', `Transfer ledger cleared (${result.removed} settled removed, ${result.activeKept} active retained)`);
    } else if (result.removed > 0) {
      addActivity('status', `Transfer ledger cleared (${result.removed} settled removed)`);
    } else if (result.activeKept > 0) {
      addActivity('status', `Transfer ledger unchanged (${result.activeKept} active in-flight)`);
    } else {
      addActivity('status', 'Transfer ledger already empty');
    }
  };
}

if (clearActivityBtn) {
  clearActivityBtn.onclick = () => {
    clearActivityTimeline();
    addActivity('status', 'Activity timeline cleared');
  };
}

if (activitySearchInput) {
  activitySearchInput.oninput = () => {
    renderActivityTimeline();
  };
}

const activityKindInputs = [
  activityKindConnInput,
  activityKindTransferInput,
  activityKindReceiptInput,
  activityKindWarnInput,
  activityKindStatusInput,
].filter(Boolean);

for (let i = 0; i < activityKindInputs.length; i++) {
  activityKindInputs[i].onchange = () => {
    renderActivityTimeline();
  };
}

if (activityKindsAllBtn) {
  activityKindsAllBtn.onclick = () => {
    for (let i = 0; i < activityKindInputs.length; i++) {
      activityKindInputs[i].checked = true;
    }
    renderActivityTimeline();
  };
}

if (activityKindsNoneBtn) {
  activityKindsNoneBtn.onclick = () => {
    for (let i = 0; i < activityKindInputs.length; i++) {
      activityKindInputs[i].checked = false;
    }
    renderActivityTimeline();
  };
}

if (copyActivityBtn) {
  copyActivityBtn.onclick = async () => {
    const visible = getVisibleActivityEntries();
    if (visible.length < 1) {
      setStatus('No visible activity to copy');
      return;
    }

    const text = buildActivityExportText(visible);
    if (!text) {
      setStatus('No visible activity to copy');
      return;
    }

    try {
      const ok = await copyText(text);
      const n = visible.length;
      setStatus(ok ? (n === 1 ? 'Copied 1 activity line' : `Copied ${n} activity lines`) : 'Copy failed');
    } catch {
      setStatus('Copy failed');
    }
  };
}

if (downloadActivityTxtBtn) {
  downloadActivityTxtBtn.onclick = () => {
    const visible = getVisibleActivityEntries();
    if (visible.length < 1) {
      setStatus('No visible activity to download');
      return;
    }

    const text = buildActivityExportText(visible);
    if (!text) {
      setStatus('No visible activity to download');
      return;
    }

    const filename = `${buildActivityFileBaseName()}.txt`;
    const ok = downloadTextFile(filename, `${text}\n`, 'text/plain;charset=utf-8');
    const n = visible.length;
    setStatus(ok ? (n === 1 ? 'Downloaded 1 activity line as TXT' : `Downloaded ${n} activity lines as TXT`) : 'Download failed');
  };
}

if (downloadActivityJsonBtn) {
  downloadActivityJsonBtn.onclick = () => {
    const visible = getVisibleActivityEntries();
    if (visible.length < 1) {
      setStatus('No visible activity to download');
      return;
    }

    const text = buildActivityExportJson(visible);
    if (!text) {
      setStatus('No visible activity to download');
      return;
    }

    const filename = `${buildActivityFileBaseName()}.json`;
    const ok = downloadTextFile(filename, `${text}\n`, 'application/json;charset=utf-8');
    const n = visible.length;
    setStatus(ok ? (n === 1 ? 'Downloaded 1 activity line as JSON' : `Downloaded ${n} activity lines as JSON`) : 'Download failed');
  };
}

for (let i = 0; i < openDashboardEls.length; i++) {
  openDashboardEls[i].addEventListener('click', (event) => {
    event.preventDefault();
    requestDashboardView();
  });
}

for (let i = 0; i < returnLandingEls.length; i++) {
  returnLandingEls[i].addEventListener('click', (event) => {
    event.preventDefault();
    requestLandingView();
  });
}

window.addEventListener('ephera:open-dashboard', (event) => {
  requestDashboardView();
  // "Join with a code" on the landing page: straight to where the code is typed.
  if (event.detail && event.detail.join && joinCodeInput) {
    joinCodeInput.scrollIntoView({ block: 'center' });
    joinCodeInput.focus({ preventScroll: true });
  }
});

window.addEventListener('ephera:return-landing', () => {
  requestLandingView();
});

// "Install app" appears only while the browser offers to install Ephera (preloader-boot.js
// keeps that offer); pressing it opens the browser's own dialog.
const installAppBtn = document.getElementById('install-app');
function renderInstallOffer() {
  if (!installAppBtn) return;
  const install = window.__epheraInstall;
  installAppBtn.hidden = !(install && install.available());
}
if (installAppBtn) {
  installAppBtn.addEventListener('click', () => {
    const install = window.__epheraInstall;
    if (install) install.prompt();
  });
  window.addEventListener('ephera:install-offer', renderInstallOffer);
  renderInstallOffer();
}

function handleFileSelectionChange() {
  const entries = buildOutboundEntriesFromInput(fileInput && fileInput.files ? fileInput.files : [], {
    preferRelativePath: false,
  });
  setPendingOutboundEntries(entries, 'files');
  if (folderInput) {
    try { folderInput.value = ''; } catch {}
  }
  updateSendButton();
}

function handleFolderSelectionChange() {
  const supportsFolderUpload = detectSenderFolderUploadCapable();
  const entries = buildOutboundEntriesFromInput(folderInput && folderInput.files ? folderInput.files : [], {
    preferRelativePath: supportsFolderUpload,
  });
  const source = inferOutboundSource(entries);
  setPendingOutboundEntries(entries, source);

  if (!supportsFolderUpload && entries.length > 0) {
    setStatus('This browser does not say which folder they are in, so they go as single files');
  } else if (supportsFolderUpload && source !== 'folder' && entries.length > 0) {
    setStatus('This browser does not say which folder they are in, so they go as single files');
  }

  if (fileInput) {
    try { fileInput.value = ''; } catch {}
  }
  updateSendButton();
}

function isFileDragEvent(event) {
  const dt = event && event.dataTransfer;
  if (!dt) return false;
  const types = Array.from(dt.types || []);
  return types.includes('Files');
}

// Files dropped anywhere on the page go to the send list while the send box is on screen, as
// if dropped on it. Any other file drop is refused: one the page does not cancel makes the
// browser open the file in Ephera's place, which would end the session.
function canTakeDroppedFiles() {
  return !!sendDropzoneEl && sendDropzoneEl.getClientRects().length > 0;
}

function setFilesDraggedOver(over) {
  if (over === filesDraggedOver) return;
  filesDraggedOver = over;
  renderSendDropzone();
}

// The drag is over the page while an element it entered is still there and not yet left. An
// element replaced under the pointer never gets its dragleave, so those are let go.
function handleFileDrag(event) {
  if (!isFileDragEvent(event)) return;
  const take = canTakeDroppedFiles();
  if (event.type === 'dragleave') {
    fileDragTargets.delete(event.target);
  } else {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = take ? 'copy' : 'none';
    fileDragTargets.add(event.target);
  }
  for (const target of fileDragTargets) {
    if (!target.isConnected) fileDragTargets.delete(target);
  }
  setFilesDraggedOver(take && fileDragTargets.size > 0);
}

function endFileDrag() {
  fileDragTargets.clear();
  setFilesDraggedOver(false);
}

async function handleSendDrop(event) {
  if (!isFileDragEvent(event)) return;
  event.preventDefault();
  endFileDrag();
  if (!canTakeDroppedFiles()) return;

  let entries = [];
  try {
    entries = await buildOutboundEntriesFromDataTransfer(event.dataTransfer);
  } catch {
    entries = [];
  }

  if (!Array.isArray(entries) || entries.length < 1) {
    setStatus('Nothing there that can be sent. Use Choose files or Choose a folder.');
    return;
  }

  clearOutboundPickerValues();
  const source = inferOutboundSource(entries);
  setPendingOutboundEntries(entries, source);
  updateSendButton();

  const added = `${source === 'folder' ? 'Added a folder by dropping' : 'Added by dropping'}: ${countOf(entries.length, 'file')}`;
  addActivity('transfer', added);
  setStatus(added);
}

// Stage 32: a message travels like a small file marked as text and is shown on the other
// device, whatever it chose for files. It does not wait for a free file slot.
function getMessageGateState(text) {
  const bytes = _enc.encode(text).byteLength;
  const gate = getPageSendGate({ text: true, view: !!(messageOnceInput && messageOnceInput.checked) });
  if (!gate.enabled) return { enabled: false, reason: gate.reason, bytes };
  if (!text.trim()) return { enabled: false, idle: true, reason: 'Type a message or paste a link', bytes };
  if (bytes > TEXT_MAX_BYTES) {
    return { enabled: false, reason: `Too long for a message (${formatBytes(bytes)}): send it as a file`, bytes };
  }
  return { enabled: true, reason: '', bytes };
}

function renderMessageComposer() {
  if (!messageInputEl || !sendMessageBtn) return;
  const gate = getMessageGateState(messageInputEl.value);
  sendMessageBtn.disabled = !gate.enabled;
  // What is in the way, once there is something to send.
  if (messageHintEl) messageHintEl.textContent = gate.enabled || gate.idle ? '' : gate.reason;
}

async function sendMessage() {
  if (!messageInputEl) return;
  const text = messageInputEl.value;
  const gate = getMessageGateState(text);
  if (!gate.enabled) {
    if (gate.reason) setStatus(gate.reason);
    return;
  }
  // Stage 38: to be read once, and then gone.
  const once = !!(messageOnceInput && messageOnceInput.checked);
  messageInputEl.value = '';
  renderMessageComposer();
  const targets = sendTargets();
  const ledgerEntry = createTransferLedgerEntry({
    direction: 'out',
    source: 'text',
    count: targets.length,
    totalBytes: gate.bytes * targets.length,
    title: once ? 'Message to read once' : 'Message',
    detail: 'Sending a message',
  });
  const file = new File([text], 'Message', { type: 'text/plain' });
  // A higher weight takes it past files already moving.
  await Promise.all(targets.map((l) => l.startOutboundTransfer({ file }, {
    weight: 8,
    keying: l.linkKeying(),
    ledgerTransfer: createTransferLedgerTransfer(ledgerEntry, {
      title: once ? 'Message to read once' : 'Message',
      totalBytes: gate.bytes,
      state: 'queued',
    }),
    text,
    once,
  })));
}

// The message is one web address and nothing else: offer to open it.
function readSingleLink(text) {
  const value = text.trim();
  if (!/^https?:\/\/\S+$/i.test(value)) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

function showReceivedMessage(row, text) {
  tellArrival('message');
  row.setAwaited('A message arrived');
  row.setMessage(text);
  row.setStatus('Received');
  // Replaces the line about where an arriving file goes, set before this was known.
  row.setOutcome('Shown only here and never saved: it is gone when this tab is closed.', { ok: true });
  const actions = [{
    label: 'Copy',
    title: 'Copy the message',
    onClick: () => {
      copyText(text).then((ok) => { if (ok) row.setStatus('Copied'); }).catch(() => {});
    },
  }];
  const link = readSingleLink(text);
  if (link) {
    actions.push({
      label: 'Open link',
      title: `Open ${link} in a new tab`,
      onClick: () => window.open(link, '_blank', 'noopener,noreferrer'),
    });
  }
  row.setActions(actions);
}

// Pasted files (a screenshot, files copied in a file manager) are chosen as if dropped;
// pasted text outside a text field goes into the message box.
function handlePaste(event) {
  if (!anyLinkOpen() || !event.clipboardData) return;
  const target = event.target instanceof Element ? event.target : null;
  const inField = !!(target && target.closest('input, textarea, [contenteditable]'));
  const files = Array.from(event.clipboardData.files || []);
  if (files.length > 0) {
    if (inField && target !== messageInputEl) return;
    event.preventDefault();
    const entries = buildOutboundEntriesFromInput(files, { preferRelativePath: false });
    clearOutboundPickerValues();
    setPendingOutboundEntries(entries, 'files');
    updateSendButton();
    setStatus(entries.length === 1 ? 'Pasted 1 file: press Send' : `Pasted ${entries.length} files: press Send`);
    return;
  }
  if (inField || !messageInputEl) return;
  const text = event.clipboardData.getData('text/plain');
  if (!text) return;
  event.preventDefault();
  messageInputEl.value = text;
  messageInputEl.focus();
  renderMessageComposer();
}

if (messageInputEl) {
  messageInputEl.addEventListener('input', renderMessageComposer);
  messageInputEl.addEventListener('keydown', (event) => {
    // Ctrl+Enter or Cmd+Enter sends; Enter alone starts a new line.
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      sendMessage();
    }
  });
}
if (sendMessageBtn) sendMessageBtn.onclick = () => { sendMessage(); };
if (messageOnceInput) messageOnceInput.onchange = renderMessageComposer;
document.addEventListener('paste', handlePaste);

// Stage 32: devices on the same network, while the first screen is open (client/nearby.js).
const DEVICE_WORDS = { phone: 'Phone', tablet: 'Tablet', computer: 'Computer' };

function nearbyWanted() {
  return !!(!nearbyHeldForStartUp && !noteFromLink && dashboardRequested && !activeRoomId && !ws && !roomEntryInFlight && !offline
    && (!nearbyVisibleEl || nearbyVisibleEl.checked));
}

function syncNearby() {
  const asking = nearby.state.asking;
  // A room being handed over keeps the connection until it has gone.
  if (nearbyWanted() || (asking && asking.accepted)) nearby.start();
  else nearby.stop();
}

function renderNearby(state) {
  if (!nearbyStatusEl || !nearbyListEl) return;
  let status;
  if (nearbyVisibleEl && !nearbyVisibleEl.checked) {
    status = 'Hidden: devices on this network cannot see this one, and it does not look for them.';
  } else if (state.unavailable) {
    // Stage 46: this device comes through Tor (client/nearby.js).
    status = state.unavailable === 'tor'
      ? 'Not shown through Tor: everyone on Tor shares a few addresses with strangers, so Ephera cannot tell which devices are near you. Use an invite link or a code instead.'
      : 'Nearby devices are not available here. Use an invite link or a code instead.';
  } else if (!state.on) {
    status = 'Looking for devices on this network…';
  } else if (state.asking) {
    status = state.asking.accepted
      ? `${state.asking.name} accepted. Connecting…`
      : `Waiting for ${state.asking.name} to answer…`;
  } else {
    status = state.self ? `This device appears as ${state.self.name}.` : '';
    if (state.peers.length === 0) status += ' No other device here yet: open Ephera on it, on the same Wi\u2011Fi.';
  }
  nearbyStatusEl.textContent = `${state.note} ${status}`.trim();

  const asked = state.asked;
  if (nearbyRequestEl) nearbyRequestEl.hidden = !asked;
  if (asked) {
    nearbyRequestTextEl.textContent = asked.accepted
      ? `Connecting to ${asked.name}…`
      : `${asked.name} (${DEVICE_WORDS[asked.device].toLowerCase()}) wants to connect.`;
    nearbyAcceptBtn.hidden = asked.accepted;
    nearbyDeclineBtn.hidden = asked.accepted;
  }
  setAwaited(nearbyRequestEl, asked && !asked.accepted ? 'A device wants to connect' : '', { answer: true });

  const busy = !!(state.asking || state.asked);
  nearbyListEl.replaceChildren(...state.peers.map((peer) => {
    const waiting = !!(state.asking && state.asking.id === peer.id);
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn nearby-device';
    button.dataset.id = peer.id;
    button.disabled = busy;
    const name = document.createElement('span');
    name.translate = false;
    name.textContent = peer.name;
    const kind = document.createElement('span');
    kind.className = 'nearby-device-kind';
    kind.textContent = waiting ? 'Waiting for an answer…' : DEVICE_WORDS[peer.device];
    button.append(name, kind);
    item.append(button);
    if (waiting && !state.asking.accepted) {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'btn btn-quiet';
      cancel.dataset.cancel = '';
      cancel.textContent = 'Cancel';
      item.append(cancel);
    }
    return item;
  }));

  if (E2E_STATE) {
    E2E_STATE.nearby = {
      on: state.on,
      self: state.self ? state.self.name : '',
      peers: state.peers.map((p) => p.name),
      asking: state.asking ? state.asking.name : '',
      asked: asked ? asked.name : '',
      note: state.note,
    };
  }
}

function clearPassphraseForNearby() {
  if (passphraseInput && passphraseInput.value) {
    passphraseInput.value = '';
    onPassphraseChanged();
  }
}

// The device asked has said yes: make a fresh room and hand it over.
async function startNearbyRoom() {
  if (roomIdInput) roomIdInput.value = '';
  if (roomJoinKeyInput) roomJoinKeyInput.value = '';
  clearPassphraseForNearby();
  const room = await createRoom({ generatePassphrase: false, joinCode: false, linkKey: false });
  if (room) nearby.handOver(room.roomId, room.roomJoinKey);
  else nearby.withdraw();
  syncNearby();
}

async function joinNearbyRoom({ roomId, roomJoinKey }) {
  if (roomIdInput) roomIdInput.value = roomId;
  if (roomJoinKeyInput) roomJoinKeyInput.value = roomJoinKey;
  inviteLinkKey = null;
  clearPassphraseForNearby();
  await joinRoom();
}

if (nearbyListEl) {
  nearbyListEl.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest('[data-cancel]')) {
      nearby.withdraw();
      return;
    }
    const device = target.closest('button[data-id]');
    if (device) nearby.ask(device.dataset.id);
  });
}
if (nearbyAcceptBtn) nearbyAcceptBtn.onclick = () => nearby.answer(true);
if (nearbyDeclineBtn) nearbyDeclineBtn.onclick = () => nearby.answer(false);
if (nearbyVisibleEl) {
  nearbyVisibleEl.onchange = () => {
    syncNearby();
    renderNearby(nearby.state);
  };
}

if (fileInput) fileInput.onchange = handleFileSelectionChange;
if (folderInput) folderInput.onchange = handleFolderSelectionChange;

if (pickSendFolderBtn) {
  pickSendFolderBtn.onclick = () => {
    if (!folderInput || !detectSenderFolderUploadCapable()) {
      setStatus('This browser cannot choose a folder');
      return;
    }
    try { folderInput.click(); } catch {}
  };
}

for (const type of ['dragenter', 'dragover', 'dragleave']) document.addEventListener(type, handleFileDrag);
document.addEventListener('drop', (event) => {
  void handleSendDrop(event);
});
// A drag that left from a replaced element sends its dragleave there, out of the page's reach.
// No pointer moves during a drag, so one moving over the page means the drag is over.
document.addEventListener('pointermove', () => {
  if (filesDraggedOver) endFileDrag();
}, { passive: true });

if (sendDropzoneEl) {
  sendDropzoneEl.addEventListener('click', () => {
    if (!fileInput) return;
    try { fileInput.click(); } catch {}
  });
  sendDropzoneEl.addEventListener('keydown', (event) => {
    const key = String(event && event.key ? event.key : '');
    if (key !== 'Enter' && key !== ' ') return;
    event.preventDefault();
    if (!fileInput) return;
    try { fileInput.click(); } catch {}
  });
}

if (rotateRoomKeyBtn) {
  rotateRoomKeyBtn.onclick = () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setStatus('Signaling not connected');
      return;
    }
    if (!activeRoomId) {
      setStatus('Not in a room');
      return;
    }
    if (!isLocalRoomOwner()) {
      setStatus('Owner privileges required');
      return;
    }

    const nextCandidate = sanitizeRoomJoinKey(roomJoinKeyInput ? roomJoinKeyInput.value : '');
    const payload = { type: 'rotate-room-join-key' };
    if (nextCandidate && nextCandidate !== activeRoomJoinKey) {
      payload.roomJoinKey = nextCandidate;
    }

    try {
      ws.send(JSON.stringify(payload));
      setStatus('Requested room auth key rotation');
    } catch {
      setStatus('Failed to rotate room auth key');
    }
  };
}

if (closeRoomBtn) {
  closeRoomBtn.onclick = () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setStatus('Signaling not connected');
      return;
    }
    if (!activeRoomId) {
      setStatus('Not in a room');
      return;
    }
    if (!isLocalRoomOwner()) {
      setStatus('Owner privileges required');
      return;
    }

    try {
      ws.send(JSON.stringify({ type: 'close-room' }));
      setStatus('Requested room close');
    } catch {
      setStatus('Failed to close room');
    }
  };
}

function handleRoomFailure(err, { creating = false, code = false } = {}) {
  const message = err && err.message ? err.message : (creating ? 'create room failed' : 'join room failed');
  setStatus(message);
  showNotice({ tone: 'error', ...describeRoomFailure(message, { creating, code }) });
  // The "invite read" confirmation would contradict the failure above it.
  resetInvitePackageState();
  if (E2E_STATE) E2E_STATE.error = message;
  renderPeerState();
  updateSendButton();
}

/**
 * Creating or joining a room takes a moment, and a second press during it (or a press
 * while an invite link is already joining by itself) would open a second signaling
 * socket. That socket takes the other seat in the room and the two devices never meet.
 */
function beginRoomEntry() {
  if (roomEntryInFlight || activeRoomId || ws || offline) return false;
  roomEntryInFlight = true;
  return true;
}

// Returns the room, or null. Nearby devices make one without a passphrase: neither side
// could have typed it, and the security code shows that nobody is in between. Nor do they
// need a join code.
async function createRoom({ generatePassphrase = true, joinCode = true, linkKey = true } = {}) {
  if (!beginRoomEntry()) return null;
  clearNotice();
  try { await RUNTIME_CONFIG_READY; } catch {}
  if (hidingNeedsRelay()) {
    roomEntryInFlight = false;
    return null;
  }

  let roomId = roomIdInput.value.trim();
  if (!roomId) {
    roomId = generateRoomId();
    roomIdInput.value = roomId;
  }

  let roomJoinKey = sanitizeRoomJoinKey(roomJoinKeyInput ? roomJoinKeyInput.value : '');
  if (!roomJoinKey && roomJoinKeyInput) {
    roomJoinKey = generateRoomJoinKey();
    roomJoinKeyInput.value = roomJoinKey;
  }
  activeRoomJoinKey = roomJoinKey || null;
  // Stage 38: the room's links carry a secret of their own (buildJoinLink).
  if (linkKey && !hostLinkKey) hostLinkKey = generateLinkKey();
  updateJoinLink();

  let autoGenerated = false;
  if (generatePassphrase && !getLocalPassphrase() && passphraseInput) {
    passphraseInput.value = generateEphemeralPassphrase();
    onPassphraseChanged();
    autoGenerated = true;
  }

  try {
    await connectSignaling(roomId, true, roomJoinKey);
    createRoomBtn.disabled = true;
    joinRoomBtn.disabled = true;
    disconnectBtn.disabled = false;
    setStatus(autoGenerated
      ? 'Room made. Share the invite, then wait for the other device to connect.'
      : 'Room made. Waiting for the other device to connect.');
    if (E2E_STATE) E2E_STATE.signaling = 'room-created';
    // There is now an invite to show: fetch what draws its QR code, so that pressing
    // "Show QR code" does not have to wait for it.
    ensureQrGenerator().catch(() => {});
    if (joinCode) requestJoinCode();
    return { roomId, roomJoinKey };
  } catch (err) {
    if (!(err && err.superseded)) handleRoomFailure(err, { creating: true });
    return null;
  } finally {
    roomEntryInFlight = false;
  }
}

async function joinRoom() {
  if (!beginRoomEntry()) return;
  try {
    clearNotice();
    try { await RUNTIME_CONFIG_READY; } catch {}
    if (hidingNeedsRelay()) return;

    const roomId = roomIdInput.value.trim();
    if (!roomId) {
      setStatus('Room ID required to join');
      return;
    }
    const roomJoinKey = sanitizeRoomJoinKey(roomJoinKeyInput ? roomJoinKeyInput.value : '');
    if (!roomJoinKey) {
      setStatus('Room auth key required to join');
      showNotice({
        tone: 'error',
        title: 'That invite is missing its join key',
        text: 'Paste the complete invite or link exactly as it was sent, then join again.',
      });
      return;
    }
    activeRoomJoinKey = roomJoinKey;

    await connectSignaling(roomId, false, roomJoinKey);
    enteredRoomAsGuest();
  } catch (err) {
    if (!(err && err.superseded)) handleRoomFailure(err, { creating: false });
  } finally {
    roomEntryInFlight = false;
  }
}

function enteredRoomAsGuest() {
  createRoomBtn.disabled = true;
  joinRoomBtn.disabled = true;
  disconnectBtn.disabled = false;
  setStatus('Joined the room. Waiting for the other device…');
  if (E2E_STATE) E2E_STATE.signaling = 'room-joined';

  // E2E automation: signal "ready" without requiring a folder picker.
  if (IS_E2E && E2E_AUTO_READY) {
    localReady = true;
    for (const l of links) l.sendReadySignal();
    renderPeerState();
    syncReceiveDestinationUI();
  }
}

const JOIN_CODE_HINTS = {
  empty: 'Type the join code shown on the other device.',
  'not-a-code': 'A join code is a row of digits, like 427 913 802. Check that none is missing.',
  typo: 'One of the digits looks wrong. Check the code with the other device.',
};

function setJoinCodeState(text, ok) {
  if (!joinCodeStateEl) return;
  joinCodeStateEl.textContent = text || '';
  joinCodeStateEl.classList.toggle('is-ok', !!ok);
  joinCodeStateEl.classList.toggle('is-warn', !ok);
}

// Stage 33: enter the room a join code names. Only its room number goes to the server;
// the whole code stays here until the two devices have checked it against each other.
async function joinWithCode(text, hint = setJoinCodeState) {
  const read = readJoinCode(text);
  if (!read.ok) {
    hint(JOIN_CODE_HINTS[read.reason], false);
    return;
  }
  if (joinCodesUsable !== true) {
    hint('This browser cannot check join codes. Update it, or use the invite link or QR code.', false);
    return;
  }
  if (!beginRoomEntry()) return;
  try {
    clearNotice();
    hint('', true);
    try { await RUNTIME_CONFIG_READY; } catch {}
    if (hidingNeedsRelay()) return;
    // A code is all this connection is checked with.
    inviteLinkKey = null;
    typedJoinCode = read.code;
    await connectSignaling(null, false, null, read.nameplate);
    enteredRoomAsGuest();
  } catch (err) {
    typedJoinCode = null;
    if (!(err && err.superseded)) handleRoomFailure(err, { code: true });
  } finally {
    roomEntryInFlight = false;
  }
}

if (joinWithCodeBtn) {
  joinWithCodeBtn.onclick = () => { joinWithCode(joinCodeInput ? joinCodeInput.value : ''); };
}

if (joinCodeInput) {
  joinCodeInput.oninput = () => setJoinCodeState('', true);
  joinCodeInput.onkeydown = (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    joinWithCode(joinCodeInput.value);
  };
}

if (newJoinCodeBtn) {
  newJoinCodeBtn.onclick = () => requestJoinCode();
}

createRoomBtn.onclick = () => { createRoom(); };
joinRoomBtn.onclick = () => { joinRoom(); };

// Tell the other device this is a goodbye, so it does not wait for this one to come back
// (Stage 26). Best effort: the socket is closed right after.
function announceLeaving() {
  if (offline) {
    link.sendLeaving();
    return;
  }
  try {
    if (activeRoomId && ws && ws.readyState === WebSocket.OPEN) {
      sendApp('ready', { value: false, cryptoMode: getLocalCryptoMode(), leaving: true });
    }
  } catch {}
}

if (addDeviceBtn) addDeviceBtn.onclick = addDevice;
if (withdrawSeatBtn) withdrawSeatBtn.onclick = withdrawSeat;

disconnectBtn.onclick = async () => {
  clearNotice();
  announceLeaving();
  // Without the server, the goodbye travels on the connection about to be closed.
  if (offline) await link.letGoodbyeLeave();
  cleanup();
};
sendFileBtn.onclick = sendSelectedFile;

/* ---------- Quick exit (Stage 40) ----------
 *
 * For when someone else comes to the screen. One press, or Esc twice, blanks the page at
 * once, says goodbye to the room and puts an empty page in this one's place in the tab's
 * history, so Back does not return to it. Nothing is asked first: a transfer under way is
 * dropped. Ephera keeps nothing, so nothing is left behind to clear; the browser's own list
 * of sites visited is the browser's.
 */
const quickExitBtn = document.getElementById('quick-exit');
const QUICK_EXIT_ESC_MS = 700;
let quickExiting = false;
let lastEscape = -Infinity;

async function quickExit() {
  if (quickExiting) return;
  quickExiting = true;
  document.body.hidden = true;
  try {
    announceLeaving();
    if (offline) await link.letGoodbyeLeave();
    cleanup();
    forgetSealed();
  } catch {}
  location.replace('about:blank');
}

if (quickExitBtn) quickExitBtn.onclick = quickExit;
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.repeat || event.isComposing) return;
  // An Esc that closed something was for that.
  if (event.defaultPrevented) {
    lastEscape = -Infinity;
    return;
  }
  if (event.timeStamp - lastEscape < QUICK_EXIT_ESC_MS) quickExit();
  else lastEscape = event.timeStamp;
});

// Closing or reloading mid-transfer loses the transfer for good, so ask first; the same for a
// file being sealed or opened (Stage 45), and a live call (Stage 46). The teardown itself runs on pagehide, i.e. only once
// the page really goes.
window.addEventListener('beforeunload', (event) => {
  if (quickExiting) return;
  if (!hasLiveTransfers() && !(sealSheet && sealSheet.busy) && !callIsLive()
    && !links.some((l) => l.outboundResumables.size > 0 || l.inboundPartials.size > 0)) return;
  event.preventDefault();
  // Legacy browsers need a return value to show their own generic prompt.
  event.returnValue = '';
});
// Also covers pages parked in the back/forward cache: they could otherwise be
// restored showing a session whose sockets are long dead.
window.addEventListener('pagehide', () => {
  // Nothing held by this page can be continued once it is gone.
  announceLeaving();
  cleanup();
  forgetSealed();
});

// Stage 45: a sealed file's words, and whatever the sheet held, go with the page. They do not
// belong to a session, so a session ending leaves them be. So do a sealed note's (Stage 46).
function forgetSealed() {
  if (sealSheet) sealSheet.close();
  if (noteSheet) noteSheet.close();
}

/* ---------- Forgets on its own (Stage 38) ----------
 *
 * A page left open is a page anybody can read. After IDLE_FORGET_MS without a touch, a
 * click or a key, Ephera warns; IDLE_WARN_MS later it leaves the session and clears all it
 * showed: transfers, messages, the activity log and the transfer list. Never while anything
 * is being sent or received. A page the phone put to sleep is judged when it wakes, so coming
 * back to it after long enough finds it already clear.
 */
const IDLE_FORGET_MS = 10 * 60 * 1000;
const IDLE_WARN_MS = 60 * 1000;
let lastUse = Date.now();
let idleTouched = false;
let idleWarned = false;
let forgetting = false;

function idleTimes() {
  const t = IS_E2E ? window.__e2eIdle : null;
  return t && Number.isFinite(t.idleMs) && Number.isFinite(t.warnMs) ? t : { idleMs: IDLE_FORGET_MS, warnMs: IDLE_WARN_MS };
}

// Anything on its way, or waiting to continue, counts as use.
function idleBusy() {
  return hasLiveTransfers() || anyLinkRecovering() || screenBusy() || !!call || callStarting
    || !!(sealSheet && sealSheet.busy) || !!(noteSheet && noteSheet.busy) || links.some((l) => l.outboundResumables.size > 0 || l.inboundPartials.size > 0);
}

// A page that never had a session or a file has nothing to forget.
function somethingToForget() {
  if (activeRoomId || offline || messageInputEl.value || (sealSheet && sealSheet.isOpen) || (noteSheet && noteSheet.isOpen)
    || (Array.isArray(pendingOutboundEntries) && pendingOutboundEntries.length > 0)) idleTouched = true;
  return idleTouched;
}

// Once the warning shows, moving the pointer towards it is not enough: it takes a click, a
// key, a touch or a scroll, so that the warning cannot vanish on the way to its button.
function markUse(event) {
  if (idleWarned && event && event.type === 'pointermove') return;
  lastUse = Date.now();
  if (idleWarned) hideIdleWarning();
}

function hideIdleWarning() {
  idleWarned = false;
  if (idleWarningEl) idleWarningEl.hidden = true;
  if (E2E_STATE) E2E_STATE.idleWarning = false;
}

function showIdleWarning(seconds) {
  if (idleWarningTextEl) {
    idleWarningTextEl.textContent = `Nobody has used this page for a while. To leave nothing behind, Ephera clears it in ${seconds} second${seconds === 1 ? '' : 's'}.`;
  }
  if (!idleWarned && idleWarningEl) idleWarningEl.hidden = false;
  idleWarned = true;
  if (E2E_STATE) E2E_STATE.idleWarning = true;
}

function idleTick() {
  if (forgetting) return;
  const now = Date.now();
  if (!somethingToForget() || idleBusy()) {
    lastUse = now;
    if (idleWarned) hideIdleWarning();
    return;
  }
  const { idleMs, warnMs } = idleTimes();
  const idle = now - lastUse;
  if (idle >= idleMs + warnMs) forgetEverything();
  else if (idle >= idleMs) showIdleWarning(Math.max(1, Math.ceil((idleMs + warnMs - idle) / 1000)));
}

async function forgetEverything() {
  forgetting = true;
  hideIdleWarning();
  try {
    announceLeaving();
    if (offline) await link.letGoodbyeLeave();
    cleanup();
    forgetSealed();
    messageInputEl.value = '';
    renderMessageComposer();
    clearTransferLedger();
    clearActivityTimeline();
    showNotice({
      tone: 'info',
      title: 'Cleared because nobody was using it',
      text: 'Ephera left the session and cleared this page: transfers, messages and the activity log. Nothing of it is kept anywhere.',
    });
    // Whoever comes back finds that said first.
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (E2E_STATE) E2E_STATE.forgotten = (E2E_STATE.forgotten || 0) + 1;
  } finally {
    idleTouched = false;
    lastUse = Date.now();
    forgetting = false;
  }
}

for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart']) {
  document.addEventListener(type, markUse, { capture: true, passive: true });
}
// Coming back to the page is not using it: what was left too long is cleared at once.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) idleTick();
});
if (idleKeepBtn) idleKeepBtn.onclick = markUse;
setInterval(idleTick, 1000);

if (sendWeightInput && sendWeightValue) {
  sendWeightInput.oninput = () => {
    sendWeightValue.textContent = String(sendWeightInput.value);
  };
}

if (roomIdInput) {
  roomIdInput.oninput = () => {
    updateJoinLink();
  };
}

if (roomJoinKeyInput) {
  roomJoinKeyInput.oninput = () => {
    updateJoinLink();
  };
}

if (invitePackageInput) {
  invitePackageInput.oninput = () => {
    resetInvitePackageState();
    if (E2E_STATE) E2E_STATE.invitePackageParseState = 'pending';
  };
}

if (generateRoomIdBtn && roomIdInput) {
  generateRoomIdBtn.onclick = () => {
    roomIdInput.value = generateRoomId();
    updateJoinLink();
  };
}

if (generateRoomJoinKeyBtn && roomJoinKeyInput) {
  generateRoomJoinKeyBtn.onclick = () => {
    roomJoinKeyInput.value = generateRoomJoinKey();
    updateJoinLink();
  };
}

if (launchpadHostBtn) {
  launchpadHostBtn.onclick = () => {
    if (roomEntryInFlight) return;
    if (createRoomBtn.disabled || activeRoomId || link.transportOpen || (ws && ws.readyState === WebSocket.OPEN)) {
      setStatus('Already in a room. Leave it first to start another.');
      return;
    }

    // The one-click path always mints a brand-new room. Reusing the ID of an
    // earlier session could collide with a room the other device still holds.
    // (Typed values are honoured by "Create with these values" under Advanced.)
    if (roomIdInput) roomIdInput.value = generateRoomId();
    if (roomJoinKeyInput) roomJoinKeyInput.value = generateRoomJoinKey();
    updateJoinLink();
    createRoomBtn.click();
  };
}

if (launchpadJoinBtn) {
  launchpadJoinBtn.onclick = () => {
    if (roomEntryInFlight) return;
    if (joinRoomBtn.disabled || activeRoomId || link.transportOpen || (ws && ws.readyState === WebSocket.OPEN)) {
      setStatus('Already in a room. Leave it first to join another.');
      return;
    }

    const roomId = roomIdInput ? roomIdInput.value.trim() : '';
    if (!roomId) {
      setStatus('Enter the room ID first');
      try { if (roomIdInput) roomIdInput.focus(); } catch {}
      return;
    }

    const roomKey = sanitizeRoomJoinKey(roomJoinKeyInput ? roomJoinKeyInput.value : '');
    if (!roomKey) {
      setStatus('Enter the join key first');
      try { if (roomJoinKeyInput) roomJoinKeyInput.focus(); } catch {}
      return;
    }

    joinRoomBtn.click();
  };
}

if (copyInvitePackageBtn) {
  copyInvitePackageBtn.onclick = async () => {
    const text = buildInvitePackageText();
    if (!text) {
      setStatus('Create a room first');
      return;
    }
    try {
      const ok = await copyText(text);
      setStatus(ok ? 'Invite copied' : 'Copy failed');
    } catch {
      setStatus('Copy failed');
    }
  };
}

if (pasteInvitePackageBtn) {
  pasteInvitePackageBtn.onclick = async () => {
    if (!(navigator.clipboard && typeof navigator.clipboard.readText === 'function')) {
      setStatus('This browser does not let a page read what you copied. Paste the invite into the box yourself.');
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (!text || !text.trim()) {
        setStatus('Clipboard is empty');
        return;
      }
      if (invitePackageInput) invitePackageInput.value = text;
      setInvitePackageState('Pasted. Press Join.', true);
      setStatus('Invite pasted');
    } catch {
      setStatus('Reading what you copied was not allowed. Paste the invite into the box yourself.');
    }
  };
}

if (applyInvitePackageBtn) {
  applyInvitePackageBtn.onclick = () => {
    const raw = invitePackageInput ? String(invitePackageInput.value || '') : '';
    applyInvitePackage(raw, { join: false });
  };
}

if (applyJoinInvitePackageBtn) {
  applyJoinInvitePackageBtn.onclick = () => {
    const raw = invitePackageInput ? String(invitePackageInput.value || '') : '';
    applyInvitePackage(raw, { join: true });
  };
}

if (showInviteQrBtn) {
  showInviteQrBtn.onclick = async () => {
    const payload = getInviteQrPayload();
    if (!payload) {
      setStatus('Create a room first');
      setQrPairingState('Create a room first.', false);
      return;
    }
    const ok = await renderInviteQr(payload);
    if (ok === true) setStatus('QR code shown');
    else if (ok === false) setStatus('The QR code could not be drawn');
  };
}

if (clearInviteQrBtn) {
  clearInviteQrBtn.onclick = () => {
    clearInviteQr();
    setQrPairingState('QR code hidden.', null);
    setStatus('QR code hidden');
  };
}

if (scanQrImageBtn) {
  scanQrImageBtn.onclick = () => {
    if (!scanQrImageInput) {
      setQrPairingState('This browser cannot choose a picture here.', false);
      return;
    }
    warmUpQrReader();
    try { scanQrImageInput.click(); } catch {}
  };
}

if (scanQrImageInput) {
  scanQrImageInput.onchange = async () => {
    const file = scanQrImageInput.files && scanQrImageInput.files[0]
      ? scanQrImageInput.files[0]
      : null;
    try {
      const ok = await scanQrFromImageFile(file);
      if (ok) setStatus('QR code read');
      else setStatus('The QR code was not read');
    } finally {
      try { scanQrImageInput.value = ''; } catch {}
    }
  };
}

if (startQrCameraBtn) {
  startQrCameraBtn.onclick = async () => {
    const ok = await startQrCameraScan();
    setStatus(ok ? 'Scanning with the camera' : 'The camera could not be started');
  };
}

if (stopQrCameraBtn) {
  stopQrCameraBtn.onclick = () => {
    stopQrCamera();
    setStatus('Camera off');
  };
}

if (copyJoinLinkBtn) {
  copyJoinLinkBtn.onclick = async () => {
    const link = joinLinkInput ? joinLinkInput.value : '';
    try {
      const ok = await copyText(link);
      setStatus(ok ? 'Join link copied' : 'Copy failed');
    } catch {
      setStatus('Copy failed');
    }
  };
}

if (shareJoinLinkBtn) {
  shareJoinLinkBtn.onclick = async () => {
    const link = joinLinkInput ? joinLinkInput.value : '';
    if (!link) {
      setStatus('No join link to share');
      return;
    }

    if (!CAN_SHARE) {
      try {
        const ok = await copyText(link);
        setStatus(ok ? 'Join link copied' : 'Copy failed');
      } catch {
        setStatus('Copy failed');
      }
      return;
    }

    try {
      await navigator.share({ title: 'Ephera', text: translate('Ephera join link'), url: link });
      setStatus('Shared');
    } catch (err) {
      if (err && err.name === 'AbortError') {
        setStatus('Share cancelled');
        return;
      }

      // Fallback to copy if share fails.
      try {
        const ok = await copyText(link);
        setStatus(ok ? 'Join link copied' : 'Share failed');
      } catch {
        setStatus('Share failed');
      }
    }
  };
}

if (copyPassphraseBtn) {
  copyPassphraseBtn.onclick = async () => {
    const p = getLocalPassphrase();
    if (!p) {
      setStatus('No passphrase to copy');
      return;
    }
    try {
      const ok = await copyText(p);
      setStatus(ok ? 'Passphrase copied' : 'Copy failed');
    } catch {
      setStatus('Copy failed');
    }
  };
}

if (sharePassphraseBtn) {
  sharePassphraseBtn.onclick = async () => {
    const p = getLocalPassphrase();
    if (!p) {
      setStatus('No passphrase to share');
      return;
    }

    if (!CAN_SHARE) {
      try {
        const ok = await copyText(p);
        setStatus(ok ? 'Passphrase copied' : 'Copy failed');
      } catch {
        setStatus('Copy failed');
      }
      return;
    }

    try {
      await navigator.share({ title: translate('Ephera passphrase'), text: p });
      setStatus('Shared');
    } catch (err) {
      if (err && err.name === 'AbortError') {
        setStatus('Share cancelled');
        return;
      }

      // Fallback to copy if share fails.
      try {
        const ok = await copyText(p);
        setStatus(ok ? 'Passphrase copied' : 'Share failed');
      } catch {
        setStatus('Share failed');
      }
    }
  };
}

function generateEphemeralPassphrase() {
  // 96-bit random => 24 hex chars, grouped for readability.
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex.match(/.{1,4}/g).join('-');
}

function onPassphraseChanged() {
  for (const l of links) l.resetPassphraseVerification();

  // Update UI and send button gating.
  renderPeerState();
  updateSendButton();
  updateJoinLink();
  if (sharePassphraseBtn) sharePassphraseBtn.disabled = !getLocalPassphrase();

  for (const l of links) {
    // Keep the peer informed of our crypto mode, ready or not.
    if (localReady || l.transportOpen) {
      try { l.sendReadySignal(); } catch {}
    }

    // Prove the new passphrase once the person stops typing, then keep proving
    // it until the peer answers with theirs.
    if (l.transportOpen && getLocalCryptoMode() === 'passphrase') {
      l.schedulePassphraseHandshakeAfterTyping();
    }
  }
}

if (passphraseInput) {
  passphraseInput.oninput = onPassphraseChanged;
}

if (includePassphraseLinkInput) {
  includePassphraseLinkInput.onchange = () => {
    updateJoinLink();
  };
}

if (includeIceLinkInput) {
  includeIceLinkInput.onchange = () => {
    updateJoinLink();
  };
}

if (hideAddressInput) {
  hideAddressInput.onchange = () => {
    hideAddress = !!hideAddressInput.checked;
    addActivity('conn', hideAddress ? 'Address hidden from the other device: relay only' : 'Address no longer hidden');
    renderIceState();
    if (E2E_STATE) E2E_STATE.hideAddress = hideAddress;
  };
}

if (iceRelayOnlyInput) {
  iceRelayOnlyInput.onchange = () => {
    iceRelayOnly = !!iceRelayOnlyInput.checked;
    renderIceState();
    updateJoinLink();
    if (ws || link.transport) setStatus('ICE policy updated (reconnect to apply)');
  };
}

if (enableDiagnosticsInput) {
  enableDiagnosticsInput.onchange = () => {
    const enabled = !!enableDiagnosticsInput.checked;
    if (enabled) startDiagnostics();
    else stopDiagnostics();
  };
}

if (copyDiagnosticsBtn) {
  copyDiagnosticsBtn.onclick = async () => {
    const text = lastDiagnosticsText;
    if (!text) {
      setStatus('No diagnostics to copy');
      return;
    }
    try {
      const ok = await copyText(text);
      setStatus(ok ? 'Diagnostics copied' : 'Copy failed');
    } catch {
      setStatus('Copy failed');
    }
  };
}

function onIceServersChanged() {
  if (!iceServersJsonInput) return;

  const raw = iceServersJsonInput.value.trim();
  iceServersOverride = null;
  iceServersInvalid = false;
  if (raw) {
    try {
      iceServersOverride = sanitizeIceServers(JSON.parse(raw));
    } catch {}
    iceServersInvalid = !iceServersOverride;
  }
  renderIceState();
  updateJoinLink();
}

if (iceServersJsonInput) {
  iceServersJsonInput.onchange = onIceServersChanged;
}

if (generatePassphraseBtn && passphraseInput) {
  generatePassphraseBtn.onclick = () => {
    passphraseInput.value = generateEphemeralPassphrase();
    onPassphraseChanged();
  };
}

if (clearPassphraseBtn && passphraseInput) {
  clearPassphraseBtn.onclick = () => {
    passphraseInput.value = '';
    onPassphraseChanged();
  };
}

// Where files sent to this device go: chosen in the Receive box, or in an offer's row
// (Stage 33). Each choice is announced to the other device.
async function chooseReceiveFolder() {
  // Re-check runtime capabilities at click time (important for tests/polyfills).
  renderPreflight();
  const pf = getPreflightState();
  if (!pf.folderSaveCapable) {
    setStatus(pf.fix || 'This browser cannot save into a folder. Use Download when finished.');
    return false;
  }

  try {
    const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
    // Attempt to secure permission early.
    if (typeof dir.requestPermission === 'function') {
      try { await dir.requestPermission({ mode: 'readwrite' }); } catch {}
    }
    receiveDirHandle = dir;
    receiveSinkMode = 'folder';
    localReady = true;
    syncReceiveDestinationUI();
    for (const l of links) {
      l.sendReadySignal();
      l.refreshInboundOfferChoices();
    }
    // Locally we are "ready"; peer readiness is separate.
    setStatus('Ready to receive');
    return true;
  } catch (err) {
    // User cancelled or permission denied.
    setStatus(err && err.message ? err.message : 'Receive folder not set');
    return false;
  }
}

function chooseReceiveDownload() {
  receiveDirHandle = null;
  receiveSinkMode = 'download';
  localReady = true;
  syncReceiveDestinationUI();
  for (const l of links) {
    l.sendReadySignal();
    l.refreshInboundOfferChoices();
  }
  setStatus('Ready to receive (download when finished)');
}

function chooseReceiveDiscard() {
  receiveDirHandle = null;
  receiveSinkMode = 'discard';
  localReady = true;
  syncReceiveDestinationUI();
  for (const l of links) {
    l.sendReadySignal();
    l.refreshInboundOfferChoices();
  }
  setStatus('Ready to receive (test only)');
}

if (pickReceiveFolderBtn) pickReceiveFolderBtn.onclick = () => { chooseReceiveFolder(); };
if (readyDiscardBtn) readyDiscardBtn.onclick = chooseReceiveDiscard;
if (readyDownloadBtn) readyDownloadBtn.onclick = chooseReceiveDownload;

// Stage 41: the offers waiting for an answer say whether accepting makes one zip.
if (zipBatchesInput) {
  zipBatchesInput.onchange = () => {
    addActivity('transfer', zipBatchesInput.checked ? 'Batches download as one zip' : 'Batches download file by file');
    for (const l of links) l.refreshInboundOfferChoices();
  };
}

if (askEachBatchInput) {
  askEachBatchInput.checked = askEachBatch;
  askEachBatchInput.onchange = () => {
    askEachBatch = !!askEachBatchInput.checked;
    addActivity('conn', askEachBatch ? 'Asking before each batch of files' : 'Taking batches of files without asking');
    renderStateStrip();
  };
}

if (alertSoundInput) {
  alertSoundInput.onchange = () => {
    arrivalAlerts.setSound(alertSoundInput.checked);
    addActivity('conn', alertSoundInput.checked ? 'Sound and vibration on for arrivals' : 'Sound and vibration off for arrivals');
  };
}

if (alertPopupsRow && alertPopupsInput && arrivalAlerts.popupsPossible) {
  // Pop-ups allowed on an earlier visit are the browser's to remember, not Ephera's.
  arrivalAlerts.popups = window.Notification.permission === 'granted';
  alertPopupsInput.checked = arrivalAlerts.popups;
  alertPopupsRow.hidden = false;
  alertPopupsInput.onchange = async () => {
    if (!alertPopupsInput.checked) {
      arrivalAlerts.stopPopups();
      addActivity('conn', 'Pop-ups off');
      return;
    }
    const answer = await arrivalAlerts.allowPopups();
    alertPopupsInput.checked = answer === 'granted';
    alertPopupsRow.hidden = answer === 'unsupported';
    setStatus(POPUP_ANSWERS[answer]);
  };
}

for (const [input, what] of [[stripLocationInput, 'location'], [stripDetailsInput, 'other hidden details']]) {
  if (!input) continue;
  input.onchange = () => {
    addActivity('transfer', `${input.checked ? 'Removing' : 'Keeping'} ${what}`);
    checkDetails(pendingOutboundEntries);
    syncOutboundSelectionSummary();
    updateSendButton();
  };
}

if (togglePassphraseBtn && passphraseInput) {
  togglePassphraseBtn.onclick = () => {
    const reveal = passphraseInput.type === 'password';
    passphraseInput.type = reveal ? 'text' : 'password';
    togglePassphraseBtn.textContent = reveal ? 'Hide' : 'Show';
    togglePassphraseBtn.setAttribute('aria-pressed', String(reveal));
  };
}

if (noticeDismissBtn) {
  noticeDismissBtn.onclick = () => clearNotice();
}

if (transferAdvancedDetailsEl) {
  transferAdvancedDetailsEl.ontoggle = () => {
    renderStateStrip();
  };
}

resetInvitePackageState();
resetQrPairingUi();
syncOutboundSelectionSummary();
joinCodesSupported().then((ok) => {
  joinCodesUsable = ok;
  renderJoinCode();
  // Links made before the answer came gain their secret (Stage 38).
  updateJoinLink();
  renderPeerState();
  // A room opened before the answer came still gets its code.
  if (ok && !hostJoinCode) requestJoinCode();
});
renderTransferLedger();

// Initialize send gating + status strip before any user interaction.
renderIceState();
updateSendButton();
addActivity('conn', 'App ready');

/* ---------- E2E Automation (Test-Only) ---------- */

if (IS_E2E) {
  const roomId = PARAMS.get('roomId');
  if (roomId) roomIdInput.value = roomId;

  readInviteLinkKey();
  const roomJoinKey = sanitizeRoomJoinKey(getSecretParam('roomJoinKey', 'joinKey'));
  if (roomJoinKey && roomJoinKeyInput) {
    roomJoinKeyInput.value = roomJoinKey;
    activeRoomJoinKey = roomJoinKey;
  }
  // Read, and gone from the address bar.
  stripRoomJoinKeyFromUrl();

  const passphrase = getSecretParam('passphrase');
  if (passphrase && passphraseInput) {
    passphraseInput.value = passphrase;
    onPassphraseChanged();
    stripPassphraseFromUrl();
  }

  if (ICE_POLICY === 'relay' && iceRelayOnlyInput) {
    iceRelayOnly = true;
    iceRelayOnlyInput.checked = true;
  }

  const hasIcePolicy = PARAMS.has('icePolicy');
  const hasIceServers = hasIceServersInParams(PARAMS);

  const hasIce = hasIcePolicy || hasIceServers;
  if (hasIceServers && iceServersJsonInput) {
    try {
      if (ICE_SERVERS) {
        iceServersJsonInput.value = JSON.stringify(ICE_SERVERS, null, 2);
        onIceServersChanged();
      } else {
        setIceState('Invalid ICE config in URL');
      }
    } catch {}
  }
  if (hasIce) {
    try { stripIceFromUrl(); } catch {}
  }

  if (E2E_STATE) {
    // Expose a minimal API for automation only.
    E2E_STATE.restartIce = () => link.triggerIceRestart('e2e');
    E2E_STATE.refreshPreflight = () => {
      try { renderStateStrip(); } catch {}
    };
    E2E_STATE.getBufferedAmount = () => {
      try {
        const ch = link.transport && link.transport.channel ? link.transport.channel : null;
        const n = ch && typeof ch.bufferedAmount === 'number' ? ch.bufferedAmount : 0;
        return Number.isFinite(n) ? n : 0;
      } catch {
        return 0;
      }
    };
    E2E_STATE.closeSignaling = () => {
      try { if (ws) ws.close(); } catch {}
    };
    // Test-only: drop the peer-to-peer link the way a network failure does (both devices
    // see the data channel close), while the room and signaling stay up.
    E2E_STATE.dropLink = () => {
      try { if (link.transport && link.transport.channel) link.transport.channel.close(); } catch {}
    };
    E2E_STATE.disconnect = () => {
      try { disconnectBtn.click(); } catch {}
    };
    E2E_STATE.renderInviteQr = () => {
      try {
        const payload = getInviteQrPayload();
        if (!payload) return false;
        return renderInviteQr(payload);
      } catch {
        return false;
      }
    };
    E2E_STATE.applyQrRaw = (raw) => {
      try {
        return applyScannedQrRaw(String(raw || ''), 'e2e');
      } catch {
        return false;
      }
    };
    // Stage 38: what the camera would read off the other device's check QR code.
    E2E_STATE.applyCheckRaw = (raw) => applyCheckScan(String(raw || ''));
  }

  if (E2E_ROLE === 'create') {
    createRoomBtn.click();
  } else if (E2E_ROLE === 'join') {
    joinRoomBtn.click();
  }
}

// Normal mode: prefill from share link.
if (!IS_E2E) {
  const roomId = PARAMS.get('roomId');
  if (roomId && roomIdInput) roomIdInput.value = roomId;

  readInviteLinkKey();
  const roomJoinKey = sanitizeRoomJoinKey(getSecretParam('roomJoinKey', 'joinKey'));
  if (roomJoinKey && roomJoinKeyInput) {
    roomJoinKeyInput.value = roomJoinKey;
    activeRoomJoinKey = roomJoinKey;
  }
  // Read, and gone from the address bar.
  stripRoomJoinKeyFromUrl();

  const passphrase = getSecretParam('passphrase');
  if (passphrase && passphraseInput) {
    passphraseInput.value = passphrase;
    onPassphraseChanged();
    stripPassphraseFromUrl();
  }

  if (ICE_POLICY === 'relay' && iceRelayOnlyInput) {
    iceRelayOnly = true;
    iceRelayOnlyInput.checked = true;
  }

  const hasIcePolicy = PARAMS.has('icePolicy');
  const hasIceServers = hasIceServersInParams(PARAMS);

  const hasIce = hasIcePolicy || hasIceServers;
  if (hasIceServers && iceServersJsonInput) {
    try {
      if (ICE_SERVERS) {
        iceServersJsonInput.value = JSON.stringify(ICE_SERVERS, null, 2);
        onIceServersChanged();
      } else {
        setIceState('Invalid ICE config in URL');
      }
    } catch {}
  }
  if (hasIce) {
    try { stripIceFromUrl(); } catch {}
  }

  updateJoinLink();
  renderPeerState();

  const autoJoin = PARAMS.get('autojoin') === '1' || PARAMS.has('autojoin');
  if (autoJoin && joinRoomBtn && !ws) {
    // Avoid auto-ready. Joining is safe; receiving still requires explicit action.
    joinRoomBtn.click();
  }
}

nearbyHeldForStartUp = false;
syncNearby();
// Stage 46: the note in this page's own link, once everything is in place.
if (PAGE_NOTE) openNoteFromLink(PAGE_NOTE);
