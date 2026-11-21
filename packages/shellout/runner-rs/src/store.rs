//! Durable execution history. Only the executor opens a writable store; the
//! hub reads summaries and fetches captured output only through detail lookups.

use std::path::Path;
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

const MAX_RECENT_ROWS: usize = 50;
const SUMMARY_BYTES: usize = 5 * 1024;
const RECENT_BYTES: usize = 256 * 1024;

/// The state-relevant facts of one persisted row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Facts {
    pub state: String,
    pub exit_code: Option<i64>,
    pub signal: Option<i64>,
    pub finished_at: Option<i64>,
}

/// What one history write did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Save {
    /// The row was inserted or advanced out of `running`.
    Applied,
    /// The row is already terminal and was left untouched.
    AlreadyTerminal,
}

/// One persisted execution.
pub struct Record {
    pub id: String,
    /// Full argv encoded as a JSON array of strings.
    pub argv: String,
    pub cwd: String,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub state: String,
    pub exit_code: Option<i64>,
    pub signal: Option<i64>,
    pub stdout: String,
    pub stderr: String,
    /// Aggregate retained for compatibility with existing history.
    pub lossy: bool,
    pub stdout_lossy: bool,
    pub stderr_lossy: bool,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

/// One row of the supervisor-plane index.
///
/// This is a separate table from [`Record`]'s `executions`: the supervisor
/// plane uses job names and carrier facts that did not exist when local
/// history was first written, and keeping the tables apart lets a new index
/// be added without changing what the old table means.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SupRunRow {
    pub id: String,
    /// `local` (or empty) for this machine, otherwise the configured alias.
    pub host: String,
    /// Serialized host entry, kept for restart reconciliation.
    pub host_json: String,
    /// `sup` or `tmux`.
    pub carrier: String,
    /// The command as supplied. JSON-encoded argv arrays are preserved; plain
    /// command text is summarized as a one-element argv.
    pub cmd: String,
    pub cwd: Option<String>,
    pub root: String,
    pub pid: Option<i64>,
    pub start_ticks: Option<String>,
    pub out_offset: i64,
    pub err_offset: i64,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub state: String,
    pub exit_code: Option<i64>,
    pub signal: Option<String>,
    pub timed_out: bool,
    pub keep: bool,
    pub stdout: String,
    pub stderr: String,
    /// Owning session, written by the caller. The sup plane never interprets it.
    pub owner: String,
    /// The job that already claims this run, written by the caller.
    pub job_ref: String,
}

struct WriteHealth {
    writable: bool,
    error: Option<String>,
}

pub struct Store {
    connection: Mutex<Connection>,
    write_health: Mutex<WriteHealth>,
    per_stream_flags: bool,
    /// Whether this database carries the counter row `counts` reads. A history
    /// written before the row existed, opened read-only, has none and falls
    /// back to counting its rows.
    counters: bool,
}

/// Execution counts by outcome, so a dashboard agrees with history across
/// executor restarts instead of reporting one process's lifetime.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    /// Every recorded execution, live or terminal.
    pub rows: u64,
    /// Executions that exited on their own.
    pub exited: u64,
    /// Executions a party terminated.
    pub killed: u64,
    /// Executions that never started or whose supervisor was lost.
    pub failed: u64,
}

