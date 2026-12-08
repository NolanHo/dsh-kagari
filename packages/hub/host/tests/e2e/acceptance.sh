#!/usr/bin/env bash
# acceptance.sh — run the spec's acceptance list (A1–A11) against an isolated
# dsh-hub instance. Every check talks to the instance on $DSH_HUB_PORT and to
# nothing else; the production instance is never addressed.
#
#   ./acceptance.sh            # full run (A6 browser check needs --browser)
#   ./acceptance.sh --browser   # also run the panel check (needs a built client half)
#
# Exit status: 0 when every check passes, 1 otherwise.

set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
HUB_ROOT="$(cd "$HERE/../.." && pwd)"
VERIFY="$HUB_ROOT/scripts/verify-isolated.sh"
PORT="${DSH_HUB_PORT:-3097}"
BASE="http://127.0.0.1:$PORT"
API="$BASE/plugins/dsh-hub/api"
TOKEN="${DSH_HUB_TOKEN:-verify-token-local}"
PROD_PID="${PROD_PID:-}"
SESSIONS="${DSH_HUB_VERIFY_ROOT:-/tmp/dsh-hub-verify}/sessions"
VERIFY_ROOT="${DSH_HUB_VERIFY_ROOT:-/tmp/dsh-hub-verify}"
PROFILE_PATCH="$VERIFY_ROOT/home/profiles/web/cordis.patch.yml"
PASS=0
FAIL=0
WITH_BROWSER=0
[ "${1:-}" = "--browser" ] && WITH_BROWSER=1

say() { printf '%s\n' "$*"; }
ok() { PASS=$((PASS + 1)); say "PASS  $*"; }
no() { FAIL=$((FAIL + 1)); say "FAIL  $*"; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else no "$name"; fi; }

# JSON field of a response body: field <expr> <json>
field() { python3 -c "import json,sys;d=json.load(sys.stdin);print(eval('d'+sys.argv[1]))" "$1"; }

items_count() { curl -sS -H "Host: 127.0.0.1:$PORT" "$API/items?limit=500" | field "['value']['items'].__len__()"; }
items_ids() { curl -sS -H "Host: 127.0.0.1:$PORT" "$API/items?limit=500" | python3 -c "import json,sys;d=json.load(sys.stdin);print(' '.join(sorted(i['id'] for i in d['value']['items'])))"; }
unread_count() { curl -sS -H "Host: 127.0.0.1:$PORT" "$API/items?status=unread" | field "['value']['items'].__len__()"; }

# probe — deliver one entry through POST /ingest and print its `value` object,
# so callers can read `id`/`seq`/`deduped` the same way they read a response.
probe() {
  local kind="" source="" external="" title="" payload=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --kind) kind="${2:-}"; shift 2 ;;
      --source) source="${2:-}"; shift 2 ;;
      --external-id) external="${2:-}"; shift 2 ;;
      --title) title="${2:-}"; shift 2 ;;
      --payload) payload="${2:-}"; shift 2 ;;
      *) shift ;;
    esac
  done
  local body
  body="$(KIND="$kind" SOURCE="$source" EXTERNAL="$external" TITLE="$title" PAYLOAD="$payload" python3 - <<'PY'
import json, os
body = {"kind": os.environ["KIND"], "source": os.environ["SOURCE"], "title": os.environ["TITLE"]}
if os.environ["EXTERNAL"]:
    body["externalId"] = os.environ["EXTERNAL"]
if os.environ["PAYLOAD"]:
    body["payload"] = json.loads(os.environ["PAYLOAD"])
print(json.dumps(body))
PY
)"
  curl -sS -X POST -H "Host: 127.0.0.1:$PORT" -H "Authorization: Bearer $TOKEN" \
    -H 'content-type: application/json' -d "$body" "$API/ingest" \
    | python3 -c "import json,sys;print(json.dumps(json.load(sys.stdin)['value'],separators=(',',':')))"
}


up() {
  PROD_PID="$PROD_PID" DSH_HUB_PORT="$PORT" DSH_HUB_TOKEN="$TOKEN" "$VERIFY" up >/dev/null 2>&1
}
down() {
  PROD_PID="$PROD_PID" DSH_HUB_PORT="$PORT" "$VERIFY" down >/dev/null 2>&1
}

