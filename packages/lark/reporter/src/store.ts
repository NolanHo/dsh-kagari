/**
 * The report index: one durable row per report window this process produced —
 * or decided to skip — in this plugin's own SQLite file.
 *
 * The row answers "which window did this room get, when did it run, how late
 * was it, how many rows did it cover, how long is the text and where is the
 * file" — identities, counts and sizes. The report *text* is deliberately
 * absent: the markdown file is the one copy of it, and a second copy in a
 * second file is a privacy cost with no operational gain (SPEC §4.1).
 *
 * The file is owner-only from the moment it is created (a fresh SQLite file
 * otherwise takes the process umask — typically 0644, readable by every account
 * on the machine), runs in WAL, and waits out a competing writer instead of
 * losing the row: the index is what keeps a restart from firing a window that
 * already ran. The driver is `node:sqlite`, resolved when a store opens rather
 * than at module scope — it is a plain builtin only from Node 24 on, and this
 * plugin must stay loadable on a Node 22 process that never opens a store.
 * @module dsh-lark-reporter/store
 */

import { chmodSync } from "node:fs";
import { createRequire } from "node:module";
import { PLUGIN_NAME } from "./config.ts";
import type { ReportKind } from "./schedule.ts";

/** Resolver for the driver, anchored to this module's URL so the bundle resolves it wherever it is installed. */
const requireFromHere = createRequire(import.meta.url);

/** What a window did: a file was written, or the window was too old and was skipped. */
export type ReportOutcome = "written" | "skipped";

/**
 * One window's outcome, as the index records it — the columns of the `reports`
 * table, without the table's own identity.
 *
 * A skipped window carries no file and no text: `path` is the empty string and
 * `rowsUsed`/`chars` are `0`. It is still recorded, because recording it is what
 * stops the next pass from reporting it.
 */
export interface ReportEntry {
  /** The room this window belongs to; the isolation key of every read. */
  readonly chatId: string;
  /** Which cadence produced the window. */
  readonly kind: ReportKind;
  /** Epoch ms: the start of the period the report covers. */
  readonly windowStart: number;
  /** Epoch ms: the scheduled occurrence the window belongs to. */
  readonly windowEnd: number;
  /** Epoch ms: when the report was produced. */
  readonly firedAt: number;
  /** How late it fired, `0` when on time. */
  readonly lateMs: number;
  /** How many transcript rows the report covers. */
  readonly rowsUsed: number;
  /** Length of the report text; `0` for a skipped window. */
  readonly chars: number;
  /** Where the file was written; `''` for a skipped window. */
  readonly path: string;
  readonly outcome: ReportOutcome;
  /**
   * Epoch ms of the successful send into the report's own room; absent while the
   * window has never been delivered. The proof the retry path reads: a window
   * with one is never sent again, across restarts.
   */
  readonly deliveredAt?: number;
  /** Failed sends this window has spent; `0` when none has been attempted. */
  readonly deliveryAttempts?: number;
  /** The last failure's message; `''` when the last attempt succeeded or none ran. */
  readonly deliveryError?: string;
}

/** One stored row: the entry plus the table's own identity. */
export interface ReportIndexRow extends ReportEntry {
  readonly id: number;
  /** `undefined` rather than `null`: an undelivered window has no instant to name. */
  readonly deliveredAt: number | undefined;
  readonly deliveryAttempts: number;
  readonly deliveryError: string;
}

/** One window's delivery state, as the delivery path writes it back. */
export interface DeliveryState {
  /** The instant a send succeeded; omitted leaves whatever the row holds. */
  readonly deliveredAt?: number;
  /** How many failed sends the window has spent, this one included. */
  readonly attempts: number;
  /** The last failure's message, or `''` to clear the record after a success. */
  readonly error: string;
}

/** One scope's delivery counters: the three states a written window can be in. */
export interface ReportDeliveryCounts {
  /** Rows whose `delivered_at` is set. */
  readonly delivered: number;
  /** Written, undelivered, with the budget still unspent: retried by a later pass. */
  readonly pending: number;
  /** Written, undelivered, with the budget spent: never retried. */
  readonly stuck: number;
}

