/**
 * EPHERA — Starting over (Stage 33)
 *
 * A browser that refuses a description it has just made, on a peer connection never used,
 * gets a new peer connection and makes the step again, up to twice and after a wait, with
 * every candidate the other device has sent. A connection in use is never replaced, and an
 * offer this browser cannot read is not tried twice.
 */

import { EpheraTransport } from '../transport.js';

function eq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`FAIL: ${message} (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakePeerConnection {
  constructor() {
    FakePeerConnection.made.push(this);
    this.added = [];
    this.closed = false;
    this.channels = 0;
    this.remoteDescription = null;
    this.localDescription = null;
  }

  createDataChannel() {
    this.channels += 1;
    return { readyState: 'connecting', close() {} };
  }

  async createOffer() {
    return { type: 'offer', sdp: `offer ${FakePeerConnection.made.length}` };
  }

  async createAnswer() {
    // Long enough for a candidate to arrive while the answer is made.
    await sleep(5);
    return { type: 'answer', sdp: `answer ${FakePeerConnection.made.length}` };
  }

  async setLocalDescription(description) {
    if (FakePeerConnection.refusals > 0) {
      FakePeerConnection.refusals -= 1;
      throw new DOMException('Failed to set local answer sdp: Fingerprint provided but no identity available.', 'OperationError');
    }
    this.localDescription = description;
  }

  setRemoteDescription(description) {
    if (description.sdp === 'unreadable') return Promise.reject(new DOMException('Failed to parse', 'OperationError'));
    this.remoteDescription = description;
    return Promise.resolve();
  }

  async addIceCandidate(candidate) {
    this.added.push(candidate);
  }

  close() {
    this.closed = true;
  }
}

function setup(refusals) {
  FakePeerConnection.made = [];
  FakePeerConnection.refusals = refusals;
  return new EpheraTransport(null, []);
}

async function rejects(promise, message) {
  try {
    await promise;
  } catch {
    return;
  }
  throw new Error(`FAIL: ${message} (it went through)`);
}

async function testAnswerMadeAgain() {
  const t = setup(1);
  await t.addIceCandidate('before');
  const answering = t.handleOffer({ type: 'offer', sdp: 'offer' });
  await sleep(1);
  // Arrives once the offer is applied: straight into the first peer connection.
  await t.addIceCandidate('during');
  const answer = await answering;
  const [first, second] = FakePeerConnection.made;
  eq(FakePeerConnection.made.length, 2, 'a second peer connection');
  eq(first.added.join(), 'before,during', 'the first had both candidates');
  eq(first.closed, true, 'the first is closed');
  eq(first.oniceconnectionstatechange, null, 'without a word to anybody');
  eq(t.pc, second, 'the second takes its place');
  eq(second.added.join(), 'before,during', 'with every candidate sent so far');
  eq(answer.sdp, 'answer 2', 'its answer is the one sent');
  eq(t.takeDescriptionRetries(), 1, 'one retry');
  eq(t.takeDescriptionRetries(), 0, 'counted once');

  // The same connection, renegotiated (an ICE restart), is never replaced.
  FakePeerConnection.refusals = 1;
  await rejects(t.handleOffer({ type: 'offer', sdp: 'restart' }), 'a refusal on a connection in use');
  eq(FakePeerConnection.made.length, 2, 'no third peer connection');
  eq(second.closed, false, 'the one in use stays');
  t.destroy();
}

async function testOfferMadeAgain() {
  const t = setup(1);
  const offer = await t.createOffer();
  const [first, second] = FakePeerConnection.made;
  eq(first.closed, true, 'the refused one is closed');
  eq(second.channels, 1, 'the new one has the data channel');
  eq(offer.sdp, 'offer 2', 'its offer is the one sent');
  eq(t.takeDescriptionRetries(), 1, 'one retry');

  // An ICE restart on the connection in use is not retried either.
  FakePeerConnection.refusals = 1;
  await rejects(t.createOffer({ iceRestart: true }), 'a refused ICE restart');
  eq(FakePeerConnection.made.length, 2, 'no third peer connection for a restart');
  t.destroy();
}

async function testAtMostThreeTimes() {
  const s = setup(2);
  const answer = await s.handleOffer({ type: 'offer', sdp: 'offer' });
  eq(answer.sdp, 'answer 3', 'refused twice, made the third time');
  eq(s.takeDescriptionRetries(), 2, 'two retries');
  s.destroy();

  const t = setup(3);
  await rejects(t.handleOffer({ type: 'offer', sdp: 'offer' }), 'refused three times');
  eq(FakePeerConnection.made.length, 3, 'tried three times, no more');

  const u = setup(0);
  await rejects(u.handleOffer({ type: 'offer', sdp: 'unreadable' }), 'an unreadable offer');
  eq(FakePeerConnection.made.length, 1, 'an unreadable offer is not tried again');
  eq(u.takeDescriptionRetries(), 0, 'and is no retry');
  t.destroy();
  u.destroy();
}

export async function runTransportStartOverTest() {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
  globalThis.RTCPeerConnection = FakePeerConnection;
  try {
    await testAnswerMadeAgain();
    await testOfferMadeAgain();
    await testAtMostThreeTimes();
  } finally {
    if (had) Object.defineProperty(globalThis, 'RTCPeerConnection', had);
    else delete globalThis.RTCPeerConnection;
  }
  console.log('PASS: transport (a refused description is made again on a new connection, up to twice)');
}
