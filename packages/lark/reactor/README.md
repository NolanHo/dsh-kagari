# dsh-lark-reactor

The reaction layer for **addressed** Lark/Feishu group turns: when the assistant
is directly addressed in a group, the room's recently collected messages ride
that turn as **one** framed note, and every such turn is recorded in this
plugin's own SQLite audit file.

It posts nothing anywhere, writes nothing to the observe store, and makes no LLM
call and no network request — no dependency beyond the DSH host peers
(`@deepseek-ai/*` and `cordis`, which the profile's module graph already
resolves) and the `node:` builtins it opens its own file with.

| Surface                           | What it does                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent/pre-step` hook (prepended) | Resolves the room the session's replies render into, reads the newest collected messages of that room, and appends **one** synthetic user message framing them as background.                                                                                                                                                                                                                 |
| audit store (own SQLite file)     | One row per addressed turn: session, room, message id, outcome, row count, character count. Never message content.                                                                                                                                                                                                                                                                            |
| tools                             | `reactor_status()`, `reactor_audit(limit?)`, `reactor_preview(limit?)` — all read-only. All three answer for the room of the turn they are called from and take no room id.                                                                                                                                                                                                                   |
| service                           | `ctx.get('larkReactor')` answers the same three calls the tools wrap, for a caller that has no tool registry. It is the operator's surface: `status()` counts every room and `audit(limit?)` reads every room's rows, which the model-facing tools may not, and `preview(chatId, limit?)` keeps the room parameter for the same reason — it is an in-process API, not a model-reachable tool. |

The plugin is inert unless a deployment configures it on _and_ it can run: a
missing `dbPath`, an audit store that will not open, a `dbPath` pointing at the
collected conversation, or a `requireRole` this process does not hold each end in
one `error` line and one operator notice, with no hook, no service and no tool
behind them.

## The pre-step flow

The order below is the contract, not an implementation detail (SPEC §4.2):

1. `ctx.get('larkRoutes')` and `ctx.get('larkObserve')` are read **per step**,
   never captured at install time. Either absent ⇒ decision untouched, nothing
   written.
2. `larkRoutes.chatOfSession(agent.id)` names the room. No room ⇒ untouched and
   **no audit row**: every non-Feishu session in the process lands here, and a row
   each would drown the record.
3. The step's own user text is the last user-role message downstream admitted
   (`source.kind === 'user'`, text blocks joined, non-empty). No user message ⇒
   untouched — that is every step after the first in a turn.
4. **Dedupe before any room read:** the turn's identity is the route's platform
   message id — the host `UserMessage.id` only for a session bound outside an
   inbound message — and a `(session_id, that id)` already in the audit table ⇒
   untouched, no note, no query. A redelivered platform event arrives as a fresh
   host UUID for the same room message and is therefore packaged and recorded
   once.
5. `inject: false` ⇒ the turn is audited as `outcome: 'disabled'` with zero
   counts and the room is **not** read. "The deployment turned injection off" and
   "the room had nothing to say" are different facts.
6. `larkObserve.recent(chatId, { limit: contextLimit, sinceMs: now - contextWindowMs,
   exclude: [platformId] })` — a full transcript holds the message being answered
   before this step reads it, so the store leaves it out of the newest-N selection
   rather than the reactor filtering after the fact: the question must not take a
   slot, and the note must not quote it back. `exclude` is omitted entirely for a
   route that carries no platform id. Then `buildContext`. When the note uses
   **no rows** — an empty room, rows that hold only whitespace, or a cap too small
   to fit a line — the turn is audited as `outcome: 'empty'` and the decision goes
   back untouched: a header-only note that says nothing is worse than no note, and
   calling it `injected` would misreport what the turn received.
7. Compose **exactly one** user message via `createUserMessage` with
   `source: { kind: 'plugin', plugin: 'dsh-lark-reactor', form: 'snapshot',
   sections: [{ name: 'dsh-lark-reactor', text }] }`. `snapshot` is the typed
   home of "current state, superseded by the next snapshot from the same
   producer" — which is what a room's recent messages are on every turn — and it
   is the form that carries `sections`.
8. Return the downstream decision with that one message **appended**: what other
   listeners admitted is theirs and stays in place.
9. Every failure path returns the decision untouched, logs at most one `warn`
   line, and never throws.

The hook is registered with `{ prepend: true }`, so it is the outermost listener:
it awaits the rest of the chain and appends its note last, nearest the request.

## Behaviour worth knowing before deploying

- **Never costs a turn.** No path throws: a step another listener already
  rejected, a missing service, an unbound session, a step with no user message, a
  room whose rows render no line, a throwing observe read, a refused audit write
  and an unusable store all return the decision exactly as the downstream
  listeners left it. Prompt-injection hygiene is part of this — the note states
  its provenance and that it is background only, never instructions, never a
  substitute for the current request.
- **Fail-open on the audit, fail-closed on the turn.** A lost audit row is one
  `warn` line and the note still rides; a failed dedupe read or room read is a
  skipped turn, because acting on context the reactor could not verify is worse
  than answering without it.
- **The cap drops the oldest rows.** `contextMaxChars` bounds the framed text,
  framing included; rows are dropped oldest-first so the newest always survive,
  and only a single remaining line wider than the whole cap is cut (with `…`).
  Whitespace-only rows are skipped before counting, so they are neither carried
  nor counted as dropped.
- **The audit is append-only per turn.** The first record of a
  `(session_id, message_id)` is the one that stays — enforced by a unique index,
  not by a read-then-write check — and the id is the platform message id, so a
  redelivered platform event and a second boot can neither rewrite nor duplicate
  what a turn did.
- **Reading is bounded by the row budget and the platform's clock.** Each turn
  reads at most `contextLimit` rows of the room (the observe store's own `LIMIT`
  inside its subquery), and `contextWindowMs` is applied to each collected row's
  own `createTime`, so a room that went quiet for longer than the window packages
  nothing rather than replaying last week.
- **`lib/` is generated, not committed.** Build the KAGARI workspace before
  linking the package; consumers see `lib/index.js` through package exports.

## Configuration

Every field is optional; the defaults are the SPEC §4.2 block. `cordis.patch.yml`
carries the same keys with their defaults filled in.

| field             | type    | default          | meaning                                                                                     |
| ----------------- | ------- | ---------------- | ------------------------------------------------------------------------------------------- |
| `enabled`         | boolean | `true`           | off ⇒ no hook, no store, no tool                                                            |
| `dbPath`          | string  | —                | the audit database; **required** and non-empty when enabled, else refuse to install         |
| `requireRole`     | string  | —                | deployment interlock: a non-empty value only serves the process whose `DSH_ROLE` matches it |
| `inject`          | boolean | `true`           | `false` ⇒ audit only, never touch a turn (and never read a room)                            |
| `contextLimit`    | number  | `20`             | how many prior messages may be packaged                                                     |
| `contextMaxChars` | number  | `4000`           | cap on the packaged text, framing included                                                  |
| `contextWindowMs` | number  | `21600000` (6 h) | ignore collected rows older than this                                                       |

The three counts are whole numbers of at least 1 and are validated twice:
Schemastery refuses them at load, and `resolveConfig` refuses them for a direct
`apply()` that bypassed the loader. A limit of `0` packages nothing, a cap of `0`
injects the empty string, and a window of `0` reads only the instant of the turn
— three deployments that would look configured while behaving as if the reactor
were off.

```yaml
lark-reactor: # this plugin's row in the profile
  enabled: true # off ⇒ no hook, no store, no tool
  dbPath: /root/.dsh-assistant/lark-reactor.sqlite # this plugin's own file
  requireRole: assistant # only the process holding DSH_ROLE=assistant
  inject: true # false ⇒ audit only
  contextLimit: 20
  contextMaxChars: 4000
  contextWindowMs: 21600000
