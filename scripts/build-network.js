#!/usr/bin/env node
// Builds public/data/network.json from raw GTFS feeds in data/raw/{SF,CT,BA}/
// One representative trip per route+direction (the one with the most stops),
// its shape (simplified), the ordered stop list with cumulative distance along
// the shape and scheduled seconds from trip start. That's enough for the
// frontend to project live vehicles onto lines and estimate arrivals.

const fs = require('fs');
const path = require('path');

const RAW = path.join(__dirname, '..', 'data', 'raw');
const OUT = path.join(__dirname, '..', 'public', 'data', 'network.json');

function parseCSV(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c === '\r') { /* skip */ }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  const header = rows.shift().map(h => h.replace(/^﻿/, ''));
  return rows.filter(r => r.length > 1).map(r => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}
const load = (ag, f) => parseCSV(fs.readFileSync(path.join(RAW, ag, f), 'utf8'));

const R = 6371000;
function haversine(a, b) {
  const dLat = (b[1] - a[1]) * Math.PI / 180, dLon = (b[0] - a[0]) * Math.PI / 180;
  const la1 = a[1] * Math.PI / 180, la2 = b[1] * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// Douglas-Peucker in degrees (tolerance ~ 8m at SF latitude)
function simplify(pts, tol = 0.00004) {
  if (pts.length < 3) return pts;
  const sqTol = tol * tol;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    let maxD = 0, idx = -1;
    const [x1, y1] = pts[s], [x2, y2] = pts[e];
    const dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy;
    for (let i = s + 1; i < e; i++) {
      const [x, y] = pts[i];
      let t = len2 ? ((x - x1) * dx + (y - y1) * dy) / len2 : 0; t = Math.max(0, Math.min(1, t));
      const px = x1 + t * dx - x, py = y1 + t * dy - y; const d = px * px + py * py;
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > sqTol) { keep[idx] = 1; stack.push([s, idx], [idx, e]); }
  }
  return pts.filter((_, i) => keep[i]);
}
// cumulative metres along polyline
function cumdist(pts) {
  const c = [0];
  for (let i = 1; i < pts.length; i++) c.push(c[i - 1] + haversine(pts[i - 1], pts[i]));
  return c;
}
// project point onto polyline -> distance along (m)
function projectAlong(pts, cum, p) {
  let best = Infinity, bestAlong = 0;
  const cosLat = Math.cos(p[1] * Math.PI / 180);
  for (let i = 1; i < pts.length; i++) {
    const [x1, y1] = pts[i - 1], [x2, y2] = pts[i];
    const dx = (x2 - x1) * cosLat, dy = y2 - y1;
    const px = (p[0] - x1) * cosLat, py = p[1] - y1;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? (px * dx + py * dy) / len2 : 0; t = Math.max(0, Math.min(1, t));
    const ex = px - t * dx, ey = py - t * dy; const d = ex * ex + ey * ey;
    if (d < best) { best = d; bestAlong = cum[i - 1] + t * (cum[i] - cum[i - 1]); }
  }
  return { along: bestAlong, distDeg: Math.sqrt(best) };
}
const toSec = t => { const [h, m, s] = t.split(':').map(Number); return h * 3600 + m * 60 + (s || 0); };

const AGENCIES = {
  SF: { name: 'Muni', color: '#BF2B45' },
  BA: { name: 'BART', color: '#0099CC' },
  CT: { name: 'Caltrain', color: '#E31837' },
};
const MUNI_BUS_DEFAULT = '005B95';

const routesOut = [];
const stopsOut = [];
const stopIndex = new Map(); // key -> index into stopsOut

function addStop(agency, id, name, lat, lon) {
  const key = agency + ':' + id;
  if (stopIndex.has(key)) return stopIndex.get(key);
  stopIndex.set(key, stopsOut.length);
  stopsOut.push({ id: key, name, lat: +(+lat).toFixed(6), lon: +(+lon).toFixed(6), agency, routes: [] });
  return stopsOut.length - 1;
}

