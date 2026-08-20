(function initializePlannerCore(root, factory) {
  const api = factory();

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.MuniPlanner = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const WALK_MPS = 1.3;
  const WALK_STREET_FACTOR = 1.18;
  const BOARDING_BUFFER_S = 90;

  function estimateWalk(distanceM) {
    const directDistanceM = Math.max(0, Math.round(Number(distanceM) || 0));
    const routeDistanceM = Math.round(directDistanceM * WALK_STREET_FACTOR);
    const seconds = Math.round(routeDistanceM / WALK_MPS);
    const minutes = seconds === 0 ? 0 : Math.max(1, Math.ceil(seconds / 60));

    return { directDistanceM, routeDistanceM, seconds, minutes };
  }

  function leaveInSeconds(etaSeconds, walkSeconds) {
    return Math.max(0, Math.round(etaSeconds - walkSeconds - BOARDING_BUFFER_S));
  }

  function makeWatchSelection(candidate, context, now = Date.now()) {
    if (!candidate?.v?.id) throw new TypeError('A watch selection needs a vehicle prediction');

    return {
      routeId: context.routeId,
      direction: context.direction,
      vehicleId: candidate.v.id,
      watchIdentity: candidate.watchIdentity || null,
      selectedAt: now,
      targetArrivalAt: candidate.arrivesAt || now + candidate.eta * 1000,
      initialEta: candidate.eta,
      alertArmed: false,
      alertFired: false,
    };
  }

  function matchWatchedCandidate(watch, candidates) {
    if (!watch || !Array.isArray(candidates)) return null;

    if (!watch.watchIdentity) {
      return candidates.find(candidate => candidate.v?.id === watch.vehicleId) || null;
    }

    const compatible = candidates.filter(candidate => candidate.watchIdentity === watch.watchIdentity);
    if (!compatible.length) return null;

    return compatible.reduce((best, candidate) => {
      const arrival = candidate.arrivesAt || Infinity;
      const difference = Math.abs(arrival - watch.targetArrivalAt);
      if (!best || difference < best.difference) return { candidate, difference };
      return best;
    }, null).candidate;
  }

  function shouldFireGoAlert(watch, secondsUntilLeave) {
    return Boolean(watch?.alertArmed && !watch.alertFired && secondsUntilLeave <= 0);
  }

  return Object.freeze({
    BOARDING_BUFFER_S,
    WALK_MPS,
    WALK_STREET_FACTOR,
    estimateWalk,
    leaveInSeconds,
    makeWatchSelection,
    matchWatchedCandidate,
    shouldFireGoAlert,
  });
}));
