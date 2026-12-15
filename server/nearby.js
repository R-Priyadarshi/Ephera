/**
 * EPHERA — Nearby Devices (Stage 32)
 *
 * Devices whose connections come from the same network address see each other while
 * Ephera's first screen is open, each under a random name. One asks to connect; the other
 * accepts or declines; on acceptance the first hands the second the room it has just made.
 *
 * GUARANTEES:
 * - Memory only, for as long as the connection is open. A name is new on every connection.
 * - A device's network address is never sent to anyone.
 * - Nothing goes from one device to another unless the one asked has accepted, and a room
 *   is handed over once, to the device that accepted.
 */

const { randomBytes } = require('crypto');

const DEVICES = new Set(['phone', 'tablet', 'computer']);
const COLOURS = [
  'Amber', 'Azure', 'Coral', 'Crimson', 'Golden', 'Indigo', 'Ivory', 'Jade',
  'Lilac', 'Lunar', 'Olive', 'Pearl', 'Ruby', 'Silver', 'Solar', 'Teal',
];
const ANIMALS = [
  'Badger', 'Falcon', 'Fox', 'Heron', 'Koala', 'Lark', 'Lynx', 'Orca',
  'Otter', 'Panda', 'Raven', 'Robin', 'Tiger', 'Whale', 'Wren', 'Zebra',
];
const DEFAULT_REQUEST_TTL_MS = 30 * 1000;
// Asking costs the asker nothing and interrupts the one asked.
const REQUESTS_PER_MINUTE = 6;

function pick(list) {
  return list[randomBytes(1)[0] % list.length];
}

function createNearby({ send, sanitizeRoomId, sanitizeRoomJoinKey, requestTtlMs = DEFAULT_REQUEST_TTL_MS }) {
  // address -> Map(id -> member); socket -> member.
  const groups = new Map();
  const members = new Map();

  function fail(socket, message) {
    send(socket, { type: 'error', message });
  }

  function announce(group) {
    for (const member of group.values()) {
      const peers = [];
      for (const other of group.values()) {
        if (other !== member) peers.push({ id: other.id, name: other.name, device: other.device });
      }
      send(member.socket, { type: 'nearby-peers', peers });
    }
  }

  function settle(pending) {
    clearTimeout(pending.timer);
    if (pending.from.outgoing === pending) pending.from.outgoing = null;
    if (pending.to.incoming === pending) pending.to.incoming = null;
  }

  // An unanswered request, or a room that never followed an acceptance, lapses.
  function arm(pending) {
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      settle(pending);
      send(pending.from.socket, { type: 'nearby-cancel', from: pending.to.id });
      send(pending.to.socket, { type: 'nearby-cancel', from: pending.from.id });
    }, requestTtlMs);
    if (typeof pending.timer.unref === 'function') pending.timer.unref();
  }

  function join(socket, address, device) {
    if (members.has(socket)) return;
    let group = groups.get(address);
    if (!group) {
      group = new Map();
      groups.set(address, group);
    }
    const taken = new Set(Array.from(group.values(), (m) => m.name));
    let name = `${pick(COLOURS)} ${pick(ANIMALS)}`;
    for (let tries = 0; taken.has(name) && tries < 16; tries++) name = `${pick(COLOURS)} ${pick(ANIMALS)}`;
    if (taken.has(name)) name = `${name} ${group.size + 1}`;

    const member = {
      socket,
      address,
      id: randomBytes(9).toString('base64url'),
      name,
      device: DEVICES.has(device) ? device : 'computer',
      asked: [],
      outgoing: null,
      incoming: null,
    };
    members.set(socket, member);
    group.set(member.id, member);
    send(socket, { type: 'nearby-you', id: member.id, name: member.name });
    announce(group);
  }

  function leave(socket) {
    const member = members.get(socket);
    if (!member) return;
    for (const pending of [member.outgoing, member.incoming]) {
      if (!pending) continue;
      settle(pending);
      const other = pending.from === member ? pending.to : pending.from;
      send(other.socket, { type: 'nearby-cancel', from: member.id });
    }
    members.delete(socket);
    const group = groups.get(member.address);
    group.delete(member.id);
    if (group.size === 0) groups.delete(member.address);
    else announce(group);
  }

  function request(socket, toId) {
    const member = members.get(socket);
    const group = member ? groups.get(member.address) : null;
    const target = group && typeof toId === 'string' ? group.get(toId) : null;
    if (!target || target === member) return fail(socket, 'Not nearby');
    const now = Date.now();
    member.asked = member.asked.filter((at) => now - at < 60 * 1000);
    if (member.asked.length >= REQUESTS_PER_MINUTE) return fail(socket, 'Too many requests');
    if (member.outgoing) return fail(socket, 'Already asking');
    member.asked.push(now);
    // Someone already in a conversation is busy, which reads as a no.
    if (target.incoming || target.outgoing) {
      return send(socket, { type: 'nearby-answer', from: target.id, accept: false });
    }
    const pending = { from: member, to: target, accepted: false, timer: null };
    member.outgoing = pending;
    target.incoming = pending;
    arm(pending);
    send(target.socket, { type: 'nearby-request', from: member.id, name: member.name, device: member.device });
  }

  function answer(socket, fromId, accept) {
    const member = members.get(socket);
    const pending = member && member.incoming;
    if (!pending || pending.accepted || pending.from.id !== fromId) return fail(socket, 'No such request');
    if (accept) {
      pending.accepted = true;
      arm(pending);
    } else {
      settle(pending);
    }
    send(pending.from.socket, { type: 'nearby-answer', from: member.id, accept: !!accept });
  }

  function room(socket, toId, roomId, roomJoinKey) {
    const member = members.get(socket);
    const pending = member && member.outgoing;
    if (!pending || !pending.accepted || pending.to.id !== toId) return fail(socket, 'No such request');
    const id = sanitizeRoomId(roomId);
    const key = sanitizeRoomJoinKey(roomJoinKey);
    if (!id || !key) return fail(socket, 'Invalid room');
    settle(pending);
    send(pending.to.socket, { type: 'nearby-room', from: member.id, roomId: id, roomJoinKey: key });
  }

  function cancel(socket, otherId) {
    const member = members.get(socket);
    if (!member) return;
    for (const pending of [member.outgoing, member.incoming]) {
      if (!pending) continue;
      const other = pending.from === member ? pending.to : pending.from;
      if (other.id !== otherId) continue;
      settle(pending);
      send(other.socket, { type: 'nearby-cancel', from: member.id });
    }
  }

  return { join, leave, request, answer, room, cancel };
}

module.exports = { createNearby };