/** What one room's index holds now, as an operator's one-line status. */
export interface ReportStatus {
  /** Rows in the table for that room, written and skipped alike. */
  readonly rows: number;
  /** `firedAt` of that room's newest row; absent on an empty room. */
  readonly lastAt?: number;
  /** `outcome` of that room's newest row; absent on an empty room. */
  readonly lastOutcome?: ReportOutcome;
}

/** What the whole index holds, as the operator's unscoped counters. */
export interface ReportTotals {
  /** Rows in the table, every room's written and skipped alike. */
  readonly rows: number;
  /** Rooms the table holds at least one row for. */
  readonly rooms: number;
}

/**
 * The SPEC §4.1 column list, in the order the table declares it.
 *
 * `IF NOT EXISTS` because a second boot reuses the file rather than starting
 * one. The fired cursor is a **second table**, never a `reports` row: a cursor
 * is not a report, and a pass that moved a cursor by inserting a row would be
 * claiming a window it never produced.
 *
 * The unique index is the table's idempotency key, not a query hint: a crash
 * between the index row and the cursor leaves the window due, the next pass
 * writes the file again, and that second write has to land on the row the first
 * one left rather than adding a second row for one window. A file that predates
 * the index and already holds two rows for a window refuses to open here, which
 * is a repair an operator can make and a duplicate no query has to work around.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS reports (
  id           INTEGER PRIMARY KEY,
  chat_id      TEXT NOT NULL,
  kind         TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  window_end   INTEGER NOT NULL,
  fired_at     INTEGER NOT NULL,
  late_ms      INTEGER NOT NULL,
  rows_used    INTEGER NOT NULL,
  chars        INTEGER NOT NULL,
  path         TEXT NOT NULL,
  outcome      TEXT NOT NULL,
  delivered_at      INTEGER,
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  delivery_error    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS reports_window ON reports(chat_id, window_end DESC);
CREATE UNIQUE INDEX IF NOT EXISTS reports_window_unique ON reports(chat_id, kind, window_end);
CREATE TABLE IF NOT EXISTS fired (
  chat_id    TEXT NOT NULL,
  kind       TEXT NOT NULL,
  window_end INTEGER NOT NULL,
  PRIMARY KEY (chat_id, kind)
);
`;

/**
 * The delivery columns M4-C appends to an index written before delivery existed.
 *
 * A live file from M4-B holds the eleven columns above and every row of it is a
 * deployment's record, so the columns are added rather than the file recreated.
 * `delivered_at` starts `NULL` — a row that predates delivery has provably never
 * been delivered — while the two `NOT NULL` columns need the defaults SQLite
 * requires for an `ADD COLUMN`, which is also what those rows mean: no attempt
 * spent, no error recorded.
 */
const DELIVERY_COLUMNS: readonly { readonly name: string; readonly definition: string }[] = [
  { name: "delivered_at", definition: "INTEGER" },
  { name: "delivery_attempts", definition: "INTEGER NOT NULL DEFAULT 0" },
  { name: "delivery_error", definition: "TEXT NOT NULL DEFAULT ''" },
];

/** The columns every read names, in table order. */
const COLUMNS =
  "id, chat_id, kind, window_start, window_end, fired_at, late_ms, rows_used, chars, path, outcome," +
  " delivered_at, delivery_attempts, delivery_error";

/**
 * Append whichever delivery columns a file is missing, in the SPEC §3.2 order.
 *
 * PRAGMA-driven and therefore idempotent: a file this process created already
 * has all three (the `CREATE TABLE` above declares them) and a file M4-B left
 * behind has none, so the same open migrates the old shape and is a no-op on the
 * new one — a second boot never runs a second `ALTER TABLE`. Every pre-existing
 * row keeps its values and takes the column defaults, and the `fired` cursor is
 * a different table this never touches.
 * @param db - the open database, before any statement naming the columns is prepared.
 */