wait_http() {
  local i
  for i in $(seq 1 90); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' -H "Host: 127.0.0.1:$PORT" "$API/health")" = "200" ] && return 0
    sleep 1
  done
  return 1
}

say "== dsh-hub acceptance on $BASE (isolated instance) =="

# --- A11 (precondition): only the production process holds the production root
PROD_SESSIONS_DIR="${PROD_SESSIONS_ROOT:-${DSH_HOME:-$HOME/.dsh}/sessions-jsonl}"
PROD_HOLDERS="$(for p in /proc/[0-9]*; do ls -la "$p/fd" 2>/dev/null | grep -q "$PROD_SESSIONS_DIR/" && printf '%s ' "${p#/proc/}"; done)"
if [ -z "$PROD_PID" ] || [ "$(printf '%s' "$PROD_HOLDERS" | tr -d ' ')" = "$PROD_PID" ]; then
  ok "A11a isolation before the run (holders: ${PROD_HOLDERS:-none})"
else
  no "A11a isolation before the run (holders: $PROD_HOLDERS, expected $PROD_PID)"
fi

if ! up; then no "setup: isolated instance did not start"; say "summary: $PASS passed, $FAIL failed"; exit 1; fi
if wait_http; then ok "setup: hub route answers on $PORT"; else no "setup: hub route answers on $PORT"; fi

# --- A9 bad input never mutates the list
BEFORE="$(items_count)"
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Host: 127.0.0.1:$PORT" -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"kind":"stock"}' "$API/ingest")"
AFTER="$(items_count)"
[ "$CODE" = "400" ] && [ "$BEFORE" = "$AFTER" ] && ok "A9 malformed ingest → 400, list unchanged" || no "A9 malformed ingest → 400, list unchanged (code=$CODE $BEFORE→$AFTER)"

CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Host: 127.0.0.1:$PORT" -H 'content-type: application/json' -d '{"kind":"stock","source":"probe","title":"x"}' "$API/ingest")"
[ "$CODE" = "403" ] && ok "A9 ingest without the token → 403" || no "A9 ingest without the token → 403 (code=$CODE)"

# --- A1 delivery
STAMP="$(date +%s%N)"
OUT="$(probe --kind stock --source probe --external-id "acc-$STAMP" --title "acceptance $STAMP" --payload '{"price":1.5}')"
if printf '%s' "$OUT" | grep -q '"seq"'; then ok "A1 ingest accepted ($OUT)"; else no "A1 ingest accepted ($OUT)"; fi
curl -sS -H "Host: 127.0.0.1:$PORT" "$API/items?kind=stock" | grep -q "acc-$STAMP" && ok "A1 entry visible through /items" || no "A1 entry visible through /items"

# --- A4 idempotency
FIRST="$(probe --kind stock --source probe --external-id "dup-$STAMP" --title "dup")"
SECOND="$(probe --kind stock --source probe --external-id "dup-$STAMP" --title "dup again")"
if printf '%s' "$SECOND" | grep -q '"deduped":true' && [ "$(printf '%s' "$FIRST" | field "['id']")" = "$(printf '%s' "$SECOND" | field "['id']")" ]; then
  ok "A4 duplicate delivery absorbed"
else
  no "A4 duplicate delivery absorbed ($FIRST / $SECOND)"
fi

# --- A2 live push within the window
STREAM_OUT="$(mktemp)"
( curl -N -sS --max-time 4 -H "Host: 127.0.0.1:$PORT" "$API/stream" >"$STREAM_OUT" 2>/dev/null ) &
CURL_PID=$!
sleep 1
curl -sS -X POST -H "Host: 127.0.0.1:$PORT" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d "{\"kind\":\"im\",\"source\":\"probe\",\"externalId\":\"sse-$STAMP\",\"title\":\"live $STAMP\"}" \
  "$API/ingest" >/dev/null
sleep 2
grep -q "sse-$STAMP" "$STREAM_OUT" && ok "A2 stream delivers a new entry" || no "A2 stream delivers a new entry"
grep -q '^event: snapshot' "$STREAM_OUT" && ok "A2 stream opens with a snapshot frame" || no "A2 stream opens with a snapshot frame"
wait "$CURL_PID" 2>/dev/null

# --- A5 host-side read state
ID="$(probe --kind note --source probe --title "mark $STAMP" | field "['id']")"
curl -sS -X POST -H "Host: 127.0.0.1:$PORT" -H 'content-type: application/json' -d "{\"ids\":[\"$ID\"],\"status\":\"read\"}" "$API/mark" | grep -q '"updated":1' \
  && ok "A5 mark read reports one update" || no "A5 mark read reports one update"
curl -sS -H "Host: 127.0.0.1:$PORT" "$API/items?status=unread" | grep -q "$ID" \
  && no "A5 read entry leaves the unread set" || ok "A5 read entry leaves the unread set"
curl -sS -H "Host: 127.0.0.1:$PORT" "$API/items?status=read" | grep -q "$ID" \
  && ok "A5 read entry appears in the read set" || no "A5 read entry appears in the read set"

# --- A8 reconnect replays without loss or duplication
SNAPSHOT_IDS="$(mktemp)"
( curl -N -sS --max-time 3 -H "Host: 127.0.0.1:$PORT" "$API/stream?since=0" >"$SNAPSHOT_IDS" 2>/dev/null ) &
CURL_PID=$!
sleep 2
STREAM_IDS="$(python3 - "$SNAPSHOT_IDS" <<'PY'
import json, sys
ids = []
for line in open(sys.argv[1], encoding='utf-8'):
    if line.startswith('data: '):
        payload = json.loads(line[6:])
        if isinstance(payload, dict) and 'items' in payload:
            ids = sorted(item['id'] for item in payload['items'])
print(' '.join(ids))
PY
)"
wait "$CURL_PID" 2>/dev/null

