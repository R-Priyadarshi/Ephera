/**
 * EPHERA — Connection route (direct or through a relay)
 *
 * The page says "Connected directly" or "Connected through a relay". It may only say
 * either when the connection's own statistics show it, in every way browsers mark the
 * pair in use, and it never calls a route direct that could be a relay.
 */

import { findSelectedCandidatePair, classifyConnectionRoute, readConnectionRoute } from '../route.js';

function eq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`FAIL: ${message} (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`);
  }
}

const stats = (list) => new Map(list.map((v) => [v.id, v]));
const candidate = (id, candidateType) => ({ id, type: id.startsWith('L') ? 'local-candidate' : 'remote-candidate', candidateType });
const pair = (id, local, remote, extra = {}) => ({ id, type: 'candidate-pair', localCandidateId: local, remoteCandidateId: remote, ...extra });

function testClassify() {
  eq(classifyConnectionRoute('host', 'host'), 'direct', 'two devices on one network');
  eq(classifyConnectionRoute('srflx', 'host'), 'direct', 'through a NAT, still direct');
  eq(classifyConnectionRoute('srflx', 'srflx'), 'direct', 'through two NATs, still direct');
  eq(classifyConnectionRoute('relay', 'host'), 'relay', 'this side uses the relay');
  eq(classifyConnectionRoute('srflx', 'relay'), 'relay', 'the other side uses the relay');
  eq(classifyConnectionRoute('relay', 'relay'), 'relay', 'both sides use a relay');
  // A relay's address can be learned as peer-reflexive before it is announced.
  eq(classifyConnectionRoute('host', 'prflx'), '', 'a peer-reflexive address is not called direct');
  eq(classifyConnectionRoute('prflx', 'srflx'), '', 'on either side');
  eq(classifyConnectionRoute('relay', 'prflx'), 'relay', 'a relay is a relay whatever the other end is');
  eq(classifyConnectionRoute(undefined, 'host'), '', 'a missing type is not known');
  eq(classifyConnectionRoute(null, null), '', 'nothing known');
  eq(classifyConnectionRoute('HOST', 'host'), '', 'an unknown spelling is not known');
}

function testSelectedPair() {
  // Chromium and WebKit: the transport names the pair.
  const viaTransport = stats([
    { id: 'T1', type: 'transport', selectedCandidatePairId: 'P2' },
    pair('P1', 'L1', 'R1', { nominated: true, state: 'succeeded' }),
    pair('P2', 'L2', 'R2'),
    candidate('L1', 'host'), candidate('R1', 'host'),
    candidate('L2', 'relay'), candidate('R2', 'srflx'),
  ]);
  eq(findSelectedCandidatePair(viaTransport).id, 'P2', 'the pair the transport names wins');
  eq(readConnectionRoute(viaTransport), 'relay', 'and its route is read');

  // Firefox: the pair says so itself.
  const viaSelected = stats([
    pair('P1', 'L1', 'R1', { nominated: true, state: 'succeeded' }),
    pair('P2', 'L2', 'R2', { selected: true }),
    candidate('L1', 'relay'), candidate('R1', 'relay'),
    candidate('L2', 'host'), candidate('R2', 'srflx'),
  ]);
  eq(findSelectedCandidatePair(viaSelected).id, 'P2', 'a pair marked selected');
  eq(readConnectionRoute(viaSelected), 'direct', 'direct when both ends are plain');

  // Neither: the nominated pair that succeeded.
  const viaNominated = stats([
    pair('P1', 'L1', 'R1', { nominated: false, state: 'succeeded' }),
    pair('P2', 'L2', 'R2', { nominated: true, state: 'in-progress' }),
    pair('P3', 'L3', 'R3', { nominated: true, state: 'succeeded' }),
    candidate('L3', 'srflx'), candidate('R3', 'relay'),
  ]);
  eq(findSelectedCandidatePair(viaNominated).id, 'P3', 'the nominated pair that succeeded');
  eq(readConnectionRoute(viaNominated), 'relay', 'relay on the far side');

  // Not enough to tell.
  eq(findSelectedCandidatePair(stats([pair('P1', 'L1', 'R1')])), null, 'no pair in use');
  eq(readConnectionRoute(stats([pair('P1', 'L1', 'R1')])), '', 'no route without a pair in use');
  eq(readConnectionRoute(stats([{ id: 'T1', type: 'transport', selectedCandidatePairId: 'gone' }])), '', 'a pair that is not in the report');
  eq(readConnectionRoute(stats([
    { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' },
    pair('P1', 'L1', 'R1'),
    candidate('L1', 'host'),
  ])), '', 'a candidate that is not in the report');
  eq(readConnectionRoute(stats([
    { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' },
    { id: 'P1', type: 'something-else' },
  ])), '', 'an id that names something else');
  eq(readConnectionRoute(null), '', 'no statistics at all');
  eq(findSelectedCandidatePair({}), null, 'not a map');
}

export async function runRouteTest() {
  console.log('--- STARTING CONNECTION ROUTE TEST ---');
  testClassify();
  testSelectedPair();
  console.log('--- CONNECTION ROUTE TEST PASSED ---');
}
