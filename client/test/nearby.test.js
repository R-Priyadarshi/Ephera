// Stage 32: the nearby-devices client against a stand-in for the server connection.

import { NearbyClient, detectDeviceKind } from '../nearby.js';

function eq(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`FAIL: ${message} (got ${a}, expected ${e})`);
}

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeSocket.last = this;
  }

  send(text) { this.sent.push(JSON.parse(text)); }

  close() {
    this.readyState = 3;
    if (this.onclose) this.onclose();
  }

  open() {
    this.readyState = 1;
    this.onopen();
  }

  receive(msg) { this.onmessage({ data: JSON.stringify(msg) }); }

  take() { return this.sent.splice(0); }
}

const A = { id: 'aaaaaaaaaaaa', name: 'Teal Otter', device: 'phone' };
const B = { id: 'bbbbbbbbbbbb', name: 'Amber Falcon', device: 'computer' };

function client(events = []) {
  const nearby = new NearbyClient({
    url: 'wss://example.test',
    device: 'tablet',
    WebSocketImpl: FakeSocket,
    onAccepted: (peer) => events.push(['accepted', peer.name]),
    onRoom: (room) => events.push(['room', room.roomId, room.roomJoinKey, room.peer.name]),
  });
  nearby.start();
  const socket = FakeSocket.last;
  socket.open();
  socket.receive({ type: 'nearby-you', id: 'cccccccccccc', name: 'Jade Wren' });
  socket.receive({ type: 'nearby-peers', peers: [A, B] });
  return { nearby, socket };
}

function testAskAndHandOver() {
  const events = [];
  const { nearby, socket } = client(events);
  eq(socket.take(), [{ type: 'nearby-join', device: 'tablet' }], 'joins as what it is');
  eq(nearby.state.self.name, 'Jade Wren', 'its own name');
  eq(nearby.state.peers.map((p) => p.name), ['Teal Otter', 'Amber Falcon'], 'the others');

  nearby.ask(A.id);
  eq(socket.take(), [{ type: 'nearby-request', to: A.id }], 'asks');
  nearby.ask(B.id);
  eq(socket.take(), [], 'one question at a time');
  socket.receive({ type: 'nearby-answer', from: B.id, accept: true });
  eq(events, [], 'an answer from someone not asked is ignored');
  socket.receive({ type: 'nearby-answer', from: A.id, accept: true });
  eq(events, [['accepted', 'Teal Otter']], 'accepted');
  nearby.handOver('nearby-room-1', 'k'.repeat(32));
  eq(socket.take(), [{ type: 'nearby-room', to: A.id, roomId: 'nearby-room-1', roomJoinKey: 'k'.repeat(32) }], 'hands over the room');
  eq(nearby.state.asking, null, 'done asking');
}

function testAskedAndJoin() {
  const events = [];
  const { nearby, socket } = client(events);
  socket.take();
  socket.receive({ type: 'nearby-request', from: B.id, name: B.name, device: B.device });
  eq(nearby.state.asked.name, 'Amber Falcon', 'is asked');
  socket.receive({ type: 'nearby-room', from: B.id, roomId: 'r1', roomJoinKey: 'k'.repeat(32) });
  eq(events, [], 'no room before saying yes');
  nearby.answer(true);
  eq(socket.take(), [{ type: 'nearby-answer', to: B.id, accept: true }], 'says yes');
  socket.receive({ type: 'nearby-room', from: A.id, roomId: 'r1', roomJoinKey: 'k'.repeat(32) });
  eq(events, [], 'no room from someone else');
  socket.receive({ type: 'nearby-room', from: B.id, roomId: 'r1', roomJoinKey: 'k'.repeat(32) });
  eq(events, [['room', 'r1', 'k'.repeat(32), 'Amber Falcon']], 'joins the room handed over');
  eq(nearby.state.asked, null, 'done being asked');
}

function testNoLapseAndLeaving() {
  const { nearby, socket } = client();
  socket.take();
  nearby.ask(A.id);
  socket.receive({ type: 'nearby-answer', from: A.id, accept: false });
  eq([nearby.state.asking, nearby.state.note], [null, 'Teal Otter said no.'], 'declined');
  nearby.ask(A.id);
  socket.receive({ type: 'nearby-cancel', from: A.id });
  eq([nearby.state.asking, nearby.state.note], [null, 'Teal Otter did not answer.'], 'lapsed');
  socket.receive({ type: 'nearby-request', from: B.id, name: B.name, device: B.device });
  socket.receive({ type: 'nearby-cancel', from: B.id });
  eq([nearby.state.asked, nearby.state.note], [null, 'Amber Falcon stopped asking.'], 'withdrawn');
  nearby.ask(A.id);
  nearby.withdraw();
  eq(socket.take().slice(-1), [{ type: 'nearby-cancel', to: A.id }], 'withdraws');

  // What a server sends is checked: no odd names, no odd ids.
  socket.receive({ type: 'nearby-peers', peers: [{ id: 'x', name: 'Teal Otter', device: 'phone' }, { id: A.id, name: '<b>Teal</b>', device: 'phone' }, B] });
  eq(nearby.state.peers.map((p) => p.name), ['Amber Falcon'], 'only well-formed devices');

  nearby.stop();
  eq([nearby.state.on, nearby.state.peers.length, socket.readyState], [false, 0, 3], 'stopping forgets everything');
}

// Stopped before it is connected: no failed connection, nothing said, closed once open.
function testStopWhileConnecting() {
  const nearby = new NearbyClient({ url: 'wss://example.test', device: 'phone', WebSocketImpl: FakeSocket });
  nearby.start();
  const socket = FakeSocket.last;
  nearby.stop();
  eq([nearby.state.on, socket.readyState], [false, 0], 'a socket still connecting is not cut off');
  socket.open();
  eq([socket.readyState, socket.take()], [3, []], 'once open it is closed without a word');
}

function testDeviceKinds() {
  const kind = (userAgent, maxTouchPoints = 0) => detectDeviceKind({ userAgent, maxTouchPoints });
  eq(kind('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148'), 'phone', 'iPhone');
  eq(kind('Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile Safari/537.36'), 'phone', 'Android phone');
  eq(kind('Mozilla/5.0 (Linux; Android 15; Pixel Tablet) Safari/537.36'), 'tablet', 'Android tablet');
  eq(kind('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15', 5), 'tablet', 'iPad that says it is a Mac');
  eq(kind('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15'), 'computer', 'Mac');
  eq(kind('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0'), 'computer', 'Windows');
}

// The Cloudflare copy pings with a message (Stage 35): answered at once, and nothing else
// about the list changes.
function testAnswersPing() {
  const { nearby, socket } = client();
  socket.take();
  socket.receive({ type: 'ping' });
  eq(socket.take(), [{ type: 'pong' }], 'answers the ping');
  eq(nearby.state.peers.map((p) => p.name), ['Teal Otter', 'Amber Falcon'], 'the list stays');
}

export async function runNearbyTest() {
  console.log('--- STARTING NEARBY DEVICES TEST ---');
  testAskAndHandOver();
  testAskedAndJoin();
  testNoLapseAndLeaving();
  testDeviceKinds();
  testAnswersPing();
  testStopWhileConnecting();
  console.log('--- NEARBY DEVICES TEST PASSED ---');
}
