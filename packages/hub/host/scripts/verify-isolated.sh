#!/usr/bin/env bash
# verify-isolated.sh — stand up, prove, and tear down the isolated verification
# instance for dsh-hub (spec §5.7 / A11).
#
# The instance gets its own DSH_HOME, its own session roots (base-derived
# `dshHomePath('sessions')`, never the production `sessions-jsonl`), and its
# own port. The production instance is read-only for this script: it is never
# signalled, restarted, or written to.
#
#   ./verify-isolated.sh up        # prepare profile, launch, wait for HTTP, prove isolation
#   ./verify-isolated.sh isolation # re-run the /proc proof (after `up`, and again after `down`)
#   ./verify-isolated.sh status    # pid, port, whether the instance answers
#   ./verify-isolated.sh down      # SIGTERM the recorded pid, then prove isolation again
#
# Exit status: 0 = the requested state holds; 1 = it does not.

set -euo pipefail

R="${DSH_HUB_VERIFY_ROOT:-/tmp/dsh-hub-verify}"
HOME_DIR="$R/home"
PROFILE="$HOME_DIR/profiles/web"
LOG="$R/instance.log"
PIDFILE="$R/pid"
PROD_HOME="${DSH_HOME:-$HOME/.dsh}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_HOME="${DSH_HUB_REPO_HOME:-$(cd "$SCRIPT_DIR/../../.." && pwd)}"
HUB_PKG="$REPO_HOME/packages/hub/host"
APP_ROOT="${DSH_APP_ROOT:-${DSH_APP:-}}"
PORT="${DSH_HUB_PORT:-3097}"
PROD_SESSIONS="${PROD_SESSIONS_ROOT:-$PROD_HOME/sessions-jsonl}"
SOURCE_NODE_MODULES="${SOURCE_PROFILE_NODE_MODULES:-$PROD_HOME/profiles/web/node_modules}"

say() { printf '%s\n' "$*" >&2; }
die() { printf 'verify-isolated: %s\n' "$*" >&2; exit 1; }

# The web surface answers only with the boot token printed in the log, so
# readiness is "the port is listening", not "GET / returns 200". The listener
# must be *our* pid: a stale instance already holding $PORT would otherwise
# report success while the process this script started died of EADDRINUSE.
port_listening() {
  local pid
  pid="$(cat "$PIDFILE" 2>/dev/null || true)"
  [ -n "$pid" ] || return 1
  ss -ltnp 2>/dev/null | grep -q ":$PORT .*pid=$pid,"
}

# Every process holding an fd on the production session root. A correctly
# isolated instance leaves exactly the production dsh-web there.
isolation_pids() {
  local p
  for p in /proc/[0-9]*; do
    [ -d "$p/fd" ] || continue
    ls -la "$p/fd" 2>/dev/null | grep -q "$PROD_SESSIONS/" && printf '%s\n' "${p#/proc/}"
  done
}

cmd_isolation() {
  local pids expected
  pids="$(isolation_pids || true)"
  expected="${PROD_PID:-}"
  if [ -z "$pids" ]; then
    say "isolation: no process holds $PROD_SESSIONS (production may be down)"
    return 0
  fi
  say "isolation: pids holding $PROD_SESSIONS: $(printf '%s' "$pids" | tr '\n' ' ')"
  if [ -n "$expected" ]; then
    if [ "$pids" = "$expected" ]; then
      say "isolation: OK — only the production pid $expected"
      return 0
    fi
    say "isolation: FAIL — expected only production pid $expected"
    return 1
  fi
  if [ "$(printf '%s\n' "$pids" | wc -l)" -gt 1 ]; then
    say "isolation: FAIL — more than one pid holds the production session root"
    return 1
  fi
  say "isolation: OK — single holder"
}

cmd_prepare() {
  mkdir -p "$PROFILE" "$HOME_DIR"
  # node_modules is read-only for this instance; hardlink-farm it from the
  # production profile so resolution works without a network install.
  if [ ! -d "$PROFILE/node_modules" ]; then
    say "prepare: hardlink node_modules from $SOURCE_NODE_MODULES"
    cp -al "$SOURCE_NODE_MODULES" "$PROFILE/node_modules" 2>/dev/null \
      || cp -a "$SOURCE_NODE_MODULES" "$PROFILE/node_modules"
  fi
  # Minimal bundle set: base (session persistence derives from DSH_HOME) plus
  # the web shell, plus this package. No production plugin rows ride along, so
  # no absolute production DSH_HOME path can leak in.
  python3 - "$PROFILE/package.json" <<'PY'
import json, sys
path = sys.argv[1]
bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]
try:
    with open(path) as fh:
        current = json.load(fh)
    bundles = current.get("dsh", {}).get("profile", {}).get("bundles", bundles)
