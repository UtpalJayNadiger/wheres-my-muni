/* Where's My Muni? — frontend
 * Live map of Muni / BART / Caltrain vehicles + a tiny "from → to" planner that
 * highlights the lines that connect two places and shows the vehicles heading your way.
 */
(() => {
  const $ = s => document.querySelector(s);
  const SF = [-122.431, 37.773];
  const BASE_TITLE = document.title;
  const {
    WALK_MPS,
    estimateWalk,
    leaveInSeconds,
    makeWatchTarget,
    makeWatchSelection,
    findWatchCandidate,
    matchWatchedCandidate,
    shouldFireGoAlert,
  } = window.MuniPlanner;
  const MAX_WALK_M = 700;

  // ---------------------------------------------------------------- geometry
  const R = 6371000;
  const rad = d => d * Math.PI / 180;
  function dist(a, b) { // [lon,lat]
    const dLat = rad(b[1] - a[1]), dLon = rad(b[0] - a[0]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function cumdist(pts) { const c = [0]; for (let i = 1; i < pts.length; i++) c.push(c[i - 1] + dist(pts[i - 1], pts[i])); return c; }
  function projectAlong(pts, cum, p) {
    let best = Infinity, along = 0; const cosLat = Math.cos(rad(p[1]));
    for (let i = 1; i < pts.length; i++) {
      const [x1, y1] = pts[i - 1], [x2, y2] = pts[i];
      const dx = (x2 - x1) * cosLat, dy = y2 - y1, px = (p[0] - x1) * cosLat, py = p[1] - y1;
      const len2 = dx * dx + dy * dy; let t = len2 ? (px * dx + py * dy) / len2 : 0; t = Math.max(0, Math.min(1, t));
      const ex = px - t * dx, ey = py - t * dy, d = ex * ex + ey * ey;
      if (d < best) { best = d; along = cum[i - 1] + t * (cum[i] - cum[i - 1]); }
    }
    return { along, off: Math.sqrt(best) * 111320 };
  }
  function pointAlong(pts, cum, along) {
    if (along <= 0) return pts[0];
    for (let i = 1; i < pts.length; i++) if (cum[i] >= along) { const t = (along - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1); return [pts[i - 1][0] + t * (pts[i][0] - pts[i - 1][0]), pts[i - 1][1] + t * (pts[i][1] - pts[i - 1][1])]; }
    return pts[pts.length - 1];
  }
  function sliceShape(pts, cum, a, b) {
    const out = [pointAlong(pts, cum, a)];
    for (let i = 0; i < pts.length; i++) if (cum[i] > a && cum[i] < b) out.push(pts[i]);
    out.push(pointAlong(pts, cum, b)); return out;
  }
  const fmtMin = s => s < 45 ? 'now' : Math.round(s / 60) + ' min';
  const fmtDist = m => m < 160 ? Math.round(m / 10) * 10 + ' m' : (m / 1609).toFixed(1) + ' mi';
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------------------------------------------------------------- state
  let net = null;            // network.json
  const routeById = new Map();
  const dirCache = new Map(); // "routeId|d" -> {shape, cum, stops}
  let vehicles = [];         // latest from server
  let bartEtd = {};          // abbr -> estimates
  let bartFetchedAt = 0;     // server timestamp for the current BART ETD snapshot
  let bartAbbrOf = {};       // stopId -> abbr
  const kinds = { bus: true, rail: true, bart: true, caltrain: true };
  let origin = null, dest = null; // {name, lon, lat}
  let options = [];          // planner options
  let activeOpt = null;
  let watched = null;        // one exact upcoming vehicle prediction
  let swRegistration = null;

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').then(registration => {
      swRegistration = registration;
    }).catch(error => console.warn('notification service worker unavailable', error));
  }

  function kindOf(route) {
    if (route.agency === 'BA') return 'bart';
    if (route.agency === 'CT') return 'caltrain';
    return route.type === 3 ? 'bus' : 'rail';
  }
  function dirData(route, d) {
    const k = route.id + '|' + d;
    if (!dirCache.has(k)) { const D = route.dirs[d]; dirCache.set(k, { shape: D.shape, cum: cumdist(D.shape), stops: D.stops, headsign: D.headsign }); }
    return dirCache.get(k);
  }
  // scheduled seconds at a given along-distance on a route direction (piecewise linear between stops)
  function secAt(dd, along) {
    const s = dd.stops; if (!s.length) return 0;
    if (along <= s[0][1]) return s[0][2] - (s[0][1] - along) / 6;
    for (let i = 1; i < s.length; i++) if (s[i][1] >= along) { const f = (along - s[i - 1][1]) / ((s[i][1] - s[i - 1][1]) || 1); return s[i - 1][2] + f * (s[i][2] - s[i - 1][2]); }
    return s[s.length - 1][2];
  }

  // ---------------------------------------------------------------- map
  const map = new maplibregl.Map({
    container: 'map', style: 'https://tiles.openfreemap.org/styles/dark',
    center: SF, zoom: 12.2, minZoom: 8, maxZoom: 18, attributionControl: false, pitchWithRotate: false, dragRotate: false,
  });
  map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: 'Data: 511.org · SFMTA · BART · Caltrain' }), 'bottom-right');
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.touchZoomRotate.disableRotation();

  function chevronImage(size = 48) {
    const c = document.createElement('canvas'); c.width = c.height = size; const g = c.getContext('2d');
    g.translate(size / 2, size / 2); g.beginPath();
    g.moveTo(0, -size * 0.36); g.lineTo(size * 0.26, size * 0.28); g.lineTo(0, size * 0.12); g.lineTo(-size * 0.26, size * 0.28); g.closePath();
    g.fillStyle = '#fff'; g.fill();
    return g.getImageData(0, 0, size, size);
  }

  const empty = () => ({ type: 'FeatureCollection', features: [] });
  let networkPromise = null;
  let appBooted = false;

  function loadNetwork() {
    if (!networkPromise) {
      networkPromise = fetch('/data/network.json').then(response => {
        if (!response.ok) throw new Error(`Network data failed: HTTP ${response.status}`);
        return response.json();
      }).then(data => {
        net = data;
        for (const route of net.routes) routeById.set(route.id, route);
        for (const [abbr, stopId] of Object.entries(net.bartAbbr || {})) bartAbbrOf[stopId] = abbr;
        return net;
      }).catch(error => {
        networkPromise = null;
        throw error;
      });
    }
    return networkPromise;
  }

  async function bootstrapApp() {
    if (appBooted) return;
    appBooted = true;
    try {
      await loadNetwork();
      await refreshVehicles();
      setInterval(refreshVehicles, 10000);
      requestAnimationFrame(tick);
      readUrl();
    } catch (error) {
      appBooted = false;
      $('#count').textContent = `Could not load transit data: ${error.message}`;
      console.error('app bootstrap failed', error);
    }
  }

  map.on('load', async () => {
    await loadNetwork();
    map.addImage('chevron', chevronImage(), { sdf: true });

    // route lines
    const lines = empty();
    for (const r of net.routes) for (const d of Object.keys(r.dirs)) {
      lines.features.push({ type: 'Feature', properties: { id: r.id, kind: kindOf(r), color: r.color, short: r.short }, geometry: { type: 'LineString', coordinates: r.dirs[d].shape } });
    }
    map.addSource('routes', { type: 'geojson', data: lines });
    map.addLayer({ id: 'routes-bus', type: 'line', source: 'routes', filter: ['==', ['get', 'kind'], 'bus'], paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.6, 14, 1.6, 16, 3], 'line-opacity': 0.28 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
    map.addLayer({ id: 'routes-rail-glow', type: 'line', source: 'routes', filter: ['!=', ['get', 'kind'], 'bus'], paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 4, 14, 9], 'line-opacity': 0.12, 'line-blur': 3 } });
    map.addLayer({ id: 'routes-rail', type: 'line', source: 'routes', filter: ['!=', ['get', 'kind'], 'bus'], paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.4, 14, 3, 16, 5], 'line-opacity': 0.75 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
    map.addSource('highlight', { type: 'geojson', data: empty() });
    map.addLayer({ id: 'hl-glow', type: 'line', source: 'highlight', paint: { 'line-color': ['get', 'color'], 'line-width': 14, 'line-opacity': 0.25, 'line-blur': 6 } });
    map.addLayer({ id: 'hl-line', type: 'line', source: 'highlight', paint: { 'line-color': ['get', 'color'], 'line-width': 5, 'line-opacity': 0.95 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
    map.addSource('walk', { type: 'geojson', data: empty() });
    map.addLayer({ id: 'walk', type: 'line', source: 'walk', paint: { 'line-color': '#ffffff', 'line-width': 2.5, 'line-opacity': 0.8, 'line-dasharray': [1, 2] }, layout: { 'line-cap': 'round' } });
    map.addSource('stops', { type: 'geojson', data: empty() });
    map.addLayer({ id: 'stops', type: 'circle', source: 'stops', paint: { 'circle-radius': 6, 'circle-color': '#0b0d12', 'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 3 } });
    map.addLayer({ id: 'stops-label', type: 'symbol', source: 'stops', layout: { 'text-field': ['get', 'name'], 'text-size': 12, 'text-offset': [0, 1.2], 'text-anchor': 'top', 'text-font': ['Noto Sans Bold'] }, paint: { 'text-color': '#fff', 'text-halo-color': '#0b0d12', 'text-halo-width': 1.5 } });

    // vehicles
    map.addSource('trails', { type: 'geojson', data: empty() });
    map.addLayer({ id: 'trails', type: 'line', source: 'trails', paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 10, ['*', ['get', 'w'], 1.2], 14, ['*', ['get', 'w'], 2.6], 16, ['*', ['get', 'w'], 4.5]], 'line-opacity': ['get', 'op'], 'line-blur': 0.6 }, layout: { 'line-cap': 'round' } });
    map.addSource('vehicles', { type: 'geojson', data: empty() });
    map.addLayer({ id: 'veh-glow', type: 'circle', source: 'vehicles', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 5, 14, 12, 17, 18], 'circle-color': ['get', 'color'], 'circle-opacity': ['case', ['get', 'dim'], 0.05, 0.35], 'circle-blur': 1 } });
    map.addLayer({ id: 'veh-dot', type: 'circle', source: 'vehicles', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 2.6, 13, 4.5, 16, 8], 'circle-color': ['get', 'color'], 'circle-opacity': ['case', ['get', 'dim'], 0.18, 1], 'circle-stroke-color': '#0b0d12', 'circle-stroke-width': ['case', ['get', 'dim'], 0, 1.2] } });
    map.addLayer({ id: 'veh-arrow', type: 'symbol', source: 'vehicles', minzoom: 12.5, filter: ['all', ['has', 'bearing'], ['!', ['get', 'dim']]], layout: { 'icon-image': 'chevron', 'icon-size': ['interpolate', ['linear'], ['zoom'], 12.5, 0.32, 16, 0.55], 'icon-rotate': ['get', 'bearing'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-offset': [0, -34] }, paint: { 'icon-color': ['get', 'color'], 'icon-opacity': 0.9 } });
    map.addLayer({ id: 'veh-label', type: 'symbol', source: 'vehicles', minzoom: 13.2, filter: ['!', ['get', 'dim']], layout: { 'text-field': ['get', 'short'], 'text-size': 11, 'text-font': ['Noto Sans Bold'], 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-allow-overlap': false, 'text-optional': true }, paint: { 'text-color': '#fff', 'text-halo-color': '#0b0d12', 'text-halo-width': 1.4 } });
    map.addLayer({ id: 'veh-ring', type: 'circle', source: 'vehicles', filter: ['get', 'mine'], paint: { 'circle-radius': 16, 'circle-color': 'transparent', 'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 2, 'circle-stroke-opacity': 0.9 } });

    map.on('click', 'veh-dot', e => showVehiclePopup(e.features[0], e.lngLat));
    map.on('mouseenter', 'veh-dot', () => map.getCanvas().style.cursor = 'pointer');
    map.on('mouseleave', 'veh-dot', () => map.getCanvas().style.cursor = '');
    map.on('click', 'stops', e => {
      const f = e.features[0];
      new maplibregl.Popup({ offset: 10 }).setLngLat(e.lngLat).setHTML(`<div class="popup"><b>${esc(f.properties.name)}</b><div class="sub">${esc(f.properties.role)}</div></div>`).addTo(map);
    });

    if (activeOpt) selectOption(options.indexOf(activeOpt));
    else renderVehicles();
  });

  void bootstrapApp();

  // ---------------------------------------------------------------- vehicles
  // Each vehicle gets a "track": where it was when the feed last saw it, and how fast it was
  // moving along its route line. Between feed updates (511 only lets us poll once a minute)
  // we advance it along the line at that speed, then ease onto the real position when the
  // next update lands. Trails go from the previous real position to the current one.
  const tracks = new Map(); // id -> {dd, along0, speed, t0, from, prev, lastReal, capM}
  let poll = { fetchedAt: 0, nextPollAt: 0, pollMs: 65000 };
  const DEFAULT_SPEED = { bus: 0, rail: 0, bart: 14, caltrain: 18 };

  function bearingOfShapeAt(dd, along) {
    const a = pointAlong(dd.shape, dd.cum, Math.max(0, along - 20)), b = pointAlong(dd.shape, dd.cum, Math.min(dd.cum[dd.cum.length - 1], along + 20));
    return (Math.atan2(Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1])), Math.cos(rad(a[1])) * Math.sin(rad(b[1])) - Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]))) * 180 / Math.PI + 360) % 360;
  }
  function makeTrack(v, r, nowT, prevTrack) {
    const kind = kindOf(r);
    let speed = v.speed != null ? v.speed : DEFAULT_SPEED[kind];
    let best = null;
    // project onto the route line; if direction unknown, pick the direction whose tangent matches the bearing
    const dirs = v.dir != null && r.dirs[v.dir] ? [v.dir] : Object.keys(r.dirs).map(Number);
    for (const d of dirs) {
      const dd = dirData(r, d); const pr = projectAlong(dd.shape, dd.cum, [v.lon, v.lat]);
      if (pr.off > 80) continue;
      let score = pr.off;
      if (dirs.length > 1 && v.bearing != null) { const diff = Math.abs(((bearingOfShapeAt(dd, pr.along) - v.bearing + 540) % 360) - 180); score += diff * 2; }
      if (!best || score < best.score) best = { dd, along: pr.along, score };
    }
    const real = [v.lon, v.lat];
    const from = prevTrack ? currentPos(prevTrack, nowT) : real;
    const prev = prevTrack ? prevTrack.lastReal : null;
    // if the vehicle hasn't moved since last update, it's stopped: don't extrapolate
    if (prev && dist(prev, real) < 8) speed = 0;
    return { dd: best ? best.dd : null, along0: best ? best.along : 0, speed: speed * 0.9, t0: nowT, from, real, prev, lastReal: real, off: best ? best.score : 999 };
  }
  function targetPos(tr, t) {
    if (!tr.dd || tr.speed < 0.5) return tr.real;
    const dt = Math.min(90, (t - tr.t0) / 1000);
    const adv = Math.min(tr.speed * dt, 900);
    const p = pointAlong(tr.dd.shape, tr.dd.cum, tr.along0 + adv);
    // extrapolate relative to the real position (keeps the vehicle on its actual GPS point, not the snapped one)
    const snapped = pointAlong(tr.dd.shape, tr.dd.cum, tr.along0);
    return [tr.real[0] + (p[0] - snapped[0]), tr.real[1] + (p[1] - snapped[1])];
  }
  function currentPos(tr, t) {
    const tgt = targetPos(tr, t);
    const f = Math.min(1, (t - tr.t0) / 1800); if (f >= 1) return tgt;
    const e = 1 - Math.pow(1 - f, 3);
    return [tr.from[0] + (tgt[0] - tr.from[0]) * e, tr.from[1] + (tgt[1] - tr.from[1]) * e];
  }
  function serverTimeToClientTime(ts) {
    return ts ? ts + (poll.clockSkew || 0) : Date.now();
  }

  async function refreshVehicles() {
    try {
      const j = await (await fetch('/api/vehicles', { cache: 'no-store' })).json();
      const changed = j.fetchedAt !== poll.fetchedAt;
      poll = { fetchedAt: j.fetchedAt, nextPollAt: j.nextPollAt, pollMs: j.pollMs || 65000, feedTs: j.feedTs, now: j.now, errors: j.errors, clockSkew: Date.now() - j.now };
      const fresh = j.vehicles.filter(v => !v.ts || (j.now / 1000 - v.ts) < 480);
      const nowT = performance.now();
      const ids = new Set();
      for (const v of fresh) {
        const r = routeById.get(v.route); if (!r) continue; ids.add(v.id);
        const prev = tracks.get(v.id);
        if (!prev) tracks.set(v.id, makeTrack(v, r, nowT - 5000, null));
        else if (prev.lastReal[0] !== v.lon || prev.lastReal[1] !== v.lat || (v.estimated && changed)) tracks.set(v.id, makeTrack(v, r, nowT, prev));
      }
      for (const k of tracks.keys()) if (!ids.has(k)) tracks.delete(k);
      vehicles = fresh;
      const bj = await (await fetch('/api/bart', { cache: 'no-store' })).json();
      bartEtd = bj.stations || {};
      bartFetchedAt = bj.fetchedAt || j.bartFetchedAt || 0;
      updateStatus();
      if (activeOpt) renderOptions();
      if (watched) refreshWatch();
    } catch (e) { console.warn('refresh failed', e); }
  }
  let lastRender = 0;
  let lastWatchRender = 0;
  function tick(t) {
    if (t - lastRender > 66) { renderVehicles(t); lastRender = t; }
    // breathing glow
    if (map.isStyleLoaded()) {
      if (map.getLayer('veh-glow')) map.setPaintProperty('veh-glow', 'circle-opacity', ['case', ['get', 'dim'], 0.04, 0.28 + 0.12 * Math.sin(t / 900)]);
      if (map.getLayer('veh-ring')) map.setPaintProperty('veh-ring', 'circle-radius', 13 + 4 * Math.sin(t / 350));
    }
    if ((t | 0) % 1000 < 70) updateStatus();
    if (watched && t - lastWatchRender >= 1000) { renderWatcher(); lastWatchRender = t; }
    requestAnimationFrame(tick);
  }
  function renderVehicles(t = performance.now()) {
    if (!map.getSource('vehicles')) return;
    const watchedCandidate = watched && !watched.lost ? watched.candidate : null;
    const mine = new Set(watchedCandidate ? [watchedCandidate.v.id] : (activeOpt ? activeOpt.approaching.map(a => a.v.id) : []));
    const hlRoutes = activeOpt ? new Set(activeOpt.legs.map(l => l.route.id)) : null;
    const fc = empty(), trails = empty();
    for (const v of vehicles) {
      const r = routeById.get(v.route); if (!r) continue;
      const kind = kindOf(r); if (!kinds[kind]) continue;
      const tr = tracks.get(v.id); const p = tr ? currentPos(tr, t) : [v.lon, v.lat];
      const dim = !!(hlRoutes && !hlRoutes.has(r.id));
      const props = { id: v.id, color: r.color, short: r.short, kind, dim, mine: mine.has(v.id) };
      if (v.bearing != null && (v.speed == null || v.speed > 0.5 || v.estimated)) props.bearing = v.bearing;
      fc.features.push({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: p } });
      if (tr && tr.prev && !dim) {
        const d = dist(tr.prev, p);
        if (d > 15 && d < 2500) { // comet tail: 3 segments, brighter + thicker toward the vehicle
          const a = tr.prev, b = p; const N = 3;
          for (let i = 0; i < N; i++) {
            const c0 = [a[0] + (b[0] - a[0]) * i / N, a[1] + (b[1] - a[1]) * i / N], c1 = [a[0] + (b[0] - a[0]) * (i + 1) / N, a[1] + (b[1] - a[1]) * (i + 1) / N];
            trails.features.push({ type: 'Feature', properties: { color: r.color, op: 0.18 + 0.24 * i, w: 0.6 + 0.4 * i }, geometry: { type: 'LineString', coordinates: [c0, c1] } });
          }
        }
      }
    }
    map.getSource('vehicles').setData(fc);
    map.getSource('trails').setData(trails);
  }
  function updateStatus() {
    if (!poll.fetchedAt) return;
    const shown = vehicles.filter(v => routeById.has(v.route));
    const n = { bus: 0, rail: 0, bart: 0, caltrain: 0 };
    for (const v of shown) n[kindOf(routeById.get(v.route))]++;
    const serverNow = Date.now() - (poll.clockSkew || 0);
    const age = Math.max(0, Math.round((serverNow - poll.fetchedAt) / 1000));
    const remaining = poll.nextPollAt ? Math.max(0, poll.nextPollAt - serverNow) : 0;
    const frac = poll.pollMs ? 1 - remaining / poll.pollMs : 0;
    let txt = `<span class="live"><span class="pulse"></span>LIVE</span><b>${shown.length}</b> vehicles · ${n.bus} buses · ${n.rail} Muni trains · ${n.bart} BART · ${n.caltrain} Caltrain
      <span class="upd" title="511 lets us pull positions once a minute; between pulls vehicles keep moving at their last known speed">feed ${age}s ago · next in ${Math.ceil(remaining / 1000)}s</span>`;
    if (poll.errors?.transit === 'no FIVE11_API_KEY') txt += ` · <span style="color:#f2b134">Muni + Caltrain need a free 511 token in .env → <a href="https://511.org/open-data/token" target="_blank" style="color:#f2b134">get one</a></span>`;
    else if (poll.errors?.transit) txt += ` · <span style="color:#ff8a8a">Muni feed: ${esc(poll.errors.transit)}</span>`;
    $('#count').innerHTML = txt;
    $('#bar').style.width = (Math.max(0, Math.min(1, frac)) * 100).toFixed(1) + '%';
  }
  function showVehiclePopup(f, lngLat) {
    const v = vehicles.find(x => x.id === f.properties.id); const r = v && routeById.get(v.route); if (!r) return;
    const dd = v.dir != null && r.dirs[v.dir] ? r.dirs[v.dir] : null;
    const age = v.ts ? Math.round(Date.now() / 1000 - v.ts) : null;
    const nextStop = v.estimated && v.nextStop ? net.stops[stopIndexOf(v.nextStop)]?.name : null;
    const html = `<div class="popup"><span class="badge" style="background:${r.color};color:${r.text}">${esc(r.short)}</span><b>${esc(r.long || net.agencies[r.agency].name)}</b>
      <div class="sub">${dd ? '→ ' + esc(dd.headsign) : ''}${v.estimated ? ` · ${esc(v.label)}${nextStop ? ` · ${v.minutes === 0 ? 'leaving' : v.minutes + ' min to'} ${esc(nextStop)}` : ''}` : ''}</div>
      <div class="sub">${v.estimated ? 'Position estimated from BART arrival data' : `${net.agencies[r.agency].name} #${esc(v.label || v.id.split(':').pop())}${v.speed != null ? ' · ' + Math.round(v.speed * 2.237) + ' mph' : ''}${age != null ? ' · seen ' + age + 's ago' : ''}`}</div></div>`;
    new maplibregl.Popup({ offset: 10 }).setLngLat(lngLat).setHTML(html).addTo(map);
  }
  const stopIndexOf = (() => { let m = null; return id => { if (!m) { m = new Map(net.stops.map((s, i) => [s.id, i])); } return m.get(id); }; })();

  // ---------------------------------------------------------------- legend
  document.querySelectorAll('.chip').forEach(b => b.addEventListener('click', () => { kinds[b.dataset.kind] = !kinds[b.dataset.kind]; b.classList.toggle('on', kinds[b.dataset.kind]); renderVehicles(); }));
  $('#collapse').addEventListener('click', () => $('#panel').classList.toggle('collapsed'));

  // ---------------------------------------------------------------- search / geocode
  const fromEl = $('#from'), toEl = $('#to'), sugEl = $('#suggest');
  let activeInput = null, sugItems = [], sugIdx = -1, debounce = null;

  const AGENCY_WORDS = { bart: 'BA', caltrain: 'CT', muni: 'SF' };
  function localSearch(q) {
    q = q.trim().toLowerCase(); if (q.length < 2) return [];
    let agency = null;
    const words = q.split(/\s+/).filter(w => { if (AGENCY_WORDS[w]) { agency = AGENCY_WORDS[w]; return false; } return !['station', 'stop', 'the'].includes(w); });
    if (!words.length) return [];
    const qq = words.join(' ');
    const seen = new Map();
    for (const s of net.stops) {
      if (agency && s.agency !== agency) continue;
      const n = s.name.toLowerCase();
      if (!words.every(w => n.includes(w))) continue;
      const key = s.agency + '|' + n; // collapse same-named stops (opposite sides of street)
      const score = (n.startsWith(qq) ? 0 : 1) + (s.agency === 'SF' ? 0.5 : 0) - Math.min(s.routes.length, 8) * 0.02;
      if (!seen.has(key) || seen.get(key).score > score) seen.set(key, { name: s.name, lon: s.lon, lat: s.lat, kind: net.agencies[s.agency].name + (s.agency === 'SF' ? ' stop' : ' station'), routes: [...new Set(s.routes.map(([ri]) => ri))].slice(0, 6), score });
    }
    return [...seen.values()].sort((a, b) => a.score - b.score).slice(0, 5);
  }
  async function photon(q) {
    try {
      const u = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lat=37.77&lon=-122.42&limit=6&bbox=-122.65,37.15,-121.6,38.15&lang=en`;
      const j = await (await fetch(u)).json();
      return (j.features || []).map(f => {
        const p = f.properties; const parts = [p.name, p.street && p.housenumber ? `${p.housenumber} ${p.street}` : p.street, p.city || p.district].filter(Boolean);
        return { name: parts[0] || p.name, sub: parts.slice(1).join(', '), lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], kind: p.osm_value?.replace(/_/g, ' ') || 'place' };
      }).filter(x => x.name);
    } catch { return []; }
  }
  async function suggest(q) {
    const local = localSearch(q);
    const remote = q.length >= 3 ? await photon(q) : [];
    const items = [...local, ...remote].slice(0, 8);
    sugItems = items; sugIdx = -1;
    sugEl.innerHTML = items.map((it, i) => `<li data-i="${i}">${it.routes ? it.routes.map(ri => `<span class="rk" style="background:${net.routes[ri].color};color:${net.routes[ri].text}">${esc(net.routes[ri].short)}</span>`).join('') : '📍'} <span>${esc(it.name)}${it.sub ? ` <small style="color:#9aa3b5">${esc(it.sub)}</small>` : ''}</span><span class="kind">${esc(it.kind)}</span></li>`).join('');
    sugEl.classList.toggle('hidden', !items.length);
  }
  for (const el of [fromEl, toEl]) {
    el.addEventListener('focus', () => { activeInput = el; if (el.value.length >= 2) suggest(el.value); });
    el.addEventListener('input', () => { activeInput = el; clearTimeout(debounce); const q = el.value; if (q.trim().length < 2) { sugEl.classList.add('hidden'); return; } debounce = setTimeout(() => suggest(q), 220); });
    el.addEventListener('keydown', e => {
      if (sugEl.classList.contains('hidden')) return;
      if (e.key === 'ArrowDown') { sugIdx = Math.min(sugItems.length - 1, sugIdx + 1); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { sugIdx = Math.max(0, sugIdx - 1); e.preventDefault(); }
      else if (e.key === 'Enter') { pick(sugIdx >= 0 ? sugIdx : 0); e.preventDefault(); return; }
      else if (e.key === 'Escape') { sugEl.classList.add('hidden'); return; }
      [...sugEl.children].forEach((li, i) => li.classList.toggle('active', i === sugIdx));
    });
  }
  sugEl.addEventListener('mousedown', e => { const li = e.target.closest('li'); if (li) { e.preventDefault(); pick(+li.dataset.i); } });
  document.addEventListener('click', e => { if (!e.target.closest('#planner')) sugEl.classList.add('hidden'); });
  function pick(i) {
    const it = sugItems[i]; if (!it) return;
    setPlace(activeInput === toEl ? 'to' : 'from', { name: it.name, lon: it.lon, lat: it.lat });
    sugEl.classList.add('hidden');
    if (activeInput === fromEl && !dest) toEl.focus(); else activeInput.blur();
  }
  function setPlace(which, place) {
    if (which === 'from') { origin = place; fromEl.value = place.name; } else { dest = place; toEl.value = place.name; }
    plan();
  }
  $('#swap').addEventListener('click', () => { const o = origin; origin = dest; dest = o; fromEl.value = origin?.name || ''; toEl.value = dest?.name || ''; plan(); });
  $('#locate').addEventListener('click', () => {
    if (!navigator.geolocation) return toast('Geolocation not available');
    toast('Locating…');
    navigator.geolocation.getCurrentPosition(p => setPlace('from', { name: 'My location', lon: p.coords.longitude, lat: p.coords.latitude }), () => toast('Could not get your location'), { enableHighAccuracy: true, timeout: 8000 });
  });
  document.querySelectorAll('#hints button').forEach(b => b.addEventListener('click', async () => {
    const [f, t] = await Promise.all([resolveText(b.dataset.from), resolveText(b.dataset.to)]);
    if (f) { origin = f; fromEl.value = f.name; } if (t) { dest = t; toEl.value = t.name; }
    plan();
  }));
  async function resolveText(q) {
    const l = localSearch(q); if (l.length) return { name: l[0].name, lon: l[0].lon, lat: l[0].lat };
    const p = await photon(q); return p.length ? { name: p[0].name, lon: p[0].lon, lat: p[0].lat } : null;
  }

  let toastT; function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.add('hidden'), 2500); }

  // ---------------------------------------------------------------- planner
  let markers = [];
  function nearbyStops(p, maxM = MAX_WALK_M) {
    const out = [];
    for (let i = 0; i < net.stops.length; i++) {
      const s = net.stops[i]; if (Math.abs(s.lat - p.lat) > 0.01 || Math.abs(s.lon - p.lon) > 0.013) continue;
      const d = dist([p.lon, p.lat], [s.lon, s.lat]); if (d <= maxM) out.push({ i, d });
    }
    return out.sort((a, b) => a.d - b.d);
  }
  // candidates: (routeIdx, dir) -> best {stopIdx, pos, walk}
  function boardings(near, wantEarliest) {
    const m = new Map();
    for (const { i, d } of near) for (const [ri, dir, pos] of net.stops[i].routes) {
      const k = ri + '|' + dir; const cur = m.get(k);
      const cand = { ri, dir, si: i, pos, walk: d };
      if (!cur) m.set(k, cand);
      else {
        // prefer shorter walk, but heavily prefer stops on the right side (earlier for boarding, later for alighting)
        const better = wantEarliest ? (cand.walk + 0 < cur.walk - 120 || (cand.pos < cur.pos && cand.walk < cur.walk + 150)) : (cand.walk < cur.walk - 120 || (cand.pos > cur.pos && cand.walk < cur.walk + 150));
        if (better) m.set(k, cand);
      }
    }
    return m;
  }
  function plan() {
    stopWatching(true);
    activeOpt = null; options = [];
    clearMarkers();
    if (origin) markers.push(new maplibregl.Marker({ color: '#34d399' }).setLngLat([origin.lon, origin.lat]).addTo(map));
    if (dest) markers.push(new maplibregl.Marker({ color: '#f472b6' }).setLngLat([dest.lon, dest.lat]).addTo(map));
    writeUrl();
    if (!origin || !dest) { $('#results').classList.add('hidden'); setHighlight([]); if (origin) map.flyTo({ center: [origin.lon, origin.lat], zoom: 14 }); return; }
    const A = boardings(nearbyStops(origin), true), B = boardings(nearbyStops(dest), false);
    const direct = [];
    for (const [k, a] of A) { const b = B.get(k); if (!b || b.pos <= a.pos) continue; direct.push(makeOption([{ ri: a.ri, dir: a.dir, on: a, off: b }])); }
    // one transfer if we have few direct options
    let transfers = [];
    if (direct.length < 3) {
      const stopPos = (ri, dir, pos) => net.stops[net.routes[ri].dirs[dir].stops[pos][0]];
      for (const a of A.values()) {
        const seqA = net.routes[a.ri].dirs[a.dir].stops;
        for (const b of B.values()) {
          if (a.ri === b.ri) continue;
          const seqB = net.routes[b.ri].dirs[b.dir].stops;
          let best = null;
          for (let i = a.pos + 1; i < seqA.length; i++) {
            const sa = net.stops[seqA[i][0]];
            for (let j = 0; j < b.pos; j++) {
              const sb = net.stops[seqB[j][0]];
              if (Math.abs(sa.lat - sb.lat) > 0.0025 || Math.abs(sa.lon - sb.lon) > 0.003) continue;
              const d = dist([sa.lon, sa.lat], [sb.lon, sb.lat]); if (d > 250) continue;
              const ride = (seqA[i][2] - seqA[a.pos][2]) + (seqB[b.pos][2] - seqB[j][2]) + d / WALK_MPS;
              if (!best || ride < best.ride) best = { i, j, d, ride };
            }
          }
          if (best) transfers.push(makeOption([{ ri: a.ri, dir: a.dir, on: a, off: { si: seqA[best.i][0], pos: best.i, walk: 0 } }, { ri: b.ri, dir: b.dir, on: { si: seqB[best.j][0], pos: best.j, walk: best.d }, off: b }]));
        }
      }
      // a transfer only earns a slot if it's clearly faster than any direct ride and doesn't start on a line that already goes direct
      const directRoutes = new Set(direct.map(o => o.legs[0].route.id));
      const bestDirect = direct.length ? Math.min(...direct.map(o => o.total)) : Infinity;
      transfers = transfers.filter(o => !directRoutes.has(o.legs[0].route.id) && !directRoutes.has(o.legs[1].route.id) && o.total < bestDirect - 300);
      transfers.sort((x, y) => x.total - y.total); transfers = transfers.slice(0, direct.length ? 1 : 3);
    }
    options = [...direct, ...transfers].sort((x, y) => x.total - y.total).slice(0, 5);
    // dedupe by route sequence
    const seen = new Set(); options = options.filter(o => { const k = o.legs.map(l => l.route.id).join('>'); if (seen.has(k)) return false; seen.add(k); return true; });
    for (const o of options) o.approaching = computeApproaching(o);
    options.sort((x, y) => ((y.approaching.length ? 1 : 0) - (x.approaching.length ? 1 : 0)) || (x.total - y.total));
    renderOptions();
    if (options.length) selectOption(0); else { setHighlight([]); fitTo([[origin.lon, origin.lat], [dest.lon, dest.lat]]); }
  }
  function makeOption(legs) {
    const L = legs.map(l => { const route = net.routes[l.ri]; const dd = dirData(route, l.dir); return { route, dir: l.dir, dd, on: l.on, off: l.off, ride: dd.stops[l.off.pos][2] - dd.stops[l.on.pos][2] }; });
    const walking = {
      toStation: estimateWalk(L[0].on.walk),
      fromStation: estimateWalk(L[L.length - 1].off.walk),
      transfer: estimateWalk(L.length > 1 ? L[1].on.walk : 0),
    };
    const walk = walking.toStation.routeDistanceM + walking.fromStation.routeDistanceM + walking.transfer.routeDistanceM;
    const walkSeconds = walking.toStation.seconds + walking.fromStation.seconds + walking.transfer.seconds;
    const ride = L.reduce((s, l) => s + l.ride, 0);
    const kind = kindOf(L[0].route);
    const wait = kind === 'bus' ? 420 : 300;
    return { legs: L, walk, walkSeconds, walking, ride, total: walkSeconds + ride + wait * L.length, approaching: [] };
  }
  function limited(candidates, limit) {
    const sorted = candidates.sort((a, b) => a.eta - b.eta);
    return limit == null ? sorted : sorted.slice(0, limit);
  }
  function computeApproaching(opt, { limit = 4 } = {}) {
    const leg = opt.legs[0]; const { route, dir, dd, on } = leg;
    const boardAlong = dd.stops[on.pos][1], boardSec = dd.stops[on.pos][2];
    const out = [];
    const observedAt = route.agency === 'BA' && bartFetchedAt ? serverTimeToClientTime(bartFetchedAt) : Date.now();
    // BART: use real arrival estimates at the boarding station
    if (route.agency === 'BA') {
      const abbr = bartAbbrOf[net.stops[on.si].id]; const list = bartEtd[abbr] || [];
      const color = route.short.toUpperCase();
      for (const e of list) {
        if (e.color !== color) continue;
        const destStop = net.bartAbbr[e.destAbbr]; const di = destStop != null ? stopIndexOf(destStop) : null;
        const pd = di != null ? dd.stops.findIndex(s => s[0] === di) : -1;
        const ok = pd > on.pos || (pd < 0 && ((e.direction === 'North') === (dir === 0)));
        if (ok) {
          const eta = e.minutes * 60;
          out.push({
            v: { id: `BA:${route.short}:${dir}:${abbr}:${e.minutes}` },
            eta,
            real: true,
            away: null,
            label: `${e.length}-car → ${e.destination}`,
            watchIdentity: `${route.id}|${dir}|${e.destAbbr}|${e.length || ''}|${e.platform || ''}`,
            arrivesAt: observedAt + eta * 1000,
          });
        }
      }
      return limited(out, limit);
    }
    const boardStop = net.stops[on.si];
    const isTerminal = on.pos === 0 || boardAlong < 400;
    for (const v of vehicles) {
      if (v.route !== route.id) continue;
      const track = tracks.get(v.id);
      const position = track ? currentPos(track, performance.now()) : [v.lon, v.lat];
      const dStop = dist(position, [boardStop.lon, boardStop.lat]);
      if (dStop < 90) { out.push({ v, eta: 30, away: dStop, real: false, atStop: true, arrivesAt: observedAt + 30_000 }); continue; } // sitting at the stop
      if (isTerminal && dStop < 600) {
        const eta = dStop / 4 + 90;
        out.push({ v, eta, away: dStop, real: false, arrivesAt: observedAt + eta * 1000 });
        continue;
      } // laying over / turning at the terminal
      if (v.dir != null && v.dir !== dir) continue;
      const pr = projectAlong(dd.shape, dd.cum, position);
      if (pr.off > 120) continue; // not on this direction's shape
      if (pr.along > boardAlong - 25) continue; // already passed
      const eta = Math.max(0, (boardSec - secAt(dd, pr.along)) * 1.1 + 20);
      out.push({ v, eta, away: boardAlong - pr.along, real: false, arrivesAt: observedAt + eta * 1000 });
    }
    return limited(out, limit);
  }
  function renderOptions() {
    const box = $('#results');
    box.classList.remove('hidden');
    if (!options.length) { box.innerHTML = `<div class="empty">No direct Muni/BART/Caltrain line found within a ${Math.round(MAX_WALK_M / 1609 * 10) / 10} mi walk of both places. Try nudging one end to a bigger street.</div>`; return; }
    for (const o of options) o.approaching = computeApproaching(o);
    const html = [`<div class="h"><b>${esc(origin.name)} → ${esc(dest.name)}</b><span>${options.length} way${options.length > 1 ? 's' : ''}</span></div>`];
    options.forEach((o, i) => {
      const first = o.approaching[0];
      const legHtml = o.legs.map((l, j) => `${j ? '<span class="arrow">→</span>' : ''}<span class="rbadge" style="background:${l.route.color};color:${l.route.text}">${esc(l.route.short)}</span>`).join('');
      const towards = o.legs.map(l => `<em>${esc(l.route.short)}</em> toward ${esc(l.dd.headsign)}`).join(', then ');
      const firstStop = net.stops[o.legs[0].on.si];
      const lastStop = net.stops[o.legs[o.legs.length - 1].off.si];
      const transfer = o.legs.length > 1 ? `, change at <em>${esc(net.stops[o.legs[1].on.si].name)}</em> (${o.walking.transfer.minutes} min walk)` : '';
      const stopsTxt = `walk <strong>~${o.walking.toStation.minutes} min</strong> to <em>${esc(firstStop.name)}</em> (${fmtDist(o.walking.toStation.routeDistanceM)})${transfer}, off at <em>${esc(lastStop.name)}</em>, then walk <strong>~${o.walking.fromStation.minutes} min</strong> to your destination (${fmtDist(o.walking.fromStation.routeDistanceM)})`;
      const live = o.approaching.length ? o.approaching.map((a, k) => {
        const isWatching = Boolean(watched && matchWatchedCandidate(watched, [a]));
        const label = a.atStop ? 'at the stop now' : `${a.real ? '' : '~'}${fmtMin(a.eta)}${a.away != null ? ` · ${fmtDist(a.away)} away` : ''}`;
        const target = makeWatchTarget(a);
        return `<button type="button" class="arrival ${k ? '' : 'first'} ${isWatching ? 'watching' : ''}" data-option="${i}" data-vehicle-id="${esc(target.vehicleId)}" data-watch-identity="${esc(target.watchIdentity || '')}" data-arrives-at="${target.targetArrivalAt}" aria-label="Watch the ${esc(o.legs[0].route.short)} arriving ${esc(label)}">${isWatching ? '<i></i>' : ''}${label}</button>`;
      }).join('') : `<span class="empty-live">no ${esc(o.legs[0].route.short)} heading this way right now</span>`;
      html.push(`<div class="opt ${activeOpt === o ? 'active' : ''}" data-i="${i}">
        <div class="row">${legHtml}<span class="eta"><b>${first ? (first.real ? '' : '~') + fmtMin(first.eta) : '—'}</b><small>${first ? (first.real ? 'next train' : 'next, est.') : 'nothing live'} · ${Math.round(o.ride / 60)} min ride</small></span></div>
        <div class="meta">${towards}<br>${stopsTxt}</div>
        <div class="arrival-list"><span class="arrival-label">Choose a specific arrival to watch</span>${live}</div></div>`);
    });
    box.innerHTML = html.join('');
    box.querySelectorAll('.opt').forEach(el => el.addEventListener('click', () => selectOption(+el.dataset.i)));
    box.querySelectorAll('.arrival').forEach(el => el.addEventListener('click', event => {
      event.stopPropagation();
      startWatching(+el.dataset.option, {
        vehicleId: el.dataset.vehicleId,
        watchIdentity: el.dataset.watchIdentity || null,
        targetArrivalAt: Number(el.dataset.arrivesAt) || null,
      });
    }));
  }
  function selectOption(i) {
    activeOpt = options[i]; if (!activeOpt) return;
    activeOpt.approaching = computeApproaching(activeOpt);
    document.querySelectorAll('.opt').forEach((el, j) => el.classList.toggle('active', j === i));
    // highlight legs
    const feats = [], stops = [], walk = [], bounds = [[origin.lon, origin.lat], [dest.lon, dest.lat]];
    activeOpt.legs.forEach((l, j) => {
      const a = l.dd.stops[l.on.pos][1], b = l.dd.stops[l.off.pos][1];
      const coords = sliceShape(l.dd.shape, l.dd.cum, a, b);
      feats.push({ type: 'Feature', properties: { color: l.route.color }, geometry: { type: 'LineString', coordinates: coords } });
      coords.forEach(c => bounds.push(c));
      const on = net.stops[l.on.si], off = net.stops[l.off.si];
      stops.push({ type: 'Feature', properties: { name: on.name, color: l.route.color, role: j ? `Change to ${l.route.short} here` : `Board the ${l.route.short} here` }, geometry: { type: 'Point', coordinates: [on.lon, on.lat] } });
      stops.push({ type: 'Feature', properties: { name: off.name, color: l.route.color, role: `Get off the ${l.route.short} here` }, geometry: { type: 'Point', coordinates: [off.lon, off.lat] } });
    });
    const firstOn = net.stops[activeOpt.legs[0].on.si], lastOff = net.stops[activeOpt.legs[activeOpt.legs.length - 1].off.si];
    walk.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[origin.lon, origin.lat], [firstOn.lon, firstOn.lat]] } });
    walk.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[lastOff.lon, lastOff.lat], [dest.lon, dest.lat]] } });
    if (activeOpt.legs.length > 1) { const x = net.stops[activeOpt.legs[0].off.si], y = net.stops[activeOpt.legs[1].on.si]; walk.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[x.lon, x.lat], [y.lon, y.lat]] } }); }
    if (map.getSource('highlight')) {
      map.getSource('highlight').setData({ type: 'FeatureCollection', features: feats });
      map.getSource('stops').setData({ type: 'FeatureCollection', features: stops });
      map.getSource('walk').setData({ type: 'FeatureCollection', features: walk });
    }
    // include approaching vehicles in view
    for (const a of activeOpt.approaching) if (a.v.lon) bounds.push([a.v.lon, a.v.lat]);
    fitTo(bounds);
    renderVehicles();
    updateShare();
  }

  // ---------------------------------------------------------------- exact vehicle watch + go alert
  function startWatching(optionIndex, target) {
    const option = options[optionIndex];
    if (!option) return;
    const candidates = computeApproaching(option, { limit: null });
    const candidate = findWatchCandidate(target, candidates);
    if (!candidate) return toast('That vehicle is no longer in the live feed');

    selectOption(optionIndex);
    const selection = makeWatchSelection(candidate, {
      routeId: option.legs[0].route.id,
      direction: option.legs[0].dir,
    });
    watched = {
      ...selection,
      option,
      optionIndex,
      candidate,
      lost: false,
      alertMode: null,
    };
    $('#panel').classList.add('watch-mode');
    renderOptions();
    refreshWatch();
    focusWatchedVehicle();
  }

  function refreshWatch() {
    if (!watched) return;
    const candidate = matchWatchedCandidate(watched, computeApproaching(watched.option, { limit: null }));
    if (candidate) {
      watched.candidate = candidate;
      watched.vehicleId = candidate.v.id;
      watched.targetArrivalAt = candidate.arrivesAt || Date.now() + candidate.eta * 1000;
      watched.lost = false;
    } else {
      watched.lost = true;
    }
    renderWatcher();
    renderVehicles();
    updateShare();
  }

  function renderWatcher() {
    if (!watched) return;
    const watcher = $('#watcher');
    const { option, candidate } = watched;
    const route = option.legs[0].route;
    const boardStop = net.stops[option.legs[0].on.si];
    const lastStop = net.stops[option.legs[option.legs.length - 1].off.si];
    const etaSeconds = Math.max(0, Math.round((watched.targetArrivalAt - Date.now()) / 1000));
    const secondsUntilLeave = leaveInSeconds(etaSeconds, option.walking.toStation.seconds);
    if (shouldFireGoAlert(watched, secondsUntilLeave)) fireGoAlert();

    const etaText = candidate?.atStop || etaSeconds < 45 ? 'now' : `${candidate?.real ? '' : '~'}${Math.max(1, Math.ceil(etaSeconds / 60))} min`;
    const leaveText = secondsUntilLeave <= 0 ? 'Go now' : `Leave in ${secondsUntilLeave < 60 ? '<1' : Math.ceil(secondsUntilLeave / 60)} min`;
    const progress = Math.max(3, Math.min(100, 100 * (1 - etaSeconds / Math.max(1, watched.initialEta))));
    const away = candidate?.away != null ? `${fmtDist(candidate.away)} from ${boardStop.name}` : (candidate?.label || `toward ${option.legs[0].dd.headsign}`);
    const alertText = watched.alertFired ? 'Go now — head to the stop' : watched.alertArmed ? `Alert set · ${leaveText}` : 'Tell me when to go';
    const notificationNote = watched.alertMode === 'browser'
      ? 'Browser notification armed. Keep this page open.'
      : watched.alertMode === 'in-app' ? 'Browser notifications are blocked; the in-app alert is armed.' : 'Get an alert 90 seconds before your walk to the stop.';

    watcher.classList.remove('hidden');
    watcher.classList.toggle('go-now', watched.alertFired);
    watcher.innerHTML = `<div class="watch-head"><span class="watch-live"><i></i>WATCHING LIVE</span><button id="stop-watch" type="button" aria-label="Stop watching this vehicle">×</button></div>
      <div class="watch-route">
        <span class="watch-badge" style="background:${route.color};color:${route.text}">${esc(route.short)}</span>
        <span class="watch-toward"><strong>${esc(route.short)} toward ${esc(option.legs[0].dd.headsign)}</strong><small>${esc(away)}</small></span>
        <span class="watch-eta"><strong>${etaText}</strong><small>estimated arrival</small></span>
      </div>
      <div class="watch-progress" aria-hidden="true"><span style="width:${progress.toFixed(1)}%;background:${route.color}"></span></div>
      ${watched.lost ? '<div class="watch-stale">Live signal is temporarily stale; keeping the selected arrival window.</div>' : ''}
      <div class="watch-steps">
        <span><small>Walk to ${esc(boardStop.name)}</small><strong>~${option.walking.toStation.minutes} min</strong></span>
        <span class="leave ${secondsUntilLeave <= 0 ? 'now' : ''}"><small>${secondsUntilLeave <= 0 ? 'Vehicle is due' : 'With a 90 sec buffer'}</small><strong>${leaveText}</strong></span>
        <span><small>From ${esc(lastStop.name)} to destination</small><strong>~${option.walking.fromStation.minutes} min walk</strong></span>
      </div>
      <button id="go-alert" type="button" class="go-alert ${watched.alertArmed ? 'armed' : ''}">${watched.alertFired ? '→' : '🔔'} ${alertText}</button>
      <p class="notification-note">${notificationNote}</p>`;
    $('#stop-watch').addEventListener('click', () => stopWatching());
    $('#go-alert').addEventListener('click', armGoAlert);
    document.title = `${leaveText} · ${route.short} ${etaText} away`;
  }

  async function armGoAlert() {
    if (!watched || watched.alertFired) return;
    if (watched.alertArmed) {
      watched.alertArmed = false;
      watched.alertMode = null;
      renderWatcher();
      return toast('Go alert turned off');
    }

    let browserGranted = false;
    if ('Notification' in window) {
      try {
        const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
        browserGranted = permission === 'granted';
      } catch (error) {
        console.warn('notification permission unavailable', error);
      }
    }
    if (!watched) return;
    watched.alertArmed = true;
    watched.alertMode = browserGranted ? 'browser' : 'in-app';
    renderWatcher();
    toast(browserGranted ? 'We’ll notify you when it’s time to walk' : 'In-app go alert armed');
  }

  function fireGoAlert() {
    if (!watched || watched.alertFired) return;
    watched.alertFired = true;
    const route = watched.option.legs[0].route;
    const stop = net.stops[watched.option.legs[0].on.si];
    toast(`Go now for the ${route.short} at ${stop.name}`);
    if (navigator.vibrate) navigator.vibrate([180, 80, 180]);
    if (watched.alertMode === 'browser') void sendGoNotification(route, stop);
  }

  async function sendGoNotification(route, stop) {
    const title = `Go now for the ${route.short}`;
    const options = {
      body: `Start walking to ${stop.name}. Your selected vehicle is almost there.`,
      tag: `muni-go-${route.id}`,
      renotify: true,
      data: { url: location.href },
    };
    try {
      const registration = swRegistration || await navigator.serviceWorker?.ready;
      if (registration) await registration.showNotification(title, options);
      else if ('Notification' in window && Notification.permission === 'granted') new Notification(title, options);
    } catch (error) {
      console.warn('could not display go notification', error);
    }
  }

  function focusWatchedVehicle() {
    if (!watched) return;
    const stop = net.stops[watched.option.legs[0].on.si];
    const coords = [[origin.lon, origin.lat], [stop.lon, stop.lat]];
    const vehicle = vehicles.find(item => item.id === watched.vehicleId);
    if (vehicle) {
      const track = tracks.get(vehicle.id);
      coords.push(track ? currentPos(track, performance.now()) : [vehicle.lon, vehicle.lat]);
    }
    fitTo(coords);
  }

  function stopWatching(silent = false) {
    if (!watched && silent) return;
    watched = null;
    $('#watcher').classList.add('hidden');
    $('#watcher').classList.remove('go-now');
    $('#watcher').innerHTML = '';
    $('#panel').classList.remove('watch-mode');
    document.title = BASE_TITLE;
    if (!silent && options.length) renderOptions();
    renderVehicles();
    updateShare();
  }

  function setHighlight(feats) { if (map.getSource('highlight')) { map.getSource('highlight').setData({ type: 'FeatureCollection', features: feats }); map.getSource('stops').setData(empty()); map.getSource('walk').setData(empty()); } renderVehicles(); }
  function fitTo(coords) {
    const b = coords.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
    const mobile = window.innerWidth < 640;
    map.fitBounds(b, { padding: mobile ? { top: 90, bottom: window.innerHeight * 0.55, left: 30, right: 30 } : { top: 60, bottom: 80, left: 430, right: 80 }, maxZoom: 15.5, duration: 900 });
  }
  function clearMarkers() { markers.forEach(m => m.remove()); markers = []; }

  // ---------------------------------------------------------------- url + share
  function writeUrl() {
    const u = new URL(location.href); u.search = '';
    if (origin) u.searchParams.set('from', `${origin.lat.toFixed(5)},${origin.lon.toFixed(5)},${origin.name}`);
    if (dest) u.searchParams.set('to', `${dest.lat.toFixed(5)},${dest.lon.toFixed(5)},${dest.name}`);
    history.replaceState(null, '', u.pathname + (u.search || ''));
    updateShare();
  }
  function readUrl() {
    const u = new URL(location.href);
    const parse = s => { if (!s) return null; const [lat, lon, ...name] = s.split(','); if (isNaN(+lat) || isNaN(+lon)) return null; return { lat: +lat, lon: +lon, name: name.join(',') || 'Pinned spot' }; };
    const f = parse(u.searchParams.get('from')), t = parse(u.searchParams.get('to'));
    if (f) { origin = f; fromEl.value = f.name; } if (t) { dest = t; toEl.value = t.name; }
    if (f || t) plan();
    const q = u.searchParams.get('q'); // ?q=from|to (free text)
    if (q && !f) { const [a, b] = q.split('|'); Promise.all([resolveText(a || ''), resolveText(b || '')]).then(([A, B]) => { if (A) { origin = A; fromEl.value = A.name; } if (B) { dest = B; toEl.value = B.name; } plan(); }); }
  }
  function updateShare() {
    let text = "Every Muni, BART & Caltrain in SF on one live map 🚋";
    if (origin && dest && activeOpt) {
      const first = watched?.candidate || activeOpt.approaching[0]; const r = activeOpt.legs[0].route;
      text = `Where's my Muni? ${watched ? 'Watching' : 'Taking'} the ${r.short}${first ? ` — ${first.real ? '' : '~'}${fmtMin(first.eta)} out` : ''} 🚋 ${origin.name} → ${dest.name}`;
    }
    $('#share').href = `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(location.href)}`;
  }
  updateShare();
})();
