// Ephera connection route: do the two devices reach each other directly, or through a
// relay (a TURN server)?
//
// Read from the connection's own statistics, and from candidate types only: no address,
// port or server name is looked at here. A device's own candidate type is set by its
// browser. The other end's is the one it announced during setup (THREAT_MODEL.md, 1.3).

/**
 * The candidate pair a connection is using, from a Map of its statistics by id, or null.
 * Browsers mark it in different ways.
 */
function findSelectedCandidatePair(byId) {
  if (!byId || typeof byId.values !== 'function') return null;

  for (const v of byId.values()) {
    if (v && v.type === 'transport' && v.selectedCandidatePairId) {
      const pair = byId.get(v.selectedCandidatePairId);
      if (pair && pair.type === 'candidate-pair') return pair;
    }
  }
  for (const v of byId.values()) {
    if (v && v.type === 'candidate-pair' && v.selected === true) return v;
  }
  for (const v of byId.values()) {
    if (v && v.type === 'candidate-pair' && v.nominated === true && v.state === 'succeeded') return v;
  }
  return null;
}

/**
 * 'relay' when either end of the pair is a relay candidate, 'direct' when both are the
 * device's own address or its address as seen from outside, and '' otherwise. A
 * peer-reflexive candidate can be a relay's address that was learned before it was
 * announced, so it is not called direct.
 */
function classifyConnectionRoute(localType, remoteType) {
  if (localType === 'relay' || remoteType === 'relay') return 'relay';
  const plain = (type) => type === 'host' || type === 'srflx';
  return plain(localType) && plain(remoteType) ? 'direct' : '';
}

/** The route of a connection from a Map of its statistics by id. */
function readConnectionRoute(byId) {
  const pair = findSelectedCandidatePair(byId);
  if (!pair) return '';
  const local = pair.localCandidateId ? byId.get(pair.localCandidateId) : null;
  const remote = pair.remoteCandidateId ? byId.get(pair.remoteCandidateId) : null;
  return classifyConnectionRoute(local && local.candidateType, remote && remote.candidateType);
}

export {
  findSelectedCandidatePair,
  classifyConnectionRoute,
  readConnectionRoute,
};