impl Store {
    /// Open without migrations or reconciliation. The hub never writes history.
    pub fn open_read_only(path: &Path) -> rusqlite::Result<Self> {
        let connection = Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_URI,
        )?;
        let per_stream_flags = stream_columns(&connection)?.len() == 4;
        let counters = has_counters(&connection)?;
        Ok(Self {
            connection: Mutex::new(connection),
            write_health: Mutex::new(WriteHealth {
                writable: false,
                error: None,
            }),
            per_stream_flags,
            counters,
        })
    }

    /// Open for the executor, preserving all existing rows and their states.
    /// Adoption, not database startup, decides whether a running row is lost.
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        if let Some(parent) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            std::fs::create_dir_all(parent)
                .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
        }
        let mut connection = Connection::open(path)?;
        // History records argv, so the database is owner-only from the moment it
        // exists; the default umask would leave it world-readable.
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
        connection.pragma_update(None, "journal_mode", "WAL")?;
        let transaction = connection.transaction()?;
        transaction.execute_batch(
            "CREATE TABLE IF NOT EXISTS executions (
                id TEXT PRIMARY KEY,
                argv TEXT NOT NULL,
                cwd TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                finished_at INTEGER,
                state TEXT NOT NULL,
                exit_code INTEGER,
                signal INTEGER,
                stdout TEXT NOT NULL,
                stderr TEXT NOT NULL,
                lossy INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS executions_started ON executions(started_at DESC);",
        )?;
        let existing = stream_columns(&transaction)?;
        for column in [
            "stdout_lossy",
            "stderr_lossy",
            "stdout_truncated",
            "stderr_truncated",
        ] {
            if !existing.iter().any(|name| name == column) {
                transaction.execute_batch(&format!(
                    "ALTER TABLE executions ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0"
                ))?;
            }
        }
        // The supervisor plane's index. It is deliberately separate from
        // `executions`: rows carry a host and carrier, and this table starts
        // empty on an existing local history.
        transaction.execute_batch(
            "CREATE TABLE IF NOT EXISTS sup_runs (
                id TEXT PRIMARY KEY,
                host TEXT NOT NULL,
                host_json TEXT NOT NULL DEFAULT '',
                carrier TEXT NOT NULL,
                cmd TEXT NOT NULL,
                cwd TEXT,
                root TEXT NOT NULL,
                pid INTEGER,
                start_ticks TEXT,
                out_offset INTEGER NOT NULL DEFAULT 0,
                err_offset INTEGER NOT NULL DEFAULT 0,
                started_at INTEGER NOT NULL,
                finished_at INTEGER,
                state TEXT NOT NULL CHECK (state IN ('starting','running','exited','killed','lost')),
                exit_code INTEGER,
                signal TEXT,
                timed_out INTEGER NOT NULL DEFAULT 0,
                keep INTEGER NOT NULL DEFAULT 0,
                stdout TEXT NOT NULL DEFAULT '',
                stderr TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS sup_runs_started ON sup_runs(started_at DESC);",
        )?;
        for column in ["owner", "job_ref"] {
            if !sup_columns(&transaction)?.iter().any(|name| name == column) {
                transaction.execute_batch(&format!(
                    "ALTER TABLE sup_runs ADD COLUMN {column} TEXT NOT NULL DEFAULT ''"
                ))?;
            }
        }
        // Counts are a maintained projection, not a query over the table: the
        // dashboard polls them on every observation and history is never pruned,
        // so counting rows would grow with every command ever run. The row is
        // initialized once from the rows already stored and advanced by every
        // write in the same transaction, which keeps it exactly as fresh as the
        // history it summarizes.
        transaction.execute_batch(
            "CREATE TABLE IF NOT EXISTS counters (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                rows INTEGER NOT NULL,
                exited INTEGER NOT NULL,
                killed INTEGER NOT NULL,
                failed INTEGER NOT NULL
             );",
        )?;
        let tracked: Option<i64> = transaction
            .query_row("SELECT rows FROM counters WHERE id = 1", [], |row| {
                row.get(0)
            })
            .optional()?;
        if tracked.is_none() {
            transaction.execute(COUNTS_FROM_HISTORY, [])?;
        }
        transaction.commit()?;
        Ok(Self {
            connection: Mutex::new(connection),
            write_health: Mutex::new(WriteHealth {
                writable: true,
                error: None,
            }),
            per_stream_flags: true,
            counters: true,
        })
    }

    /// Insert one execution, or advance a `running` row to its terminal facts.
    ///
    /// The state machine is one-way: a row is born `running` and only the
    /// transition out of `running` is ever written. A terminal row is final, so
    /// a late or repeated save can never regress it.
    pub fn save(&self, record: &Record) -> Result<Save, String> {
        let result = (|| {
            let connection = self.connection.lock().map_err(|error| error.to_string())?;
            let transaction = connection
                .unchecked_transaction()
                .map_err(|error| error.to_string())?;
            // The state the counter row was told about: a new row is a new row,
            // an update can only leave `running`, and a terminal row is final.
            let prior: Option<String> = transaction
                .query_row(
                    "SELECT state FROM executions WHERE id = ?1",
                    params![record.id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let changed = transaction.execute(
                "INSERT INTO executions
                 (id, argv, cwd, started_at, finished_at, state, exit_code, signal,
                  stdout, stderr, lossy, stdout_lossy, stderr_lossy, stdout_truncated, stderr_truncated)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
                 ON CONFLICT(id) DO UPDATE SET
                   argv=excluded.argv, cwd=excluded.cwd, started_at=excluded.started_at,
                   finished_at=excluded.finished_at, state=excluded.state,
                   exit_code=excluded.exit_code, signal=excluded.signal,
                   stdout=excluded.stdout, stderr=excluded.stderr, lossy=excluded.lossy,
                   stdout_lossy=excluded.stdout_lossy, stderr_lossy=excluded.stderr_lossy,
                   stdout_truncated=excluded.stdout_truncated, stderr_truncated=excluded.stderr_truncated
                 WHERE executions.state = 'running'",
                params![
                    record.id, record.argv, record.cwd, record.started_at,
                    record.finished_at, record.state, record.exit_code, record.signal,
                    record.stdout, record.stderr, record.lossy, record.stdout_lossy,
                    record.stderr_lossy, record.stdout_truncated, record.stderr_truncated,
                ],
            ).map_err(|error| error.to_string())?;
            if changed == 0 {
                // The conflict target exists and is terminal. Admission records
                // are always `running`, so a zero-row write there would hide a
                // refused id behind a silently unchanged row.
                return match prior {
                    Some(state) if record.state == "running" => Err(format!(
                        "execution {} is already recorded as {state}; refusing to reuse the id",
                        record.id
                    )),
                    Some(_) => Ok(Save::AlreadyTerminal),
                    None => Err(format!(
                        "execution {} vanished during its history write",
                        record.id
                    )),
                };
            }
            // The counters advance with the row they count, in one transaction:
            // an observation never reads a tally that history has moved past.
            let (exited, killed, failed) = outcome_delta(&record.state);
            let tracked = transaction
                .execute(
                    "UPDATE counters SET rows = rows + ?1, exited = exited + ?2,
                       killed = killed + ?3, failed = failed + ?4
                     WHERE id = 1",
                    params![i64::from(prior.is_none()), exited, killed, failed],
                )
                .map_err(|error| error.to_string())?;
            if tracked == 0 {
                return Err("history counter row is missing".to_string());
            }
            transaction.commit().map_err(|error| error.to_string())?;
            Ok(Save::Applied)
        })();
        let mut health = self
            .write_health
            .lock()
            .map_err(|error| error.to_string())?;
        health.error = result.as_ref().err().cloned();
        result
    }

    /// State-relevant facts of one row, without loading its output.
    pub fn facts(&self, id: &str) -> Result<Option<Facts>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let mut statement = connection
            .prepare("SELECT state, exit_code, signal, finished_at FROM executions WHERE id = ?1")
            .map_err(|error| error.to_string())?;
        let mut rows = statement
            .query(params![id])
            .map_err(|error| error.to_string())?;
        let Some(row) = rows.next().map_err(|error| error.to_string())? else {
            return Ok(None);
        };
        Ok(Some(Facts {
            state: row.get(0).map_err(|error| error.to_string())?,
            exit_code: row.get(1).map_err(|error| error.to_string())?,
            signal: row.get(2).map_err(|error| error.to_string())?,
            finished_at: row.get(3).map_err(|error| error.to_string())?,
        }))
    }

    /// Every row still recorded as `running`; startup reconciles them against
    /// the state directory.
    pub fn running_ids(&self) -> Result<Vec<String>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let mut statement = connection
            .prepare("SELECT id FROM executions WHERE state = 'running'")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        let mut ids = Vec::new();
        for id in rows {
            ids.push(id.map_err(|error| error.to_string())?);
        }
        Ok(ids)
    }

    /// Advance a `running` row to `lost`. A terminal row is never touched.
    pub fn mark_lost(&self, id: &str, at_ms: u64) -> Result<(), String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let transaction = connection
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let changed = transaction
            .execute(
                "UPDATE executions SET state = 'lost', finished_at = ?2
                 WHERE id = ?1 AND state = 'running'",
                params![id, at_ms as i64],
            )
            .map_err(|error| error.to_string())?;
        if changed > 0 {
            let tracked = transaction
                .execute("UPDATE counters SET failed = failed + 1 WHERE id = 1", [])
                .map_err(|error| error.to_string())?;
            if tracked == 0 {
                return Err("history counter row is missing".to_string());
            }
        }
        transaction.commit().map_err(|error| error.to_string())
    }

    /// Writer availability and the last write failure (cleared by a successful save).
    /// A read-only hub store intentionally reports historyWritable=false.
    pub fn health(&self) -> Value {
        match self.write_health.lock() {
            Ok(health) => json!({
                "historyWritable": health.writable && health.error.is_none(),
                "historyError": health.error,
            }),
            Err(error) => json!({"historyWritable": false, "historyError": error.to_string()}),
        }
    }

    /// Counts by outcome, derived from history rather than memory.
    ///
    /// The answer is the counter row every write maintains, so its cost does not
    /// depend on how much history has accumulated. A history that predates the
    /// row and is opened read-only answers by counting its rows.
    pub fn counts(&self) -> Result<Counts, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        if self.counters {
            let tracked: Option<Counts> = connection
                .query_row(
                    "SELECT rows, exited, killed, failed FROM counters WHERE id = 1",
                    [],
                    |row| {
                        Ok(Counts {
                            rows: row.get::<_, i64>(0)? as u64,
                            exited: row.get::<_, i64>(1)? as u64,
                            killed: row.get::<_, i64>(2)? as u64,
                            failed: row.get::<_, i64>(3)? as u64,
                        })
                    },
                )
                .optional()
                .map_err(|error| error.to_string())?;
            if let Some(counts) = tracked {
                return Ok(counts);
            }
        }
        count_rows(&connection)
    }

    pub fn count(&self) -> Result<i64, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .query_row("SELECT COUNT(*) FROM executions", [], |row| row.get(0))
            .map_err(|error| error.to_string())
    }

    /// At most 50 summaries and 256 KiB serialized as a JSON array. Each row
    /// has a 5 KiB budget; oversize metadata becomes an explicit error row,
    /// never a dropped execution. Huge IDs use a 128-character prefix with
    /// idTruncated=true; their full identity remains available in the database.
    /// SQL bounds metadata before loading it and never selects output blobs.
    pub fn recent(&self, limit: usize) -> Result<Vec<Value>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let query = format!(
            "SELECT
                CASE WHEN length(CAST(id AS BLOB)) <= 512 THEN id ELSE substr(id,1,128) END,
                CASE WHEN length(CAST(argv AS BLOB)) <= 65536 THEN argv ELSE NULL END,
                CASE WHEN length(CAST(cwd AS BLOB)) <= 8192 THEN cwd ELSE NULL END,
                started_at, finished_at, substr(state,1,64), exit_code, signal, lossy,
                {}, length(CAST(id AS BLOB)) > 512,
                length(CAST(state AS BLOB)) > 64
             FROM executions ORDER BY started_at DESC, id DESC LIMIT ?1",
            self.flag_projection(),
        );
        let mut statement = connection
            .prepare(&query)
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(params![limit.min(MAX_RECENT_ROWS) as i64], |row| {
                let id: String = row.get(0)?;
                let argv: Option<String> = row.get(1)?;
                let cwd: Option<String> = row.get(2)?;
                let state: String = row.get(5)?;
                let id_truncated: bool = row.get(13)?;
                let state_truncated: bool = row.get(14)?;
                let error_row = |error: &str| {
                    json!({
                        "id": id, "state": state, "error": error,
                        "idTruncated": id_truncated,
                    })
                };
                if id_truncated || state_truncated || argv.is_none() || cwd.is_none() {
                    return Ok(error_row("history summary metadata exceeds size limit"));
                }
                let argv = match parse_argv(argv.as_deref().unwrap_or_default()) {
                    Ok(argv) => argv,
                    Err(error) => return Ok(error_row(&error)),
                };
                let summary = document(row, argv, cwd.unwrap_or_default())?;
                if summary.to_string().len() > SUMMARY_BYTES {
                    Ok(error_row("history summary exceeds 5 KiB size limit"))
                } else {
                    Ok(summary)
                }
            })
            .map_err(|error| error.to_string())?;
        // Fifty 5 KiB rows plus commas/brackets fit under the total budget.
        let mut summaries = Vec::new();
        let mut bytes = 2;
        for row in rows {
            let row = row.map_err(|error| error.to_string())?;
            bytes += row.to_string().len() + usize::from(!summaries.is_empty());
            if bytes > RECENT_BYTES {
                return Err("history summaries exceeded byte budget".to_string());
            }
            summaries.push(row);
        }
        Ok(summaries)
    }

    /// Primary-key detail lookup: the only history query that loads output.
    pub fn detail(&self, id: &str) -> Result<Option<Value>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let query = format!(
            "SELECT id, argv, cwd, started_at, finished_at, state, exit_code, signal,
             lossy, {}, stdout, stderr FROM executions WHERE id = ?1",
            self.flag_projection(),
        );
        let mut statement = connection
            .prepare(&query)
            .map_err(|error| error.to_string())?;
        let mut rows = statement
            .query(params![id])
            .map_err(|error| error.to_string())?;
        let Some(row) = rows.next().map_err(|error| error.to_string())? else {
            return Ok(None);
        };
        let argv: String = row.get(1).map_err(|error| error.to_string())?;
        let argv = match parse_argv(&argv) {
            Ok(argv) => argv,
            Err(error) => {
                return Ok(Some(json!({
                    "id": row.get::<_, String>(0).map_err(|error| error.to_string())?,
                    "state": row.get::<_, String>(5).map_err(|error| error.to_string())?,
                    "error": error,
                })))
            }
        };
        let cwd = row.get(2).map_err(|error| error.to_string())?;
        let mut value = document(row, argv, cwd).map_err(|error| error.to_string())?;
        value["stdout"] = Value::String(row.get(13).map_err(|error| error.to_string())?);
        value["stderr"] = Value::String(row.get(14).map_err(|error| error.to_string())?);
        Ok(Some(value))
    }

    /// Insert or update one supervisor-plane row.
    ///
    /// The state machine is one-way for terminal rows: once a row reaches
    /// `exited`, `killed`, or `lost`, later writes are ignored so a retried
    /// settlement cannot regress a finished run. Non-terminal rows are
    /// replaced wholesale, which is how `starting` advances to `running` and
    /// how reconciliation refreshes offsets and process identity.
    pub fn save_sup_run(&self, row: SupRunRow) -> Result<(), String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .execute(
                "INSERT INTO sup_runs
                 (id, host, host_json, carrier, cmd, cwd, root, pid, start_ticks,
                  out_offset, err_offset, started_at, finished_at, state, exit_code,
                  signal, timed_out, keep, stdout, stderr, owner, job_ref)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                         ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)
                 ON CONFLICT(id) DO UPDATE SET
                   host=excluded.host, host_json=excluded.host_json,
                   carrier=excluded.carrier, cmd=excluded.cmd, cwd=excluded.cwd,
                   root=excluded.root, pid=excluded.pid,
                   start_ticks=excluded.start_ticks,
                   out_offset=excluded.out_offset, err_offset=excluded.err_offset,
                   started_at=excluded.started_at, finished_at=excluded.finished_at,
                   state=excluded.state, exit_code=excluded.exit_code,
                   signal=excluded.signal, timed_out=excluded.timed_out,
                   keep=excluded.keep, stdout=excluded.stdout, stderr=excluded.stderr,
                   owner=CASE WHEN excluded.owner <> '' THEN excluded.owner ELSE sup_runs.owner END,
                   job_ref=CASE WHEN excluded.job_ref <> '' THEN excluded.job_ref ELSE sup_runs.job_ref END
                 WHERE sup_runs.state IN ('starting', 'running')",
                params![
                    row.id,
                    row.host,
                    row.host_json,
                    row.carrier,
                    row.cmd,
                    row.cwd,
                    row.root,
                    row.pid,
                    row.start_ticks,
                    row.out_offset,
                    row.err_offset,
                    row.started_at,
                    row.finished_at,
                    row.state,
                    row.exit_code,
                    row.signal,
                    row.timed_out,
                    row.keep,
                    row.stdout,
                    row.stderr,
                    row.owner,
                    row.job_ref,
                ],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    /// One supervisor-plane row by its run id.
    pub fn sup_get(&self, id: &str) -> Result<Option<SupRunRow>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        if !has_sup_table(&connection)? {
            return Ok(None);
        }
        connection
            .query_row(
                "SELECT id, host, host_json, carrier, cmd, cwd, root, pid, start_ticks,
                        out_offset, err_offset, started_at, finished_at, state,
                        exit_code, signal, timed_out, keep, stdout, stderr, owner, job_ref
                 FROM sup_runs WHERE id = ?1",
                params![id],
                sup_run_row,
            )
            .optional()
            .map_err(|error| error.to_string())
    }

    /// Every supervisor-plane row, optionally narrowed by owner and liveness.
    ///
    /// `owner` is the caller's opaque session id: `Some("")` selects the runs
    /// nobody claimed, which is how a host lists work it must not adopt.
    pub fn sup_list(&self, owner: Option<&str>, live_only: bool) -> Result<Vec<SupRunRow>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        if !has_sup_table(&connection)? {
            return Ok(Vec::new());
        }
        let mut sql = String::from(
            "SELECT id, host, host_json, carrier, cmd, cwd, root, pid, start_ticks,
                    out_offset, err_offset, started_at, finished_at, state,
                    exit_code, signal, timed_out, keep, stdout, stderr, owner, job_ref
             FROM sup_runs",
        );
        let mut filters = Vec::new();
        if owner.is_some() {
            filters.push("owner = ?1".to_string());
        }
        if live_only {
            filters.push("state IN ('starting', 'running')".to_string());
        }
        if !filters.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&filters.join(" AND "));
        }
        sql.push_str(" ORDER BY started_at DESC, id DESC");
        let mut statement = connection
            .prepare(&sql)
            .map_err(|error| error.to_string())?;
        let mut rows = match owner {
            Some(value) => statement.query(params![value]),
            None => statement.query([]),
        }
        .map_err(|error| error.to_string())?;
        let mut runs = Vec::new();
        while let Some(row) = rows.next().map_err(|error| error.to_string())? {
            runs.push(sup_run_row(row).map_err(|error| error.to_string())?);
        }
        Ok(runs)
    }

    /// Record which session owns a run and which job already claims it.
    ///
    /// Empty strings are ignored so a replayed attach cannot clear a claim.
    pub fn sup_claim(&self, id: &str, owner: &str, job_ref: &str) -> Result<bool, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        if !has_sup_table(&connection)? {
            return Ok(false);
        }
        let changed = connection
            .execute(
                "UPDATE sup_runs SET
                   owner = CASE WHEN ?2 <> '' THEN ?2 ELSE owner END,
                   job_ref = CASE WHEN ?3 <> '' THEN ?3 ELSE job_ref END
                 WHERE id = ?1",
                params![id, owner, job_ref],
            )
            .map_err(|error| error.to_string())?;
        Ok(changed > 0)
    }

    /// Rows a restarted service must reconcile: `starting` and `running`.
    ///
    /// A missing `sup_runs` table (a history from before the supervisor plane)
    /// reads as no rows instead of an error, so opening old history stays
    /// possible.
    pub fn sup_running(&self) -> Result<Vec<SupRunRow>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        if !has_sup_table(&connection)? {
            return Ok(Vec::new());
        }
        let mut statement = connection
            .prepare(
                "SELECT id, host, host_json, carrier, cmd, cwd, root, pid, start_ticks,
                        out_offset, err_offset, started_at, finished_at, state,
                        exit_code, signal, timed_out, keep, stdout, stderr,
                        owner, job_ref
                 FROM sup_runs WHERE state IN ('starting', 'running')
                 ORDER BY started_at ASC, id ASC",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], sup_run_row)
            .map_err(|error| error.to_string())?;
        let mut runs = Vec::new();
        for row in rows {
            runs.push(row.map_err(|error| error.to_string())?);
        }
        Ok(runs)
    }

    /// Settle one non-terminal supervisor row.
    ///
    /// Only `starting` and `running` rows are updated; a repeated or late
    /// settlement leaves a terminal row alone. `state` must be terminal.
    pub fn sup_finish(
        &self,
        id: &str,
        state: &str,
        exit_code: Option<i64>,
        signal: Option<&str>,
        timed_out: bool,
        stdout: &str,
        stderr: &str,
        finished_at: i64,
    ) -> Result<(), String> {
        if !matches!(state, "exited" | "killed" | "lost") {
            return Err(format!(
                "sup_finish requires a terminal state, not {state:?}"
            ));
        }
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .execute(
                "UPDATE sup_runs
                 SET state = ?2, exit_code = ?3, signal = ?4, timed_out = ?5,
                     stdout = ?6, stderr = ?7, finished_at = ?8
                 WHERE id = ?1 AND state IN ('starting', 'running')",
                params![
                    id,
                    state,
                    exit_code,
                    signal,
                    timed_out,
                    stdout,
                    stderr,
                    finished_at
                ],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    /// Update the resume offsets of one row.
    ///
    /// Offsets are readable after a row settles too (a final drain advances
    /// them), so this is not restricted to non-terminal rows. They are
    /// high-water marks: a repeated read from an older offset must not move
    /// the cursor backwards.
    pub fn update_sup_offsets(
        &self,
        id: &str,
        out_offset: i64,
        err_offset: i64,
    ) -> Result<(), String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .execute(
                "UPDATE sup_runs
                 SET out_offset = MAX(out_offset, ?2), err_offset = MAX(err_offset, ?3)
                 WHERE id = ?1",
                params![id, out_offset, err_offset],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    /// Newest supervisor-plane summaries, without captured output.
    ///
    /// Field names match the local history summaries so the dashboard can
    /// merge both sources. `cmd` is converted to `argv` (a JSON array when
    /// present, otherwise the command text as the sole element).
    pub fn sup_recent(&self, limit: usize) -> Result<Vec<Value>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        if !has_sup_table(&connection)? {
            return Ok(Vec::new());
        }
        let mut statement = connection
            .prepare(
                "SELECT id, cmd, cwd, host, carrier, state, exit_code, signal,
                        started_at, finished_at, timed_out
                 FROM sup_runs ORDER BY started_at DESC, id DESC LIMIT ?1",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(params![limit as i64], |row| {
                let cmd: String = row.get(1)?;
                let argv = sup_argv(&cmd);
                sup_summary(row, argv)
            })
            .map_err(|error| error.to_string())?;
        let mut summaries = Vec::new();
        for row in rows {
            summaries.push(row.map_err(|error| error.to_string())?);
        }
        Ok(summaries)
    }

    /// Primary-key detail lookup for one supervisor-plane row, with output.
    pub fn sup_detail(&self, id: &str) -> Result<Option<Value>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        if !has_sup_table(&connection)? {
            return Ok(None);
        }
        let mut statement = connection
            .prepare(
                "SELECT id, cmd, cwd, host, carrier, state, exit_code, signal,
                        started_at, finished_at, timed_out, stdout, stderr
                 FROM sup_runs WHERE id = ?1",
            )
            .map_err(|error| error.to_string())?;
        let mut rows = statement
            .query(params![id])
            .map_err(|error| error.to_string())?;
        let Some(row) = rows.next().map_err(|error| error.to_string())? else {
            return Ok(None);
        };
        let cmd: String = row.get(1).map_err(|error| error.to_string())?;
        let mut detail = sup_summary(row, sup_argv(&cmd)).map_err(|error| error.to_string())?;
        detail["stdout"] = Value::String(row.get(11).map_err(|error| error.to_string())?);
        detail["stderr"] = Value::String(row.get(12).map_err(|error| error.to_string())?);
        Ok(Some(detail))
    }

    /// Number of supervisor-plane rows; `0` when the table does not exist.
    pub fn sup_count(&self) -> Result<i64, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        if !has_sup_table(&connection)? {
            return Ok(0);
        }
        connection
            .query_row("SELECT COUNT(*) FROM sup_runs", [], |row| row.get(0))
            .map_err(|error| error.to_string())
    }

    fn flag_projection(&self) -> &'static str {
        if self.per_stream_flags {
            "stdout_lossy, stderr_lossy, stdout_truncated, stderr_truncated"
        } else {
            // Legacy rows retain aggregate lossiness; individual facts were
            // not recorded, matching the migration's default values.
            "0, 0, 0, 0"
        }
    }
}