# --- A6 the entry and the panel, when a browser runner is requested
if [ "$WITH_BROWSER" = "1" ]; then
  if command -v agent-browser >/dev/null 2>&1; then
    TOKEN_UI="$(grep -o 'token=[A-Za-z0-9._-]*' "$VERIFY_ROOT/instance.log" | tail -1 | cut -d= -f2)"
    # Every browser call carries a deadline: this CLI can wedge, and a hung
    # call would otherwise stall the whole run instead of failing one check.
    # -k: a TERM the CLI ignores must still end — a soft timeout is not a deadline.
    browser() { timeout -k 5s 25s agent-browser "$@"; }
    browser open "http://127.0.0.1:$PORT/?token=$TOKEN_UI" >/dev/null 2>&1 || true
    # Bounded wait for the rail: a cold browser needs seconds to boot the app,
    # and a first-run surface sits over it on a fresh origin (the preview
    # notice's "Continue", then the "Get started" dialog's "Close"). Snapshot
    # in a loop, dismiss whatever is in the way, and only then look for the row —
    # a single snapshot after a fixed sleep is why this check used to flip
    # between pass and fail on the same code.
    ROW_REF=""
    for _ in $(seq 1 12); do
      SNAP="$(browser snapshot -i 2>/dev/null || true)"
      ROW_REF="$(sed -n 's/.*button "收件箱" \[ref=\(e[0-9]*\)\].*/\1/p' <<<"$SNAP" | head -1)"
      [ -n "$ROW_REF" ] && break
      MODAL_REF="$(sed -n 's/.*button "\(Continue\|Close\)" \[ref=\(e[0-9]*\)\].*/\2/p' <<<"$SNAP" | head -1)"
      if [ -n "$MODAL_REF" ]; then
        browser click "@$MODAL_REF" >/dev/null 2>&1 || true
      else
        browser press Escape >/dev/null 2>&1 || true
      fi
      sleep 1
    done
    [ -n "$ROW_REF" ] && { browser click "@$ROW_REF" >/dev/null 2>&1 || true; }
    BODY=""
    for _ in $(seq 1 6); do
      BODY="$(browser get text body 2>/dev/null || true)"
      grep -qE '条未读|还没有条目' <<<"$BODY" && break
      sleep 1
    done
    if [ -n "$ROW_REF" ]; then ok "A6 sidebar row renders"; else no "A6 sidebar row renders"; fi
    if grep -qE '条未读|还没有条目' <<<"$BODY"; then ok "A6 inbox panel renders"; else no "A6 inbox panel renders"; fi
    browser screenshot "$VERIFY_ROOT/a6-inbox.png" >/dev/null 2>&1 \
      && ok "A6 screenshot captured at $VERIFY_ROOT/a6-inbox.png" || no "A6 screenshot captured"
  else
    no "A6 sidebar row renders (agent-browser not installed)"
  fi