for (const ag of ['SF', 'BA', 'CT']) {
  console.error('processing', ag);
  const routes = load(ag, 'routes.txt');
  const trips = load(ag, 'trips.txt');
  const stops = load(ag, 'stops.txt');
  const shapesRaw = load(ag, 'shapes.txt');
  const stopTimesRaw = load(ag, 'stop_times.txt');
  let directions = [];
  try { directions = load(ag, 'directions.txt'); } catch {}
  const dirName = new Map(directions.map(d => [d.route_id + '|' + d.direction_id, d.direction]));

  const stopById = new Map(stops.map(s => [s.stop_id, s]));
  // BART/Caltrain: collapse platforms to parent stations
  const canonicalStop = sid => { const s = stopById.get(sid); if (!s) return null; if (s.parent_station && stopById.has(s.parent_station)) return stopById.get(s.parent_station); return s; };

  const shapes = new Map();
  for (const p of shapesRaw) { if (!shapes.has(p.shape_id)) shapes.set(p.shape_id, []); shapes.get(p.shape_id).push([+p.shape_pt_sequence, +p.shape_pt_lon, +p.shape_pt_lat]); }
  for (const [k, v] of shapes) { v.sort((a, b) => a[0] - b[0]); shapes.set(k, v.map(x => [x[1], x[2]])); }

  const stByTrip = new Map();
  for (const st of stopTimesRaw) { if (!stByTrip.has(st.trip_id)) stByTrip.set(st.trip_id, []); stByTrip.get(st.trip_id).push(st); }
  for (const v of stByTrip.values()) v.sort((a, b) => +a.stop_sequence - +b.stop_sequence);

  // group trips by route+direction, choose the trip with most stops (tie: most common shape)
  const groups = new Map();
  for (const t of trips) {
    const k = t.route_id + '|' + (t.direction_id || '0');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }

  for (const r of routes) {
    if (ag === 'BA' && r.route_type === '3') continue; // bus bridges
    const type = +r.route_type;
    let color = (r.route_color || '').trim();
    if (!color) color = ag === 'SF' ? MUNI_BUS_DEFAULT : AGENCIES[ag].color.slice(1);
    let text = (r.route_text_color || '').trim() || 'FFFFFF';
    const rid = ag + ':' + r.route_id;
    const out = { id: rid, agency: ag, short: r.route_short_name || r.route_id, long: r.route_long_name || '', type, color: '#' + color, text: '#' + text, dirs: {} };
    for (const d of ['0', '1']) {
      const g = groups.get(r.route_id + '|' + d);
      if (!g || !g.length) continue;
      // count stops per trip
      // most common shape in this direction (avoids yard pull-outs / short turns), then the trip on it with most stops
      const shapeCount = new Map();
      for (const t of g) if (shapes.has(t.shape_id) && stByTrip.has(t.trip_id)) shapeCount.set(t.shape_id, (shapeCount.get(t.shape_id) || 0) + 1);
      if (!shapeCount.size) continue;
      const topShape = [...shapeCount.entries()].sort((a, b) => b[1] - a[1])[0][0];
      let best = null, bestN = -1;
      const headsigns = new Map();
      for (const t of g) {
        const st = stByTrip.get(t.trip_id); if (!st) continue;
        headsigns.set(t.trip_headsign, (headsigns.get(t.trip_headsign) || 0) + 1);
        if (t.shape_id === topShape && st.length > bestN) { bestN = st.length; best = t; }
      }
      if (!best) continue;
      const st = stByTrip.get(best.trip_id);
      const shape = simplify(shapes.get(best.shape_id));
      const cum = cumdist(shape);
      const t0 = toSec(st[0].departure_time || st[0].arrival_time);
      const seq = [];
      let lastAlong = -1;
      for (const s of st) {
        const cs = canonicalStop(s.stop_id); if (!cs) continue;
        const idx = addStop(ag, cs.stop_id, cs.stop_name, cs.stop_lat, cs.stop_lon);
        const pr = projectAlong(shape, cum, [+cs.stop_lon, +cs.stop_lat]);
        let along = pr.along; if (along < lastAlong) along = lastAlong; lastAlong = along;
        const sec = toSec(s.arrival_time || s.departure_time) - t0;
        seq.push([idx, Math.round(along), sec]);
      }
      const headsign = [...headsigns.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || best.trip_headsign || '';
      out.dirs[d] = { headsign, name: dirName.get(r.route_id + '|' + d) || '', shape: shape.map(p => [+p[0].toFixed(5), +p[1].toFixed(5)]), len: Math.round(cum[cum.length - 1]), stops: seq };
    }
    if (Object.keys(out.dirs).length) routesOut.push(out);
  }
}

// BART: GTFS has one route per (color, direction) e.g. Yellow-N / Yellow-S. Merge into one route per color.
{
  const merged = new Map();
  for (let i = routesOut.length - 1; i >= 0; i--) {
    const r = routesOut[i];
    if (r.agency !== 'BA') continue;
    const m = /^(.+)-(N|S)$/.exec(r.short);
    if (!m) continue;
    const [, color, ns] = m;
    if (!merged.has(color)) merged.set(color, { id: 'BA:' + color, agency: 'BA', short: color, long: r.long.replace(/ to .*$/, ''), type: r.type, color: r.color, text: r.text, dirs: {} });
    const target = merged.get(color);
    // pick the direction with the most stops from this variant; N -> dir 0, S -> dir 1
    const bestDir = Object.values(r.dirs).sort((a, b) => b.stops.length - a.stops.length)[0];
    const d = ns === 'N' ? '0' : '1';
    if (!target.dirs[d] || target.dirs[d].stops.length < bestDir.stops.length) target.dirs[d] = { ...bestDir, name: ns === 'N' ? 'Northbound' : 'Southbound' };
    if (!target.longs) target.longs = [];
    target.longs.push(r.long);
    routesOut.splice(i, 1);
  }
  for (const r of merged.values()) {
    const ends = new Set(); for (const l of r.longs) l.split(' to ').forEach(x => ends.add(x.trim()));
    r.long = [...ends].join(' – '); delete r.longs;
    routesOut.push(r);
  }
}
// stop -> routes index (route index, dir, position in seq)
routesOut.forEach((r, ri) => {
  for (const d of Object.keys(r.dirs)) r.dirs[d].stops.forEach(([si], pos) => stopsOut[si].routes.push([ri, +d, pos]));
});

const out = { builtAt: new Date().toISOString(), agencies: AGENCIES, routes: routesOut, stops: stopsOut };
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out));
console.error('routes', routesOut.length, 'stops', stopsOut.length, 'bytes', fs.statSync(OUT).size);
