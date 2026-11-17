# dsh-lark-reporter

The scheduling layer of the assistant: **one report per room, every day and every
week**, composed from that room's own collected transcript and nothing else.

| Surface       | What it does                                                                                                                                                                                                                                                                                                                                         |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| interval pass | Wakes every `intervalMs`, asks the transcript store which rooms have rows, and for each room computes the daily and weekly windows that have come due since it last fired.                                                                                                                                                                           |
| report file   | One markdown file per room per window at `<reportsDir>/<chatId>/<kind>-<YYYY-MM-DD>.md`, mode 0600.                                                                                                                                                                                                                                                  |
| index         | A private SQLite file recording one row per window — one per `(room, kind, window end)`, replaced rather than duplicated when a lost cursor re-fires it (a re-fire too late to report leaves the stored row as it stands): what it covered, when it fired, how late it was, how many rows, where the file is, and how the window stands on delivery. |
| delivery      | With `delivery: 'room'`, the report text is also sent into the room it describes, through the channel's in-process `larkSend` surface; a window whose send failed is retried on later passes until its budget is spent.                                                                                                                              |
| tools         | `reporter_status`, `reporter_list`, `reporter_show` — all three answer for **the calling turn's own room**, resolved from `exec.agent` through `larkRoutes`, and refuse a call with no room behind it.                                                                                                                                               |

## Isolation

The owner's rule for the whole assistant — _"收集的信息不能跨群，所以收集的信息必须
按群隔离"_ — decides this package's shape: a report is composed from one room's
rows, so there is no code path that reads two rooms into one text. The only
cross-room read in the package is the aggregate `larkObserve.rooms()` the pass
uses to enumerate rooms (ids, counts, timestamps — never content), and the
operator-only `larkReporter` service, which is not reachable by a model.

Delivery follows the same rule: one send per window, into **that report's own
room**, carrying the text of that report's own file and nothing else. The send
surface is an in-process plugin API the channel exposes to its siblings — no tool
is registered for it, so there is still no path from a model to a room.

## Delivery

`delivery: 'file'` (the default) writes the report and stops there.
`delivery: 'room'` writes it and then delivers it:

- The delivery happens in the **same pass** as the write, once the file exists,
  once the index row is recorded and once the cursor has moved — one call per
  window, and never a second one for a window that already has `delivered_at`.
  The text sent is the file's own text, character for character, and the recorded
  `delivered_at` is the pass's injected `now`: the pass reads no clock of its own.
- The surface is read **per pass** from `ctx.get('larkSend')`, shaped
  `send(chatId, { markdown })`. A process that provides none — no channel, or a
  channel that never installed — is not a delivery failure: the pass logs **one
  `warn` per pass per room** naming the room and the literal `larkSend`, spends
  **no** attempt, leaves the report written, and tries again next pass. A weekend
  without the app therefore cannot burn a window's budget.
- A send that **rejects** spends one attempt and records its message, with one
  `warn` naming the room and the reason. The report itself is untouched: the
  file, the index row and `fired_at` are exactly what a successful pass would
  have left. What failed is the delivery, never the report.
- A send that **resolves** records `delivered_at` and clears `delivery_error` to
  `''`; `delivery_attempts` keeps what the window spent getting there, because
  that is what it cost.
- **Retries are a scan of the stored index**, never of anything held in memory:
  `outcome = 'written' AND delivered_at IS NULL AND delivery_attempts <
  maxDeliveryAttempts`, oldest window first, run on a pass where nothing is due —
  whether nothing is due because the calendar says so, because this process
  provides no `larkObserve`, or because listing rooms failed. It therefore
  survives a restart, and a window whose budget is spent is simply never selected
  again — **stuck**, with its last error kept, its report still on disk, and no
  further calls.
- The missing-surface check comes **before** the report file is read on the retry
  path: a process with no `larkSend` has nothing to send anything through, so a
  file that has meanwhile been removed or replaced is not reported as a failed
  send and cannot spend the budget clause above protects.
- `maxDeliveryAttempts` (default `3`) is the budget per window. Only a rejected
  send spends one: a missing surface costs nothing, and a window that has never
  been tried is never stuck. Raising the budget is the operator's switch: a window
  that was stuck under the old value becomes a retry candidate again, so a
  deployment that gives up at three and later raises it to five sends those
  windows on the next pass — "never retried" holds against a fixed budget, not
  against a config change.
