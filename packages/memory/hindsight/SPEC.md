# SPEC — M2 memory layer (`dsh-memory-hindsight` + Hindsight service)

Status: **implemented** · Route: design-execute (dev-sop)

> **Partly superseded by M4-A** (`docs/m4-transcript-spec.md`): memory is now one
> bank per room (`room-<chatId>`) with a separate owner bank for sessions with no
> route, and the extractor takes the room's words only unless
> `includeOutbound` says otherwise. This document stays as the M2 record.

Author: lead (assistant-instance work) · Date: 2026-09-12
Depends on: M1 `packages/lark-channel` (branch `feat/lark-assistant`, HEAD `c8c2c47`)

---

## 1. Objective

Give the personal-assistant instance a real long-term memory:

1. **Ingest** the silently collected Feishu group messages (the M1 observe store)
   into [Hindsight](https://github.com/vectorize-io/hindsight) — an LLM-driven
   memory service (fact extraction, entity resolution, observations, hybrid
   retrieval).
2. **Recall** relevant memory before each agent turn and inject it into the
   prompt, so a session can answer "what did we say about X".
3. Keep the write path **cheap and batched** — never one LLM extraction per
   observed message.

## 2. Non-goals (v1)

- No live Feishu wiring (still deferred): ingestion reads the observe store,
  which M1 already fills; a Feishu app is not required to test the pipeline.
- No reflect/mental-model surfacing in the prompt (tools only, opt-in).
- No retention policy / pruning (the observe store stays unbounded by design;
  README documents human deletion).
- No multi-user banks (single bank `assistant`, one profile).

## 3. Architecture

```
Feishu refusals ──▶ lark-channel observe store (SQLite, M1)
                          │  ctx.provide('larkObserve', { pending, markProcessed, search, status })
                          ▼
        dsh-memory-hindsight  (new plugin, assistant profile)
          ├─ batch ingest worker : pending() → retain(bank, tags) → markProcessed()
          ├─ agent/pre-step      : recall(query) → append synthetic user message
          └─ tools               : memory_search / memory_add
                          │  HTTP (127.0.0.1:8888)
                          ▼
        Hindsight service (docker) ──▶ PostgreSQL 17 + pgvector + pgroonga (docker)
```

Both docker services are declarative (compose) and live outside the repos at
`/root/dsh-assistant/hindsight/`.

## 4. Interfaces

### 4.1 Hindsight deployment contract (`/root/dsh-assistant/hindsight/`)

**Deployment shape, corrected by what this host actually permits (2026-09-12):**

- **Database half — runs as a container.** `db` is built from
  `groonga/pgroonga:4.0.8-debian-17` + pgvector, published on
  **127.0.0.1:5439** (5432 is the host's unrelated PG 14 — untouched), and
  carries `vector` + `pgroonga` + `pg_trgm`; `pgroonga-init` creates the
  database and extensions. pgvector is installed from a `.deb` fetched on the
  host and copied into the build context, because this host's build containers
  cannot complete an `apt-get update`.
- **Application half — bare-metal under supervisord.** The container route is
  closed here: a fresh bridge subnet cannot complete an outbound TLS connection
  to the LLM gateway (DNS resolves, TLS never finishes, while the host itself
  reaches it), and this docker daemon runs with user namespaces, which refuses
  `network_mode: host`. `hindsight-app` stays in `docker-compose.yaml` behind
  the `app` profile as the reference definition; the deployed service runs from
  a host venv (`hindsight-all`, public PyPI) with the same environment against
  `127.0.0.1:5439`.
- **LLM route (verified):** the key in the DSH credentials store is _not_ valid
  against `api.deepseek.com`; it authenticates against the internal
  OpenAI-compatible gateway (`HINDSIGHT_API_LLM_BASE_URL=https://pi-api-cn.macaron.xin/v1`,
  model `deepseek-flash`, HTTP 200 from the host).
- **Chinese retrieval pins:** `HINDSIGHT_API_TEXT_SEARCH_EXTENSION=pgroonga`
  (CJK BM25 out of the box); light multilingual pair to start
  (`paraphrase-multilingual-MiniLM-L12-v2` +
  `cross-encoder/mmarco-mMiniLMv2-L12-H384-v1`, ≈1 GB), promoted to
  `BAAI/bge-m3` + `BAAI/bge-reranker-v2-m3` only if the M2-E A/B says so.
- Secrets live in `.env` (0600, never committed). Health:
  `GET http://127.0.0.1:8888/metrics` plus a retain→recall round trip (M2-C).

### 4.2 `lark-channel` addition (M1 package, same branch)

- `ctx.provide('larkObserve', api)` — the deferred service, now that a consumer
  exists. `api = { pending(limit?), markProcessed(ids, batchId), search(query, opts?), status() }`
  backed by the existing `ObserveStore`; exposed **only when `observe.enabled`**
  (no store ⇒ no service).
- No behaviour change when observe is off; existing 603 tests must stay green.

### 4.3 `packages/memory-hindsight` (new plugin package)

```
memory:
  enabled:          boolean   default true
  baseUrl:          string    default 'http://127.0.0.1:8888'
  bankId:           string    default 'assistant'   // used only when isolation = 'single'
  isolation:        'room' | 'single'   default 'room'
  ownerBankId:      string    default 'owner'       // sessions with no room route
  recallEnabled:    boolean   default true
  recallBudget:     'low' | 'mid' | 'high'   default 'mid'
  recallMaxChars:   number    default 2000    // injection size cap
  ingestEnabled:    boolean   default true
  ingestIntervalMs: number    default 300000  // 5 min
  ingestBatchSize:  number    default 50
  requestTimeoutMs: number    default 10000    // recall deadline
  retainTimeoutMs:  number    default 180000   // retain deadline, see the rule below
```

- **Retain deadline**: retain is synchronous on the service side — it answers
  only after the extraction model has read the whole batch, which the metrics
  show at tens of seconds per chat. Aborting that wait does **not** cancel the
  work: the service still stores what it extracted. A retain bounded by the
  recall deadline therefore reports a failure for a write that happened, and
  the next pass hands the same rows over again — duplicates plus rows that
  never reach `processed_at`. Retain carries its own, minutes-sized deadline
  (`retainTimeoutMs`), and the two are pinned apart by
  `tests/client-timeout.spec.ts`.
- **Ingest worker**: on an interval, `larkObserve.pending(batchSize)` → group by
  `chatId` → **one retain request per chat** (so "the part that succeeded" is
  well-defined) `POST {baseUrl}/v1/default/banks/{bankId}/memories` with
  `tags: ["chat:<chatId>", "ts:<ISO>"]` → on success `markProcessed(ids, batchId)`
  for that chat's rows. Failures leave rows pending (no data loss) and log at
  `warn`-or-lower **once per batch**, never per row. No service ⇒ debug skip.
- **Recall injection**: `ctx.on('agent/pre-step', …, { prepend: true })` mirrors
  `packages/context/time-context` — `await next()`, bail on `reject`/abort, query
  the **user message this step admitted**, and append exactly one synthetic user
  message whose `source` is
  `{ kind: 'plugin', plugin: name, form: 'recall', … }` (`form: 'recall'`, the
  form `packages/context/session-reference` uses for recalled content; the
  earlier `'snapshot'` draft would have marked each recall as superseding the
  previous one). Empty recall ⇒ return the decision untouched. Any error ⇒
  untouched + debug, never breaking the turn.
  - **Wire format (confirmed against the live service, 2026-09-12):** recall is
    `POST …/memories/recall` with `{"query": …, "budget": "low"|"mid"|"high"}`
    and the payload's recalled texts are in **`results[].text`** — an earlier
    draft of this spec said `results[].content`, which would have made recall
    silently empty forever.

### 4.4 Per-room isolation (owner requirement, 2026-09-12)

Collected information must never cross rooms. A query filter would not be enough
(the bank's entity resolution and observations are bank-wide), so the boundary is
structural: **one bank per room**, resolved at every call.

- `bankForTurn(routes, sessionId, config): string` — a session with a route
  resolves to `room-<chatId>`; a session with no route resolves to
  `config.ownerBankId` (the owner's console); `isolation: 'single'` always
  resolves to `config.bankId` and exists only for a deployment that explicitly
  wants one pool. Nothing else may ever be addressed.
- The client is not bound to a bank at construction:
  `createHindsightClient({ baseUrl, recallBudget, requestTimeoutMs, retainTimeoutMs })`
  with `recall(bankId, query, signal?)` and `retain(bankId, items, signal?)`;
  every URL is `/v1/default/banks/<bankId>/…`.
- Recall injection resolves the bank from the step's agent through
  `larkRoutes.chatOfSession(agent.id)`; a step with no route uses the owner bank.
  There is **no shared-bank fallback** in room mode.
- Ingest retains each room's batch into that room's bank, one request per room as
  before; the rows' `chat:<chatId>` tags stay (they are now redundant with the
  bank, and harmless: a later rebuild can use them).
- `memory_search` / `memory_add` take no bank argument: they resolve the caller's
  scope from `exec.agent` exactly like a turn and fail naming why when neither a
  route nor the owner bank is resolvable. A model can never name another room.
- Banks are created on first write by the service's own `PUT` semantics, so a room
  the bot has just joined needs no operator step. The old mixed `assistant` bank is
  discarded, not migrated (`DELETE /v1/default/banks/assistant`), and a room's bank
  can be rebuilt from the transcript store alone.

- **Tools**: `memory_search(query)` and `memory_add(text)`; name/parameter shape
  follows `defineTool` and `ctx.tools.register` as in `packages/experimental/tool-agent-team`.
- Recalled/injected text is wrapped in an explicit "recalled memory, may be
  stale" framing so the model treats it as evidence, not instructions.
- The plugin takes `larkObserve` **optionally** (`ctx.get('larkObserve')`), not
  via `inject`: with observe off the service never appears, and an `inject`
  dependency would keep the whole plugin from activating. Likewise it must keep
  loading when the ingest source is absent (recall and tools still work).

## 5. Acceptance criteria

| #    | Criterion                                                                                                                                                                                                                                                                                                                                           | Evidence required                                                                                    |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| M2-A | ✅ **done** `9a05980` — `larkObserve` service exists iff observe is enabled and the store opened; on/off/settings-only/unopenable branches all tested                                                                                                                                                                                               | `packages/lark-channel/tests/observe.spec.ts` + 607-test suite green                                 |
| M2-B | ✅ **done** `b0d31dd`, extended by `d186e70` — plugin tests against a real `node:http` fake Hindsight + fake observe service: recall adds exactly one message, empty recall adds none, HTTP 500/timeout/refusal leaves the decision untouched; ingest marks only the rows it retained; the retain deadline is pinned apart from the recall deadline | `packages/memory-hindsight/tests/` (36 cases)                                                        |
| M2-C | ✅ **passed live** 2026-09-12 — service up (metrics 200), retain 3 Chinese items, recall answers all three correctly (owner/date/plan)                                                                                                                                                                                                              | `curl` transcripts in this session; runbook round-trip block                                         |
| M2-D | ✅ **passed live** 2026-09-12 — 6 seeded rows in 2 rooms → **exactly 2** completed retain requests (metrics counter 97→99), in-flight never above 1, `processed_at` on all 6, counter flat afterwards, recall returns the seeded facts                                                                                                              | `docs/m2-acceptance.md` (M2-D row) + the ingest section of `/root/dsh-assistant/hindsight/README.md` |
| M2-E | ✅ **passed live** 2026-09-12 — 20 Chinese questions over a 64-row corpus; hit@5 for Hindsight recall vs the store's own FTS5 query and two keyword brackets                                                                                                                                                                                        | `scripts/m2e-recall-ab.mjs` + `scripts/m2e-questions.json` + `docs/m2e-recall-ab-results.md`         |
| M2-F | ✅ **passed live** 2026-09-12 — assistant profile on `127.0.0.1:3085` boots with both plugins `link:`ed from this worktree and ingests on its interval; work instance `127.0.0.1:3080` untouched (HTTP 200); suites lark 607+2 skipped, memory-hindsight 36                                                                                         | `docs/m2-acceptance.md` (M2-F row)                                                                   |
| M2-G | ✅ **done** — this SPEC, the package `README.md`, `packages/lark-channel/PROVENANCE.md`'s service row, the deployment runbook and the acceptance record all describe what was built                                                                                                                                                                 | files in the diff                                                                                    |

| M2-H | Isolation: `bankForTurn` truth table; the client addresses only the bank it is given; a turn in room A issues no request to room B's bank (asserted over every recorded path); ingest writes one request per room's bank; the tools resolve the caller's scope and accept no bank argument. | `tests/` cases + a live two-room probe |

## 6. Constraints

- No new runtime dependency in the plugin beyond `node:` builtins
  (`fetch` is global) — HTTP with an `AbortSignal` timeout.
- Secrets: only in `/root/dsh-assistant/hindsight/.env` (0600) and DSH
  credentials; never in the repo. Repo secret scan must stay clean.
- The existing host PG 14 on 5432 is **read-only to us** — never modified.
- Disk: host `/` is at 89% (29 GB free). Report the model+image footprint after
  M2-C; if it exceeds ~8 GB, stop and re-decide the model pair with the user.
- Everything lands on branch `feat/lark-assistant`; **no merge until every
  acceptance row above passes** — the per-row evidence lives in
  `docs/m2-acceptance.md`, which is the gate document once this table's rows
  read done.

## 7. Verification order

1. M2-C first (deployment de-risks everything else) — stack up, live retain/recall.
2. M1 package service addition + tests (M2-A).
3. Plugin implementation with tests (M2-B).
4. Live ingest + idempotency (M2-D).
5. Chinese A/B (M2-E).
6. Regression + docs (M2-F, M2-G).
7. Independent review of the diff, then merge (needs owner authorisation).
