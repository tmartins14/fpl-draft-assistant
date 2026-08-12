#!/usr/bin/env bash
# Serve the draft assistant. A plain file:// open won't work — fetching the CSV
# and the player map is blocked by the file:// origin policy.
set -euo pipefail
PORT="${PORT:-8000}"
cd "$(dirname "$0")"
echo "Draft assistant → http://localhost:${PORT}"
exec python3 -m http.server "$PORT"
