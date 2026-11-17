# SPEC — `dsh-lark-reporter`

Status: **implemented** · Milestone contract: `docs/m4b-reporting-spec.md` §4.1
(this file is the package's own contract; the milestone document carries the
design rationale, the acceptance rows and the review history).

## What it is

One report per room, daily and weekly, composed from that room's rows in
`lark-channel`'s transcript and nothing else. An interval pass owns the clock; a
private SQLite index records what each window did; three room-scoped tools answer
for the calling turn's room; the operator-only `larkReporter` service answers
scoped or globally (`list`, `status`, `show`, `runOnce`).

## Config

`enabled` (true) · `dbPath` (required when enabled) · `reportsDir` (required when
enabled) · `requireRole` ('') · `intervalMs` (300000) · `dailyAt` ('09:00') ·
`weeklyOn` (1) · `lookbackMs` (172800000) · `catchUpMs` (86400000) ·
`maxRowsPerReport` (400) · `summarize` (false) · `model` (required when
`summarize`) · `delivery` ('file'; `'room'` is a valid request this version
refuses until a send path exists).

## Behaviour

- **Windows** are local-calendar: daily at `dailyAt`, weekly on `weeklyOn` at the
  same clock. Every occurrence after the cursor and inside the horizon
  `max(lookbackMs, catchUpMs)` is evaluated oldest first — written when at most
  `catchUpMs` late, recorded `skipped` when later — and anything older than the
  horizon produces nothing, because it is a period this deployment never read.
  The cursor is the window's scheduled end; an already-fired window never re-fires.
- **Composition** filters by room and by window itself; a late report names its
  scheduled window and reads up to the production instant, and its text states the
  instant it read through. The cap drops the **oldest** rows and the text states
  how many it cut — a floor, because the pass reads one row past the cap rather
  than the whole window.
- **Writing** is file first, then the index row, then the cursor; a failed write
  leaves the window due. The index is idempotent per `(chat_id, kind, window_end)`,
  and a too-late occurrence that the index **already holds** is never written over:
  a re-fire (a lost cursor) leaves that row as it stands — its path, its counts and
  its delivery state — because the window did produce a report, and writing
  `skipped` over it would claim a period that was read was never read.
- **Isolation** is the room, everywhere: a chat id that is not a safe path token is
  refused before any path join, and a write never leaves the resolved reports
  directory (no symlink traversal).
- **Failures** are per room, never thrown, one warning per pass naming the room and
  saying the report "could not be finished" — the line covers the write, the index
  row and the delivery, so it does not claim a report failed when only its record
  did. A pending delivery whose file is gone (deleted or replaced by a link) spends
  one attempt and records the reason, naming the file but never another room's
  path. Distinct reasons are collapsed per pass, so a reports directory the whole
  deployment cannot use is one line rather than one per room.
- **Delivery**: with `delivery: 'room'`, the report's own text is sent into its own
  room through the in-process `larkSend` surface, once per window, after the file
  and the index row exist. A missing surface warns once per pass naming the room
  and counts **no** attempt; a failed send counts one, records the reason, and is
  retried by a scan of stored windows until `maxDeliveryAttempts`, after which the
  window is stuck and never retried. A delivered window is never sent again, even
  across a restart; `delivery: 'file'` never calls the surface.
- **Refusals to install**: `dbPath` or `reportsDir` missing, an unopenable index, a
  `requireRole` mismatch — one error line and one operator notice each, nothing
  installed. (`delivery: 'room'` installs: whether a send surface exists is a
  property of the process at pass time, not of the configuration.)

## Delivery state

The index carries `delivered_at`, `delivery_attempts` and `delivery_error` (added
by a guarded migration to an index written before this milestone). `reporter_list`
rows expose all three; `reporter_status` answers `{ delivered, pending, stuck }`
for the calling room, where a `skipped` window counts in none of them.

## Acceptance

The milestone rows M4-B1…M4-B9 live in `docs/m4b-acceptance.md`; the package's own
suite (`tests/`) is the executable form of everything above.