function migrateDeliveryColumns(db: SqliteDatabase): void {
  const present = new Set(
    (db.prepare("PRAGMA table_info(reports)").all() as SqlRow[]).map((row) => String(row.name)),
  );
  for (const column of DELIVERY_COLUMNS) {
    if (present.has(column.name)) continue;
    db.exec(`ALTER TABLE reports ADD COLUMN ${column.name} ${column.definition}`);
  }
}

/**
 * One window's outcome, replacing whatever row the same window already has.
 *
 * Recording does not move the fired cursor, so a window whose cursor was lost
 * re-fires; the conflict target is the key that makes the second write a
 * replacement instead of a duplicate. `RETURNING id` keeps the returned row
 * honest — an update keeps the row's own id, where `lastInsertRowid` would
 * report the last insert this connection made, which may be another window's.
 *
 * The delivery columns are part of the row, not of the write: a fresh row takes
 * the defaults (never delivered, no attempt, no error), while re-recording a
 * window that already exists leaves whatever delivery state it holds unless the
 * entry names one. That is what makes the two independent: a lost cursor
 * re-fires a window and rewrites its file without un-delivering it, and a window
 * the delivery path has already spent attempts on keeps them across a re-record.
 * The three trailing parameters are that statement's "named one" test — `NULL`
 * leaves the stored value, any other value replaces it — which is why `''` is a
 * real value here: it clears a recorded error after a successful send.
 */
const UPSERT_REPORT =
  `INSERT INTO reports (chat_id, kind, window_start, window_end, fired_at, late_ms,` +
  " rows_used, chars, path, outcome, delivered_at, delivery_attempts, delivery_error)" +
  " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0), COALESCE(?, ''))" +
  " ON CONFLICT(chat_id, kind, window_end) DO UPDATE SET" +
  " window_start = excluded.window_start, fired_at = excluded.fired_at, late_ms = excluded.late_ms," +
  " rows_used = excluded.rows_used, chars = excluded.chars, path = excluded.path, outcome = excluded.outcome," +
  " delivered_at = COALESCE(?, reports.delivered_at)," +
  " delivery_attempts = COALESCE(?, reports.delivery_attempts)," +
  " delivery_error = COALESCE(?, reports.delivery_error)" +
  " RETURNING id, delivered_at, delivery_attempts, delivery_error";

/**
 * Write one window's delivery state, leaving every other column where it is.
 *
 * A targeted update rather than a second `record`: the delivery path must not be
 * able to move `fired_at`, the window's `path` or its `outcome` — the file and
 * the record are what a failed send must leave untouched — and `COALESCE` on
 * `delivered_at` keeps a failure from clearing an instant another attempt set.
 */
const UPDATE_DELIVERY =
  "UPDATE reports SET delivered_at = COALESCE(?, delivered_at)," +
  " delivery_attempts = ?, delivery_error = ? WHERE chat_id = ? AND kind = ? AND window_end = ?";

/**
 * The windows a later pass still owes a delivery: written, undelivered, and with
 * budget left. Oldest window first, so a backlog is worked through in the order
 * the rooms spoke rather than in whatever order the index happens to hold.
 */
const SELECT_PENDING_DELIVERIES =
  `SELECT ${COLUMNS} FROM reports` +
  " WHERE outcome = 'written' AND delivered_at IS NULL AND delivery_attempts < ?" +
  " ORDER BY window_end ASC, id ASC";

/**
 * One room's delivery counters, and the same counters over the whole index.
 *
 * A skipped window has no file and no text, so no send is ever owed for it: it
 * is counted in none of the three. `delivered` is read from `delivered_at` alone
 * — it is the instant a send succeeded and nothing else sets it.
 */
const DELIVERY_COUNTS =
  "SELECT" +
  " COALESCE(SUM(CASE WHEN delivered_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS delivered," +
  " COALESCE(SUM(CASE WHEN outcome = 'written' AND delivered_at IS NULL AND delivery_attempts < ?" +
  " THEN 1 ELSE 0 END), 0) AS pending," +
  " COALESCE(SUM(CASE WHEN outcome = 'written' AND delivered_at IS NULL AND delivery_attempts >= ?" +
  " THEN 1 ELSE 0 END), 0) AS stuck FROM reports";

