(function initializePlannerCore(root, factory) {
  const api = factory();

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.MuniPlanner = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const WALK_MPS = 1.3;
  const WALK_STREET_FACTOR = 1.18;
  const BOARDING_BUFFER_S = 90;
  const WATCH_MATCH_WINDOW_MS = 4 * 60 * 1000;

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

  function arrivalAt(candidate, now) {
    return candidate.arrivesAt || now + candidate.eta * 1000;
  }

  function makeWatchTarget(candidate, now = Date.now()) {
    if (!candidate?.v?.id) throw new TypeError('A watch target needs a vehicle prediction');

    return {
      vehicleId: candidate.v.id,
      watchIdentity: candidate.watchIdentity || null,
      targetArrivalAt: arrivalAt(candidate, now),
    };
  }

  function makeWatchSelection(candidate, context, now = Date.now()) {
    const target = makeWatchTarget(candidate, now);

    return {
      routeId: context.routeId,
      direction: context.direction,
      vehicleId: target.vehicleId,
      watchIdentity: target.watchIdentity,
      selectedAt: now,
      targetArrivalAt: target.targetArrivalAt,
      matchArrivalAt: target.targetArrivalAt,
      matchWindowMs: context.matchWindowMs || WATCH_MATCH_WINDOW_MS,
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

    const anchor = watch.matchArrivalAt || watch.targetArrivalAt;
    const matchWindowMs = Number.isFinite(watch.matchWindowMs) ? watch.matchWindowMs : WATCH_MATCH_WINDOW_MS;
    // BART ETDs expose no durable train/run id here, so the public identity is
    // paired with the originally selected arrival window to avoid pivoting to a
    // later train with the same destination/platform/car count.
    const compatible = candidates.filter(candidate => {
      if (candidate.watchIdentity !== watch.watchIdentity) return false;
      if (!anchor) return true;
      const arrival = candidate.arrivesAt;
      return Number.isFinite(arrival) && Math.abs(arrival - anchor) <= matchWindowMs;
    });
    if (!compatible.length) return null;

    return compatible.reduce((best, candidate) => {
      const arrival = candidate.arrivesAt || Infinity;
      const difference = anchor ? Math.abs(arrival - anchor) : 0;
      if (!best || difference < best.difference) return { candidate, difference };
      return best;
    }, null).candidate;
  }

  function findWatchCandidate(target, candidates) {
    if (!target) return null;
    return matchWatchedCandidate({
      vehicleId: target.vehicleId,
      watchIdentity: target.watchIdentity || null,
      targetArrivalAt: target.targetArrivalAt,
      matchArrivalAt: target.targetArrivalAt,
      matchWindowMs: target.matchWindowMs || WATCH_MATCH_WINDOW_MS,
    }, candidates);
  }

  function shouldFireGoAlert(watch, secondsUntilLeave) {
    return Boolean(watch?.alertArmed && !watch.alertFired && secondsUntilLeave <= 0);
  }

  return Object.freeze({
    BOARDING_BUFFER_S,
    WALK_MPS,
    WALK_STREET_FACTOR,
    WATCH_MATCH_WINDOW_MS,
    estimateWalk,
    leaveInSeconds,
    makeWatchTarget,
    makeWatchSelection,
    findWatchCandidate,
    matchWatchedCandidate,
    shouldFireGoAlert,
  });
}));