/// The one-row tally the counter row is initialized from.
const COUNTS_FROM_HISTORY: &str = "INSERT INTO counters (id, rows, exited, killed, failed)
    SELECT 1, COUNT(*),
        COALESCE(SUM(state = 'exited'), 0),
        COALESCE(SUM(state = 'killed'), 0),
        COALESCE(SUM(state IN ('failed', 'lost')), 0)
    FROM executions";

/// What one terminal state adds to the counter row.
fn outcome_delta(state: &str) -> (i64, i64, i64) {
    match state {
        "exited" => (1, 0, 0),
        "killed" => (0, 1, 0),
        "failed" | "lost" => (0, 0, 1),
        _ => (0, 0, 0),
    }
}

/// Count the rows themselves; the answer for a history without a counter row.
fn count_rows(connection: &Connection) -> Result<Counts, String> {
    connection
        .query_row(
            "SELECT COUNT(*),
                COALESCE(SUM(state = 'exited'), 0),
                COALESCE(SUM(state = 'killed'), 0),
                COALESCE(SUM(state IN ('failed', 'lost')), 0)
             FROM executions",
            [],
            |row| {
                Ok(Counts {
                    rows: row.get::<_, i64>(0)? as u64,
                    exited: row.get::<_, i64>(1)? as u64,
                    killed: row.get::<_, i64>(2)? as u64,
                    failed: row.get::<_, i64>(3)? as u64,
                })
            },
        )
        .map_err(|error| error.to_string())
}

