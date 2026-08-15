#!/usr/bin/env bash
# Downloads static GTFS for Muni (SF), Caltrain (CT), BART (BA) from 511 into data/raw/ and rebuilds network.json.
# Needs FIVE11_API_KEY in the environment or in .env. Uses 3 of your 60 hourly 511 requests.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && export $(grep -v '^#' .env | xargs)
: "${FIVE11_API_KEY:?set FIVE11_API_KEY}"
mkdir -p data/raw
for op in SF CT BA; do
  echo "fetching $op"
  curl -sf -m 180 -o "data/raw/gtfs_$op.zip" "https://api.511.org/transit/datafeeds?api_key=$FIVE11_API_KEY&operator_id=$op"
  rm -rf "data/raw/$op"; mkdir -p "data/raw/$op"; unzip -oq "data/raw/gtfs_$op.zip" -d "data/raw/$op"
done
curl -sf -m 30 "https://api.bart.gov/api/stn.aspx?cmd=stns&key=${BART_API_KEY:-MW9S-E7SL-26DU-VV8V}&json=y" -o data/raw/bart_stns.json
node scripts/build-network.js
node scripts/attach-bart-abbr.js
