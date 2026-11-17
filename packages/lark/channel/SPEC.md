# SPEC — observe mode (silent collection) for `dsh-lark-channel`

Status: **implemented** (2026-09-12; two review rounds plus the notes round are in) · Route: design-execute (dev-sop)
Author: lead (assistant-instance work) · Date: 2026-09-12

This file is the dispatch contract for the change. It has two layers: the
contract (what must hold) and the context (where and how to run it).

---

## 1. Objective

In the personal-assistant instance the bot must **learn from group traffic
without ever replying to it**. Group messages that the transport's policy layer
already refuses for `no_mention` are currently dropped after a debug log. This
change persists exactly those messages into a local SQLite store so a later
memory pass can mine them — with **zero change** to reply behaviour, and with
upstream behaviour bit-identical while the feature is off.

## 2. Non-goals (v1)

- No reply/gating change: a non-@ group message must never start an agent turn.
- No LLM extraction, embedding, summarization, or memory writes in this package.
- No new event subscriptions (reaction / recall / read receipts stay unsubscribed).
- No card or streaming changes.
- **Service exposure (`ctx.provide`) is deferred** until the first consumer
  (memory / scheduler plugin) exists; the store class is exported so that
  addition stays ~10 lines. Rationale: KISS — no abstraction without a consumer.

## 3. Acceptance criteria

| #   | Criterion (each independently testable)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | `observe.enabled` defaults to `false`: the existing 577-test suite passes unmodified and the reject path behaves exactly as upstream.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| A2  | `observe.enabled=true` + `reject` with `reason='no_mention'` → exactly one store row for that `message_id`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| A3  | A repeated `reject` for the same `message_id` (Feishu is at-least-once) still yields **one** row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A4  | `fetchMessage` absent, or throwing, or resolving `undefined` → no row, no throw; exactly one **additional** debug line on the observe path (two in total with the upstream refusal line) and nothing louder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| A5  | `observe.chats` non-empty → a message whose `chat_id` is not listed is not persisted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| A6  | `observe.enabled=true` with empty `dbPath` → `apply()` fails loud, naming the missing key; the same block coming from the settings document alone fails closed instead (see the note under the table).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| A7  | `requireRole` set and `process.env.DSH_ROLE` different → `apply()` throws, naming both values.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| A8  | Store round trip: `persist()` → visible in `pending()` / `search()`; `markProcessed(ids, batchId)` sets `processed_at` + `batch_id` and removes the row from `pending()`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| A9  | `search()` finds a **Chinese substring** inside persisted content (FTS5 `trigram` tokenizer).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| A10 | Content longer than `maxContentChars` is truncated on a character boundary (no broken UTF-8 / no lone surrogate).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A11 | One room's recent rows: `recent(chatId, {limit, sinceMs})` selects the newest up to `limit` and returns them oldest first (ascending `create_time`, `message_id` tiebreak), 50 when no budget is named, none for a budget it cannot honour, no bound for a non-finite `sinceMs`, nothing for an unknown or empty room, and reads neither `pending()` nor `processed_at`; the read walks `observed_room`, not the table.                                                                                                                                                                                                                                                                                                                                                                                                      |
| A12 | A session's room: `installBridge` returns `chatOfSession(sessionId)` over the same binding map the reply path uses (unknown id ⇒ `undefined`, the operator's `/session` pick included), and `runtime.ts` provides it as `larkRoutes` in the same synchronous block as the install, unconditionally on `observe.enabled` and gone with the fiber.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| A13 | Transcript migration: a file built by the previous schema opens with `direction` / `addressed` / `sender_is_bot` added, every existing row intact and described by the defaults, re-opening a no-op, and a lost `ALTER` race swallowed so the bridge still installs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A14 | Inbound capture: every message admitted to a turn (group mention, direct message) is stored with its platform id, room, sender, `addressed = 1` and `direction = 'in'`; ambient refusals keep `addressed = 0`; interactions are not stored; a store failure never stops the turn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A15 | Outbound capture: one row per delivered message carrying the delivered text and the returned platform message id, `direction = 'out'`, `sender_is_bot = 1`; in-place updates and failed sends add none; delivery behaviour and its promise identity are unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A16 | Room-scoped reads: `chatOfSession` answers the room, type and the platform id of the message just dispatched; the exposed `larkObserve` read surface cannot return another room's rows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A17 | Rooms aggregate: `rooms(options?)` answers, newest activity first, `{chatId, chatType, lastAt, rows}` per room — ids, a timestamp and counts only, never content; `lastAt` is the room's newest `create_time`, `chatType` comes from that same newest row (`''` when NULL), a room with nothing inside an inclusive `sinceMs` bound is absent rather than zero, ties break by `chat_id`, `limit` absent means 200 and an unusable one means none, and the read walks `observed_room` without touching `pending()`/`processed_at`. Exposed on `larkObserve` unchanged.                                                                                                                                                                                                                                                        |
| A18 | Send surface: `installBridge` returns `LarkBridge` (`chatOfSession` unchanged plus `send(chatId, input)`), backed by the **recording** port so a delivery becomes an outbound transcript row; `runtime.ts` provides `larkSend` beside `larkRoutes` in the same synchronous block, each name carrying **exactly its own half** (`larkRoutes` holds `chatOfSession` alone, so `send` is reachable only by asking for `larkSend`), both absent when no bridge installed and both gone with the fiber; `send` rejects an empty room before the transport, refuses a transport answer with no message id, propagates the transport's failure with one call and no retry, resolves to exactly `{ messageId }`, and **no tool exposes it**; the kind recorded for a room this process never bound is the empty string, not a guess. |

