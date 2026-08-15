# Where's my Muni? 🚋

Live map of **every Muni bus and train, every BART train and every Caltrain** in San Francisco, with a tiny "where are you → where to?" planner that highlights the lines that connect the two places and shows the vehicles heading your way.

- Muni + Caltrain positions: [511.org](https://511.org/open-data/transit) GTFS-Realtime (regional feed, one call a minute)
- BART: BART doesn't publish train positions, so trains are placed on the line from BART's real-time arrival estimates (every station, every 30s) using scheduled segment times. Labeled as estimated in the UI.
- Basemap: [OpenFreeMap](https://openfreemap.org) (no key). Geocoding: [Photon](https://photon.komoot.io).

## Run

```bash
npm install
cp .env.example .env         # paste your 511 token
npm start                    # http://localhost:3000
```

The server is one Node process, no database. It polls 511 every 65s (511 allows 60 req/hour/token) and BART every 30s, keeps the latest snapshot in memory and serves it to everyone from `/api/vehicles`. Don't run more than one instance per 511 token.

## Refresh the schedule data

`public/data/network.json` is built from static GTFS (routes, stops, one representative shape per direction, scheduled travel times). Rebuild when agencies change schedules (a few times a year):

```bash
npm run fetch:gtfs           # uses 3 of your hourly 511 requests, then rebuilds network.json
```

## Deploy

Anything that runs a long-lived Node process works: `docker build -t wheres-my-muni . && docker run -p 3000:3000 -e FIVE11_API_KEY=... wheres-my-muni`, or Fly/Railway/Render from the Dockerfile. Set `FIVE11_API_KEY`.

## URL params

- `/?q=Dolores%20Park|Ferry%20Building` — free-text from|to
- `/?from=37.7596,-122.4269,Dolores%20Park&to=37.7955,-122.3937,Ferry%20Building` — pinned coordinates (what the Share button produces)

## API

- `GET /api/vehicles` — `{ feedTs, vehicles: [{ id, agency, route, dir, lat, lon, bearing, speed, ts, ... }] }`
- `GET /api/bart` — per-station real-time departures
- `GET /api/health`
