#!/usr/bin/env bash
# setup-isolated.sh — build and control the isolated DSH instance used for the
# rc.5 end-to-end run.
#
#   ./setup-isolated.sh up        # home + profile + install + launch + prove isolation
#   ./setup-isolated.sh status    # pid, port, HTTP answer
#   ./setup-isolated.sh isolation # re-prove the instance does not touch production state
#   ./setup-isolated.sh down      # SIGTERM the recorded pid by number, then prove isolation
#   ./setup-isolated.sh home      # build the home and profile only (no launch)
#
# The production instance (127.0.0.1:3080, $DSH_HOME) is read-only for this
# script: its profile and home patch are the *source* of the isolated copies,
# and nothing under the production home is written.
set -euo pipefail

ROOT="${DSH_E2E_ROOT:-/tmp/dsh-rc5-e2e}"
HOME_DIR="$ROOT/home"
PROFILE="$HOME_DIR/profiles/web"
PROD_HOME="${DSH_HOME:-$HOME/.dsh}"
APP="${DSH_APP:-}"
PORT="${DSH_E2E_PORT:-3181}"
SRC_PROFILE="${DSH_SRC_PROFILE:-$PROD_HOME/profiles/web}"
PROD_SESSIONS="${DSH_PROD_SESSIONS:-$PROD_HOME/sessions-jsonl}"

say() { printf '%s\n' "$*" >&2; }
die() { printf 'setup-isolated: %s\n' "$*" >&2; exit 1; }

port_listening() { ss -ltn 2>/dev/null | grep -q ":$PORT "; }

# The pid that owns the listening socket: the only identity this script signals.
listener_pid() {
  ss -ltnp 2>/dev/null | sed -n "s/.*:$PORT .*pid=\([0-9]*\).*/\1/p" | head -1
}

# Every process that holds a file descriptor on the production session root.
pids_on_prod_sessions() {
  local p
  for p in /proc/[0-9]*; do
    [ -d "$p/fd" ] || continue
    ls -la "$p/fd" 2>/dev/null | grep -q "$PROD_SESSIONS/" && printf '%s\n' "${p#/proc/}"
  done
}

