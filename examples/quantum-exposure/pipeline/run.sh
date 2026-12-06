#!/usr/bin/env bash
# Rebuild the quantum-exposure graph end to end.
#
#   GCP_PROJECT=my-project ./run.sh [data dir]
#
# The data dir (default ../data) ends up holding about 2 GB: raw Parquet from
# deps.dev, the layout inputs, the .ggraph and the downloadable dataset.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
data="${1:-$here/../data}"
: "${GCP_PROJECT:?set GCP_PROJECT to the Google Cloud project that runs the BigQuery queries}"

cd "$here"
uv run -q extract.py --project "$GCP_PROJECT" --out "$data/raw"
uv run -q build.py --raw "$data/raw" --out "$data/build"
node --experimental-strip-types --no-warnings --max-old-space-size=10000 layout.ts "$data/build"
uv run -q bundle.py --build "$data/build"