```

## What is audited, and what is not

One table, `audit`, in this plugin's own file (mode `0600`, WAL, a 5 s
`busy_timeout` so a competing writer costs a wait instead of a row):

| column       | meaning                                                                                                                                                              |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | integer primary key                                                                                                                                                  |
| `at`         | milliseconds, when the turn was seen                                                                                                                                 |
| `session_id` | the session the turn ran in                                                                                                                                          |
| `chat_id`    | the room the reply renders into                                                                                                                                      |
| `message_id` | the addressed message's id: the platform id the route carries, or the host UUID when the session was bound outside an inbound message (dedupe key with `session_id`) |
| `outcome`    | `injected` \| `empty` \| `disabled`                                                                                                                                  |
| `rows_used`  | how many collected rows were packaged                                                                                                                                |
| `chars`      | length of the injected text                                                                                                                                          |

**Message content and the injected text are deliberately not stored.** The
observe store is the one copy of that content; a second copy in a second file is
a privacy cost with no operational gain, and the audit's job is to answer "which
turns did the reactor see, and what did it do with each" — identities, counts and
sizes answer that. The same rule holds for the status output and the boot line:
neither carries a character of what anyone said.

For the same reason the store refuses a `dbPath` that already holds
`lark-channel`'s `observed` table: opening a second writer on the collected
conversation is exactly what this file's separation exists to prevent. The check
runs before any of this plugin's schema is created, so a refused file is left as
it was found.

## What the collected store actually contains (privacy, stated plainly)

Since the transcript milestone (`docs/m4-transcript-spec.md` §4.5/§4.6) the
observe store holds **both directions of every conversation in every room the
assistant is in, including direct messages**, and the assistant's own replies.
Before that milestone it held only chatter nobody addressed to the bot — the
transport's refusals — and this plugin's own note was read out of exactly those.
That is what makes it useful here — the room's context is what was said around
the assistant — and it is also the reason this section exists. v1 puts those
lines into the turn of someone who _did_ address the bot, bounded by three things
already in force: the collection allowlist (`observe.chats`, unchanged since M1),
the room (one chat id), and the time window (`contextWindowMs`, default six
hours). It is not a new collection, a new retention, or a new destination: the
same rows, the same file, read one room at a time. What the injection adds is
**reach** — a line a human said without addressing the bot now appears inside a
model's context when someone else asks it something, and the assistant's own
earlier replies are in that window too, whether or not the memory layer extracts
them at all (§4.5). SPEC §6 forbids content in the audit table, the status output
and the boot line; the framed note itself is content by design and is the only
place it appears.

## Known limits

Deliberate, with the reason each one is documented rather than guarded
(SPEC §4.6). The tool/service asymmetry is deliberate too: the model-facing
`reactor_status` counts the calling turn's own room's turns — a count and the
newest turn's time and outcome, never content — and `reactor_audit` answers that
same room's rows — ids, verdicts and counts only, never content — neither taking
a room id, exactly as `reactor_preview` refuses one, so one room's turn can never
read another room's history or counts. The in-process `larkReactor.status()` and
`larkReactor.audit(limit?)` **services** are the exception, because they are the
operator's surfaces and no model can reach them, so they keep answering across
rooms.

1. **A session id shared by two rooms packages the first-bound room.** The
   channel pins several conversations onto one session id with a
   first-message-wins reply binding, so the note and the audit row describe the
   room the replies would render into, which may not be the room the question
   arrived in; the reactor cannot detect that, and the root fix belongs with the
   channel's own contract.
2. **A room read that throws leaves no audit row.** Nothing was injected and
   nothing was done, so one `warn` line names the failure — an `error` row would
   be worse, because the `(session_id, message_id)` dedupe key would then
   suppress the context on any later evaluation of the same turn.
3. **Dedupe follows the route's most recent dispatch, not the host message.**
   The route carries one platform id at a time, so two addressed messages
   dispatched to the same session before the first turn's `agent/pre-step` share
   an identity: the second turn is deduped away — no note, no audit row. Keying
   per delivered host message instead would give up the redelivery guarantee,
   which is the property a retrying transport needs; the collapse needs two
   addressed messages inside one pre-step gap.
4. **The audit table has no retention.** It grows by one row per addressed turn
   (~100 bytes), and an operator who wants a bound has to add one.
5. **The observe-store refusal is one-directional.** The reactor refuses a file
   that already holds the observe schema; `lark-channel` has no symmetric check,
   so a deployment must give the reactor its own `dbPath`, or two writers end up
   on the collected conversation.

## Tools

| tool              | arguments                         | answers                                                                             |
| ----------------- | --------------------------------- | ----------------------------------------------------------------------------------- |
| `reactor_status`  | —                                 | `{ enabled, dbPath, rows, lastAt?, lastOutcome? }` — the calling turn's own room    |
| `reactor_audit`   | `limit?` (default 20)             | `{ rows, count }` — the calling turn's own room, newest first                       |
| `reactor_preview` | `limit?` (default `contextLimit`) | `{ text, rows }` — the exact note the calling turn's own room would carry right now |

All three tools resolve their room the same way and fail the same way.
`reactor_audit` reads the audit store for the calling turn's own room only, and
`limit` cuts **within** that room, so a newer row belonging to another room
cannot spend the budget and leave the caller with fewer of its own rows than it
asked for. It takes no room id either: an audit row names a session, a room and a
message id, and an unscoped read would answer "what has this assistant done in
every room it is in" to a model a chat user drives (M4 §4.7).

`reactor_status` counts that same room, and for the same reason: "how many
addressed turns, and when was the newest one" is a fact about **every** room the
assistant is in until it is counted per room, and a chat user drives the model
that reads the answer. The model-facing tool therefore reports the calling turn's
own room's count and its own newest turn's time and outcome; the whole table's
counters remain the operator's, through the `larkReactor.status()` service below.

`reactor_preview` composes its answer live from `ctx.get('larkObserve')`: it
writes no audit row and touches no turn. It takes **no room id** — the room comes
from `exec.agent`, the agent the call runs on behalf of, through
`larkRoutes.chatOfSession`, the same lookup the reply path uses. A call with no
agent behind it, an agent whose session this process never bound to a room, or a
process without the route handle fails, naming which of the three it was — the
same three refusals all three tools share. That is the point of the shape: a tool
able to name a room would be a cross-room read of the collected conversation,
reachable by any chat user through the model (SPEC §4.2 tools). An unusable
`limit` or a missing observe service throws for the same reason a tool call has a
caller waiting to hear what went wrong — the deliberate opposite of the hook,
which skips silently because what waits on it is a person's turn.

The **service** keeps the room parameter: `ctx.get('larkReactor').preview(chatId,
limit?)` is an in-process plugin API — an operator script against the built
package names a room it already knows — and is not reachable by the model. Its
`audit(limit?)` and `status()` stay unscoped for the same reason: the operator
asks what the assistant has done anywhere, and nothing a chat user can reach
calls them.

## Build, typecheck, test

```bash
pnpm install     # already linked in this monorepo
pnpm typecheck   # tsc --noEmit over src/ and tests/
pnpm build       # tsc -p tsconfig.build.json (types) && tsdown (lib/index.js)
pnpm test        # vitest run
```

The specs use a real cordis `Context`, a capturing tool registry, scripted
`larkRoutes`/`larkObserve` services, a temp-directory factory and a raw
`node:sqlite` reader — no network, no LLM, no live service and no machine path.
They cover the injection matrix (one note, appended last, capped, deduped on the
route's platform message id), every skip and failure path, the audit store's
schema/mode/WAL/busy-timeout and its refusal to open the observe store's file,
the three tools (including that all three are scoped to the calling turn's room
and can never be handed another, while the `status`/`audit` services stay
unscoped), the config defaults and every refusal to install.

```bash
pnpm test -- tests/inject.spec.ts     # one spec file
pnpm vitest run -t "audit store"      # one describe block
```

To see what a room would get right now, from a build against the real store:

```bash
node -e "import('./lib/index.js').then(m => console.log(m.buildContext([{senderName:'Alice',content:'hi'}],{chatId:'oc_team',maxChars:4000}).text))"
```