cmd_home() {
  [ -n "$APP" ] && [ -d "$APP/apps/cli" ] || die "set DSH_APP to a built DSH checkout (missing at '${APP:-<unset>}')"
  mkdir -p "$PROFILE"

  say "home: package.json from $SRC_PROFILE/package.json with the rc.5 pins"
  node - "$SRC_PROFILE/package.json" "$PROFILE/package.json" <<'JS'
const fs = require('node:fs')
const [, , src, dst] = process.argv
const manifest = JSON.parse(fs.readFileSync(src, 'utf8'))
for (const name of ['@deepseek-ai/dsh-credentials', '@deepseek-ai/dsh-home-paths']) {
  if (manifest.dependencies?.[name] !== undefined) manifest.dependencies[name] = '0.2.2-rc.5'
}
fs.writeFileSync(dst, `${JSON.stringify(manifest, null, 2)}\n`)
JS

  # A fixture copy of the bundle lets the timing-sensitive cases run inside a
  # test window. It differs from the shipped preset only in the watchdog
  # constants; the runner records the delta.
  if [ -n "${DSH_E2E_KAGARI:-}" ]; then
    node - "$PROFILE/package.json" "$DSH_E2E_KAGARI" <<'JS2'
const fs = require('node:fs')
const [, , file, target] = process.argv
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
manifest.dependencies['dsh-kagari'] = `link:${target}`
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
console.log('  dsh-kagari ->', target)
JS2
  fi

  say "home: profile patch with every absolute path pointed into $HOME_DIR"
  node - "$SRC_PROFILE/cordis.patch.yml" "$PROFILE/cordis.patch.yml" "$PROD_HOME" "$HOME_DIR" "$ROOT" <<'JS_PATCH'
const fs = require('node:fs')
const [, , src, dst, prodHome, homeDir, rootDir] = process.argv
let text = fs.readFileSync(src, 'utf8')
const pairs = [
  [`${prodHome}/sessions-jsonl`, `${homeDir}/sessions-jsonl`],
  [`${prodHome}/session-query.sqlite`, `${homeDir}/session-query.sqlite`],
  [`${prodHome}/session-index.next.sqlite`, `${homeDir}/session-index.next.sqlite`],
  [`${prodHome}/storages/session_projcache/sessions`, `${homeDir}/storages/session_projcache/sessions`],
  [`${prodHome}/shellout/control.sock`, `${rootDir}/shellout/control.sock`],
  [`${prodHome}/mnemon`, `${homeDir}/mnemon`],
]
for (const [from, to] of pairs) text = text.replaceAll(from, to)
fs.writeFileSync(dst, text)
for (const [i, line] of text.split('\n').entries()) {
  if (/^\s*#/.test(line)) continue
  if (line.includes(prodHome)) {
    console.error(`line ${i + 1}: profile patch still names ${prodHome} after rewrite`)
    process.exit(1)
  }
}
JS_PATCH

  say "home: home-level patch (only the rows the preset needs; no LSP, hooks, or MCP)"
  cat >"$HOME_DIR/cordis.patch.yml" <<YAML
# Isolated E2E home patch. Derived from the host home cordis.patch.yml:
# only the rows the kagari preset depends on are kept, and every external or
# shared-resource row (LSP servers, Claude/Codex hook bridges, the shared
# Playwright MCP endpoint) is left out so the run cannot interfere with the
# production instance or another owner of those services.

# Search backends: brave stays the default provider, fetch stays http. The three
# external search providers (academic/brave/zhihu) arrive through the profile's
# dsh-web-search bundle.
- id: web
  config:
    searchProvider: brave
    fetchProvider: http

# The PTC workflow engine, tool-workflow, and tool-ralph all inject \`sandbox\`;
# with this row off the kagari preset is declared invalid and every new session
# is refused. The production home patch turns it on for the same reason.
- id: sandbox
  disabled: false

# Full-text session search over this home's own session root.
- id: session-query-sqlite
  config:
    path: $HOME_DIR/session-query.sqlite
    openAt: first-search
    preparedSessionCacheSize: 512
    includeSubagents: false
    hideArchived: false
    maxLiveObservedEvents: 200000
YAML

  say "home: seed one workspace so the composer opens without a directory dialog"
  mkdir -p "$HOME_DIR/storages" "$HOME_DIR/scratch" "$ROOT/work"
  if [ -d "$PROD_HOME/runtime" ] && [ ! -e "$HOME_DIR/runtime" ]; then
    ln -sfn "$PROD_HOME/runtime" "$HOME_DIR/runtime"
    if [ -d "$PROD_HOME/runtime/node/node_modules" ]; then
      ln -sfn "$PROD_HOME/runtime/node/node_modules" "$HOME_DIR/scratch/node_modules"
    fi
  fi
  node - "$HOME_DIR/storages/workspace.json" "$ROOT/work" <<'JS'
const fs = require('node:fs')
const [, , dst, workDir] = process.argv
const id = '00000000-0000-4000-8000-000000000001'
const unit = { name: 'workspace', version: 2 }
const now = new Date().toISOString()
fs.writeFileSync(dst, `${JSON.stringify({
  unit,
  global: { initialized: true, workspaceIds: [id] },
  tables: {
    workspaces: {
      [id]: { path: workDir, title: 'e2e', sessionIds: [], createdAt: now, updatedAt: now },
    },
  },
}, null, 2)}\n`)
JS

  # Provider credentials: the isolated home needs its own copy because the
  # credentials service reads $DSH_HOME/.credentials.yaml. Copied 0600 and
  # removed with the test home; never printed, never echoed into the log.
  if [ -f "$SRC_PROFILE/../../.credentials.yaml" ]; then
    install -m 600 "$SRC_PROFILE/../../.credentials.yaml" "$HOME_DIR/.credentials.yaml"
    say "home: credentials copied from the production home (0600, names only): $(python3 -c "
import re,sys
print(', '.join(m.group(1) for m in (re.match(r'^\s*([A-Z0-9_]+)\s*:', line) for line in open('$HOME_DIR/.credentials.yaml')) if m))
")"
  else
    say "home: WARNING no production credentials file; provider turns will fail"
  fi

  # The worklog-guard case needs a worklog that already exists: the guard only
  # refuses a rewrite that would drop text.
  mkdir -p "$ROOT/work/.specs/e2e"
  if [ ! -f "$ROOT/work/.specs/e2e/worklog.md" ]; then
    printf '# fixture worklog\n\n- one existing line\n- a second existing line\n' >"$ROOT/work/.specs/e2e/worklog.md"
  fi

  say "home: launch patch binding 127.0.0.1:$PORT"
  cat >"$ROOT/bind.yml" <<YAML
# Isolated instance bind. The webserver row replaces its whole config, so the
# port lives here rather than on the command line.
- id: webserver
  config:
    host: '127.0.0.1'
    port: $PORT
YAML

  say "home: pnpm install in $PROFILE (fresh resolution; the profile has no lockfile)"
  ( cd "$PROFILE" && pnpm install 2>&1 | tail -6 )

  say "home: host packages resolved in the isolated profile"
  node - "$PROFILE" <<'JS'
const fs = require('node:fs')
const path = require('node:path')
const [, , profile] = process.argv
const seen = new Map()
const moduleDir = path.join(profile, 'node_modules', '@deepseek-ai')
if (fs.existsSync(moduleDir)) {
  for (const name of fs.readdirSync(moduleDir)) {
    const manifest = path.join(moduleDir, name, 'package.json')
    if (!fs.existsSync(manifest)) continue
    const { version } = JSON.parse(fs.readFileSync(manifest, 'utf8'))
    if (version === undefined) continue
    seen.set(name, version)
  }
}
const wrong = [...seen].filter(([, version]) => version !== '0.2.2-rc.5' && !version.startsWith('0.'))
const stale = [...seen].filter(([, version]) => version.includes('0.2.2-rc.2'))
console.log(`  ${seen.size} @deepseek-ai packages; ${stale.length} at rc.2`)
for (const [name, version] of stale.slice(0, 10)) console.log(`    stale ${name}@${version}`)
if (stale.length > 0) process.exitCode = 1
JS
}

cmd_up() {
  cmd_home
  port_listening && die "port $PORT is already in use"
  # The preset's rolesRoot is preset-relative and the role text ships inside the
  # package, so a checkout carries its own personas: no sibling repository and no
  # `KAGARI_ROLES_ROOT` pin. A fixture that resolves the package elsewhere still
  # fails loudly (`agent-preset/invalid`), so say which tree the run used.
  local script_pkg
  script_pkg="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  local src_pkg="${DSH_E2E_KAGARI:-${DSH_SRC_KAGARI:-$script_pkg}}"
  local roles_root
  roles_root="$(realpath -m "$src_pkg/presets/kagari/roles")"
  [ -d "$roles_root" ] || die "resolved roles root is not a package roles tree: $roles_root"
  say "up: roles root $roles_root"
  say "up: launching from $APP with DSH_HOME=$HOME_DIR"
  ( cd "$APP" && DSH_HOME="$HOME_DIR" setsid nohup node --import tsx/esm apps/cli/src/bin.ts \
      --profile web --patch "$ROOT/bind.yml" --no-open \
      >"$ROOT/instance.log" 2>&1 </dev/null & )
  # setsid may fork, so $! is the wrapper rather than the listener. The socket
  # owner is the process this script must signal, and it is also the identity
  # the isolation proof and the teardown use.
  local pid=''
  for _ in $(seq 1 60); do
    pid="$(listener_pid)"
    [ -n "$pid" ] && break
    sleep 1
  done
  [ -n "$pid" ] || { tail -30 "$ROOT/instance.log" >&2; die "no listener on $PORT after 60s"; }
  printf '%s\n' "$pid" >"$ROOT/pid"
  say "up: listener pid $pid; waiting for the port"
  for _ in $(seq 1 180); do
    port_listening && break
    kill -0 "$pid" 2>/dev/null || { tail -30 "$ROOT/instance.log" >&2; die "instance exited before listening"; }
    sleep 1
  done
  port_listening || { tail -30 "$ROOT/instance.log" >&2; die "port $PORT never opened"; }
  say "up: listening on $PORT"
  cmd_isolation
}

cmd_status() {
  local pid
  pid="$(cat "$ROOT/pid" 2>/dev/null || echo '')"
  say "pid: ${pid:-none}"
  say "port $PORT listening: $(port_listening && echo yes || echo no)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && say "process alive: yes" || say "process alive: no"
  curl -sS -o /dev/null -w '  GET / -> %{http_code}\n' "http://127.0.0.1:$PORT/" || true
}

cmd_isolation() {
  local pids
  pids="$(pids_on_prod_sessions || true)"
  say "isolation: processes holding $PROD_SESSIONS: ${pids:-none}"
  say "isolation: isolated home session root exists: $([ -e "$HOME_DIR/sessions-jsonl" ] && echo yes || echo no)"
  say "isolation: listeners on $PORT: $(ss -ltn 2>/dev/null | grep -c ":$PORT " || true)"
}

cmd_down() {
  local pid
  pid="$(cat "$ROOT/pid" 2>/dev/null || echo '')"
  [ -n "$pid" ] || { say "down: no pidfile"; return 0; }
  local listener
  listener="$(listener_pid)"
  if [ -n "$listener" ] && [ "$listener" != "$pid" ]; then
    die "port $PORT is held by pid $listener, not the recorded $pid; refusing to signal it"
  fi
  if kill -0 "$pid" 2>/dev/null; then
    say "down: SIGTERM $pid"
    kill "$pid"
    for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -0 "$pid" 2>/dev/null && { say "down: still alive, SIGKILL $pid"; kill -9 "$pid"; }
  else
    say "down: pid $pid is not running"
  fi
  cmd_isolation
}

cmd_fixture() {
  # A copy of the preset bundle whose watchdog windows fit a test run. Everything
  # else is the shipped file; the node_modules symlink keeps dependency
  # resolution in the real package (pnpm links are relative to the workspace).
  local script_pkg
  script_pkg="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  local src="${DSH_SRC_KAGARI:-$script_pkg}"
  local dst="$ROOT/fixture/kagari"
  [ -d "$src" ] || die "source package missing: $src"
  rm -rf "$dst"
  mkdir -p "$dst"
  # Keep lib/: the preset plugins import the built sources, and a copy without
  # them leaves every row "never started".
  ( cd "$src" && tar -cf - --exclude node_modules . ) | ( cd "$dst" && tar -xf - )
  ln -sfn "$src/node_modules" "$dst/node_modules"
  python3 - "$dst/presets/kagari/agent.cordis.yml" <<'PY2'
import sys
path = sys.argv[1]
text = open(path, encoding='utf8').read()
for old, new in (("quietMs: 180000", "quietMs: 15000"),
                 ("deadlineMs: 600000", "deadlineMs: 40000"),
                 ("remindEveryMs: 600000", "remindEveryMs: 20000"),
                 ("streamStallMs: 180000", "streamStallMs: 15000"),
                 ("escalateMs: 60000", "escalateMs: 5000")):
    if old not in text:
        raise SystemExit(f"fixture: missing {old}")
    text = text.replace(old, new, 1)
open(path, "w", encoding='utf8').write(text)
print("  watchdog windows shortened for the test run")
PY2
  say "fixture: $dst"
}

case "${1:-}" in
  fixture) cmd_fixture ;;
  up) cmd_up ;;
  home) cmd_home ;;
  status) cmd_status ;;
  isolation) cmd_isolation ;;
  down) cmd_down ;;
  *) die "usage: $0 {up|home|fixture|status|isolation|down}" ;;
esac
