const assert = require('node:assert/strict');
const test = require('node:test');

const {
  BOARDING_BUFFER_S,
  WATCH_MATCH_WINDOW_MS,
  estimateWalk,
  findWatchCandidate,
  leaveInSeconds,
  makeWatchTarget,
  makeWatchSelection,
  matchWatchedCandidate,
  shouldFireGoAlert,
} = require('./planner-core');

test('estimates separate street-adjusted walks to and from stations', () => {
  const toStation = estimateWalk(250);
  const fromStation = estimateWalk(80);

  assert.deepEqual(toStation, {
    directDistanceM: 250,
    routeDistanceM: 295,
    seconds: 227,
    minutes: 4,
  });
  assert.equal(fromStation.minutes, 2);
  assert.ok(toStation.seconds > fromStation.seconds);
});

test('calculates when to leave from the selected arrival and walk', () => {
  assert.equal(BOARDING_BUFFER_S, 90);
  assert.equal(leaveInSeconds(10 * 60, 4 * 60), 270);
  assert.equal(leaveInSeconds(4 * 60, 4 * 60), 0);
});

test('keeps watching the exact selected Muni vehicle when predictions reorder', () => {
  const now = 1_700_000_000_000;
  const candidates = [
    { v: { id: 'SF:J:first' }, eta: 5 * 60 },
    { v: { id: 'SF:J:chosen' }, eta: 10 * 60 },
  ];
  const watch = makeWatchSelection(candidates[1], { routeId: 'SF:J', direction: 0 }, now);
  const reordered = [
    { v: { id: 'SF:J:new-first' }, eta: 2 * 60 },
    { v: { id: 'SF:J:chosen' }, eta: 8 * 60 },
  ];

  assert.equal(watch.vehicleId, 'SF:J:chosen');
  assert.equal(matchWatchedCandidate(watch, reordered), reordered[1]);
});

test('starts watching the rendered arrival even when the display order changes before click', () => {
  const now = 1_700_000_000_000;
  const rendered = [
    { v: { id: 'SF:F:first' }, eta: 5 * 60 },
    { v: { id: 'SF:F:chosen' }, eta: 10 * 60 },
  ];
  const clickedTarget = makeWatchTarget(rendered[1], now);
  const recomputed = [
    { v: { id: 'SF:F:surprise' }, eta: 1 * 60 },
    { v: { id: 'SF:F:first' }, eta: 4 * 60 },
    { v: { id: 'SF:F:chosen' }, eta: 9 * 60 },
  ];

  assert.equal(findWatchCandidate(clickedTarget, recomputed), recomputed[2]);
});

test('matches a selected BART prediction by destination and arrival window', () => {
  const now = 1_700_000_000_000;
  const watch = makeWatchSelection({
    v: { id: 'BA:Yellow:0:POWL:10' },
    eta: 10 * 60,
    watchIdentity: 'BA:Yellow|0|ANTC|10|2',
  }, { routeId: 'BA:Yellow', direction: 0 }, now);
  const candidates = [
    {
      v: { id: 'BA:Yellow:0:POWL:10' },
      eta: 24 * 60,
      watchIdentity: 'BA:Yellow|0|ANTC|10|2',
      arrivesAt: now + 24 * 60 * 1000,
    },
    {
      v: { id: 'BA:Yellow:0:POWL:9' },
      eta: 9 * 60,
      watchIdentity: 'BA:Yellow|0|ANTC|10|2',
      arrivesAt: now + 11 * 60 * 1000,
    },
  ];

  assert.equal(WATCH_MATCH_WINDOW_MS, 4 * 60 * 1000);
  assert.equal(matchWatchedCandidate(watch, candidates), candidates[1]);
});

test('does not pivot a BART watch to a later train with the same public identity', () => {
  const now = 1_700_000_000_000;
  const watch = makeWatchSelection({
    v: { id: 'BA:Yellow:0:POWL:10' },
    eta: 10 * 60,
    watchIdentity: 'BA:Yellow|0|ANTC|10|2',
    arrivesAt: now + 10 * 60 * 1000,
  }, { routeId: 'BA:Yellow', direction: 0 }, now);
  const laterTrain = {
    v: { id: 'BA:Yellow:0:POWL:26' },
    eta: 26 * 60,
    watchIdentity: 'BA:Yellow|0|ANTC|10|2',
    arrivesAt: now + 26 * 60 * 1000,
  };

  assert.equal(matchWatchedCandidate(watch, [laterTrain]), null);
});

test('fires an armed go alert once when the leave threshold is reached', () => {
  assert.equal(shouldFireGoAlert({ alertArmed: true, alertFired: false }, 0), true);
  assert.equal(shouldFireGoAlert({ alertArmed: false, alertFired: false }, 0), false);
  assert.equal(shouldFireGoAlert({ alertArmed: true, alertFired: true }, 0), false);
  assert.equal(shouldFireGoAlert({ alertArmed: true, alertFired: false }, 30), false);
});