except (FileNotFoundError, json.JSONDecodeError):
    current = {}
current.setdefault("name", "dsh-hub-verify-profile")
current["private"] = True
profile = current.setdefault("dsh", {}).setdefault("profile", {})
profile.setdefault("patchReload", "startup")
profile["bundles"] = bundles
with open(path, "w") as fh:
    json.dump(current, fh, indent=2)
    fh.write("\n")
PY
  if [ ! -f "$PROFILE/cordis.patch.yml" ]; then
    # The loader requires a top-level YAML array, so the empty overlay is `[]`,
    # not a comment-only file. Nothing here can point at production: every
    # storage root derives from DSH_HOME through the base bundle.
    cat > "$PROFILE/cordis.patch.yml" <<'YML'
# Isolated dsh-hub verification profile: no production rows ride along.
[]
YML
  fi
  local bundle package_dir
  for bundle in ${DSH_HUB_BUNDLES:-dsh-hub}; do
    case "$bundle" in
      dsh-hub) package_dir="$REPO_HOME/packages/hub/host" ;;
      *) package_dir="$REPO_HOME/packages/${bundle#dsh-}" ;;
    esac
    [ -f "$package_dir/package.json" ] || continue
    ln -sfn "$package_dir" "$PROFILE/node_modules/$bundle"
    python3 - "$PROFILE/package.json" "$bundle" <<'PY'
import json, sys
path, bundle = sys.argv[1], sys.argv[2]
with open(path) as fh:
    data = json.load(fh)
bundles = data["dsh"]["profile"]["bundles"]
if bundle not in bundles:
    bundles.append(bundle)
with open(path, "w") as fh:
    json.dump(data, fh, indent=2)
    fh.write("\n")
PY
  done
}

cmd_up() {
  cmd_prepare
  if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    say "up: already running (pid $(cat "$PIDFILE"))"
    return 0
  fi
  say "up: launching on 127.0.0.1:$PORT from $APP_ROOT"
  (
    cd "$APP_ROOT"
    # setsid: the instance must outlive the shell that starts it (a foreground
    # command's process group is reaped when the command returns).
    DSH_HOME="$HOME_DIR" DSH_AGENTS_HOME="$HOME_DIR/agents" \
      setsid nohup node --import tsx/esm apps/cli/src/bin.ts \
        --profile web --host 127.0.0.1 --port "$PORT" --no-open \
        >"$LOG" 2>&1 < /dev/null &
    echo $! >"$PIDFILE"
  )
  local i
  for i in $(seq 1 90); do
    if port_listening; then
      say "up: listening on http://127.0.0.1:$PORT (pid $(cat "$PIDFILE"))"
      cmd_isolation
      return $?
    fi
    if grep -q 'startup failed' "$LOG" 2>/dev/null; then
      say "up: the instance reported a startup failure; tail of $LOG:"
      tail -20 "$LOG" >&2
      return 1
    fi
    kill -0 "$(cat "$PIDFILE")" 2>/dev/null || { say "up: process exited; tail of $LOG:"; tail -20 "$LOG" >&2; return 1; }
    sleep 1
  done
  say "up: timed out waiting for HTTP; tail of $LOG:"
  tail -20 "$LOG" >&2
  return 1
}

cmd_status() {
  if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    say "status: running pid $(cat "$PIDFILE")"
  else
    say "status: not running"
  fi
  port_listening && say "status: listening on $PORT" || say "status: not listening on $PORT"
}

cmd_down() {
  if [ ! -f "$PIDFILE" ]; then
    say "down: no pidfile"; return 0
  fi
  local pid
  pid="$(cat "$PIDFILE")"
  if kill -0 "$pid" 2>/dev/null; then
    say "down: SIGTERM $pid"
    kill "$pid"
    local i
    for i in $(seq 1 30); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    kill -0 "$pid" 2>/dev/null && { say "down: pid $pid still alive after 30s — needs a human decision (no SIGKILL by script)"; return 1; }
  fi
  rm -f "$PIDFILE"
  say "down: stopped"
  cmd_isolation
}

PROD_PID="${PROD_PID:-}"
case "${1:-}" in
  up) cmd_up ;;
  down) cmd_down ;;
  status) cmd_status ;;
  isolation) cmd_isolation ;;
  *) die "usage: $0 {up|down|status|isolation}" ;;
esac
