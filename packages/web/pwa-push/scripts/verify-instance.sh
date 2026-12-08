#!/usr/bin/env bash
# Spin an isolated DSH web instance with this plugin mounted, for verifying the
# Web Push chain without touching the owner's running deployment.
#
# The instance gets its own DSH_HOME, its own Session storage root and its own
# port; the profile is a copy whose node_modules is a hardlink clone of the
# production profile's (same packages, no shared writes), and this package is
# linked into it. The script proves isolation before printing the URL.
#
# Usage: scripts/verify-instance.sh [port] [root]
#   port  default 3121
#   root  default /tmp/pwa-push-verify-<port>
#
# Stop it with: tmux kill-session -t pwa-push-verify-<port>
set -euo pipefail

PORT="${1:-3121}"
ROOT="${2:-/tmp/pwa-push-verify-$PORT}"
PROD_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE_SRC="${DSH_SRC_PROFILE:-$PROD_HOME/profiles/web}"
PLUGIN_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SERVER_APP="${DSH_APP:-}"
SESSION="pwa-push-verify-$PORT"
HOME_DIR="$ROOT/home"
PROFILE_DIR="$HOME_DIR/profiles/web"
SESSIONS="$ROOT/sessions-jsonl"

[ -f "$PLUGIN_DIR/lib/index.js" ] || { echo "build the plugin first: pnpm build in $PLUGIN_DIR" >&2; exit 1; }
[ -d "$PROFILE_SRC" ] || { echo "missing profile: $PROFILE_SRC" >&2; exit 1; }
[ -n "$SERVER_APP" ] && [ -d "$SERVER_APP" ] || { echo "set DSH_APP to a built DSH checkout" >&2; exit 1; }
if tmux has-session -t "$SESSION" 2>/dev/null; then
  echo "tmux session $SESSION already exists; stop it first" >&2
  exit 1
fi

rm -rf "$ROOT"
mkdir -p "$PROFILE_DIR" "$SESSIONS"
cp "$PROFILE_SRC"/cordis.yml "$PROFILE_SRC"/cordis.patch.yml \
   "$PROFILE_SRC"/package.json "$PROFILE_SRC"/pnpm-lock.yaml \
   "$PROFILE_SRC"/pnpm-workspace.yaml "$PROFILE_DIR/"
# Hardlink clone when the root shares the profile's filesystem (no copy cost),
# plain copy otherwise; nothing here runs an installer against either tree.
cp -al "$PROFILE_SRC/node_modules" "$PROFILE_DIR/node_modules" 2>/dev/null \
  || { rm -rf "$PROFILE_DIR/node_modules"; cp -a "$PROFILE_SRC/node_modules" "$PROFILE_DIR/node_modules"; }
