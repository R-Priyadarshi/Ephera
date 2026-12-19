/**
 * EPHERA — What /runtime-config tells the page: the STUN and TURN servers to use, and
 * whether the server runs Ephera's own relay (Stage 43).
 *
 * Shared by the app server (server/serve.js) and the Cloudflare Worker (cloudflare/worker/worker.js),
 * which read the same settings: ICE_SERVERS_JSON, TURN_URLS_JSON with TURN_AUTH_SECRET and
 * TURN_TTL_SECONDS, ICE_TRANSPORT_POLICY, and RELAY.
 */

const crypto = require('crypto');

// Names the setting only: a value can be a secret.
function invalid(name) {
  return new Error(`Invalid ${name}`);
}

function sanitizeIceUrl(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  if (s.length > 512) return null;
  if (!/^(stun|stuns|turn|turns):/i.test(s)) return null;
  return s;
}

function sanitizeIceServers(value) {
  if (!Array.isArray(value)) return null;

  const out = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;

    let urls = item.urls;
    if (typeof urls === 'string') {
      const u = sanitizeIceUrl(urls);
      if (!u) continue;
      urls = u;
    } else if (Array.isArray(urls)) {
      const list = [];
      for (const rawUrl of urls) {
        const u = sanitizeIceUrl(rawUrl);
        if (!u) continue;
        list.push(u);
        if (list.length >= 8) break;
      }
      if (list.length === 0) continue;
      urls = list.length === 1 ? list[0] : list;
    } else {
      continue;
    }

    const server = { urls };
    if (typeof item.username === 'string' && item.username) {
      server.username = item.username.slice(0, 256);
    }
    if (typeof item.credential === 'string' && item.credential) {
      server.credential = item.credential.slice(0, 256);
    }
    if (typeof item.credentialType === 'string' && item.credentialType) {
      server.credentialType = item.credentialType.slice(0, 32);
    }

    out.push(server);
    if (out.length >= 8) break;
  }

  return out.length ? out : null;
}

function sanitizeTurnUrls(value) {
  if (!Array.isArray(value)) return null;

  const out = [];
  for (const rawUrl of value) {
    const u = sanitizeIceUrl(rawUrl);
    if (!u) continue;
    if (!/^turns?:/i.test(u)) continue;
    out.push(u);
    if (out.length >= 8) break;
  }

  return out.length ? out : null;
}

function cloneIceServer(server) {
  const out = {
    urls: Array.isArray(server.urls) ? server.urls.slice() : server.urls,
  };

  if (typeof server.username === 'string') out.username = server.username;
  if (typeof server.credential === 'string') out.credential = server.credential;
  if (typeof server.credentialType === 'string') out.credentialType = server.credentialType;
  return out;
}

function cloneIceServers(servers) {
  if (!Array.isArray(servers)) return null;
  return servers.map(cloneIceServer);
}

function parseTurnTtlSeconds(value, fallback = 600) {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw invalid('TURN_TTL_SECONDS');
  const ttl = Math.floor(n);
  if (ttl < 30 || ttl > 86400) throw invalid('TURN_TTL_SECONDS');
  return ttl;
}



function parseTurnAuthSecret(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) throw invalid('TURN_AUTH_SECRET');
  // Fail-fast on placeholder/demo secrets to avoid accidental weak production config.
  if (s === 'change-me-secret') throw invalid('TURN_AUTH_SECRET');
  if (s.length < 16) throw invalid('TURN_AUTH_SECRET');
  return s;
}

function buildDynamicTurnServer(turnConfig) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiresAt = nowSeconds + turnConfig.ttlSeconds;
  const nonce = crypto.randomBytes(8).toString('hex');
  const username = `${expiresAt}:${nonce}`;
  const credential = crypto.createHmac('sha1', turnConfig.secret).update(username).digest('base64');

  return {
    urls: turnConfig.urls.length === 1 ? turnConfig.urls[0] : turnConfig.urls.slice(),
    username,
    credential,
  };
}

/**
 * Read the settings once and return what makes each answer to /runtime-config. Throws on a
 * setting that cannot be used: the app server then refuses to start, and the Worker says
 * it is not ready, so a bad value shows when it is deployed instead of to a visitor.
 */
// RELAY: "on" (the default) or "off".
function relayEnabled(settings = {}) {
  const value = typeof settings.RELAY === 'string' ? settings.RELAY.trim().toLowerCase() : '';
  if (!value || value === 'on') return true;
  if (value === 'off') return false;
  throw invalid('RELAY');
}

function createRuntimeConfig(settings = {}) {
  const text = (name) => (typeof settings[name] === 'string' ? settings[name].trim() : '');
  const iceServersJson = text('ICE_SERVERS_JSON');
  const iceTransportPolicy = text('ICE_TRANSPORT_POLICY');
  const turnUrlsJson = text('TURN_URLS_JSON');
  const turnAuthSecret = text('TURN_AUTH_SECRET');
  const turnTtlSeconds = text('TURN_TTL_SECONDS');
  const configBase = { v: 1, ...(relayEnabled(settings) ? { relay: true } : {}) };
  let staticIceServers = null;
  let dynamicTurn = null;
  let icePolicy = null;

  if (iceServersJson) {
    let parsed = null;
    try {
      parsed = JSON.parse(iceServersJson);
    } catch {
      throw invalid('ICE_SERVERS_JSON');
    }

    const sanitized = sanitizeIceServers(parsed);
    if (!sanitized) throw invalid('ICE_SERVERS_JSON');
    staticIceServers = sanitized;
  }

  if ((turnUrlsJson && !turnAuthSecret) || (!turnUrlsJson && turnAuthSecret)) {
    throw invalid('TURN_URLS_JSON and TURN_AUTH_SECRET');
  }

  if (turnUrlsJson && turnAuthSecret) {
    let parsedTurnUrls = null;
    try {
      parsedTurnUrls = JSON.parse(turnUrlsJson);
    } catch {
      throw invalid('TURN_URLS_JSON');
    }

    const sanitizedTurnUrls = sanitizeTurnUrls(parsedTurnUrls);
    if (!sanitizedTurnUrls) throw invalid('TURN_URLS_JSON');

    dynamicTurn = {
      urls: sanitizedTurnUrls,
      secret: parseTurnAuthSecret(turnAuthSecret),
      ttlSeconds: parseTurnTtlSeconds(turnTtlSeconds, 600),
    };
  }

  if (iceTransportPolicy) {
    const policy = iceTransportPolicy.toLowerCase();
    if (policy === 'relay') {
      icePolicy = 'relay';
    } else if (policy !== 'all') {
      throw invalid('ICE_TRANSPORT_POLICY');
    }
  }

  return () => {
    const config = { ...configBase };

    if (staticIceServers) {
      config.iceServers = cloneIceServers(staticIceServers);
    }

    if (dynamicTurn) {
      if (!config.iceServers) config.iceServers = [];
      config.iceServers.push(buildDynamicTurnServer(dynamicTurn));
    }

    if (icePolicy) {
      config.icePolicy = icePolicy;
    }

    return config;
  };
}

module.exports = {
  createRuntimeConfig,
  relayEnabled,
};
