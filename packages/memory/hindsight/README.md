# dsh-memory-hindsight

Long-term memory for a DSH assistant instance, backed by a
[Hindsight](https://github.com/vectorize-io/hindsight) service on `127.0.0.1:8888`.

The plugin is the M2 memory layer of the assistant profile (SPEC: `SPEC.md` in
this directory). It does three things:

| Surface                           | What it does                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `agent/pre-step` hook (prepended) | Recalls memory for the step's own user question and appends **one** synthetic user message framing it as stale evidence. |
| interval worker                   | Moves the messages `dsh-lark-channel` silently collected (`ctx.get('larkObserve')`) into memory, batched by room.        |
| tools                             | `memory_search(query)` reads the caller's room bank, `memory_add(text)` writes to it.                                    |

## Per-room isolation (the owner's rule)

**Collected information must never cross rooms.** A query filter would not be
enough — a bank's entity resolution and observations are bank-wide — so the
boundary is structural: **one bank per room**, resolved on every single call.
A bank is _derived_, never chosen, and no tool, hook, or worker takes a bank
argument, so there is no call path that can forget the rule.

- **A room's turn** (a session bound to a chat by `larkRoutes`) reads and writes
  `room-<chatId>` — the chat id verbatim, which every real id (`oc_…`/`ou_…`)
  already is.
- **The owner's console** (a GUI/SDK session with no route) reads and writes a
  separate **owner bank** (`ownerBankId`, default `owner`). A room's turn never
  sees it, and it never sees a room.
- **`isolation: 'single'`** pins every call to one configured `bankId` and
  exists only for a deployment that explicitly wants a single pool. In that mode
  no room bank is ever built; in the default `room` mode `bankId` is not read at
  all.
- **Fail closed.** A chat id that is not a safe token (`/^[A-Za-z0-9_-]+$/`) is
  rejected, never escaped — an escaped name would be a bank no room owns. A
  refused room turn issues **no request at all**, logs one `debug` line naming
  the offending id, and never falls back to the owner bank; the fallback would be
  exactly the cross-room read the rule exists to prevent.
- The route is resolved **per step and per tool call** through
  `ctx.get('larkRoutes')`, never captured at activation and never cached, so a
  channel that loads after this plugin, or a session rebound to another room
  between two steps, is seen immediately.
- Banks are created on first write by the service's own `PUT` semantics, so a
  room the bot has just joined needs no operator step. The transcript store is
  the source of truth, so one room's bank can be discarded and rebuilt without
  touching any other.

## Behaviour worth knowing before deploying

- **Recall never costs a turn.** An unreachable, slow, or failing Hindsight
  logs one `debug` line and returns the step decision exactly as the downstream
  listeners left it. Empty results inject nothing.
- **Recall fires once per user question.** The query is the last user-role
  message the step admitted, so the first step of a turn recalls (and a
  steer/interjection step recalls again); later steps of the same turn carry no
  user message and inject nothing.
- **Ingest is optional, not required.** `larkObserve` is deliberately _not_ in
  `inject`: lark-channel provides that service only while its own
  `observe.enabled` is on, and requiring it would keep this plugin inactive on
  a deployment that collects nothing. The worker resolves it per pass and skips
  silently (one `debug` line) when it is absent.
- **Failures leave rows pending.** A retain request that fails marks nothing, so
  the observe store retries those rows on the next pass; Hindsight may then see
  a message twice, which is the cheaper failure. One `warn` line per pass,
  never per row.
- **Retain carries its own, minutes-sized deadline.** Hindsight extracts facts
  synchronously, so a retain request answers only once the extraction model has
  read the whole batch — tens of seconds for a room-sized batch. `retainTimeoutMs`
  is therefore separate from `requestTimeoutMs` (recall), and the two are not
  interchangeable: aborting the wait does not cancel the work, so a retain
  bounded by the recall deadline reports a failure for a write that happened,
  leaves the rows pending, and re-sends them next pass — duplicates plus a queue
  that never drains. `tests/client-timeout.spec.ts` pins them apart. Corollary
  for a pass that outlives `ingestIntervalMs`: the worker refuses to stack a
  second pass behind the first (in-flight retain requests stay at 1), so the
  next tick is the retry.
- **Tags are redundant with the bank.** Each ingested item still carries
  `chat:<chatId>` and `ts:<ISO 8601 of createTime>` — the bank now scopes it, so
  the room tag is a rebuild aid rather than a filter. An item retained from the
  assistant's own reply (only under `includeOutbound: true`) also carries
  `direction:out`, so a reader of the bank can tell a reply from the message it
  answers; an inbound item carries no direction tag, which is also what a row
  from a store that predates the transcript columns produces. A note stored by
  `memory_add` carries `source:memory_add`.
- **A room whose chat id is unusable is skipped, not guessed.** Ingest leaves
  those rows pending and counts them among the pass's failed rooms; recall and
  the tools fail closed instead of falling back to the owner bank. See
  "Per-room isolation" above.
- **Two banks are never mixed in one call.** Every request URL is
  `/v1/default/banks/<bankId>/…`, with the bank as one escaped path segment, and
  the client holds no bank of its own: a bank is always named by the caller that
  resolved it. In `room` mode that is a name the plugin derived, so an unsafe
  chat id is refused before a URL exists at all.
- **`lib/` is generated, not committed.** Build the KAGARI workspace before
  linking the package; consumers see `lib/index.js` through package exports.

## Configuration

Every field is optional; the defaults are the SPEC §4.3 block. `cordis.patch.yml`
documents the same keys inline for a profile to uncomment.

```yaml
memory-hindsight: # this plugin's row in the profile
  enabled: true # off ⇒ no hook, no timer, no tool
  baseUrl: http://127.0.0.1:8888
  isolation: room # room | single; see "Per-room isolation" above
  ownerBankId: owner # the no-route (owner console) bank in room mode
  bankId: assistant # read only under isolation: single
  recallEnabled: true
  recallBudget: mid # low | mid | high, forwarded to the recall request
  recallMaxChars: 2000 # cap on the joined recalled text (framing excluded)
  ingestEnabled: true
  ingestIntervalMs: 300000 # the first pass waits one full interval
  ingestBatchSize: 50
  includeOutbound: false # store both directions, extract only what people said
  requestTimeoutMs: 10000 # recall deadline
  retainTimeoutMs: 180000 # retain deadline; extraction is synchronous
```

| Key                | Default                 | Meaning                                                                                                                                                                                                                                            |
| ------------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`          | `true`                  | Master switch; off registers no hook, no timer, no tool.                                                                                                                                                                                           |
| `baseUrl`          | `http://127.0.0.1:8888` | Hindsight service origin (a trailing slash is trimmed).                                                                                                                                                                                            |
| `isolation`        | `room`                  | `room` derives one bank per chat plus an owner bank; `single` pins every call to `bankId`.                                                                                                                                                         |
| `ownerBankId`      | `owner`                 | Bank a session with no room route reads and writes (room mode only).                                                                                                                                                                               |
| `bankId`           | `assistant`             | The single bank, read **only** under `isolation: single`.                                                                                                                                                                                          |
| `recallEnabled`    | `true`                  | Run the pre-step recall injection.                                                                                                                                                                                                                 |
| `recallBudget`     | `mid`                   | `low`/`mid`/`high`, forwarded to the recall request.                                                                                                                                                                                               |
| `recallMaxChars`   | `2000`                  | Cap on the joined recalled text (the framing is not counted).                                                                                                                                                                                      |
| `ingestEnabled`    | `true`                  | Run the interval ingest worker.                                                                                                                                                                                                                    |
| `ingestIntervalMs` | `300000`                | Milliseconds between passes; the first waits one full interval.                                                                                                                                                                                    |
| `includeOutbound`  | `false`                 | Whether the extractor is handed the assistant's own replies too. The transcript always stores them; a skipped reply is taken off the queue with a `<pass>:outbound-skipped` batch id, so flipping this does not backfill what was already skipped. |
| `ingestBatchSize`  | `50`                    | Pending observe rows one pass asks for.                                                                                                                                                                                                            |
| `requestTimeoutMs` | `10000`                 | Recall deadline.                                                                                                                                                                                                                                   |
| `retainTimeoutMs`  | `180000`                | Retain deadline; extraction is synchronous, so it is sized in minutes.                                                                                                                                                                             |

### Hindsight contract this plugin speaks

- `POST {baseUrl}/v1/default/banks/{bank}/memories/recall` with
  `{"query": "...", "budget": "mid"}` → reads `results[].text`.
- `POST {baseUrl}/v1/default/banks/{bank}/memories` with
  `{"items": [{"content": "...", "tags": ["chat:oc_…", "ts:…"]}]}` — an item
  retained from the assistant's own reply, which only `includeOutbound: true`
  retains at all, adds `direction:out` to those tags.

`{bank}` is the resolved bank of that one call (SPEC §4.4): `room-<chatId>` for
a routed session or a room's ingest batch, the owner bank for a session with no
route, or the configured `bankId` under `isolation: single`. One request per
room per ingest pass; a `single`-mode deployment keeps one bank for everything.

The deployed Hindsight (0.9.2) names the recall result field `text`; the M2 SPEC
draft wrote `content`. The client accepts either spelling, so both the running
service and the SPEC's wording work.

## Build, typecheck, test

```bash
pnpm install     # default registry (registry.npmmirror.com) resolved every dependency;
                 # https://mirrors.volces.com/ does not serve these packages as an npm registry
pnpm typecheck   # tsc --noEmit over src/ and tests/
pnpm build       # tsc -p tsconfig.build.json (types) && tsdown (lib/index.js)
pnpm test        # vitest run
```

The specs run against a real `node:http` fake Hindsight server on a loopback
port and a scripted `larkObserve` / `larkRoutes` service — no network, no live
service, no database. They cover the recall happy path and every failure path
(HTTP 500, timeout, refused connection, mid-request cancellation), one-message
injection and its cap, batch ingest by room with exactly-once marking,
skip-on-absent service, interval/disposal lifetime, and both tools. The
isolation cases assert over _every_ recorded request path — a turn in room A
must not touch room B's bank even once — and cover the `bankForTurn` truth
table, per-call bank addressing, the owner bank, `isolation: single`, a route
rebound between steps, a `larkRoutes` provided after activation, and the
fail-closed paths (unsafe chat id, throwing lookup, an ingest row whose room
cannot name a bank).

To point a spec run at a real service instead, set `baseUrl` to
`http://127.0.0.1:8888` — but the acceptance row for the live round trip is
M2-C, run from the deployment, not from this package.

## Live-service connectivity (read-only check)

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8888/metrics   # 200 when the service is up
curl -s http://127.0.0.1:8888/v1/default/banks                          # banks this service holds
```
