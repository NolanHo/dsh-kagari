/**
 * The audit store: one durable row per addressed turn, in this plugin's own
 * SQLite file.
 *
 * The row answers "which turns did the reactor see, and what did it do with
 * each" — identities, an outcome, a row count and a size — and nothing else.
 * What the room said is deliberately absent: the observe store is the one copy
 * of that content, and a second copy in a second file is a privacy cost with no
 * operational gain (SPEC §4.2). That is also why the file is its own: pointing
 * `dbPath` at the collected conversation is refused below, because a second
 * writer on that file is exactly what this store's separation exists to prevent
 * (SPEC §6).
 *
 * The file is owner-only from the moment it is created (a fresh SQLite file
 * otherwise takes the process umask — typically 0644, readable by every account
 * on the machine), runs in WAL, and waits out a competing writer instead of
 * losing the row: an audit row for a turn nobody could replay is the one loss
 * this store exists to prevent. The driver is `node:sqlite`, resolved when a
 * store opens rather than at module scope — it is a plain builtin only from
 * Node 24 on, and this plugin must stay loadable on a Node 22 process that
 * never opens a store.
 * @module dsh-lark-reactor/audit
 */

import { chmodSync } from "node:fs";
import { createRequire } from "node:module";
import { PLUGIN_NAME } from "./config.ts";
import { renderThrown } from "./errors.ts";

/** Resolver for the driver, anchored to this module's URL so the bundle resolves it wherever it is installed. */
const requireFromHere = createRequire(import.meta.url);

/** What one addressed turn did: context packaged, audited only, or nothing to package. */
export type AuditOutcome = "injected" | "empty" | "disabled";

/**
 * One addressed turn, as the audit table records it: identities, counts and
 * sizes only. Message content and injected text are deliberately absent — the
 * observe store is the one copy of that content (SPEC §4.2).
 */
export interface AuditEntry {
  /** Milliseconds, when the turn was seen. */
  readonly at: number;
  /** The session the turn ran in. */
  readonly sessionId: string;
  /** The room the reply renders into. */
  readonly chatId: string;
  /** The addressed message's id; the dedupe key together with {@link AuditEntry.sessionId}. */
  readonly messageId: string;
  /** What the turn did. */
  readonly outcome: AuditOutcome;
  /** How many collected rows were packaged. */
  readonly rowsUsed: number;
  /** Length of the injected text; 0 when nothing was injected. */
  readonly chars: number;
}

/** One stored row: the entry plus the table's own identity. */
export interface AuditRow extends AuditEntry {
  readonly id: number;
}

/** What the store holds now, as an operator's one-line status. */
export interface AuditStatus {
  /** Rows in the table. */
  readonly rows: number;
  /** `at` of the newest row; absent on an empty table. */
  readonly lastAt?: number;
  /** `outcome` of the newest row; absent on an empty table. */
  readonly lastOutcome?: AuditOutcome;
  /** `chat_id` of the newest row; absent on an empty table. */
  readonly lastChatId?: string;
}

/**
 * The `audit` table and the index that makes its dedupe a constraint.
 *
 * `IF NOT EXISTS` throughout, because a second boot reuses the file rather than
 * starting one. The unique index — not a read-then-write check — is what keeps
 * one row per `(session_id, message_id)`: two steps of one turn may race
 * through the same dedupe read, and the loser of that race reports zero changes
 * instead of storing a second row for a turn that happened once.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS audit (
  id         INTEGER PRIMARY KEY,
  at         INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  chat_id    TEXT NOT NULL,
  message_id TEXT NOT NULL,
  outcome    TEXT NOT NULL,
  rows_used  INTEGER NOT NULL,
  chars      INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS audit_turn ON audit(session_id, message_id);
`;

/**
 * Which tables a file already holds, so an observe-store file is refused before
 * anything of this plugin's is written into it.
 */
const SELECT_FOREIGN = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'observed'";

/** One turn; a `(session_id, message_id)` already stored is left exactly as it is. */
const INSERT_ROW =
  "INSERT OR IGNORE INTO audit" +
  " (at, session_id, chat_id, message_id, outcome, rows_used, chars)" +
  " VALUES (?, ?, ?, ?, ?, ?, ?)";

/** The dedupe read: whether this exact turn is already on the record. */
const SELECT_HAS = "SELECT 1 AS present FROM audit WHERE session_id = ? AND message_id = ? LIMIT 1";

/** The newest rows first — arrival order is the order an audit is read in. */
const SELECT_RECENT =
  "SELECT id, at, session_id, chat_id, message_id, outcome, rows_used, chars" +
  " FROM audit ORDER BY id DESC LIMIT ?";

/**
 * The newest rows of one room, newest first.
 *
 * The room filter belongs in the statement, not in a caller's post-filter: the
 * budget has to cut *within* the room, and `LIMIT` applied before a filter would
 * let another room's rows consume the budget and answer a caller with fewer of
 * its own rows than it asked for.
 */