/** The same three counters, counted inside one room alone. */
const DELIVERY_COUNTS_IN_ROOM = `${DELIVERY_COUNTS} WHERE chat_id = ?`;

/**
 * One room's rows, newest window first.
 *
 * The room filter belongs in the statement, not in a caller's post-filter: the
 * budget has to cut *within* the room, and a `LIMIT` applied before a filter
 * would let another room's rows consume the budget and answer a caller with
 * fewer of its own reports than it asked for.
 */
const SELECT_IN_ROOM =
  `SELECT ${COLUMNS} FROM reports WHERE chat_id = ?` + " ORDER BY window_end DESC, id DESC LIMIT ?";

/** One room's rows, every one of them, newest window first — the store's own `show` backing read. */
const SELECT_ALL_IN_ROOM =
  `SELECT ${COLUMNS} FROM reports WHERE chat_id = ?` + " ORDER BY window_end DESC, id DESC";

/** Every room's rows, newest window first: the operator's unscoped read alone. */
const SELECT_EVERY = `SELECT ${COLUMNS} FROM reports ORDER BY window_end DESC, id DESC LIMIT ?`;

/**
 * One room's counters and its newest row, in one statement, so the three cannot
 * disagree about the file. An empty room answers no row at all, which is how
 * `{ rows: 0 }` stays distinguishable from a stored report.
 */
const SELECT_STATUS =
  "SELECT (SELECT COUNT(*) FROM reports WHERE chat_id = ?) AS rows, fired_at, outcome" +
  " FROM reports WHERE chat_id = ? ORDER BY fired_at DESC, id DESC LIMIT 1";

/** The whole index's counters, in one statement. */
const SELECT_TOTALS = "SELECT COUNT(*) AS rows, COUNT(DISTINCT chat_id) AS rooms FROM reports";

/**
 * One window's row, by the key the table makes unique.
 *
 * The pass asks this before recording an occurrence it is now too late to
 * report: a walk that re-fires a window (a lost cursor) must not replace the row
 * of a window that already produced a report with a `skipped` one — that file,
 * its path and the delivery it recorded still stand, and the period was read.
 * The lookup is keyed the way the table is, `chat_id` first.
 */
const SELECT_WINDOW = `SELECT ${COLUMNS} FROM reports WHERE chat_id = ? AND kind = ? AND window_end = ?`;

/** One room/kind's cursor, or no row when it has never fired. */
const SELECT_FIRED = "SELECT window_end FROM fired WHERE chat_id = ? AND kind = ?";

/** Move one room/kind's cursor to the window that just ran. */
const UPSERT_FIRED = "INSERT OR REPLACE INTO fired (chat_id, kind, window_end) VALUES (?, ?, ?)";

/** A value one SQLite column holds, as the driver reports it. */
type SqlValue = null | number | bigint | string | Uint8Array;

/** One row as one of the statements above selects it. */
type SqlRow = Record<string, SqlValue>;

/**
 * The slice of `node:sqlite`'s `DatabaseSync` this store uses.
 *
 * Declared here rather than imported for the reason the driver is resolved
 * lazily: this module must stay loadable where the builtin is absent, so
 * `node:sqlite` is named in it exactly once — at the require below.
 */
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

/** The slice of `node:sqlite`'s `StatementSync` this store uses. */
interface SqliteStatement {
  run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  all(...params: SqlValue[]): SqlRow[];
  get(...params: SqlValue[]): SqlRow | undefined;
}

/**
 * Resolve the SQLite driver at the moment a store is opened.
 *
 * `node:sqlite` is a builtin from Node 24 on; on Node 22 it sits behind
 * `--experimental-sqlite`, and requiring it without that flag throws
 * `ERR_UNKNOWN_BUILTIN_MODULE`. Both this package and DSH accept Node 22, so the
 * driver is fetched here — the one call site that needs a database — rather than
 * by a module-scope import that would deny the plugin to every Node 22 process.
 * @returns the driver's `DatabaseSync` constructor.
 * @throws when the running Node cannot supply the module, naming the way out.
 */
