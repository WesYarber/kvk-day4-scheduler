#!/usr/bin/env bash
# Run the planner in this workspace against throwaway data, so a change can be
# driven in a browser before it goes anywhere near the live container.
#
#   ./devserver.sh              # seeds scratch data, serves on :8542
#   ./devserver.sh 8600         # ...on another port
#   KEEP_DATA=1 ./devserver.sh  # keep whatever the last run left behind
#
# Reachable at http://<this machine's name>:8542.
#
# It never touches the live deployment ($KVK_LIVE_PATH) or its container. The scratch
# files it writes — submissions.json, data/ — are the same names the live
# deployment uses and are gitignored, which is exactly why this must only ever
# be run from a workspace clone and never from the live path.
set -euo pipefail

cd "$(dirname "$0")"
PORT="${1:-8542}"

if [ -f Dockerfile ] && [ ! -e .git ]; then
  echo "refusing to run: no .git here, this may be the live deployment" >&2
  exit 1
fi

if [ -z "${KEEP_DATA:-}" ]; then
  echo "seeding scratch data..."
  python3 seed_devdata.py
fi

echo "planner dev server on http://$(hostname):${PORT}"
exec python3 server.py "$PORT"