const SELECT_RECENT_IN_ROOM =
  "SELECT id, at, session_id, chat_id, message_id, outcome, rows_used, chars" +
  " FROM audit WHERE chat_id = ? ORDER BY id DESC LIMIT ?";

/**
 * The counters and the newest row in one statement, so the three cannot
 * disagree about the file. An empty table answers no row at all, which is how
 * `{ rows: 0 }` stays distinguishable from a stored turn.
 */
const SELECT_STATUS =
  "SELECT (SELECT COUNT(*) FROM audit) AS rows, at, outcome, chat_id" +
  " FROM audit ORDER BY id DESC LIMIT 1";

/**
 * The counters and the newest row of one room, in one statement (M4 §4.7).
 *
 * The room filter is in the statement for the reason the recent-rows read above
 * puts it there: a count taken across rooms and filtered afterwards would answer
 * "how many turns has this assistant had anywhere" to a caller that asked about
 * its own room. An empty room answers no row at all, exactly as an empty table
 * does.
 */
const SELECT_STATUS_IN_ROOM =
  "SELECT (SELECT COUNT(*) FROM audit WHERE chat_id = ?) AS rows, at, outcome, chat_id" +
  " FROM audit WHERE chat_id = ? ORDER BY id DESC LIMIT 1";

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
  run(...params: SqlValue[]): { changes: number | bigint };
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
      `${PLUGIN_NAME}: the audit store needs the node:sqlite driver, which this Node runtime does not provide. ` +
        `Run Node 24 or newer, or Node 22 with --experimental-sqlite (${renderThrown(error)}).`,
      { cause: error },
    );
  }
}

/**
 * Make one audit file readable by its owner alone.
 *
 * Best effort on purpose: Windows has no POSIX mode and a filesystem may refuse
 * the call, neither of which is a reason to stop recording turns. The caller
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

/**
 * One plugin instance's audit file.
 *
 * Every write commits before the call returns, so a reader in another process
 * (an operator's `sqlite3`, or a second boot) sees what was recorded, and no
 * lock outlives the call that took it. A closed store is not a store: the
 * statements are finalized with the connection, so a later write fails loudly
 * instead of being accepted and dropped.
 */
export class AuditStore {
  private readonly db: SqliteDatabase;
  private readonly insertRow: SqliteStatement;
  private readonly selectHas: SqliteStatement;
  private readonly selectRecent: SqliteStatement;
  private readonly selectRecentInRoom: SqliteStatement;
  private readonly selectStatus: SqliteStatement;
  private readonly selectStatusInRoom: SqliteStatement;
  /** `close()` is asked for twice in practice: once by the fiber, once by a caller unwinding. */
  private closed = false;

  /**
   * Open (or create) one audit file.
   * @param options - `path` names the SQLite file this plugin owns.
   * @throws when the driver is unavailable, the file cannot be opened or
   *   initialised, or it already holds lark-channel's `observed` table.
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
      // Two writers on one audit file are ordinary here — a second bot process
      // or a maintenance reader — and without a timeout the losing insert raises
      // SQLITE_BUSY at once: an addressed turn with no row to replay. With one it
      // waits for the other writer to commit.
      db.exec("PRAGMA busy_timeout = 5000");
      // Refused BEFORE this store's schema exists: opening a second writer on the
      // collected conversation is the one thing the separate file prevents, and a
      // refusal that had already created an `audit` table there would have done
      // the damage it refuses.
      const foreign = db.prepare(SELECT_FOREIGN).get();
      if (foreign !== undefined) {
        throw new Error(
          `${PLUGIN_NAME}: refusing to open "${options.path}" as the audit store — it already holds ` +
            'lark-channel\'s "observed" table, and the collected conversation belongs to that store. ' +
            "Point dbPath at a file of this plugin's own.",
        );
      }
      try {
        // Readers never block this writer and a crash cannot leave a half-written
        // file behind. Best effort: a filesystem that cannot host a WAL keeps the
        // rollback journal it already had, which is slower under concurrency and
        // no reason to refuse to record turns.
        db.exec("PRAGMA journal_mode = WAL");
      } catch {
        // Left in the journal mode the file already uses.
      }
      db.exec(SCHEMA);
      this.insertRow = db.prepare(INSERT_ROW);
      this.selectHas = db.prepare(SELECT_HAS);
      this.selectRecent = db.prepare(SELECT_RECENT);
      this.selectRecentInRoom = db.prepare(SELECT_RECENT_IN_ROOM);
      this.selectStatus = db.prepare(SELECT_STATUS);
      this.selectStatusInRoom = db.prepare(SELECT_STATUS_IN_ROOM);
      // A sidecar left behind by a boot that predates the line above is not
      // covered by it, and it holds the same rows the file does.
      restrictToOwner(`${options.path}-wal`);
      restrictToOwner(`${options.path}-shm`);
    } catch (error) {
      // A half-built store holds an open file: its schema or one of its
      // statements was refused, so nothing here is usable and the caller is about
      // to be told why. Left open, the handle would hold the file — and its lock
      // — for the life of a process that never got a store.
      db.close();
      throw error;
    }
  }

  /**
   * Keep one turn.
   *
   * The first record of a `(session_id, message_id)` is the one that stays:
   * re-recording an already stored turn is not a second turn, and a record that
   * a later sighting could rewrite would say the turn did whatever was seen
   * last. Extra fields a caller hands over are ignored — the table has no column
   * for them and this insert binds none.
   * @param entry - the turn, as identities, counts and sizes.
   * @throws when the write cannot commit; the caller decides what a lost row costs.
   */
  record(entry: AuditEntry): void {
    this.insertRow.run(
      entry.at,
      entry.sessionId,
      entry.chatId,
      entry.messageId,
      entry.outcome,
      entry.rowsUsed,
      entry.chars,
    );
  }