- Delivery state lives **on the index row**, so a window a lost cursor re-fires
  is rewritten and re-recorded without being un-delivered and without losing the
  attempts it already spent: re-recording names no delivery state and therefore
  leaves the row's own alone. A window that is stuck and then re-fired stays
  stuck — "never retried" holds for it too.
- `delivery: 'file'` never touches the surface at all, and a deployment with no
  channel keeps working exactly as it did before delivery existed.

A failed delivery never costs a report. `reporter_list` carries each window's
`deliveredAt` (absent while undelivered), `deliveryAttempts` and
`deliveryError`; `reporter_status` summarises the room as
`{ delivered, pending, stuck }`, where `pending` is written and still retryable
and `stuck` is written with its budget spent. A `skipped` window has no file and
no text, so it is counted in none of the three and no send is ever owed for it.

## Cadence

- The daily window ends at `dailyAt` (default `09:00`) local time; the weekly one
  ends on `weeklyOn` (default Monday, `getDay()` numbering) at the same clock
  time. Windows are computed on the **local calendar**, so DST cannot skip or
  double a report.
- The cursor is the window's **scheduled end**, never the fire time: a window that
  already fired is never due again, and a late fire does not move the schedule.
- Catch-up is bounded, and every missed window is settled: each occurrence after
  the cursor and inside the horizon `max(lookbackMs, catchUpMs)` is evaluated
  oldest first — written when it is at most `catchUpMs` late, recorded as
  `skipped` when it is later. A window the index already holds is the one
  exception: the row is left as it stands (see the re-fire note below), because its
  report exists. **Beyond the horizon nothing is produced at all** — that is a
  period this deployment never read, and a `skipped` row would claim we looked at
  it — and the horizon is also what bounds the work, so a month-long outage leaves
  a horizon's worth of rows rather than a month of them.
- A report **names** its scheduled window but **reads up to the instant it is
  produced**: the room kept talking while the pass was not running, and a report
  that dropped those rows would be wrong about its own room. Every written report
  states the instant it read through — an ordinary pass is one tick past the
  window's end, a late one is up to `catchUpMs` past it — so the overlap with the
  next window is never silent and is bounded by `catchUpMs`: a full catch-up
  window, not a small one.
- The pass asks `larkObserve.rooms()` which rooms have activity inside the
  lookback, so it walks the transcript store on every pass: one aggregate query,
  whose cost grows with the transcript it has to walk. That read answers at most
  its own default of 200 rooms.
- A room whose id is not a safe path token is refused before any file path is
  built from it; a room directory that is a symlink, and a report file that is
  one, are each refused before anything is written through them. A report only
  ever lands in that room's own directory inside `reportsDir`, and `reporter_show`
  reads a stored path only when it resolves into that same directory — an index
  row from an older version cannot make one room's file answer for another's. A
  `reportsDir` the process cannot create or write is not an install refusal —
  nothing is recorded, the window stays due, and every pass retries it with one
  warning per pass for the directory's own failure.
- The row cap keeps the newest `maxRowsPerReport` rows and the text says how many
  older ones it cut. That count is a floor rather than a total: the pass reads
  one row past the cap instead of the whole window, so a window far over it is
  stated as capped instead of counted to the row.

## Configuration

```yaml
lark-reporter: # this plugin's row in the profile
  enabled: true
  dbPath: /root/.dsh-assistant/lark-reporter.sqlite # required when enabled
  reportsDir: /root/.dsh-assistant/reports # required when enabled
  requireRole: assistant # refuse to install unless DSH_ROLE matches
  intervalMs: 300000
  dailyAt: "09:00"
  weeklyOn: 1 # Monday
  lookbackMs: 172800000 # two days
  catchUpMs: 86400000 # 24 h
  maxRowsPerReport: 400
  summarize: false # one model call adds a digest above the structured part
  # model: { provider: ..., model: ... }   # required when summarize is true
  delivery: file # 'file' writes only; 'room' also delivers into each report's own room
  maxDeliveryAttempts: 3 # failed sends one window may spend before it is recorded stuck
```