/// Column names of `sup_runs`, for guards that add a column to an old history.
fn sup_columns(connection: &Connection) -> rusqlite::Result<Vec<String>> {
    if !has_sup_table(connection).map_err(|error| rusqlite::Error::InvalidParameterName(error))? {
        return Ok(Vec::new());
    }
    let mut statement = connection.prepare("PRAGMA table_info(sup_runs)")?;
    let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
    let mut names = Vec::new();
    for row in rows {
        names.push(row?);
    }
    Ok(names)
}

fn has_sup_table(connection: &Connection) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS(
                SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sup_runs'
             )",
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())
}

fn sup_run_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SupRunRow> {
    Ok(SupRunRow {
        id: row.get(0)?,
        host: row.get(1)?,
        host_json: row.get(2)?,
        carrier: row.get(3)?,
        cmd: row.get(4)?,
        cwd: row.get(5)?,
        root: row.get(6)?,
        pid: row.get(7)?,
        start_ticks: row.get(8)?,
        out_offset: row.get(9)?,
        err_offset: row.get(10)?,
        started_at: row.get(11)?,
        finished_at: row.get(12)?,
        state: row.get(13)?,
        exit_code: row.get(14)?,
        signal: row.get(15)?,
        timed_out: row.get(16)?,
        keep: row.get(17)?,
        stdout: row.get(18)?,
        stderr: row.get(19)?,
        owner: row.get(20)?,
        job_ref: row.get(21)?,
    })
}

