#!/bin/sh
# Background frame-index builder. Schedule from cron/systemd, never from boot.
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -n "${DSH_APP:-}" ] && [ -x "$DSH_APP/node_modules/.bin/tsx" ]; then
  TSX="$DSH_APP/node_modules/.bin/tsx"
elif command -v tsx >/dev/null 2>&1; then
  TSX="$(command -v tsx)"
else
  echo "preindex.sh: set DSH_APP to your DSH checkout or ensure tsx is on PATH" >&2
  exit 1
fi
exec nice -n 19 "$TSX" "$SCRIPT_DIR/../src/preindex.ts" "$@"
