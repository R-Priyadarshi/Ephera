// Ephera nearby devices (Stage 32): the connection that lets devices on the same network
// see each other while Ephera's first screen is open (server/nearby.js). It carries random
// names and a kind of device, and the room one device hands to another once it is accepted.
// Nothing outlives it.

const DEVICES = new Set(['phone', 'tablet', 'computer']);
const ID_RE = /^[A-Za-z0-9_-]{8,32}$/;
const NAME_RE = /^[A-Z][a-z]+ [A-Z][a-z]+(?: \d{1,2})?$/;
const RETRY_MS = [2000, 5000, 10000, 30000];

export function detectDeviceKind(nav = globalThis.navigator) {
  const ua = String((nav && nav.userAgent) || '');
  if (/iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) return 'tablet';
  // iPadOS calls itself a Mac; its touch screen gives it away.
  if (/Macintosh/i.test(ua) && nav.maxTouchPoints > 1) return 'tablet';
  if (/Mobi|iPhone|Android/i.test(ua)) return 'phone';
  return 'computer';
}

function readDevice(value) {
  if (!value || !ID_RE.test(value.id) || !NAME_RE.test(value.name)) return null;
  return { id: value.id, name: value.name, device: DEVICES.has(value.device) ? value.device : 'computer' };
}

/**
 * `onChange(state)` after every change. `onAccepted(peer)`: the device this one asked has
 * said yes; make a room and call `handOver`. `onRoom(room)`: the device that asked has handed
 * this one its room; join it.
 *
 * state: { on, self, peers, asking: { id, name, accepted } | null, asked: peer | null, note }
 */
export class NearbyClient {
  constructor({ url, device = detectDeviceKind(), onChange, onAccepted, onRoom, WebSocketImpl = globalThis.WebSocket }) {
    this.url = url;
    this.device = device;
    this.onChange = onChange || (() => {});
    this.onAccepted = onAccepted || (() => {});
    this.onRoom = onRoom || (() => {});
    this.WebSocketImpl = WebSocketImpl;
    this.ws = null;
    this.wanted = false;
    this.failures = 0;
    this.retryTimer = null;
    // Stage 46: why the server will not show this device nearby ('tor'), for the page's life.
    this.unavailable = '';
    this._reset();
  }

  _reset() {
    this.state = { on: false, self: null, peers: [], asking: null, asked: null, note: '', unavailable: this.unavailable };
  }

  _emit() {
    this.onChange(this.state);
  }

  _send(msg) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  start() {
    this.wanted = true;
    if (this.ws || this.retryTimer || this.unavailable) return;
    let ws;
    try {
      ws = new this.WebSocketImpl(this.url);
    } catch {
      this._retry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.failures = 0;
      this._send({ type: 'nearby-join', device: this.device });
    };
    ws.onmessage = (event) => {
      let msg = null;
      try { msg = JSON.parse(String(event.data)); } catch {}
      // The Cloudflare copy's ping (cloudflare/worker/worker.js): the answer keeps the socket open.
      if (msg && msg.type === 'ping') this._send({ type: 'pong' });
      else if (msg && typeof msg.type === 'string') this._handle(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this._reset();
      this._emit();
      if (this.wanted) this._retry();
    };
    this._emit();
  }

  stop() {
    if (!this.wanted && !this.ws && !this.retryTimer) return;
    this.wanted = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onmessage = null;
      // A socket closed while it still connects is reported as a failed connection (Firefox
      // says so in the console): it is let open, says nothing, and is closed then.
      if (ws.readyState === 0) ws.onopen = () => ws.close();
      else try { ws.close(); } catch {}
    }
    this._reset();
    this._emit();
  }

  _retry() {
    const delay = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)];
    this.failures += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.wanted) this.start();
    }, delay);
  }

  ask(id) {
    const peer = this.state.peers.find((p) => p.id === id);
    if (!peer || this.state.asking || this.state.asked) return;
    this.state.asking = { id: peer.id, name: peer.name, accepted: false };
    this.state.note = '';
    this._send({ type: 'nearby-request', to: peer.id });
    this._emit();
  }

  withdraw() {
    const asking = this.state.asking;
    if (!asking) return;
    this.state.asking = null;
    this._send({ type: 'nearby-cancel', to: asking.id });
    this._emit();
  }

  answer(accept) {
    const asked = this.state.asked;
    if (!asked || asked.accepted) return;
    this._send({ type: 'nearby-answer', to: asked.id, accept: !!accept });
    if (accept) asked.accepted = true;
    else this.state.asked = null;
    this._emit();
  }

  handOver(roomId, roomJoinKey) {
    const asking = this.state.asking;
    if (!asking || !asking.accepted) return;
    this._send({ type: 'nearby-room', to: asking.id, roomId, roomJoinKey });
    this.state.asking = null;
    this._emit();
  }

  _handle(msg) {
    const s = this.state;
    switch (msg.type) {
      case 'nearby-you': {
        const self = readDevice({ ...msg, device: this.device });
        if (self) s.self = self;
        s.on = true;
        break;
      }
      // Stage 46: the server does not group this device with others, as it comes through Tor,
      // whose users share a few addresses with strangers far away. Nothing more is asked.
      case 'nearby-off': {
        this.unavailable = msg.reason === 'tor' ? 'tor' : 'off';
        const ws = this.ws;
        this.ws = null;
        if (ws) {
          ws.onmessage = null;
          ws.onclose = null;
          try { ws.close(); } catch {}
        }
        this._reset();
        break;
      }
      case 'nearby-peers': {
        s.peers = Array.isArray(msg.peers) ? msg.peers.map(readDevice).filter(Boolean).slice(0, 32) : [];
        break;
      }
      case 'nearby-request': {
        const peer = readDevice({ id: msg.from, name: msg.name, device: msg.device });
        // One conversation at a time: the server answers no to anyone else meanwhile.
        if (!peer || s.asked || s.asking) return;
        s.asked = { ...peer, accepted: false };
        s.note = '';
        break;
      }
      case 'nearby-answer': {
        if (!s.asking || msg.from !== s.asking.id) return;
        if (msg.accept === true) {
          s.asking.accepted = true;
          this._emit();
          this.onAccepted({ id: s.asking.id, name: s.asking.name });
          return;
        }
        s.note = `${s.asking.name} said no.`;
        s.asking = null;
        break;
      }
      case 'nearby-room': {
        const asked = s.asked;
        if (!asked || !asked.accepted || msg.from !== asked.id) return;
        s.asked = null;
        this._emit();
        this.onRoom({ roomId: msg.roomId, roomJoinKey: msg.roomJoinKey, peer: asked });
        return;
      }
      case 'nearby-cancel': {
        if (s.asking && msg.from === s.asking.id) {
          s.note = `${s.asking.name} did not answer.`;
          s.asking = null;
        } else if (s.asked && msg.from === s.asked.id) {
          s.note = `${s.asked.name} stopped asking.`;
          s.asked = null;
        } else {
          return;
        }
        break;
      }
      case 'error': {
        if (s.asking && !s.asking.accepted) {
          s.note = msg.message === 'Too many requests' ? 'Too many requests: wait a minute.' : `${s.asking.name} is not reachable.`;
          s.asking = null;
          break;
        }
        return;
      }
      default:
        return;
    }
    this._emit();
  }
}