fi
if [ -n "$STREAM_IDS" ] && [ "$STREAM_IDS" = "$(items_ids)" ]; then
  ok "A8 stream snapshot equals the durable list"
else
  no "A8 stream snapshot equals the durable list"
fi

# --- A3 persistence across a restart
BEFORE_IDS="$(items_ids)"
down
up
wait_http
[ "$BEFORE_IDS" = "$(items_ids)" ] && ok "A3 entries survive a host restart" || no "A3 entries survive a host restart"

# --- A10 a failing request never takes the host down
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Host: 127.0.0.1:$PORT" -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d 'not json' "$API/ingest")"
[ "$CODE" = "400" ] && ok "A10 malformed JSON answers 400" || no "A10 malformed JSON answers 400 (code=$CODE)"
[ "$(curl -s -o /dev/null -w '%{http_code}' -H "Host: 127.0.0.1:$PORT" "$API/health")" = "200" ] \
  && ok "A10 hub still answers after a bad request" || no "A10 hub still answers after a bad request"
SESSION_OK="$(curl -s -o /dev/null -w '%{http_code}' -H "Host: 127.0.0.1:$PORT" "$BASE/")"
[ "$SESSION_OK" != "000" ] && ok "A10 web surface still answers (HTTP $SESSION_OK)" || no "A10 web surface still answers"

# --- A7 retention: a per-kind cap configured through the profile overlay
if [ -f "$PROFILE_PATCH" ]; then
  cp "$PROFILE_PATCH" "$PROFILE_PATCH.bak"
  cat > "$PROFILE_PATCH" <<'YML'
- id: hub
  config:
    retention: { maxPerKind: 3, maxAgeDays: 0 }
YML
  down
  if up && wait_http; then
    for i in 1 2 3 4 5; do probe --kind retention --source probe --title "r$i" >/dev/null; done
    KEPT="$(curl -sS -H "Host: 127.0.0.1:$PORT" "$API/items?kind=retention" | field "['value']['items'].__len__()")"
    NEWEST="$(curl -sS -H "Host: 127.0.0.1:$PORT" "$API/items?kind=retention" | python3 -c "import json,sys;items=json.load(sys.stdin)['value']['items'];print(items[0]['title'], items[-1]['title'])")"
    if [ "$KEPT" = "3" ] && [ "$NEWEST" = "r5 r3" ]; then
      ok "A7 retention keeps the configured number per kind ($KEPT: $NEWEST)"
    else
      no "A7 retention keeps the configured number per kind ($KEPT: $NEWEST)"
    fi
  else
    no "A7 retention keeps the configured number per kind (instance did not restart)"
  fi
  mv "$PROFILE_PATCH.bak" "$PROFILE_PATCH"
  down
else
  no "A7 retention keeps the configured number per kind (no profile overlay to configure)"
fi

# --- A11 after the run
down
PROD_HOLDERS_AFTER="$(for p in /proc/[0-9]*; do ls -la "$p/fd" 2>/dev/null | grep -q "$PROD_SESSIONS_DIR/" && printf '%s ' "${p#/proc/}"; done)"
if [ -z "$PROD_PID" ] || [ "$(printf '%s' "$PROD_HOLDERS_AFTER" | tr -d ' ')" = "$PROD_PID" ]; then
  ok "A11b isolation after the run (holders: ${PROD_HOLDERS_AFTER:-none})"
else
  no "A11b isolation after the run (holders: $PROD_HOLDERS_AFTER)"
fi
[ -f "$SESSIONS/.keep" ] || true

say ""
say "summary: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
