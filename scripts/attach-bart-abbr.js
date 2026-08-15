// Adds bartAbbr (BART API station abbreviation -> GTFS stop id) to network.json by nearest station.
const fs = require('fs'), path = require('path');
const NET = path.join(__dirname, '..', 'public', 'data', 'network.json');
const n = JSON.parse(fs.readFileSync(NET, 'utf8'));
const stns = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'raw', 'bart_stns.json'), 'utf8')).root.stations.station;
const ba = n.stops.filter(s => s.agency === 'BA');
n.bartAbbr = {};
for (const st of stns) {
  let best = null, bd = Infinity;
  for (const s of ba) { const d = Math.hypot((s.lon - +st.gtfs_longitude) * 0.79, s.lat - +st.gtfs_latitude); if (d < bd) { bd = d; best = s; } }
  n.bartAbbr[st.abbr] = best.id;
}
fs.writeFileSync(NET, JSON.stringify(n));
console.error('bartAbbr', Object.keys(n.bartAbbr).length);
