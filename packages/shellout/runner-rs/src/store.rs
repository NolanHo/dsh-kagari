//! Durable execution history. Only the executor opens a writable store; the
//! hub reads summaries and fetches captured output only through detail lookups.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// Default row cap applied to `sup_list` so unbounded history cannot blow frame caps or memory.
pub const DEFAULT_SUP_LIST_LIMIT: usize = 500;
/// Number of terminal `sup_runs` rows retained before older rows are pruned.
pub const MAX_TERMINAL_RETENTION: usize = 2_000;
/// SQLite lock wait budget shared by both reader and writer connections.
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

/// One row of the supervisor-plane index.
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
    /// Whether the run was started on a PTY rather than pipes.
    pub pty: bool,
}

/// Terminal fields applied to one non-terminal row by [`Store::sup_finish`].
#[derive(Clone, Copy, Debug)]
pub struct SupFinishUpdate<'a> {
    pub id: &'a str,
    pub state: &'a str,
    pub exit_code: Option<i64>,
    pub signal: Option<&'a str>,
    pub timed_out: bool,
    pub stdout: &'a str,
    pub stderr: &'a str,
    pub finished_at: i64,
}

pub struct Store {
    connection: Mutex<Connection>,
}

impl Store {
    /// Open without migrations or reconciliation. The hub never writes history.
    pub fn open_read_only(path: &Path) -> rusqlite::Result<Self> {
        let connection = Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_URI,
        )?;
        connection.busy_timeout(BUSY_TIMEOUT)?;
        Ok(Self {
            connection: Mutex::new(connection),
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
        connection.busy_timeout(BUSY_TIMEOUT)?;
        // History records argv, so the database is owner-only from the moment it
        // exists; the default umask would leave it world-readable.
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "synchronous", "NORMAL")?;
        let transaction = connection.transaction()?;
        // Local compatibility history is gone. Drop its tables rather than
        // leaving a second, unread execution model behind.
        transaction.execute_batch(
            "DROP TABLE IF EXISTS executions;
             DROP TABLE IF EXISTS counters;
             CREATE TABLE IF NOT EXISTS sup_runs (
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
                stderr TEXT NOT NULL DEFAULT '',
                pty INTEGER NOT NULL DEFAULT 0
             );
             CREATE INDEX IF NOT EXISTS sup_runs_started ON sup_runs(started_at DESC);",
        )?;
        let columns = sup_columns(&transaction)?;
        for column in ["owner", "job_ref"] {
            if !columns.iter().any(|name| name == column) {
                transaction.execute_batch(&format!(
                    "ALTER TABLE sup_runs ADD COLUMN {column} TEXT NOT NULL DEFAULT ''"
                ))?;
            }
        }
        if !columns.iter().any(|name| name == "pty") {
            transaction
                .execute_batch("ALTER TABLE sup_runs ADD COLUMN pty INTEGER NOT NULL DEFAULT 0")?;
        }
        transaction.execute_batch(
            "CREATE INDEX IF NOT EXISTS sup_runs_owner_state
             ON sup_runs(owner, state, started_at DESC);",
        )?;
        transaction.commit()?;
        if let Err(error) = prune_terminal_runs_conn(&connection, MAX_TERMINAL_RETENTION) {
            eprintln!("shellout store: startup retention prune failed: {error}");
        }
        Ok(Self {
            connection: Mutex::new(connection),
        })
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
                  signal, timed_out, keep, stdout, stderr, owner, job_ref, pty)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                         ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)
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
                   job_ref=CASE WHEN excluded.job_ref <> '' THEN excluded.job_ref ELSE sup_runs.job_ref END,
                   pty=excluded.pty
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
                    row.pty,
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
                        exit_code, signal, timed_out, keep, stdout, stderr, owner, job_ref, pty
                 FROM sup_runs WHERE id = ?1",
                params![id],
                sup_run_row,
            )
            .optional()
            .map_err(|error| error.to_string())
    }

    /// Bounded list of supervisor-plane rows, optionally narrowed by owner and
    /// liveness, omitting `stdout`/`stderr` blobs to avoid unnecessary I/O and
    /// memory pressure.
    ///
    /// `owner` is the caller's opaque session id: `Some("")` selects the runs
    /// nobody claimed, which is how a host lists work it must not adopt.
    #[allow(dead_code)]
    pub fn sup_list(&self, owner: Option<&str>, live_only: bool) -> Result<Vec<SupRunRow>, String> {
        self.sup_list_limited(owner, live_only, DEFAULT_SUP_LIST_LIMIT)
    }

    /// Bounded list of supervisor-plane rows with an explicit row cap, omitting
    /// `stdout`/`stderr` blobs from the SQL projection.
    pub fn sup_list_limited(
        &self,
        owner: Option<&str>,
        live_only: bool,
        limit: usize,
    ) -> Result<Vec<SupRunRow>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        if !has_sup_table(&connection)? {
            return Ok(Vec::new());
        }
        let mut sql = String::from(
            "SELECT id, host, host_json, carrier, cmd, cwd, root, pid, start_ticks,
                    out_offset, err_offset, started_at, finished_at, state,
                    exit_code, signal, timed_out, keep, '' AS stdout, '' AS stderr,
                    owner, job_ref, pty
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
        let limit_param = if owner.is_some() { "?2" } else { "?1" };
        sql.push_str(&format!(
            " ORDER BY started_at DESC, id DESC LIMIT {limit_param}"
        ));
        let mut statement = connection
            .prepare(&sql)
            .map_err(|error| error.to_string())?;
        let cap = limit.max(1) as i64;
        let mut rows = match owner {
            Some(value) => statement.query(params![value, cap]),
            None => statement.query(params![cap]),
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
                        owner, job_ref, pty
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

    /// Advance a `starting` supervisor-plane row to `running` once launch
    /// succeeds. Terminal rows and already-running rows are untouched.
    pub fn sup_mark_running(&self, id: &str) -> Result<(), String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .execute(
                "UPDATE sup_runs
                 SET state = 'running'
                 WHERE id = ?1 AND state = 'starting'",
                params![id],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    /// Settle one non-terminal supervisor row.
    ///
    /// Only `starting` and `running` rows are updated; a repeated or late
    /// settlement leaves a terminal row alone. `update.state` must be terminal.
    pub fn sup_finish(&self, update: SupFinishUpdate<'_>) -> Result<(), String> {
        if !matches!(update.state, "exited" | "killed" | "lost") {
            return Err(format!(
                "sup_finish requires a terminal state, not {:?}",
                update.state
            ));
        }
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let changed = connection
            .execute(
                "UPDATE sup_runs
                 SET state = ?2, exit_code = ?3, signal = ?4, timed_out = ?5,
                     stdout = ?6, stderr = ?7, finished_at = ?8
                 WHERE id = ?1 AND state IN ('starting', 'running')",
                params![
                    update.id,
                    update.state,
                    update.exit_code,
                    update.signal,
                    update.timed_out,
                    update.stdout,
                    update.stderr,
                    update.finished_at
                ],
            )
            .map_err(|error| error.to_string())?;
        if changed > 0 {
            if let Err(error) = prune_terminal_runs_conn(&connection, MAX_TERMINAL_RETENTION) {
                eprintln!("shellout store: retention prune failed: {error}");
            }
        }
        Ok(())
    }

    /// Delete oldest terminal (`exited`/`killed`/`lost`, `keep = 0`) rows beyond
    /// `max_keep` so history stays bounded. Active (`starting`/`running`) and
    /// `keep = 1` rows are never pruned.
    #[allow(dead_code)]
    pub fn prune_terminal_runs(&self, max_keep: usize) -> Result<usize, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        prune_terminal_runs_conn(&connection, max_keep)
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
    /// Field names match the dashboard's supervisor summaries. `cmd` is
    /// converted to `argv` (a JSON array when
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
}

/// Column names of `sup_runs`, for guards that add a column to an old history.
fn sup_columns(connection: &Connection) -> rusqlite::Result<Vec<String>> {
    if !has_sup_table(connection).map_err(rusqlite::Error::InvalidParameterName)? {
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

fn prune_terminal_runs_conn(connection: &Connection, max_keep: usize) -> Result<usize, String> {
    if !has_sup_table(connection)? {
        return Ok(0);
    }
    let terminal_count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM sup_runs
             WHERE state IN ('exited', 'killed', 'lost') AND keep = 0",
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if terminal_count <= max_keep as i64 {
        return Ok(0);
    }
    connection
        .execute(
            "DELETE FROM sup_runs
             WHERE state IN ('exited', 'killed', 'lost')
               AND keep = 0
               AND id NOT IN (
                 SELECT id FROM sup_runs
                 WHERE state IN ('exited', 'killed', 'lost') AND keep = 0
                 ORDER BY COALESCE(finished_at, started_at) DESC, started_at DESC, id DESC
                 LIMIT ?1
               )",
            params![max_keep as i64],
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
        pty: row.get(22)?,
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

/// Run a blocking SQLite operation on Tokio's blocking thread pool so async
/// workers are never stalled on disk I/O or SQLite lock contention.
pub async fn with_store<T, F>(store: &Arc<Store>, op: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&Store) -> Result<T, String> + Send + 'static,
{
    let store = Arc::clone(store);
    tokio::task::spawn_blocking(move || op(&store))
        .await
        .map_err(|error| format!("store task failed: {error}"))?
}

/// Current Unix timestamp in milliseconds, returning `0` on clock error or overflow.
pub fn epoch_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())
        .unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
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
            pty: false,
        }
    }

    #[test]
    fn sup_columns_are_added_to_an_index_written_before_they_existed() {
        let path = DatabasePath::new();
        // A history from before the adoption work: the table exists without
        // the caller-written and pty columns.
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
        assert!(!rows[0].pty, "an old row migrates with pty = false");

        let mut pty_row = sup_row("migrated-pty");
        pty_row.pty = true;
        pty_row.state = "running".to_string();
        store.save_sup_run(pty_row).unwrap();
        assert!(store.sup_get("migrated-pty").unwrap().unwrap().pty);

        // Reopening applies nothing twice and preserves pty.
        let reopened = Store::open(&path.0).unwrap();
        let all = reopened.sup_list(None, false).unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().any(|row| row.id == "migrated-pty" && row.pty));
        assert!(all.iter().any(|row| row.id == "old-1" && !row.pty));
    }

    #[test]
    fn sup_pty_flag_round_trips_through_get_list_and_running() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();

        let mut pty_run = sup_row("pty-1");
        pty_run.state = "running".to_string();
        pty_run.pty = true;
        pty_run.owner = "session-pty".to_string();
        store.save_sup_run(pty_run).unwrap();

        let mut pipe_run = sup_row("pipe-1");
        pipe_run.state = "running".to_string();
        pipe_run.pty = false;
        pipe_run.owner = "session-pty".to_string();
        store.save_sup_run(pipe_run).unwrap();

        assert!(store.sup_get("pty-1").unwrap().unwrap().pty);
        assert!(!store.sup_get("pipe-1").unwrap().unwrap().pty);

        let listed = store.sup_list(Some("session-pty"), true).unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().any(|row| row.id == "pty-1" && row.pty));
        assert!(listed.iter().any(|row| row.id == "pipe-1" && !row.pty));

        let running = store.sup_running().unwrap();
        assert!(running.iter().any(|row| row.id == "pty-1" && row.pty));
        assert!(running.iter().any(|row| row.id == "pipe-1" && !row.pty));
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
            .sup_finish(SupFinishUpdate {
                id: "run-finished",
                state: "exited",
                exit_code: Some(0),
                signal: None,
                timed_out: false,
                stdout: "",
                stderr: "",
                finished_at: 2_000,
            })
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
            .sup_finish(SupFinishUpdate {
                id: "run-1",
                state: "exited",
                exit_code: Some(0),
                signal: None,
                timed_out: false,
                stdout: "out\n",
                stderr: "err\n",
                finished_at: 2_000,
            })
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
            .sup_finish(SupFinishUpdate {
                id: "run-1",
                state: "killed",
                exit_code: Some(9),
                signal: Some("9"),
                timed_out: true,
                stdout: "second",
                stderr: "",
                finished_at: 3_000,
            })
            .unwrap();
        let detail = store.sup_detail("run-1").unwrap().unwrap();
        assert_eq!(detail["state"], "exited");
        assert_eq!(detail["exitCode"], 0);
        assert_eq!(detail["timedOut"], false);
        assert_eq!(detail["stdout"], "out\n");
        assert_eq!(detail["finishedAtMs"], 2_000);

        assert!(
            store
                .sup_finish(SupFinishUpdate {
                    id: "run-1",
                    state: "running",
                    exit_code: None,
                    signal: None,
                    timed_out: false,
                    stdout: "",
                    stderr: "",
                    finished_at: 4_000,
                })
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
            .sup_finish(SupFinishUpdate {
                id: "newer",
                state: "killed",
                exit_code: None,
                signal: Some("term"),
                timed_out: false,
                stdout: "partial\n",
                stderr: "warn\n",
                finished_at: 2_500,
            })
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
    fn sup_list_omits_output_blobs_enforces_limit_and_creates_owner_state_index() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();
        for i in 0..5 {
            let mut row = sup_row(&format!("run-{i}"));
            row.owner = "sess-1".to_string();
            row.started_at = 1_000 + i;
            store.save_sup_run(row).unwrap();
            store
                .sup_finish(SupFinishUpdate {
                    id: &format!("run-{i}"),
                    state: "exited",
                    exit_code: Some(0),
                    signal: None,
                    timed_out: false,
                    stdout: "large-stdout-blob",
                    stderr: "large-stderr-blob",
                    finished_at: 2_000 + i,
                })
                .unwrap();
        }
        let limited = store.sup_list_limited(Some("sess-1"), false, 2).unwrap();
        assert_eq!(limited.len(), 2);
        assert_eq!(limited[0].id, "run-4");
        assert_eq!(limited[1].id, "run-3");
        // Output blobs are omitted by sup_list_limited, while sup_get still reads them.
        assert!(limited[0].stdout.is_empty());
        assert!(limited[0].stderr.is_empty());
        let full = store.sup_get("run-4").unwrap().unwrap();
        assert_eq!(full.stdout, "large-stdout-blob");
        assert_eq!(full.stderr, "large-stderr-blob");

        // Read-only open works alongside writable store with busy_timeout configured.
        let ro = Store::open_read_only(&path.0).unwrap();
        assert_eq!(ro.sup_count().unwrap(), 5);
        let has_index: i64 = {
            let conn = ro.connection.lock().unwrap();
            conn.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'sup_runs_owner_state'",
                [],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(has_index, 1);
    }

    #[test]
    fn prune_terminal_runs_keeps_newest_and_preserves_running_and_pinned() {
        let path = DatabasePath::new();
        let store = Store::open(&path.0).unwrap();

        for i in 0..8 {
            let mut row = sup_row(&format!("term-{i}"));
            row.started_at = 1_000 + i;
            store.save_sup_run(row).unwrap();
            store
                .sup_finish(SupFinishUpdate {
                    id: &format!("term-{i}"),
                    state: "exited",
                    exit_code: Some(0),
                    signal: None,
                    timed_out: false,
                    stdout: "",
                    stderr: "",
                    finished_at: 2_000 + i,
                })
                .unwrap();
        }
        let mut pinned = sup_row("pinned-old");
        pinned.started_at = 100;
        pinned.keep = true;
        store.save_sup_run(pinned).unwrap();
        store
            .sup_finish(SupFinishUpdate {
                id: "pinned-old",
                state: "exited",
                exit_code: Some(0),
                signal: None,
                timed_out: false,
                stdout: "",
                stderr: "",
                finished_at: 200,
            })
            .unwrap();

        let mut active = sup_row("active-1");
        active.state = "running".to_string();
        active.started_at = 50;
        store.save_sup_run(active).unwrap();

        let deleted = store.prune_terminal_runs(3).unwrap();
        assert_eq!(deleted, 5);
        let remaining: Vec<String> = store
            .sup_list(None, false)
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(remaining.len(), 5);
        for expected in ["term-7", "term-6", "term-5", "pinned-old", "active-1"] {
            assert!(
                remaining.iter().any(|id| id == expected),
                "expected {expected} to survive prune, got {remaining:?}"
            );
        }
    }
}
