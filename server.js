// Where's My Muni — tiny always-on server.
// Polls 511.org GTFS-RT vehicle positions (Muni + Caltrain) once a minute and the
// BART real-time API every 30s, keeps everything in memory, and serves it to every
// client from cache. 511 allows 60 requests/hour/token, hence the single poller.

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { transit_realtime: rt } = require('gtfs-realtime-bindings');

// --- config -----------------------------------------------------------------
if (fs.existsSync(path.join(__dirname, '.env'))) {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line); if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const PORT = +process.env.PORT || 3000;
const FIVE11_KEY = process.env.FIVE11_API_KEY || '';
const POLL_511_MS = +process.env.POLL_511_MS || 65_000;       // ~55 calls/hour, under the 60/hr cap
const POLL_BART_MS = +process.env.POLL_BART_MS || 30_000;
const BART_KEY = process.env.BART_API_KEY || 'MW9S-E7SL-26DU-VV8V'; // BART's public demo key
const AGENCIES = new Set(['SF', 'CT', 'BA']);
const PUBLIC = path.join(__dirname, 'public');

const network = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'data', 'network.json'), 'utf8'));
const routeById = new Map(network.routes.map(r => [r.id, r]));
const stopIdx = new Map(network.stops.map((s, i) => [s.id, i]));

// --- state ------------------------------------------------------------------
const state = {
  transit: { vehicles: [], feedTs: 0, fetchedAt: 0, error: null, calls: 0, lastStatus: null },
  bart: { stations: {}, trains: [], fetchedAt: 0, error: null, time: '' },
};

// --- 511 poller -------------------------------------------------------------
let backoff511 = 0;
async function poll511() {
  if (!FIVE11_KEY) { state.transit.error = 'no FIVE11_API_KEY'; return; }
  const url = `https://api.511.org/transit/vehiclepositions?api_key=${FIVE11_KEY}&agency=RG`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    state.transit.calls++;
    state.transit.lastStatus = res.status;
    if (res.status === 429) { backoff511 = Math.min((backoff511 || POLL_511_MS) * 2, 10 * 60_000); state.transit.error = '429 rate limited'; return; }
    if (!res.ok) { state.transit.error = 'HTTP ' + res.status; return; }
    backoff511 = 0;
    const buf = Buffer.from(await res.arrayBuffer());
    const msg = rt.FeedMessage.decode(buf);
    const out = [];
    for (const e of msg.entity) {
      const v = e.vehicle; if (!v || !v.position) continue;
      const routeId = v.trip?.routeId || '';
      const ag = routeId.split(':')[0];
      if (!AGENCIES.has(ag)) continue;
      out.push({
        id: ag + ':' + (v.vehicle?.id || e.id),
        agency: ag,
        route: routeId,
        dir: v.trip?.directionId ?? null,
        trip: v.trip?.tripId || null,
        lat: +v.position.latitude.toFixed(6),
        lon: +v.position.longitude.toFixed(6),
        bearing: v.position.bearing ?? null,
        speed: v.position.speed ?? null,
        ts: v.timestamp ? Number(v.timestamp) : null,
        stopSeq: v.currentStopSequence ?? null,
        status: v.currentStatus ?? null,
        stopId: v.stopId || null,
        occ: v.occupancyStatus ?? null,
        label: v.vehicle?.label || null,
      });
    }
    state.transit.vehicles = out;
    state.transit.feedTs = Number(msg.header.timestamp) || Math.floor(Date.now() / 1000);
    state.transit.fetchedAt = Date.now();
    state.transit.error = null;
    console.log(new Date().toISOString(), '511 ok', out.length, 'vehicles (calls', state.transit.calls + ')');
  } catch (err) {
    state.transit.error = String(err.message || err);
    console.error(new Date().toISOString(), '511 error', state.transit.error);
  } finally {
    const wait = backoff511 || POLL_511_MS;
    state.transit.nextPollAt = Date.now() + wait;
    setTimeout(poll511, wait);
  }
}

// --- BART poller + train synthesis -----------------------------------------
// BART does not publish vehicle positions. We take real-time arrival estimates for
// every station and place a train on the line between the previous station and
// the one it's about to reach, using scheduled segment time to interpolate.
const COLOR_TO_ROUTE = { YELLOW: 'BA:Yellow', ORANGE: 'BA:Orange', GREEN: 'BA:Green', RED: 'BA:Red', BLUE: 'BA:Blue', GREY: 'BA:Grey', GRAY: 'BA:Grey', BEIGE: 'BA:Grey' };