/// Interpret `cmd` as a JSON argv array when it is one, and as command text
/// otherwise. `sup` stores a script body, while an explicit argv list is the
/// more precise summary when the caller had one.
fn sup_argv(cmd: &str) -> Vec<String> {
    if cmd.trim_start().starts_with('[') {
        if let Ok(argv) = serde_json::from_str::<Vec<String>>(cmd) {
            if !argv.is_empty() {
                return argv;
            }
        }
    }
    vec![cmd.to_string()]
}

/// Shared summary layout for supervisor rows; the detail query selects output
/// as columns 11 and 12 after this prefix.
fn sup_summary(row: &rusqlite::Row<'_>, argv: Vec<String>) -> rusqlite::Result<Value> {
    let started_at: i64 = row.get(8)?;
    let finished_at: Option<i64> = row.get(9)?;
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "command": argv.first().cloned(),
        "argv": argv,
        "cwd": row.get::<_, Option<String>>(2)?,
        "host": row.get::<_, String>(3)?,
        "carrier": row.get::<_, String>(4)?,
        "state": row.get::<_, String>(5)?,
        "exitCode": row.get::<_, Option<i64>>(6)?,
        "signal": row.get::<_, Option<String>>(7)?,
        "startedAtMs": started_at,
        "finishedAtMs": finished_at,
        "durationMs": finished_at.map(|end| end.saturating_sub(started_at).max(0)),
        "timedOut": row.get::<_, bool>(10)?,
    }))
}

fn has_counters(connection: &Connection) -> rusqlite::Result<bool> {
    let mut statement = connection
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'counters'")?;
    let mut rows = statement.query([])?;
    let present = rows.next()?.is_some();
    Ok(present)
}

fn stream_columns(connection: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut statement = connection.prepare("PRAGMA table_info(executions)")?;
    let names = statement.query_map([], |row| row.get::<_, String>(1))?;
    let mut columns = Vec::new();
    for name in names {
        let name = name?;
        if [
            "stdout_lossy",
            "stderr_lossy",
            "stdout_truncated",
            "stderr_truncated",
        ]
        .contains(&name.as_str())
        {
            columns.push(name);
        }
    }
    Ok(columns)
}

fn parse_argv(argv: &str) -> Result<Vec<String>, String> {
    serde_json::from_str::<Vec<String>>(argv)
        .map_err(|_| "malformed history argv: expected JSON array of strings".to_string())
}