**A1, what "exactly as upstream" covers.** Off is off as behaviour: no store is
opened, no `fetchMessage` call is made, no row is written, and the reject path
decides exactly what it decided upstream. One thing is not literally upstream:
`channelLogger` is handed to the transport whether collection is on or off —
the port is built from the resolved configuration without consulting the observe
flag — so an SDK line that upstream wrote to `console` is written to the host's
log instead. That cannot put a line on the off path: the warning in question is
`fetchMessage`'s own, and with collection off no `fetchMessage` call happens at
all (§4.3: the fetch sits behind `enabled?`), so the line is unreachable there.
What changes is where an SDK line is written, not whether one is.

**A4, whose line.** "Exactly one additional debug line … and nothing louder" is
about the line this plugin adds on the observe path. The SDK writes a warning of
its own when `fetchMessage` fails (`this.logger.warn(…)`, and its default
`LoggerLevel.info` passes warn while dropping debug/trace); `channelLogger`
forwards that to the host logger at its warn level. That is the SDK's line, not
one this path adds, and with collection off no `fetchMessage` call happens at
all — see the settings-awareness row in `PROVENANCE.md`.

**A6, settings-only deployments.** `apply()`'s check covers the entry config. A
deployment that keeps its whole `observe` block in the settings document is
checked in `bootstrap()`, where a throw no longer stops the application: the
refusal is reported instead — one `error` log line naming `observe.dbPath`, and
one operator notice ("not installing …") through `internals.notify` — and no
bridge is installed (fail-closed). Covered by the "settings-only configuration"
cases in `tests/observe.spec.ts`.

**A6, the entry config is judged alone.** The early check reads the entry config
and nothing else, so `enabled: true` with an empty `dbPath` there throws even for
a deployment whose settings document would have supplied a path: the document is
not read yet, and a row that asks for collection while saying nothing about
where it goes is a mistake worth stopping at rather than a value to be completed
later. That is deliberate fail-loud, not an ordering accident — the settings-only
shape is the fail-closed path described above.

## 4. Interfaces

### 4.1 `src/config.ts` (schemastery, matching the existing style)

```
observe: {
  enabled:         boolean   default false
  chats:           string[]  default []      // chat_id allowlist; empty = every group
  dbPath:          string    default ''      // REQUIRED when enabled (see A6)
  maxContentChars: number    default 4000
}
requireRole:       string    default ''      // when set, must equal process.env.DSH_ROLE (A7)
```

