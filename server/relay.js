/**
 * EPHERA — Ephera's relay on Node's `ws` (Stage 43)
 *
 * The app server's /relay: two sockets that show the tickets of one session (relay-desk.js)
 * are joined, and every binary message one sends goes to the other as it is. The devices seal
 * each message before it leaves (client/relay.js), so nothing here can read one, and nothing
 * is kept: a message is passed on and gone. The Cloudflare copy is the RelayPipe object in
 * cloudflare/worker/worker.js, with the same rules.
 */

'use strict';

const { WebSocketServer } = require('ws');
const {
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_REPORT_EVERY,
  RELAY_READY,
  RELAY_CLOSE_PEER_GONE,
  RELAY_CLOSE_LIMIT,
  RELAY_CLOSE_REFUSED,
  TICKET_TTL_MS,
} = require('./relay-desk');

const OPEN = 1;

// What may wait here for a device that is slower than the one sending to it. Each transfer
// keeps a few megabytes in flight at most (client/sender.js), so only a device that stops
// reading comes near this, and the session ends rather than this server's memory filling.
const MAX_WAITING_BYTES = 64 << 20;

function refuse(socket, status, text) {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {}
  try { socket.destroy(); } catch {}
}

function createRelayServer(desk) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: RELAY_MAX_MESSAGE_BYTES, perMessageDeflate: false });
  // session → { a, b, ready, counted, timer }
  const pipes = new Map();

  function report(pipe) {
    const n = pipe.counted;
    pipe.counted = 0;
    return n > 0 ? desk.count(n) : true;
  }

  function closeAll(pipe, code) {
    for (const ws of [pipe.a, pipe.b]) {
      if (ws && ws.readyState === OPEN) {
        try { ws.close(code); } catch {}
      }
    }
  }

  function attach(ws, session, role) {
    let pipe = pipes.get(session);
    if (!pipe) {
      pipe = { a: null, b: null, ready: false, counted: 0, timer: null };
      pipes.set(session, pipe);
      // A device whose partner never comes is let go when the tickets would have run out.
      pipe.timer = setTimeout(() => {
        pipe.timer = null;
        if (!pipe.ready) closeAll(pipe, RELAY_CLOSE_PEER_GONE);
      }, TICKET_TTL_MS);
      try { pipe.timer.unref(); } catch {}
    }
    pipe[role] = ws;
    const other = role === 'a' ? 'b' : 'a';

    ws.on('message', (data, isBinary) => {
      // Only sealed binary messages are carried, and only between two devices that are both
      // here.
      if (!isBinary || !pipe.ready) {
        closeAll(pipe, RELAY_CLOSE_REFUSED);
        return;
      }
      const peer = pipe[other];
      if (!peer || peer.readyState !== OPEN) return;
      if (peer.bufferedAmount > MAX_WAITING_BYTES) {
        closeAll(pipe, RELAY_CLOSE_REFUSED);
        return;
      }
      peer.send(data, { binary: true });
      pipe.counted += 1;
      if (pipe.counted >= RELAY_REPORT_EVERY && !report(pipe)) closeAll(pipe, RELAY_CLOSE_LIMIT);
    });

    ws.on('close', () => {
      pipe[role] = null;
      report(pipe);
      const peer = pipe[other];
      if (peer && peer.readyState === OPEN) {
        try { peer.close(RELAY_CLOSE_PEER_GONE); } catch {}
      }
      if (!pipe.a && !pipe.b) {
        if (pipe.timer) clearTimeout(pipe.timer);
        pipes.delete(session);
      }
    });
    ws.on('error', () => {
      try { ws.terminate(); } catch {}
    });

    if (pipe.a && pipe.b) {
      pipe.ready = true;
      if (pipe.timer) {
        clearTimeout(pipe.timer);
        pipe.timer = null;
      }
      pipe.a.send(RELAY_READY);
      pipe.b.send(RELAY_READY);
    }
  }

  // An upgrade to /relay?s=<session>&t=<ticket>. A ticket shown twice, or one the desk does
  // not know, is refused before any WebSocket is made.
  function handleUpgrade(req, socket, head, url) {
    const session = url.searchParams.get('s');
    const role = desk.admit(session, url.searchParams.get('t'));
    if (!role) {
      refuse(socket, 403, 'Forbidden');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, session, role));
  }

  function close() {
    for (const pipe of pipes.values()) {
      if (pipe.timer) clearTimeout(pipe.timer);
      for (const ws of [pipe.a, pipe.b]) {
        if (ws) {
          try { ws.terminate(); } catch {}
        }
      }
    }
    pipes.clear();
    try { wss.close(); } catch {}
  }

  return { handleUpgrade, close, get size() { return pipes.size; } };
}

module.exports = { createRelayServer, refuse };