function pointAlong(shape, cum, along) {
  if (along <= 0) return shape[0];
  for (let i = 1; i < shape.length; i++) {
    if (cum[i] >= along) {
      const t = (along - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
      return [shape[i - 1][0] + t * (shape[i][0] - shape[i - 1][0]), shape[i - 1][1] + t * (shape[i][1] - shape[i - 1][1])];
    }
  }
  return shape[shape.length - 1];
}
const cumCache = new Map();
function cumFor(route, d) {
  const k = route.id + '|' + d;
  if (cumCache.has(k)) return cumCache.get(k);
  const sh = route.dirs[d].shape; const c = [0];
  for (let i = 1; i < sh.length; i++) {
    const dLat = (sh[i][1] - sh[i - 1][1]) * Math.PI / 180, dLon = (sh[i][0] - sh[i - 1][0]) * Math.PI / 180;
    const la1 = sh[i - 1][1] * Math.PI / 180, la2 = sh[i][1] * Math.PI / 180;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
    c.push(c[i - 1] + 2 * 6371000 * Math.asin(Math.sqrt(h)));
  }
  cumCache.set(k, c); return c;
}
function bearingBetween(a, b) {
  const y = Math.sin((b[0] - a[0]) * Math.PI / 180) * Math.cos(b[1] * Math.PI / 180);
  const x = Math.cos(a[1] * Math.PI / 180) * Math.sin(b[1] * Math.PI / 180) - Math.sin(a[1] * Math.PI / 180) * Math.cos(b[1] * Math.PI / 180) * Math.cos((b[0] - a[0]) * Math.PI / 180);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function synthesizeBart(stations) {
  const trains = [];
  const seen = new Set();
  for (const [abbr, etds] of Object.entries(stations)) {
    const stopId = network.bartAbbr[abbr]; if (!stopId) continue;
    const si = stopIdx.get(stopId);
    for (const e of etds) {
      const rid = COLOR_TO_ROUTE[e.color]; const route = rid && routeById.get(rid); if (!route) continue;
      const destStop = network.bartAbbr[e.destAbbr]; const di = destStop != null ? stopIdx.get(destStop) : null;
      // pick direction whose sequence has this station before the destination
      let d = null, pos = -1;
      for (const dd of Object.keys(route.dirs)) {
        const seq = route.dirs[dd].stops;
        const p = seq.findIndex(s => s[0] === si); if (p < 0) continue;
        const pd = di != null ? seq.findIndex(s => s[0] === di) : -1;
        if (pd > p || (pd < 0 && ((e.direction === 'North') === (dd === '0')))) { d = dd; pos = p; break; }
      }
      if (d == null) continue;
      const seq = route.dirs[d].stops;
      const m = e.minutes; // 0 = Leaving
      const cum = cumFor(route, d);
      let along, prevIdx = pos - 1;
      if (m === 0) along = seq[pos][1];
      else if (prevIdx >= 0) {
        const seg = Math.max(60, seq[pos][2] - seq[prevIdx][2]); // scheduled seconds prev -> here
        if (m * 60 >= seg) continue; // still before the previous station; that station will report it
        along = seq[pos][1] - (m * 60 / seg) * (seq[pos][1] - seq[prevIdx][1]);
      } else {
        if (m > 1) continue; // waiting at the origin terminal, not yet on the map
        along = seq[pos][1];
      }
      const key = `${rid}|${d}|${Math.round(along / 150)}`; // dedupe near-identical placements
      if (seen.has(key)) continue; seen.add(key);
      const p = pointAlong(route.dirs[d].shape, cum, along);
      const ahead = pointAlong(route.dirs[d].shape, cum, Math.min(along + 80, cum[cum.length - 1]));
      const speed = m > 0 ? Math.min(28, (seq[pos][1] - along) / (m * 60)) : 0; // implied m/s toward the next station
      trains.push({
        id: `BA:${route.short}:${d}:${abbr}:${m}`,
        agency: 'BA', route: rid, dir: +d, trip: null,
        lat: +p[1].toFixed(6), lon: +p[0].toFixed(6),
        bearing: Math.round(bearingBetween(p, ahead)), speed: +speed.toFixed(1),
        ts: Math.floor(Date.now() / 1000), stopSeq: null,
        status: m === 0 ? 'STOPPED_AT' : 'IN_TRANSIT_TO', stopId, occ: null,
        label: `${e.length}-car ${e.destination}`, estimated: true, nextStop: stopId, minutes: m, dest: e.destination,
      });
    }
  }
  return trains;
}

async function pollBart() {
  try {
    const res = await fetch(`https://api.bart.gov/api/etd.aspx?cmd=etd&orig=ALL&key=${BART_KEY}&json=y`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    const stations = {};
    for (const st of (j.root.station || [])) {
      const list = [];
      for (const etd of (st.etd || [])) {
        for (const est of (etd.estimate || [])) {
          const minutes = est.minutes === 'Leaving' ? 0 : parseInt(est.minutes, 10);
          if (Number.isNaN(minutes)) continue;
          list.push({ destination: etd.destination, destAbbr: etd.abbreviation, minutes, platform: est.platform, direction: est.direction, length: +est.length || null, color: est.color, hex: est.hexcolor, delay: +est.delay || 0, cancel: est.cancelflag === '1' });
        }
      }
      list.sort((a, b) => a.minutes - b.minutes);
      stations[st.abbr] = list;
    }
    state.bart.stations = stations;
    state.bart.time = `${j.root.date} ${j.root.time}`;
    state.bart.trains = synthesizeBart(stations);
    state.bart.fetchedAt = Date.now();
    state.bart.error = null;
  } catch (err) {
    state.bart.error = String(err.message || err);
    console.error(new Date().toISOString(), 'bart error', state.bart.error);
  } finally {
    setTimeout(pollBart, POLL_BART_MS);
  }
}

// --- http -------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8', '.jpg': 'image/jpeg' };

function send(res, req, status, body, type, cache) {
  const headers = { 'Content-Type': type, 'Cache-Control': cache || 'no-cache', 'Access-Control-Allow-Origin': '*' };
  const acceptsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (acceptsGzip && body.length > 1024) {
    body = zlib.gzipSync(body, { level: 6 }); headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers); res.end(body);
}
const json = (res, req, obj, cache) => send(res, req, 200, Buffer.from(JSON.stringify(obj)), MIME['.json'], cache);

// pre-gzipped network file (big + static)
const networkGz = zlib.gzipSync(fs.readFileSync(path.join(PUBLIC, 'data', 'network.json')), { level: 9 });

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (p === '/api/vehicles') {
    const t = state.transit, b = state.bart;
    return json(res, req, {
      now: Date.now(), feedTs: t.feedTs, fetchedAt: t.fetchedAt, nextPollAt: t.nextPollAt || null, pollMs: POLL_511_MS, bartFetchedAt: b.fetchedAt,
      vehicles: t.vehicles.concat(b.trains),
      errors: { transit: t.error, bart: b.error },
    }, 'public, max-age=10');
  }
  if (p === '/api/bart') return json(res, req, { time: state.bart.time, fetchedAt: state.bart.fetchedAt, stations: state.bart.stations }, 'public, max-age=10');
  if (p === '/api/health') return json(res, req, { ok: true, uptime: process.uptime(), transit: { ...state.transit, vehicles: state.transit.vehicles.length }, bart: { fetchedAt: state.bart.fetchedAt, error: state.bart.error, trains: state.bart.trains.length } });
  if (p === '/data/network.json') {
    const headers = { 'Content-Type': MIME['.json'], 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' };
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { headers['Content-Encoding'] = 'gzip'; headers['Content-Length'] = networkGz.length; res.writeHead(200, headers); return res.end(networkGz); }
    return send(res, req, 200, fs.readFileSync(path.join(PUBLIC, 'data', 'network.json')), MIME['.json'], 'public, max-age=3600');
  }
  // static
  let file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    const ext = path.extname(file);
    return send(res, req, 200, fs.readFileSync(file), MIME[ext] || 'application/octet-stream', ext === '.html' ? 'no-cache' : 'public, max-age=300');
  }
  // SPA-ish: unknown paths render index (lets /?from=..&to=.. and pretty paths work)
  return send(res, req, 200, fs.readFileSync(path.join(PUBLIC, 'index.html')), MIME['.html'], 'no-cache');
});

server.listen(PORT, () => {
  console.log(`where's my muni listening on :${PORT} (511 key ${FIVE11_KEY ? 'set' : 'MISSING'})`);
  poll511();
  pollBart();
});