  /**
   * Whether this turn was already recorded — the dedupe read.
   * @param sessionId - the session the turn ran in.
   * @param messageId - the addressed message's id.
   * @returns `true` when the pair is on the record.
   */
  has(sessionId: string, messageId: string): boolean {
    return this.selectHas.get(sessionId, messageId) !== undefined;
  }

  /**
   * The newest rows, newest first.
   * @param limit - how many to return; absent returns every row, and a budget
   *   below one or a non-finite one returns none rather than every row.
   * @returns the rows.
   */
  recent(limit?: number): AuditRow[] {
    return this.selectRecent.all(rowBudget(limit)).map(toRow);
  }

  /**
   * The newest rows of one room, newest first.
   *
   * This is the model-reachable read (M4 §4.7): a turn may see the turns of the
   * room it is happening in and no other. The unscoped {@link AuditStore.recent}
   * stays for the operator's in-process path, which a model cannot reach.
   * @param chatId - the room whose rows to answer; an id no row carries answers none.
   * @param limit - how many to return, counted within that room; absent returns
   *   every row of it, and a budget below one or a non-finite one returns none.
   * @returns the rows.
   */
  recentInRoom(chatId: string, limit?: number): AuditRow[] {
    return this.selectRecentInRoom.all(chatId, rowBudget(limit)).map(toRow);
  }

  /**
   * The counters and the newest row's identity.
   * @returns the status; an empty table answers `{ rows: 0 }` and nothing else.
   */
  status(): AuditStatus {
    const row = this.selectStatus.get();
    const rows = Number(row?.rows ?? 0);
    // A zero count means the statement answered no row at all: there is no
    // newest turn, so there is nothing to name.
    if (row === undefined || rows === 0) return { rows: 0 };
    return {
      rows,
      lastAt: Number(row.at),
      lastOutcome: row.outcome as AuditOutcome,
      lastChatId: row.chat_id as string,
    };
  }

  /**
   * The counters and the newest row's identity, of one room alone.
   *
   * This is the status shape a model can reach (M4 §4.7): "how many turns, and
   * when was the last one" is metadata about every room the table holds unless
   * it is counted per room, so the model-facing read counts one. The unscoped
   * {@link AuditStore.status} stays for the operator's in-process path, which no
   * model can reach.
   * @param chatId - the room whose turns to count; an id no row carries answers
   *   the same empty shape an empty table does.
   * @returns the status of that room alone.
   */
  statusInRoom(chatId: string): AuditStatus {
    // The subquery binds first: SQLite numbers parameters in the order they
    // appear in the statement, and the SELECT list comes before the WHERE.
    const row = this.selectStatusInRoom.get(chatId, chatId);
    const rows = Number(row?.rows ?? 0);
    if (row === undefined || rows === 0) return { rows: 0 };
    return {
      rows,
      lastAt: Number(row.at),
      lastOutcome: row.outcome as AuditOutcome,
      lastChatId: row.chat_id as string,
    };
  }

  /** Release the file handle. Safe to call twice; nothing is written after it. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/** The slice of the store the pre-step path writes through. */
export type AuditSink = Pick<AuditStore, "record" | "has">;

/**
 * Read one row back.
 *
 * The assertions only restate the SELECT above: SQLite reports an unwritten
 * column as NULL rather than as a missing key, so a cast to the column's own
 * type is the whole of the mapping.
 * @param row - one row as the driver returned it.
 * @returns the entry plus the table's identity.
 */
function toRow(row: SqlRow): AuditRow {
  return {
    id: Number(row.id),
    at: Number(row.at),
    sessionId: row.session_id as string,
    chatId: row.chat_id as string,
    messageId: row.message_id as string,
    outcome: row.outcome as AuditOutcome,
    rowsUsed: Number(row.rows_used),
    chars: Number(row.chars),
  };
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