ln -sfn "$PLUGIN_DIR" "$PROFILE_DIR/node_modules/dsh-pwa-push"
# pnpm installs `link:` dependencies as RELATIVE symlinks, which point outside
# the copied tree; re-point every one at its absolute target.
for entry in "$PROFILE_SRC"/node_modules/*; do
  [ -L "$entry" ] || continue
  target=$(readlink -f "$entry")
  ln -sfn "$target" "$PROFILE_DIR/node_modules/$(basename "$entry")"
done
cp "$PROD_HOME/cordis.patch.yml" "$HOME_DIR/cordis.patch.yml"
[ -f "$PROD_HOME/.credentials.yaml" ] && install -m 600 "$PROD_HOME/.credentials.yaml" "$HOME_DIR/.credentials.yaml"

# Seed one workspace so the GUI can open a session without a picker flow.
if [ -n "${SEED_WORKSPACE:-}" ]; then
  mkdir -p "$SEED_WORKSPACE" "$HOME_DIR/storages"
  python3 - "$HOME_DIR" "$SEED_WORKSPACE" <<'SEED'
import datetime, io, json, os, sys, uuid
home, path = sys.argv[1], sys.argv[2]
wid = str(uuid.uuid4())
stamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
doc = {
    "unit": {"name": "workspace", "version": 2},
    "global": {
        "initialized": True,
        "defaultWorkspaceId": wid,
        "workspaceIds": [wid],
        "archivedSessionIds": [],
        "pinnedSessionIds": [],
    },
    "tables": {"workspaces": {wid: {
        "path": os.path.realpath(path),
        "title": os.path.basename(os.path.realpath(path)),
        "sessionIds": [],
        "createdAt": stamp,
        "updatedAt": stamp,
    }}},
}
io.open(home + '/storages/workspace.json', 'w', encoding='utf-8').write(json.dumps(doc, indent=2) + '\n')
SEED
fi

python3 - "$HOME_DIR" "$SESSIONS" "$PLUGIN_DIR" <<'PY'
import io, json, sys
home, sessions, plugin_dir = sys.argv[1], sys.argv[2], sys.argv[3]
profile = home + '/profiles/web'

# Mount this plugin: a link dependency plus its bundle row.
path = profile + '/package.json'
doc = json.load(io.open(path, encoding='utf-8'))
doc['dependencies']['dsh-pwa-push'] = 'link:' + plugin_dir
bundles = doc['dsh']['profile']['bundles']
if 'dsh-pwa-push' not in bundles:
    bundles.append('dsh-pwa-push')
io.open(path, 'w', encoding='utf-8').write(json.dumps(doc, indent=2) + '\n')

def patch(path, pairs):
    text = io.open(path, encoding='utf-8').read()
    for old, new in pairs:
        text = text.replace(old, new)
    io.open(path, 'w', encoding='utf-8').write(text)

# Repoint every absolute storage path at this instance's own root; two
# instances appending to one JSONL tree lose turns to append conflicts.
prod_home = os.environ.get('DSH_HOME') or os.path.join(os.path.expanduser('~'), '.dsh')
patch(profile + '/cordis.patch.yml', [
    ('root: ' + prod_home + '/sessions-jsonl', 'root: ' + sessions),
    ('path: ' + prod_home + '/metadata-index.sqlite', 'path: ' + home + '/metadata-index.sqlite'),
    ('path: ' + prod_home + '/session-query.sqlite', 'path: ' + home + '/session-query.sqlite'),
])
patch(home + '/cordis.patch.yml', [
    ('path: ' + prod_home + '/session-query.sqlite', 'path: ' + home + '/session-query.sqlite'),
])
PY

SECRETS_PREFIX=""
if [ -n "${DSH_SECRETS_ENV:-}" ] && [ -f "$DSH_SECRETS_ENV" ]; then
  SECRETS_PREFIX="set -a; . \"$DSH_SECRETS_ENV\"; set +a; "
fi
tmux new-session -d -s "$SESSION" -c "$SERVER_APP" \
  "${SECRETS_PREFIX}DSH_HOME=$HOME_DIR exec node --import tsx/esm apps/cli/src/bin.ts web --port $PORT --no-open > $ROOT/web.log 2>&1"

code=""
for _ in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$PORT/" || true)
  [ "$code" = "200" ] && break
  sleep 1
done
[ "${code:-}" = "200" ] || { echo "instance did not answer on $PORT; log: $ROOT/web.log" >&2; tail -30 "$ROOT/web.log" >&2; exit 1; }

PID=$(tmux list-panes -t "$SESSION" -F '#{pane_pid}' | head -1)
echo "$PID" > "$ROOT/web.pid"

OWNERS=$(for p in /proc/[0-9]*; do
  ls -la "$p/fd" 2>/dev/null | grep -q "$PROD_HOME/sessions-jsonl/" && echo "${p#/proc/}" || true
done | sort -u | tr '\n' ' ')
LEAKS=$(for p in /proc/[0-9]*; do
  ls -la "$p/fd" 2>/dev/null | grep -q "$SESSIONS/" && echo "${p#/proc/}" || true
done | sort -u | grep -v -x "$PID" || true)
if [ -n "$LEAKS" ]; then
  echo "isolation broken: $LEAKS also hold $SESSIONS" >&2
  exit 1
fi

cat <<INFO
isolated instance ready
  url       http://127.0.0.1:$PORT
  pid       $PID
  dsh_home  $HOME_DIR
  sessions  $SESSIONS
  log       $ROOT/web.log
  push state $HOME_DIR/pwa-push
  production session root held by: ${OWNERS:-<none>}
INFO