function loadDriver(): new (path: string) => SqliteDatabase {
  try {
    const driver = requireFromHere("node:sqlite") as {
      DatabaseSync?: new (path: string) => SqliteDatabase;
    };
    if (driver.DatabaseSync === undefined)
      throw new Error("the module carries no DatabaseSync export");
    return driver.DatabaseSync;
  } catch (error) {
    throw new Error(
      `${PLUGIN_NAME}: the report index needs the node:sqlite driver, which this Node runtime does not provide. ` +
        `Run Node 24 or newer, or Node 22 with --experimental-sqlite (${renderThrown(error)}).`,
      { cause: error },
    );
  }
}

/**
 * Make one index file readable by its owner alone.
 *
 * Best effort on purpose: Windows has no POSIX mode and a filesystem may refuse
 * the call, neither of which is a reason to stop recording reports. The caller
 * has already opened the file, so a failure here is never "no file yet".
 * @param path - the file to tighten; the WAL sidecars are tightened too.
 */
function restrictToOwner(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    // No POSIX mode to set on this filesystem.
  }
}

/** Render a thrown value as the single line a message can carry. */
function renderThrown(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * How many rows a `LIMIT` clause should take.
 *
 * Absent is SQLite's own "no limit". A caller that names a budget gets that many
 * rows at most, and a budget below one or a non-finite one gets none: handing
 * those to SQLite unchanged would return every row — the opposite of what was
 * asked.
 * @param limit - the caller's budget, when it named one.
 * @returns the `LIMIT` parameter.
 */
function rowBudget(limit: number | undefined): number {
  if (limit === undefined) return -1;
  if (!Number.isFinite(limit)) return 0;
  return Math.max(0, Math.trunc(limit));
}

/**
 * The report index.
 *
 * The `reports` table is the whole schema of the report rows — the SPEC §4.1
 * column list, in that order — and the fired cursor behind
 * {@link ReportStore.lastFiredAt} / {@link ReportStore.markFired} is a second,
 * private table with one row per `(chat_id, kind)`: recording a report and
 * moving a room's schedule forward are two operations on purpose, because the
 * pass must do the first only after the file exists and the second only after
 * the first. Nothing outside this class reads either table.
 *
 * "Newest" everywhere below means the newest **window**, ordered by `window_end`
 * with the row id as the tie-break. A report is identified by the period it
 * covers; two reports a single pass settled share one `fired_at`, so ordering by
 * when the pass happened to run would make the order of a room's own reports
 * depend on the loop that produced them. One row per window, always: recording
 * the same `(chat_id, kind, window_end)` again replaces its row.
 */
export class ReportStore {
  private readonly db: SqliteDatabase;
  private readonly upsertReport: SqliteStatement;
  private readonly updateDelivery: SqliteStatement;
  private readonly selectPendingDeliveries: SqliteStatement;
  private readonly selectDeliveryCounts: SqliteStatement;
  private readonly selectDeliveryCountsInRoom: SqliteStatement;
  private readonly selectInRoom: SqliteStatement;
  private readonly selectAllInRoom: SqliteStatement;
  private readonly selectEvery: SqliteStatement;
  private readonly selectStatus: SqliteStatement;
  private readonly selectTotals: SqliteStatement;
  private readonly selectWindow: SqliteStatement;
  private readonly selectFired: SqliteStatement;
  private readonly upsertFired: SqliteStatement;
  /** `close()` is asked for twice in practice: once by the fiber, once by a caller unwinding. */
  private closed = false;

  /**
   * Open (or create) the index at `path`.
   *
   * The file is created 0600, put in WAL, and given a busy timeout before the
   * schema is applied; a file that cannot be opened throws here, which is how
   * `apply()` turns "unopenable store" into a refusal instead of a plugin that
   * looks installed.
   * @param options - `path` is the database file; its parent directory must exist.
   * @throws when the driver is unavailable, or the file cannot be opened or
   *   initialised.
   */
  constructor(options: { path: string }) {
    const Database = loadDriver();
    // Opening is what can fail without a handle to release; everything after it
    // runs under the catch below, because from here on there IS one.
    const db = new Database(options.path);
    this.db = db;
    try {
      // Tightened before anything is written, so the WAL sidecars this next
      // pragma may create inherit the same mode rather than the umask's.
      restrictToOwner(options.path);
      // A second writer on this file is ordinary — a maintenance reader, or a
      // second boot — and without a timeout the losing insert raises
      // SQLITE_BUSY at once: a window that then re-fires and duplicates its
      // report. With one it waits for the other writer to commit.
      db.exec("PRAGMA busy_timeout = 5000");
      try {
        // Readers never block this writer and a crash cannot leave a half-written
        // file behind. Best effort: a filesystem that cannot host a WAL keeps the
        // rollback journal it already had, which is slower under concurrency and
        // no reason to refuse to record reports.
        db.exec("PRAGMA journal_mode = WAL");
      } catch {
        // Left in the journal mode the file already uses.
      }
      db.exec(SCHEMA);
      // Before any statement below names the delivery columns: an M4-B file is
      // older than they are, and this open is where it catches up.
      migrateDeliveryColumns(db);
      this.upsertReport = db.prepare(UPSERT_REPORT);
      this.updateDelivery = db.prepare(UPDATE_DELIVERY);
      this.selectPendingDeliveries = db.prepare(SELECT_PENDING_DELIVERIES);
      this.selectDeliveryCounts = db.prepare(DELIVERY_COUNTS);
      this.selectDeliveryCountsInRoom = db.prepare(DELIVERY_COUNTS_IN_ROOM);
      this.selectInRoom = db.prepare(SELECT_IN_ROOM);
      this.selectAllInRoom = db.prepare(SELECT_ALL_IN_ROOM);
      this.selectEvery = db.prepare(SELECT_EVERY);
      this.selectStatus = db.prepare(SELECT_STATUS);
      this.selectTotals = db.prepare(SELECT_TOTALS);
      this.selectWindow = db.prepare(SELECT_WINDOW);
      this.selectFired = db.prepare(SELECT_FIRED);
      this.upsertFired = db.prepare(UPSERT_FIRED);
      // A sidecar left behind by a boot that predates the line above is not
      // covered by it, and it holds the same rows the file does.
      restrictToOwner(`${options.path}-wal`);
      restrictToOwner(`${options.path}-shm`);
    } catch (error) {
      // A half-built store holds an open file: its schema or one of its
      // statements was refused, so nothing here is usable and the caller is
      // about to be told why. Left open, the handle would hold the file for the
      // life of a process that never got a store.
      db.close();
      throw error;
    }
  }

  /**
   * Record one window's outcome, replacing the row that window already has.
   *
   * The window — `(chat_id, kind, window_end)` — is the identity, so recording
   * it twice leaves one row rather than two: a crash between the index row and
   * the cursor re-fires the window on the next pass, and the second write is a
   * replacement, not a second claim on the same window. Recording still does
   * **not** move the fired cursor: {@link ReportStore.markFired} does that, and
   * the pass calls it only after the file exists.
   *
   * The delivery columns are written only when the entry names them: an entry
   * that says nothing about delivery leaves whatever the row already held, so a
   * re-fired window is not un-delivered by the re-record. A fresh row takes the
   * defaults.
   * @param entry - the window and what it produced.
   * @returns the stored row, with its id and its delivery state after the write.
   * @throws when the write cannot commit; the caller decides what a lost row costs.
   */
  record(entry: ReportEntry): ReportIndexRow {
    const row = this.upsertReport.get(
      entry.chatId,
      entry.kind,
      entry.windowStart,
      entry.windowEnd,
      entry.firedAt,
      entry.lateMs,
      entry.rowsUsed,
      entry.chars,
      entry.path,
      entry.outcome,
      entry.deliveredAt ?? null,
      entry.deliveryAttempts ?? null,
      entry.deliveryError ?? null,
      // The conflict branch's own three: `NULL` there means "not named", which is
      // not the same question as the insert branch's "what does a new row take".
      entry.deliveredAt ?? null,
      entry.deliveryAttempts ?? null,
      entry.deliveryError ?? null,
    );
    // `RETURNING` answers one row on both branches of the upsert; none at all
    // would mean the table took a write nobody can name, which is worth saying
    // rather than reporting as row zero.
    if (row === undefined) {
      throw new Error(
        `${PLUGIN_NAME}: the report index stored a window and answered no row for it`,
      );
    }
    return {
      id: Number(row.id),
      ...entry,
      deliveredAt: row.delivered_at === null ? undefined : Number(row.delivered_at),
      deliveryAttempts: Number(row.delivery_attempts),
      deliveryError: String(row.delivery_error),
    };
  }

  /**
   * Write one window's delivery state: an instant, an attempt count and an error.
   *
   * Deliberately not {@link ReportStore.record}: a delivery is not a second
   * report, and a send that failed must leave the window's file, its `fired_at`
   * and its outcome exactly where they were — only these three columns move.
   * @param key - the window, by the key the table is unique on.
   * @param state - the state to write; `deliveredAt` omitted leaves the stored
   *   instant alone, which is what a failure wants.
   */
  recordDelivery(
    key: { readonly chatId: string; readonly kind: ReportKind; readonly windowEnd: number },
    state: DeliveryState,
  ): void {
    this.updateDelivery.run(
      state.deliveredAt ?? null,
      state.attempts,
      state.error,
      key.chatId,
      key.kind,
      key.windowEnd,
    );
  }

  /**
   * The windows a later pass still owes a delivery, oldest window first.
   *
   * The scan is what makes a retry survive a restart: it reads the stored rows
   * rather than anything the process held, and it is deliberately not scoped to
   * the rooms a pass happens to see now — a report already written for a room
   * that has since gone quiet is still a delivery this deployment owes.
   * @param maxAttempts - the budget a window may spend before it is stuck.
   * @returns the pending rows, every room's.
   */
  pendingDeliveries(maxAttempts: number): ReportIndexRow[] {
    return this.selectPendingDeliveries.all(maxAttempts).map(toRow);
  }

  /**
   * One room's delivery counters.
   * @param chatId - the room to count.
   * @param maxAttempts - the budget that decides pending from stuck.
   * @returns the three counters, counted inside that room alone.
   */
  deliveryCounts(chatId: string, maxAttempts: number): ReportDeliveryCounts {
    return countsOf(this.selectDeliveryCountsInRoom.get(maxAttempts, maxAttempts, chatId));
  }

  /**
   * The whole index's delivery counters, for the operator's unscoped status.
   * @param maxAttempts - the budget that decides pending from stuck.
   * @returns the three counters, every room's.
   */
  deliveryTotals(maxAttempts: number): ReportDeliveryCounts {
    return countsOf(this.selectDeliveryCounts.get(maxAttempts, maxAttempts));
  }

  /**
   * One room's newest rows, newest first.
   * @param chatId - the room to read; another room's rows are never in the answer.
   * @param limit - how many of the newest rows to return; absent returns every row.
   * @returns the rows.
   */
  list(chatId: string, limit?: number): ReportIndexRow[] {
    if (limit === undefined) return this.selectAllInRoom.all(chatId).map(toRow);
    return this.selectInRoom.all(chatId, rowBudget(limit)).map(toRow);
  }

  /**
   * Every room's newest rows, newest first.
   *
   * The operator's unscoped read, and deliberately **not** room-scoped: it is
   * what `ctx.get('larkReporter').list()` answers, an in-process API no model can
   * reach. Nothing that composes a report reads it — a report is built from one
   * room's rows alone (SPEC §6).
   * @param limit - how many of the newest rows to return; absent returns every row.
   * @returns the rows.
   */
  recent(limit?: number): ReportIndexRow[] {
    return this.selectEvery.all(rowBudget(limit)).map(toRow);
  }

  /**
   * What one room's index holds, counted within that room alone.
   * @param chatId - the room to count.
   * @returns its counters; an empty room answers zeros and no timestamps.
   */
  statusFor(chatId: string): ReportStatus {
    // The subquery binds first: SQLite numbers parameters in the order they
    // appear in the statement, and the SELECT list comes before the WHERE.
    const row = this.selectStatus.get(chatId, chatId);
    const rows = Number(row?.rows ?? 0);
    // A zero count means the statement answered no row at all: there is no
    // newest report, so there is nothing to name.
    if (row === undefined || rows === 0) return { rows: 0 };
    return { rows, lastAt: Number(row.fired_at), lastOutcome: row.outcome as ReportOutcome };
  }

  /**
   * What the whole index holds, for the operator's unscoped status.
   * @returns the row count and the number of rooms that hold at least one row.
   */
  totals(): ReportTotals {
    const row = this.selectTotals.get();
    return { rows: Number(row?.rows ?? 0), rooms: Number(row?.rooms ?? 0) };
  }

  /**
   * One window's stored row, or `undefined` when the index holds none.
   *
   * The pass asks this before recording an occurrence it is too late to report:
   * a re-fired window that already has a row keeps it, because that row's file
   * and delivery are facts about the window and a `skipped` write would erase
   * both. Reading by the uniqueness the table is keyed by means the answer is
   * the row a `record` for the same window would replace, never a second one.
   * @param chatId - the room the window belongs to.
   * @param kind - which cadence the window is on.
   * @param windowEnd - the window's end, its key together with the two above.
   * @returns the stored row, or `undefined`.
   */
  window(chatId: string, kind: ReportKind, windowEnd: number): ReportIndexRow | undefined {
    const row = this.selectWindow.get(chatId, kind, windowEnd);
    return row === undefined ? undefined : toRow(row);
  }

  /**
   * The `windowEnd` this room/kind last produced, or `undefined` when it never
   * has. This is what `dueWindows` compares against, so a restart does not
   * re-fire a window that already ran.
   * @param chatId - the room.
   * @param kind - which cadence.
   * @returns the cursor, or `undefined`.
   */
  lastFiredAt(chatId: string, kind: ReportKind): number | undefined {
    const row = this.selectFired.get(chatId, kind);
    return row === undefined ? undefined : Number(row.window_end);
  }

  /**
   * Move one room/kind's fired cursor forward.
   * @param chatId - the room.
   * @param kind - which cadence.
   * @param at - the `windowEnd` that just ran.
   */
  markFired(chatId: string, kind: ReportKind, at: number): void {
    this.upsertFired.run(chatId, kind, at);
  }

  /** Release the file. Safe to call twice; nothing is written after it. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/**
 * Read one row back.
 *
 * The assertions only restate the SELECT above: SQLite reports an unwritten
 * column as NULL rather than as a missing key, so a cast to the column's own
 * type is the whole of the mapping.
 * @param row - one row as the driver returned it.
 * @returns the entry plus the table's identity.
 */
function toRow(row: SqlRow): ReportIndexRow {
  return {
    id: Number(row.id),
    chatId: row.chat_id as string,
    kind: row.kind as ReportKind,
    windowStart: Number(row.window_start),
    windowEnd: Number(row.window_end),
    firedAt: Number(row.fired_at),
    lateMs: Number(row.late_ms),
    rowsUsed: Number(row.rows_used),
    chars: Number(row.chars),
    path: row.path as string,
    outcome: row.outcome as ReportOutcome,
    // The column's `NULL` is this surface's `undefined`: an undelivered window
    // has no instant, and a caller comparing one should not have to know that
    // SQLite spells the absence `null`.
    deliveredAt: row.delivered_at === null ? undefined : Number(row.delivered_at),
    deliveryAttempts: Number(row.delivery_attempts),
    deliveryError: String(row.delivery_error),
  };
}

/**
 * Read the three delivery counters back.
 *
 * The statement's `COALESCE` already turns "no rows at all" into zeros, so the
 * assertions here only restate the SELECT, as {@link toRow}'s do.
 * @param row - the counters row, always present: an aggregate answers one row.
 * @returns the counters.
 */
function countsOf(row: SqlRow | undefined): ReportDeliveryCounts {
  return {
    delivered: Number(row?.delivered ?? 0),
    pending: Number(row?.pending ?? 0),
    stuck: Number(row?.stuck ?? 0),
  };
}
