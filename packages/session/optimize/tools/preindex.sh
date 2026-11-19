#!/bin/sh
# Background frame-index builder. Schedule from cron/systemd, never from boot.
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
APP=${DSH_APP:-/root/dsh-web/app}
exec nice -n 19 "$APP/node_modules/.bin/tsx" "$SCRIPT_DIR/../src/preindex.ts" "$@"