### 4.2 `src/observe.ts` (new module)

```ts
export interface ObservedRecord {
  messageId: string;
  chatId: string;
  chatType: string | null;
  threadId: string | null;
  rootId: string | null;
  parentId: string | null;
  senderId: string | null;
  senderName: string | null;
  senderType: string | null;
  createTime: number;
  content: string;
  rawType: string | null;
  mentions: string[];
  ingestedAt: number;
  processedAt: number | null;
  batchId: string | null;
}

export class ObserveStore {
  constructor(options: { path: string; maxContentChars?: number });
  persist(message: NormalizedMessage): "inserted" | "duplicate" | "skipped";
  pending(limit?: number): ObservedRecord[];
  search(query: string, options?: { chatId?: string; limit?: number }): ObservedRecord[];
  recent(chatId: string, options?: { limit?: number; sinceMs?: number }): ObservedRecord[];
  markProcessed(ids: readonly string[], batchId: string): number;
  status(): { total: number; pending: number; lastIngestedAt: number | null };
  close(): void;
}
```

- **Driver: `node:sqlite` `DatabaseSync`** — the same driver DSH uses in
  `dsh-session-persistence-sqlite`. **No new npm dependency.**
- Schema:

```sql
CREATE TABLE IF NOT EXISTS observed (
  message_id   TEXT PRIMARY KEY,
  chat_id      TEXT NOT NULL,
  chat_type    TEXT,
  thread_id    TEXT,
  root_id      TEXT,
  parent_id    TEXT,
  sender_id    TEXT,
  sender_name  TEXT,
  sender_type  TEXT,
  create_time  INTEGER,
  content      TEXT NOT NULL,
  raw_type     TEXT,
  mentions     TEXT,
  ingested_at  INTEGER NOT NULL,
  processed_at INTEGER,
  batch_id     TEXT
);
CREATE INDEX IF NOT EXISTS observed_pending
  ON observed(processed_at, chat_id, create_time);
CREATE INDEX IF NOT EXISTS observed_room
  ON observed(chat_id, create_time, message_id);
CREATE VIRTUAL TABLE IF NOT EXISTS observed_fts
  USING fts5(message_id UNINDEXED, chat_id UNINDEXED, content, tokenize='trigram');
```

- FTS rows are maintained in the **same transaction** as the base row (no triggers).
- `persist()` is idempotent by `message_id` (`INSERT OR IGNORE`); a duplicate
  returns `'duplicate'` and writes no FTS row.
- `persist()` commits before returning: readers may open a second connection to
  the same file (tests poll it), so no long-lived write transaction.
- Every stored row belongs to a room: `persist()` reports `'skipped'` when
  `chatId` is empty, exactly as it does for empty content or an empty
  `messageId`. A row no chat filter can find is not a row the memory pass can
  use.
- A construction that fails after the file is open (a refused schema or
  prepared statement) closes the handle before rethrowing, so a refused store
  leaks no connection.

### 4.3 `src/bridge.ts`

- `ChannelPort` (currently ~line 134) gains:
  `fetchMessage?(messageId: string): Promise<NormalizedMessage | undefined>`
  — the SDK's `LarkChannel` satisfies it structurally; fakes need not implement it.
- The existing `reject` subscription (currently ~line 2792) keeps its logging and
  adds a **fire-and-forget** observe call for `reason === 'no_mention'`:
  enabled? → chat allowed? → `fetchMessage` present? → fetch → `store.persist`.
  Every failure path is swallowed to a debug log. **The reply path must never be
  affected** — no await that can reject into the transport handler.
  The allowlist is evaluated against the **reject event's `chatId`**, before any
  remote read: an unlisted chat must cost zero `fetchMessage` calls.

### 4.4 `src/runtime.ts`