/// Shared column layout for summaries and details, without output fields.
fn document(row: &rusqlite::Row<'_>, argv: Vec<String>, cwd: String) -> rusqlite::Result<Value> {
    let started_at: i64 = row.get(3)?;
    let finished_at: Option<i64> = row.get(4)?;
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "command": argv.first(),
        "argv": argv,
        "cwd": cwd,
        "state": row.get::<_, String>(5)?,
        "exitCode": row.get::<_, Option<i64>>(6)?,
        "signal": row.get::<_, Option<i64>>(7)?,
        "startedAtMs": started_at,
        "finishedAtMs": finished_at,
        "durationMs": finished_at.map(|end| end.saturating_sub(started_at).max(0)),
        "ageMs": 0,
        "lossy": row.get::<_, bool>(8)?,
        "stdoutLossy": row.get::<_, bool>(9)?,
        "stderrLossy": row.get::<_, bool>(10)?,
        "stdoutTruncated": row.get::<_, bool>(11)?,
        "stderrTruncated": row.get::<_, bool>(12)?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct DatabasePath(std::path::PathBuf);

    impl DatabasePath {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .join(".task-tmp")
                .join(format!(
                    "store-test-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
            std::fs::create_dir_all(&dir).expect("create fixture directory");
            Self(dir.join("history.sqlite"))
        }
    }

    impl Drop for DatabasePath {
        fn drop(&mut self) {
            std::fs::remove_dir_all(self.0.parent().unwrap()).expect("remove fixture directory");
        }
    }

    fn record(id: &str) -> Record {
        Record {
            id: id.to_string(),
            argv: "[\"bash\",\"-c\",\"echo hi\"]".to_string(),
            cwd: "/tmp".to_string(),
            started_at: 1000,
            finished_at: Some(1005),
            state: "exited".to_string(),
            exit_code: Some(0),
            signal: None,
            stdout: "hi\n".to_string(),
            stderr: "warning\n".to_string(),
            lossy: false,
            stdout_lossy: false,
            stderr_lossy: false,
            stdout_truncated: false,
            stderr_truncated: false,
        }
    }

    fn counts(rows: u64, exited: u64, killed: u64, failed: u64) -> Counts {
        Counts {
            rows,
            exited,
            killed,
            failed,
        }
    }

    fn running(id: &str) -> Record {
        let mut record = record(id);
        record.state = "running".to_string();
        record.finished_at = None;
        record.exit_code = None;
        record
    }

    #[test]
    fn counts_advance_with_every_write() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();
        assert_eq!(store.counts().unwrap(), counts(0, 0, 0, 0));

        store.save(&running("live")).unwrap();
        assert_eq!(
            store.counts().unwrap(),
            counts(1, 0, 0, 0),
            "a live execution counts as a row"
        );
        store.save(&record("live")).unwrap();
        assert_eq!(
            store.counts().unwrap(),
            counts(1, 1, 0, 0),
            "leaving running advances the outcome, not the row count"
        );

        // A row born terminal (a spawn failure recorded before any pid) counts
        // on insert; a killed row lands in its own bucket.
        store.save(&record("born-terminal")).unwrap();
        let mut killed = record("stopped");
        killed.state = "killed".to_string();
        killed.signal = Some(9);
        killed.exit_code = None;
        store.save(&killed).unwrap();
        assert_eq!(store.counts().unwrap(), counts(3, 2, 1, 0));

        store.save(&running("lost-later")).unwrap();
        store.mark_lost("lost-later", 2_000).unwrap();
        assert_eq!(
            store.counts().unwrap(),
            counts(4, 2, 1, 1),
            "a lost execution counts as failed"
        );

        // A repeated terminal write and a refused reuse change nothing.
        assert_eq!(store.save(&record("live")).unwrap(), Save::AlreadyTerminal);
        assert!(store.save(&running("live")).is_err());
        assert!(store.mark_lost("live", 3_000).is_ok());
        assert_eq!(store.counts().unwrap(), counts(4, 2, 1, 1));
    }

    #[test]
    fn counters_are_rebuilt_when_a_history_has_none() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();
        store.save(&record("older")).unwrap();
        store.save(&running("older-live")).unwrap();
        drop(store);
        // What an executor without counter maintenance left behind.
        let connection = Connection::open(&path.0).unwrap();
        connection.execute_batch("DROP TABLE counters").unwrap();
        drop(connection);

        let store = Store::open(&path.0).unwrap();
        assert_eq!(
            store.counts().unwrap(),
            counts(2, 1, 0, 0),
            "the counter row is derived from the rows already stored"
        );
        store.save(&record("newer")).unwrap();
        assert_eq!(store.counts().unwrap(), counts(3, 2, 0, 0));
    }

    #[test]
    fn a_read_only_history_without_counters_counts_its_rows() {
        let path = DatabasePath::new();
        let legacy = Connection::open(&path.0).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE executions (
                    id TEXT PRIMARY KEY, argv TEXT NOT NULL, cwd TEXT NOT NULL,
                    started_at INTEGER NOT NULL, finished_at INTEGER, state TEXT NOT NULL,
                    exit_code INTEGER, signal INTEGER, stdout TEXT NOT NULL,
                    stderr TEXT NOT NULL, lossy INTEGER NOT NULL
                 );
                 INSERT INTO executions VALUES
                    ('one', '[\"echo\"]', '/', 1, 2, 'exited', 0, NULL, '', '', 0),
                    ('two', '[\"echo\"]', '/', 3, NULL, 'running', NULL, NULL, '', '', 0),
                    ('three', '[\"echo\"]', '/', 4, 5, 'lost', NULL, NULL, '', '', 0);",
            )
            .unwrap();
        drop(legacy);
        let store = Store::open_read_only(&path.0).unwrap();
        assert_eq!(store.counts().unwrap(), counts(3, 1, 0, 1));
    }

    #[test]
    fn read_only_save_failure_is_reported() {
        let path = DatabasePath::new();
        let writer = Store::open(&path.0).expect("open writer");
        writer.save(&record("existing")).expect("initial save");
        let reader = Store::open_read_only(&path.0).expect("open reader");
        assert!(reader.save(&record("rejected")).is_err());
        assert_eq!(reader.health()["historyWritable"], false);
        assert!(reader.health()["historyError"].is_string());
        assert_eq!(writer.count().unwrap(), 1);
    }

    #[test]
    fn stream_flags_persist_and_output_is_detail_only() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();
        let mut execution = record("flags");
        execution.lossy = true;
        execution.stdout_lossy = true;
        execution.stderr_truncated = true;
        store.save(&execution).unwrap();
        let detail = store.detail("flags").unwrap().unwrap();
        assert_eq!(detail["stdoutLossy"], true);
        assert_eq!(detail["stderrLossy"], false);
        assert_eq!(detail["stdoutTruncated"], false);
        assert_eq!(detail["stderrTruncated"], true);
        assert_eq!(detail["lossy"], true);
        assert_eq!(detail["stdout"], "hi\n");
        assert_eq!(detail["stderr"], "warning\n");
        assert!(store.detail("missing").unwrap().is_none());
        let recent = store.recent(50).unwrap();
        assert!(recent[0].get("stdout").is_none());
        assert!(recent[0].get("stderr").is_none());
        assert_eq!(recent[0]["stderrTruncated"], true);
    }

    #[test]
    fn malformed_argv_is_counted_and_explicit() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();
        for (index, argv) in ["not json", "{}", "[1]", "[\"ok\",null]"]
            .iter()
            .enumerate()
        {
            let mut execution = record(&format!("bad-{index}"));
            execution.argv = argv.to_string();
            store.save(&execution).unwrap();
        }
        assert_eq!(store.count().unwrap(), 4);
        let recent = store.recent(50).unwrap();
        assert_eq!(recent.len(), 4);
        for row in recent {
            assert!(row["error"].as_str().unwrap().contains("argv"));
            assert!(row.get("argv").is_none());
            assert!(
                store.detail(row["id"].as_str().unwrap()).unwrap().unwrap()["error"].is_string()
            );
        }
    }

    #[test]
    fn summaries_bound_large_metadata_without_dropping_rows() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();
        for index in 0..55 {
            let mut execution = record(&format!("exec-{index}"));
            execution.argv = serde_json::to_string(&vec!["x".repeat(70000)]).unwrap();
            execution.cwd = "y".repeat(10000);
            execution.stdout = "z".repeat(100000);
            store.save(&execution).unwrap();
        }
        let mut huge_id = record(&"界".repeat(2000));
        huge_id.started_at = 2000;
        store.save(&huge_id).unwrap();
        let summaries = store.recent(usize::MAX).unwrap();
        assert_eq!(summaries.len(), 50);
        assert!(serde_json::to_vec(&summaries).unwrap().len() <= RECENT_BYTES);
        assert_eq!(summaries[0]["idTruncated"], true);
        assert!(summaries.iter().all(|row| row["error"].is_string()));
        assert!(summaries.iter().all(|row| row.get("stdout").is_none()));
        assert_eq!(store.count().unwrap(), 56);
    }

    #[test]
    fn a_terminal_row_cannot_be_reused_by_a_new_admission() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();
        store.save(&record("reused")).unwrap();
        let mut running = record("reused");
        running.state = "running".to_string();
        running.finished_at = None;
        running.exit_code = None;
        let error = store
            .save(&running)
            .expect_err("a terminal row must refuse a new admission");
        assert!(error.contains("already recorded"), "{error}");
        assert_eq!(store.detail("reused").unwrap().unwrap()["state"], "exited");
        // Re-saving the same terminal facts stays a no-op, not an error.
        assert_eq!(
            store.save(&record("reused")).unwrap(),
            Save::AlreadyTerminal
        );
    }

    #[test]
    fn legacy_migration_preserves_running_rows_and_output() {
        let path = DatabasePath::new();
        let legacy = Connection::open(&path.0).unwrap();
        legacy.execute_batch(
            "CREATE TABLE executions (
                id TEXT PRIMARY KEY, argv TEXT NOT NULL, cwd TEXT NOT NULL,
                started_at INTEGER NOT NULL, finished_at INTEGER, state TEXT NOT NULL,
                exit_code INTEGER, signal INTEGER, stdout TEXT NOT NULL,
                stderr TEXT NOT NULL, lossy INTEGER NOT NULL
             );
             INSERT INTO executions VALUES
                ('legacy', '[\"echo\"]', '/', 1000, NULL, 'running', NULL, NULL, 'old output', '', 1);"
        ).unwrap();
        drop(legacy);
        let reader = Store::open_read_only(&path.0).unwrap();
        assert_eq!(reader.recent(50).unwrap()[0]["state"], "running");
        drop(reader);
        let store = Store::open(&path.0).unwrap();
        let detail = store.detail("legacy").unwrap().unwrap();
        assert_eq!(detail["state"], "running");
        assert_eq!(detail["finishedAtMs"], Value::Null);
        assert_eq!(detail["stdout"], "old output");
        assert_eq!(detail["lossy"], true);
        assert_eq!(detail["stdoutLossy"], false);
        assert_eq!(store.count().unwrap(), 1);
        store.save(&record("new")).unwrap();
        assert_eq!(store.count().unwrap(), 2);
    }

    fn sup_row(id: &str) -> SupRunRow {
        SupRunRow {
            id: id.to_string(),
            host: "local".to_string(),
            host_json: "{}".to_string(),
            carrier: "sup".to_string(),
            cmd: "[\"bash\",\"-c\",\"echo hi\"]".to_string(),
            cwd: Some("/tmp".to_string()),
            root: "/var/lib/dsh-shellout".to_string(),
            pid: Some(4242),
            start_ticks: Some("1000".to_string()),
            out_offset: 0,
            err_offset: 0,
            started_at: 1_000,
            finished_at: None,
            state: "starting".to_string(),
            exit_code: None,
            signal: None,
            timed_out: false,
            keep: false,
            stdout: String::new(),
            stderr: String::new(),
            owner: String::new(),
            job_ref: String::new(),
        }
    }

    #[test]
    fn sup_columns_are_added_to_an_index_written_before_they_existed() {
        let path = DatabasePath::new();
        // A history from before the adoption work: the table exists without
        // the two caller-written columns.
        {
            let connection = Connection::open(&path.0).unwrap();
            connection
                .execute_batch(
                    "CREATE TABLE sup_runs (
                        id TEXT PRIMARY KEY,
                        host TEXT NOT NULL,
                        host_json TEXT NOT NULL DEFAULT '',
                        carrier TEXT NOT NULL,
                        cmd TEXT NOT NULL,
                        cwd TEXT,
                        root TEXT NOT NULL,
                        pid INTEGER,
                        start_ticks TEXT,
                        out_offset INTEGER NOT NULL DEFAULT 0,
                        err_offset INTEGER NOT NULL DEFAULT 0,
                        started_at INTEGER NOT NULL,
                        finished_at INTEGER,
                        state TEXT NOT NULL,
                        exit_code INTEGER,
                        signal TEXT,
                        timed_out INTEGER NOT NULL DEFAULT 0,
                        keep INTEGER NOT NULL DEFAULT 0,
                        stdout TEXT NOT NULL DEFAULT '',
                        stderr TEXT NOT NULL DEFAULT ''
                    );
                    INSERT INTO sup_runs (id, host, carrier, cmd, root, started_at, state)
                    VALUES ('old-1', 'local', 'sup', 'echo hi', '/tmp', 1000, 'running');",
                )
                .unwrap();
        }
        let store = Store::open(&path.0).unwrap();
        let rows = store.sup_list(None, false).unwrap();
        assert_eq!(rows.len(), 1, "an old row survives the migration");
        assert_eq!(rows[0].id, "old-1");
        assert_eq!(rows[0].owner, "", "an unclaimed old row has no owner");
        assert_eq!(rows[0].job_ref, "");
        // Reopening applies nothing twice.
        let reopened = Store::open(&path.0).unwrap();
        assert_eq!(reopened.sup_list(None, false).unwrap().len(), 1);
    }

    #[test]
    fn sup_list_filters_by_owner_and_liveness_and_claim_is_idempotent() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();

        let mut claimed = sup_row("run-claimed");
        claimed.owner = "session-a".to_string();
        claimed.job_ref = "bash-1".to_string();
        store.save_sup_run(claimed).unwrap();

        let mut other = sup_row("run-other");
        other.owner = "session-b".to_string();
        store.save_sup_run(other).unwrap();

        let mut finished = sup_row("run-finished");
        finished.owner = "session-a".to_string();
        finished.state = "exited".to_string();
        store.save_sup_run(finished).unwrap();
        store
            .sup_finish(
                "run-finished",
                "exited",
                Some(0),
                None,
                false,
                "",
                "",
                2_000,
            )
            .unwrap();

        // Live rows for one owner: the settled one is not part of that set.
        let live = store.sup_list(Some("session-a"), true).unwrap();
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].id, "run-claimed");
        assert_eq!(live[0].job_ref, "bash-1");

        // Everything for one owner, live or settled.
        assert_eq!(store.sup_list(Some("session-a"), false).unwrap().len(), 2);
        // The unclaimed set is how a host lists what it must not adopt.
        assert_eq!(store.sup_list(Some(""), false).unwrap().len(), 0);
        assert_eq!(store.sup_list(None, false).unwrap().len(), 3);

        // A replay cannot clear a claim with empty strings.
        assert!(store.sup_claim("run-claimed", "", "").unwrap());
        let kept = store.sup_list(Some("session-a"), true).unwrap();
        assert_eq!(kept[0].owner, "session-a");
        assert_eq!(kept[0].job_ref, "bash-1");

        // An adoption records the new session and job.
        assert!(store.sup_claim("run-other", "session-c", "bash-9").unwrap());
        let adopted = store.sup_list(Some("session-c"), true).unwrap();
        assert_eq!(adopted.len(), 1);
        assert_eq!(adopted[0].job_ref, "bash-9");
        assert!(!store
            .sup_claim("run-missing", "session-c", "bash-9")
            .unwrap());
    }

    #[test]
    fn sup_rows_advance_to_running_and_terminal_rows_never_regress() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();
        let mut row = sup_row("run-1");
        store.save_sup_run(row.clone()).unwrap();
        assert_eq!(store.sup_running().unwrap().len(), 1, "starting is live");

        row.state = "running".to_string();
        row.pid = Some(5000);
        store.save_sup_run(row.clone()).unwrap();
        let live = store.sup_running().unwrap();
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].state, "running");
        assert_eq!(live[0].pid, Some(5000));

        store
            .sup_finish(
                "run-1",
                "exited",
                Some(0),
                None,
                false,
                "out\n",
                "err\n",
                2_000,
            )
            .unwrap();
        assert!(store.sup_running().unwrap().is_empty());
        let detail = store.sup_detail("run-1").unwrap().unwrap();
        assert_eq!(detail["state"], "exited");
        assert_eq!(detail["exitCode"], 0);
        assert_eq!(detail["stdout"], "out\n");
        assert_eq!(detail["stderr"], "err\n");
        assert_eq!(detail["finishedAtMs"], 2_000);

        // A late save and a repeated settlement must not undo the terminal row.
        row.state = "running".to_string();
        row.stdout = "late\n".to_string();
        store.save_sup_run(row).unwrap();
        store
            .sup_finish(
                "run-1",
                "killed",
                Some(9),
                Some("9"),
                true,
                "second",
                "",
                3_000,
            )
            .unwrap();
        let detail = store.sup_detail("run-1").unwrap().unwrap();
        assert_eq!(detail["state"], "exited");
        assert_eq!(detail["exitCode"], 0);
        assert_eq!(detail["timedOut"], false);
        assert_eq!(detail["stdout"], "out\n");
        assert_eq!(detail["finishedAtMs"], 2_000);

        assert!(
            store
                .sup_finish("run-1", "running", None, None, false, "", "", 4_000)
                .is_err(),
            "sup_finish only accepts terminal states"
        );
    }

    #[test]
    fn sup_summaries_omit_output_and_detail_restores_it() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();
        let mut older = sup_row("older");
        older.started_at = 1_000;
        store.save_sup_run(older).unwrap();

        let mut newer = sup_row("newer");
        newer.started_at = 2_000;
        newer.cmd = "cd /tmp && echo hi".to_string();
        store.save_sup_run(newer).unwrap();
        store
            .sup_finish(
                "newer",
                "killed",
                None,
                Some("term"),
                false,
                "partial\n",
                "warn\n",
                2_500,
            )
            .unwrap();

        let summaries = store.sup_recent(10).unwrap();
        assert_eq!(summaries.len(), 2);
        assert_eq!(summaries[0]["id"], "newer");
        assert_eq!(summaries[0]["command"], "cd /tmp && echo hi");
        assert_eq!(summaries[0]["argv"][0], "cd /tmp && echo hi");
        assert_eq!(summaries[0]["host"], "local");
        assert_eq!(summaries[0]["carrier"], "sup");
        assert_eq!(summaries[0]["state"], "killed");
        assert_eq!(summaries[0]["signal"], "term");
        assert_eq!(summaries[0]["durationMs"], 500);
        assert_eq!(summaries[0]["timedOut"], false);
        assert!(summaries[0].get("stdout").is_none());
        assert!(summaries[0].get("stderr").is_none());
        assert_eq!(summaries[1]["id"], "older");
        assert_eq!(summaries[1]["argv"], json!(["bash", "-c", "echo hi"]));

        let detail = store.sup_detail("newer").unwrap().unwrap();
        assert_eq!(detail["stdout"], "partial\n");
        assert_eq!(detail["stderr"], "warn\n");
        assert_eq!(detail["cwd"], "/tmp");
        assert!(store.sup_detail("missing").unwrap().is_none());
    }

    #[test]
    fn sup_offsets_and_count_are_observable() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();
        store.save_sup_run(sup_row("offsets")).unwrap();
        assert_eq!(store.sup_count().unwrap(), 1);
        store.update_sup_offsets("offsets", 42, 7).unwrap();
        let rows = store.sup_running().unwrap();
        assert_eq!(rows[0].out_offset, 42);
        assert_eq!(rows[0].err_offset, 7);
        // An unknown id is a no-op, not an error: a late drain may race a prune.
        store.update_sup_offsets("gone", 1, 1).unwrap();
    }

    #[test]
    fn a_history_without_sup_runs_reads_as_empty() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();
        store.save(&record("old")).unwrap();
        drop(store);
        let connection = Connection::open(&path.0).unwrap();
        connection.execute_batch("DROP TABLE sup_runs").unwrap();
        drop(connection);

        let reader = Store::open_read_only(&path.0).unwrap();
        assert!(reader.sup_recent(10).unwrap().is_empty());
        assert!(reader.sup_running().unwrap().is_empty());
        assert!(reader.sup_detail("old").unwrap().is_none());
        assert_eq!(reader.sup_count().unwrap(), 0);
        assert_eq!(reader.recent(10).unwrap().len(), 1, "old history is intact");
    }
}