`enabled: false` installs nothing at all. A missing `dbPath` or `reportsDir`, an
index that cannot be opened, and a `requireRole` mismatch each produce exactly one
`error` line and one operator notice, and install no service, no tool and no
timer. An index file that predates the per-window key and already holds two rows
for one window is refused at open rather than silently deduplicated: the duplicate
is an operator's repair, and the rows are the record. An index file that predates
**delivery** (an M4-B file, eleven columns) opens instead: the three delivery
columns are appended in place, every existing row keeps its values and starts
`delivered_at NULL / 0 attempts / '' error`, the `fired` cursor is untouched, and
a second open of the migrated file is a no-op rather than a second `ALTER TABLE`.

`delivery: 'room'` is **not** an install refusal any more — it is a delivery this
version makes. Flipping it is the one-line switch the M4-B record promised, and
the right moment to take it is **after the Feishu app is connected and verified**:
until then a `room` deployment installs, writes its reports, logs one
missing-surface warning per room per pass, and delivers the backlog itself once
the channel's `larkSend` appears.

## What it deliberately does not do

- **No cross-room digest.** A report covers one room; a "whole assistant summary"
  would be the leak the owner forbade.
- **No retention policy.** Reports accumulate in `reportsDir` and the index keeps
  one row per window; a bound is a later decision.
- **No LLM call unless `summarize: true`.** The structured digest is
  deterministic; with summarization on, a provider failure leaves the structured
  report intact and logs one warning.
- **No proactive speech.** A delivery posts a text this plugin already wrote, into
  the room that text is about. There is no model-reachable send tool, no
  destination a caller can name, and nothing here volunteers anything.

## Build, typecheck, test

```bash
pnpm install
pnpm typecheck    # tsc --noEmit
pnpm build        # tsc -p tsconfig.build.json (types) && tsdown (lib/index.js)
pnpm test         # vitest run — 131 cases, no network, no live database
```

The specs run against a real cordis `Context` with a fake timer, fake
`larkObserve`/`larkRoutes`/`larkSend`/`llm` services and temp directories. The DST
cases find the machine's own transitions by scanning its calendar instead of
hard-coding a zone.

## Provider-symlink and residual risks

The writer refuses to traverse a symlinked room directory or report file, and the
reader only answers a stored path whose real directory is the room's own directory
under the reports root. Two consequences worth knowing: **a same-user attacker who
can write inside the 0700 reports directory could hard-link a file** — `realpath`
cannot see hard links, the information gained is only what that access already
allows, and refusing `st_nlink > 1` would refuse legitimate hard-linked backups, so
this is a documented residual rather than a check; and **changing `reportsDir`
without migrating the index makes `reporter_show` answer "no written report" while
`reporter_list` still lists the old rows** — fail-closed on purpose, and the repair
is to move the files with the index or to point `reportsDir` back.

One delivery consequence is inherent to sending before recording: if a send
resolves and the **local** `delivered_at` write then fails (a locked or
unwritable index), the message is in the room while the index still says it is
undelivered, and the next pass's scan sends it once more — one duplicate, once,
rather than a window the index believes it delivered and never did. Recording
first would trade that duplicate for a window that is never sent at all.

## What a pending delivery can run into

- **No send surface** (`larkSend` absent because no channel is installed): one
  warning per pass naming the room and `larkSend`, **no attempt counted**, the
  report stays written and the next pass tries again — a weekend without the app
  must not burn a window's budget.
- **A send that fails**: one attempt counted and the reason recorded; later passes
  retry until `maxDeliveryAttempts`, after which the window is stuck and never
  retried.
- **The report file is gone or replaced by a link** with a surface present: one
  attempt is spent and the reason recorded (`no readable report file (<name>)`) —
  a window that can no longer produce its text is a failed delivery, not one to
  retry forever. The reason names only the file, never another room's path.
- **A send landed but recording it failed**: the message is in the room and the
  row stays undelivered, so a later pass sends it once more. That duplicate is the
  accepted trade-off of recording after the send — recording first would create a
  recorded-but-unsent window instead.
- **A re-fired window** (a lost cursor) rewrites the file and preserves the stored
  delivery state: a delivered window is not un-delivered and a stuck one stays
  stuck. When the re-fire is **too late to report** (past `catchUpMs`), the row is
  not touched at all: the occurrence counts as skipped in that pass's result, but a
  window that produced a report keeps its outcome, its path and its delivery state
  instead of being relabelled as one that was never read.

`delivery: 'file'` never touches the surface, and the transcript records a
delivery only where the deployment collects that room (`observe.enabled` and the
`chats` allowlist still decide what is written).