- **Two phases, because the settings document is read later.** `apply()` does a
  **synchronous early check of the entry config only**: the role interlock
  (A7), and, when the entry config sets `observe.enabled`, the A6 validation
  (`checkedObservePath` — `dbPath` present and a content budget of at least 1).
  Both throw, so the loader reports them where it can. `apply()` opens no store:
  the settings document may override every key of the observe block, including
  turning collection on for a row whose entry config says nothing about it.
- **The one and only construction of the `ObserveStore` happens in
  `bootstrap()`**, from the settings-aware `resolved` configuration: the role
  interlock is asked again of that configuration, and the store is opened at the
  resolved `dbPath` with the resolved `maxContentChars`. Its `ctx.effect`
  disposer (`lark:observe-store`) is registered there and closes the file on
  teardown. No `await` may be introduced between the `if (!active)` guard at the
  top of `bootstrap()` and this registration: `ctx.effect` throws
  `INACTIVE_EFFECT` on a fiber that has already been disposed.
- **Fail-closed after `apply()` has returned.** A refusal in `bootstrap()` can no
  longer throw into the loader, so it is reported instead — one `error` log line
  and one operator notice through `internals.notify` ("not installing …") — and
  no bridge is wired: no port constructed, no subscription, nothing answered,
  collected, or onboarded.
- Pass the observe sink into the bridge wiring; when disabled, pass nothing and
  nothing is read or written behind a refusal. **The logger is not part of that
  wiring**: `channelLogger` goes to `createPort` unconditionally, because the
  port is built from the resolved configuration without consulting the observe
  flag — the one way the off path is not literally upstream (see the A1 note).

## 5. Constraints

- No new runtime dependencies.
- Keep the upstream diff minimal and local; mark added behaviour with `// nolan:`.
- Update `PROVENANCE.md` (local-changes table) and bump `package.json` to
  `0.0.8-nolan.1` — `0.0.8-nolan.2` once the review rounds' fixes landed,
  `0.0.8-nolan.3` once the notes round's fixes landed, and `0.0.8-nolan.4` once
  the closing round's index-row case and the notes it settled landed.
- Rebuild from the KAGARI workspace root; `lib/` is generated and not committed.
- Follow `dsh-kagari/AGENTS.md`: workspace package, worktree branch, no secrets,
  root lockfile.

## 6. Context / anchors

- Vendored copy: `packages/lark/channel/` in the `dsh-kagari` workspace,
  upstream `omdsh-dev/dsh-lark` tag `v0.0.7` @ `632807d`.
- Key anchors: `src/config.ts` (schema ~:230, resolved ~:287, defaults ~:322),
  `src/bridge.ts` (`ChannelPort` ~:134, message subscription ~:2786, reject
  subscription ~:2792), `src/runtime.ts` (`createLarkChannel` ~:6, policy ~:61,
  apply wiring ~:160), `src/index.ts` (exports / plugin contract).
- Commands: from `/root/code/dsh-kagari`, run
  `pnpm --filter dsh-lark-channel typecheck`, `build`, and `test`.
- Baseline evidence (2026-09-12, before any change): `pnpm build` clean;
  `pnpm test` → 24 files, **577 passed / 2 skipped**.

## 7. Verification

1. **Red first** — observed with the feature absent at commit `903a1cf`:
   `tests/observe.spec.ts` fails to load (`Cannot find module '../src/observe.ts'`)
   and `pnpm typecheck` reports the missing config keys, the missing store module,
   and the missing `ChannelPort.fetchMessage`. Note the asymmetry: the
   "collection off" case in `tests/inbound-policy.spec.ts` is a **regression
   guard** — it passes before implementation too, because "off" and "not
   implemented" are indistinguishable at runtime.
2. **Green** — full suite passes, `pnpm typecheck` clean, `lib/` rebuilt.
3. **Independent review** — ≥2 reviewers (multi-model) against this spec,
   reviewing the actual diff, not a summary.
4. End-to-end against a live Feishu app is explicitly **out of scope for v1**
   (user decision: no Feishu wiring yet); the store and the reject path are
   covered by unit/integration tests with a fake port.
