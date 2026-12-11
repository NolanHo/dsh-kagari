//! The five verbs.  Everything here is blocking, single-threaded I/O over
//! plain files; policy (TTL, retention, what to kill) lives in the controller.

use std::collections::HashSet;
use std::ffi::{CString, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::sup::process::{self, ExecSpec};
use crate::sup::{
    fail, fsutil, parse_u64, validate_name, Ctx, CONFLICT, IO_ERROR, NO_JOB, OK, READ_MORE, USAGE,
};

const READ_POLL: Duration = Duration::from_millis(100);
const VERSIONED_HEADER: &[u8] = b"dsh-sup\t";
const FORMAT_VERSION: &str = "2";

/// Parsed `start` stdin: the script plus the optional versioned environment.
struct StartPayload {
    /// Raw environment block from a v2 stdin; `None` keeps the v1 wire shape.
    env_block: Option<Vec<u8>>,
    /// Exact command bytes written to `cmd`.
    script: Vec<u8>,
    /// Environment applied after the fixed baseline.
    environment: Vec<(CString, CString)>,
}

/// Read and validate `start` stdin without starting anything.
///
/// A v1 caller sends the script alone. A v2 caller prefixes one header line and
/// sends exactly `env_len + script_len` bytes after it; anything else is an
/// invalid environment block, not a script.
fn read_start_payload() -> Result<StartPayload, String> {
    let mut data = Vec::new();
    io::stdin()
        .lock()
        .read_to_end(&mut data)
        .map_err(|err| format!("phase: env, cannot read stdin: {err}"))?;
    if !data.starts_with(VERSIONED_HEADER) {
        return Ok(StartPayload {
            env_block: None,
            script: data,
            environment: Vec::new(),
        });
    }
    let newline = data
        .iter()
        .position(|byte| *byte == b'\n')
        .ok_or_else(|| "phase: env, versioned stdin is missing the header newline".to_string())?;
    let fields: Vec<&[u8]> = data[..newline].split(|byte| *byte == b'\t').collect();
    if fields.len() != 4 || fields[0] != b"dsh-sup" {
        return Err("phase: env, versioned stdin header has the wrong field count".to_string());
    }
    if fields[1] != FORMAT_VERSION.as_bytes() {
        return Err("phase: env, unsupported stdin format version".to_string());
    }
    let env_len = parse_header_len(fields[2], "env_len")?;
    let script_len = parse_header_len(fields[3], "script_len")?;
    let body = &data[newline + 1..];
    let expected = env_len
        .checked_add(script_len)
        .ok_or_else(|| "phase: env, declared lengths overflow".to_string())?;
    if body.len() != expected {
        return Err(format!(
            "phase: env, header declares {expected} payload bytes but stdin carried {}",
            body.len()
        ));
    }
    let (env_block, script) = body.split_at(env_len);
    let environment = parse_environment(env_block)?;
    Ok(StartPayload {
        env_block: Some(env_block.to_vec()),
        script: script.to_vec(),
        environment,
    })
}

fn parse_header_len(bytes: &[u8], what: &str) -> Result<usize, String> {
    let text =
        std::str::from_utf8(bytes).map_err(|_| format!("phase: env, {what} is not ASCII"))?;
    text.parse::<usize>()
        .map_err(|_| format!("phase: env, {what} is not a byte count"))
}

/// Parse repeated `KEY\0VALUE\0` pairs. Values are bytes, never expanded.
fn parse_environment(block: &[u8]) -> Result<Vec<(CString, CString)>, String> {
    if block.is_empty() {
        return Ok(Vec::new());
    }
    if block.last() != Some(&0) {
        return Err("phase: env, environment block is missing its trailing NUL".to_string());
    }
    let mut fields: Vec<&[u8]> = block.split(|byte| *byte == 0).collect();
    fields.pop();
    if !fields.len().is_multiple_of(2) {
        return Err("phase: env, environment block ends after a key".to_string());
    }
    let mut seen = HashSet::new();
    let mut environment = Vec::with_capacity(fields.len() / 2);
    for [key, value] in fields.as_chunks::<2>().0 {
        let key = *key;
        let value = *value;
        if !valid_env_key(key) {
            return Err("phase: env, environment key is not [A-Za-z_][A-Za-z0-9_]*".to_string());
        }
        if !seen.insert(key.to_vec()) {
            return Err("phase: env, duplicate environment key".to_string());
        }
        if key == b"DSH_JOB_ID" {
            // The baseline marker is authoritative: the environment block must
            // not be able to make an escapee invisible to the supervisor.
            continue;
        }
        environment.push((
            CString::new(key).map_err(|_| "phase: env, environment key contains NUL")?,
            CString::new(value).map_err(|_| "phase: env, environment value contains NUL")?,
        ));
    }
    Ok(environment)
}

fn valid_env_key(key: &[u8]) -> bool {
    let Some(first) = key.first() else {
        return false;
    };
    (first.is_ascii_alphabetic() || *first == b'_')
        && key
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
}

// ---------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------

pub fn start(ctx: &Ctx, args: &[OsString]) -> i32 {
    // `--pty` must lead: anything after the job name belongs to the command,
    // and a command may legitimately contain the word `--pty`.
    let (pty, args) = match args.first().and_then(|arg| arg.to_str()) {
        Some("--pty") => (true, &args[1..]),
        _ => (false, args),
    };
    if args.len() < 3 {
        return fail(
            USAGE,
            "phase: usage, start needs <name> <cwd> <deadline_ms>",
        );
    }
    let name = match validate_name(&args[0]) {
        Ok(name) => name,
        Err(code) => return code,
    };
    let cwd = args[1].clone();
    let deadline_ms = match parse_u64(&args[2], "deadline_ms") {
        Ok(value) => value,
        Err(code) => return code,
    };
    let tail = &args[3..];

    if let Err(err) = fs::create_dir_all(&ctx.jobs) {
        return fail(
            IO_ERROR,
            &format!(
                "phase: start, error: cannot create {}: {err}",
                ctx.jobs.display()
            ),
        );
    }
    if let Err(err) = fs::set_permissions(&ctx.jobs, fs::Permissions::from_mode(0o700)) {
        return fail(
            IO_ERROR,
            &format!(
                "phase: start, error: cannot secure {}: {err}",
                ctx.jobs.display()
            ),
        );
    }
    let jobdir = ctx.job_dir(&name);
    if jobdir.exists() {
        if stale_start(&jobdir, &name) {
            if let Err(err) = fs::remove_dir_all(&jobdir) {
                return fail(
                    IO_ERROR,
                    &format!("phase: start, error: cannot reclaim stale job: {err}"),
                );
            }
        } else {
            println!("exists");
            return OK;
        }
    }

    let payload = match read_start_payload() {
        Ok(payload) => payload,
        Err(message) => return fail(USAGE, &message),
    };

    let staging = fsutil::staging_dir(&ctx.jobs, &name);
    if let Err(err) = fs::DirBuilder::new().mode(0o700).create(&staging) {
        return fail(
            IO_ERROR,
            &format!("phase: start, error: cannot create staging directory: {err}"),
        );
    }
    let _ = fs::set_permissions(&staging, fs::Permissions::from_mode(0o700));
    let mut guard = StagingGuard(Some(staging.clone()));

    // The env file is written before the command so a crash can never expose a
    // command whose environment was not recorded. It holds no command bytes.
    if let Some(env_block) = payload.env_block.as_deref() {
        if let Err(err) = fsutil::write_atomic_mode(&staging, "env", env_block, 0o600) {
            return fail(
                IO_ERROR,
                &format!("phase: start, error: cannot write environment: {err}"),
            );
        }
    }
    if let Err(err) = fsutil::write_atomic_mode(&staging, "cmd", &payload.script, 0o700) {
        return fail(
            IO_ERROR,
            &format!("phase: start, error: cannot write command: {err}"),
        );
    }
    if let Err(err) = fsutil::write_atomic(&staging, "state", b"starting\n") {
        return fail(
            IO_ERROR,
            &format!("phase: start, error: cannot write state: {err}"),
        );
    }

    // The lock is held by the supervisor for its whole life.  A retry can use
    // it to distinguish "still starting" from "crashed halfway through".
    let lock = match OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        // The command must not inherit the lock fd; the supervisor keeps its
        // own copy until it exits.
        .custom_flags(libc::O_CLOEXEC)
        .open(staging.join("lock"))
    {
        Ok(file) => file,
        Err(err) => {
            return fail(
                IO_ERROR,
                &format!("phase: start, error: cannot create lock: {err}"),
            )
        }
    };
    // SAFETY: `lock` owns a valid open descriptor for the duration of the call.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return fail(IO_ERROR, "phase: start, error: cannot lock job directory");
    }

    // Directory rename makes the job appear atomically: cmd, state and lock
    // are all present or none of them are.
    match fs::rename(&staging, &jobdir) {
        Ok(()) => guard.0 = None,
        Err(_err) if jobdir.exists() => {
            println!("exists");
            return OK;
        }
        Err(err) => {
            return fail(
                IO_ERROR,
                &format!("phase: start, error: cannot commit job: {err}"),
            );
        }
    }

    let spec = match ExecSpec::new(&cwd, &jobdir.join("cmd"), tail) {
        Ok(spec) => spec,
        Err(err) => return fail(USAGE, &format!("phase: usage, {err}")),
    };

    let (ready_read, ready_write) = match process::pipe_cloexec() {
        Ok(pair) => pair,
        Err(err) => return fail(IO_ERROR, &format!("phase: start, error: pipe: {err}")),
    };
    let (exec_read, exec_write) = match process::pipe_cloexec() {
        Ok(pair) => pair,
        Err(err) => {
            process::close_fd(ready_read);
            process::close_fd(ready_write);
            return fail(IO_ERROR, &format!("phase: start, error: pipe: {err}"));
        }
    };

    // SAFETY: `dsh-runner-sup` is single-threaded with no background threads;
    // the child immediately runs supervisor setup and never returns.
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        let err = io::Error::last_os_error();
        process::close_fd(ready_read);
        process::close_fd(ready_write);
        process::close_fd(exec_read);
        process::close_fd(exec_write);
        return fail(IO_ERROR, &format!("phase: start, error: fork: {err}"));
    }
    if pid == 0 {
        // Supervisor.  It inherits the lock fd and keeps it until exit.
        process::close_fd(ready_read);
        // SAFETY: We are in the single-threaded post-fork supervisor child, and
        // `ready_write`, `exec_read`, and `exec_write` are valid open pipe fds
        // exclusively owned by this process.
        unsafe {
            process::run_supervisor(
                &jobdir,
                &name,
                &spec,
                &payload.environment,
                deadline_ms,
                pty,
                ready_write,
                exec_read,
                exec_write,
            );
        }
    }

    process::close_fd(ready_write);
    process::close_fd(exec_read);
    process::close_fd(exec_write);
    drop(lock);

    let mut report = Vec::new();
    {
        // SAFETY: `ready_read` is a valid open pipe fd created by `pipe_cloexec`
        // and exclusively owned by the parent here.
        let mut pipe = unsafe { File::from_raw_fd(ready_read) };
        let _ = pipe.read_to_end(&mut report);
    }
    if report.starts_with(b"ok\n") {
        println!("started");
        return OK;
    }
    if let Some(message) = report.strip_prefix(b"err\t") {
        let text = String::from_utf8_lossy(message);
        eprintln!("{}", text.trim_end());
        return USAGE;
    }
    fail(
        IO_ERROR,
        "phase: start, error: supervisor exited before reporting readiness",
    )
}

/// A job directory whose supervisor died before committing a pid.  Only a
/// `starting` job with no pid/rc, no live lock holder and no surviving process
/// carrying the job marker is safe to reclaim.
fn stale_start(jobdir: &Path, name: &str) -> bool {
    let state = fsutil::read_trimmed(&jobdir.join("state")).unwrap_or_default();
    if state != "starting" || jobdir.join("pid").exists() || jobdir.join("rc").exists() {
        return false;
    }
    if lock_held(jobdir) || !process::job_survivors(name).is_empty() {
        return false;
    }
    true
}

fn lock_held(jobdir: &Path) -> bool {
    let path = jobdir.join("lock");
    let Ok(file) = OpenOptions::new().read(true).write(true).open(path) else {
        return false;
    };
    // SAFETY: `file` owns a valid open descriptor for the duration of the call.
    let held = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0;
    if !held {
        // SAFETY: `file` owns a valid open descriptor that we just locked above.
        unsafe {
            libc::flock(file.as_raw_fd(), libc::LOCK_UN);
        }
    }
    held
}

struct StagingGuard(Option<PathBuf>);

impl Drop for StagingGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

pub fn list(ctx: &Ctx, args: &[OsString]) -> i32 {
    if args.len() > 1 {
        return fail(USAGE, "phase: usage, list takes at most one name");
    }
    if let Some(raw) = args.first() {
        let name = match validate_name(raw) {
            Ok(name) => name,
            Err(code) => return code,
        };
        let jobdir = ctx.job_dir(&name);
        if !jobdir.is_dir() {
            return fail(NO_JOB, &format!("phase: list, no such job: {name}"));
        }
        emit_list_line(&jobdir, &name);
        return OK;
    }
    // The header lets the controller distinguish this wire format from an
    // older installed binary before it sends a v2 stdin.
    println!("#fmt\t{FORMAT_VERSION}");
    let entries = match fs::read_dir(&ctx.jobs) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return OK,
        Err(err) => return fail(IO_ERROR, &format!("phase: list, error: {err}")),
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (entry.path().is_dir() && !name.starts_with('.')).then_some(name)
        })
        .collect();
    names.sort();
    for name in names {
        emit_list_line(&ctx.job_dir(&name), &name);
    }
    OK
}

fn emit_list_line(jobdir: &Path, name: &str) {
    let state = fsutil::read_trimmed(&jobdir.join("state")).unwrap_or_else(|| "-".to_string());
    let rc = fsutil::read_trimmed(&jobdir.join("rc")).unwrap_or_else(|| "-".to_string());
    let timed_out = jobdir.join("timed_out").exists();
    let pid = process::read_pid(jobdir);
    let ticks = process::read_start_ticks(jobdir);
    let pid_alive = pid.map(|pid| process::alive(pid, ticks)).unwrap_or(false);
    let stdout = fsutil::file_len(&jobdir.join("stdout"));
    let stderr = fsutil::file_len(&jobdir.join("stderr"));
    let mtime = fsutil::mtime_secs(jobdir);
    let pid_text = pid
        .map(|pid| pid.to_string())
        .unwrap_or_else(|| "-".to_string());
    println!(
        "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
        name,
        state,
        rc,
        if timed_out { 1 } else { 0 },
        if pid_alive { 1 } else { 0 },
        pid_text,
        stdout,
        stderr,
        mtime
    );
    // A command can write rc itself.  Do not silently accept an rc while the
    // recorded process is still alive; the controller turns this into a
    // `phase: settle` error.
    if rc != "-" && (state == "running" || state == "starting") && pid_alive {
        eprintln!(
            "phase: settle, rc present while state={state} and pid {} is alive",
            pid_text
        );
    }
}

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------

pub fn read(ctx: &Ctx, args: &[OsString]) -> i32 {
    if !(4..=5).contains(&args.len()) {
        return fail(
            USAGE,
            "phase: usage, read needs <name> <stdout|stderr> <offset> <limit> [max_ms]",
        );
    }
    let name = match validate_name(&args[0]) {
        Ok(name) => name,
        Err(code) => return code,
    };
    let stream = match args[1].to_str() {
        Some("stdout") => "stdout",
        Some("stderr") => "stderr",
        _ => return fail(USAGE, "phase: usage, stream must be stdout or stderr"),
    };
    let offset = match parse_u64(&args[2], "offset") {
        Ok(value) => value,
        Err(code) => return code,
    };
    let limit = match parse_u64(&args[3], "limit") {
        Ok(value) => value,
        Err(code) => return code,
    };
    let max_ms = match args.get(4) {
        Some(value) => match parse_u64(value, "max_ms") {
            Ok(value) => value,
            Err(code) => return code,
        },
        None => 0,
    };
    let jobdir = ctx.job_dir(&name);
    if !jobdir.is_dir() {
        return fail(NO_JOB, &format!("phase: read, no such job: {name}"));
    }

    let path = jobdir.join(stream);
    let cap = if limit == 0 { u64::MAX } else { limit };
    let deadline = (max_ms > 0).then(|| Instant::now() + Duration::from_millis(max_ms));
    let mut position = offset;
    let mut sent = 0u64;
    let mut settle_wait: Option<Instant> = None;
    let stdout = io::stdout();
    let mut output = stdout.lock();

    loop {
        let wrote = match pump(&path, &mut output, position, cap, sent) {
            Ok((next, written)) => {
                position = next;
                sent += written;
                written
            }
            Err(err) => return fail(IO_ERROR, &format!("phase: read, error: {err}")),
        };

        let settled = settle_info(&jobdir);
        let eof = fsutil::file_len(&path) <= position;
        if let Some((state, rc, timed_out)) = settled {
            if eof {
                // `rc` is renamed before `state`, but a reader on a loaded
                // filesystem can still observe the new state first. Give the
                // pair a short grace before declaring a terminal fact without
                // its rc; a genuinely missing rc still surfaces after it.
                if state == "settled" && rc == "-" {
                    let waited = settle_wait.get_or_insert_with(Instant::now);
                    if waited.elapsed() < Duration::from_secs(1) {
                        std::thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                }
                eprintln!(
                    "state\t{}\trc\t{}\ttimed_out\t{}",
                    state,
                    rc,
                    if timed_out { 1 } else { 0 }
                );
                return OK;
            }
        }
        if sent >= cap {
            return READ_MORE;
        }
        if wrote > 0 {
            // Deliver a progress slice instead of holding the connection until
            // the command settles. `supRun` simply reads again from `position`.
            if !job_alive(&jobdir) {
                // The command just exited. Give `rc`/`state` the same short
                // window the settled branch uses, so a reader that arrived at
                // the end does not have to reconnect just to learn the status.
                let grace = Instant::now() + Duration::from_millis(100);
                while Instant::now() < grace && settle_info(&jobdir).is_none() {
                    std::thread::sleep(Duration::from_millis(5));
                }
                if settle_info(&jobdir).is_some() {
                    continue;
                }
            }
            return READ_MORE;
        }
        let Some(at) = deadline else {
            // max_ms = 0: immediate snapshot.
            return READ_MORE;
        };
        let now = Instant::now();
        if now >= at {
            return READ_MORE;
        }
        std::thread::sleep(READ_POLL.min(at - now));
    }
}

/// Copy the bytes that exist beyond `position`, up to the remaining limit.
/// Returns the new absolute position and bytes written.
fn pump(
    path: &Path,
    output: &mut impl Write,
    position: u64,
    cap: u64,
    sent: u64,
) -> io::Result<(u64, u64)> {
    if sent >= cap {
        return Ok((position, 0));
    }
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok((position, 0)),
        Err(err) => return Err(err),
    };
    if file.metadata()?.len() <= position {
        return Ok((position, 0));
    }
    file.seek(SeekFrom::Start(position))?;
    let mut remaining = cap - sent;
    let mut written = 0u64;
    let mut buf = vec![0u8; 64 * 1024];
    while remaining > 0 {
        let want = remaining.min(buf.len() as u64) as usize;
        let read = match file.read(&mut buf[..want]) {
            Ok(0) => break,
            Ok(read) => read,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };
        output.write_all(&buf[..read])?;
        written += read as u64;
        remaining -= read as u64;
    }
    if written > 0 {
        output.flush()?;
    }
    Ok((position + written, written))
}

/// Terminal state + rc, but only if the facts are trustworthy.  An `rc` while
/// the recorded process is still alive is treated as forged (A18) and ignored.
fn settle_info(jobdir: &Path) -> Option<(String, String, bool)> {
    let state = fsutil::read_trimmed(&jobdir.join("state")).unwrap_or_else(|| "-".to_string());
    let rc = fsutil::read_trimmed(&jobdir.join("rc"));
    let timed_out = jobdir.join("timed_out").exists();
    let terminal = matches!(state.as_str(), "settled" | "failed");
    let rc_trusted = rc.is_some() && !job_alive(jobdir);
    if terminal || rc_trusted {
        // `rc` is renamed before `state`; a reader can see a dead process and
        // the rc while the state file still says running. The rc is the
        // authoritative terminal fact in that window.
        let state = if terminal {
            state
        } else {
            "settled".to_string()
        };
        Some((state, rc.unwrap_or_else(|| "-".to_string()), timed_out))
    } else {
        None
    }
}

fn job_alive(jobdir: &Path) -> bool {
    match process::read_pid(jobdir) {
        Some(pid) => process::alive(pid, process::read_start_ticks(jobdir)),
        None => false,
    }
}

// ---------------------------------------------------------------------------
// kill
// ---------------------------------------------------------------------------

/// `sup write <name>` — push this process' stdin into the run's control FIFO.
pub fn write(ctx: &Ctx, args: &[OsString]) -> i32 {
    let name = match args.first() {
        Some(name) => match validate_name(name) {
            Ok(name) => name,
            Err(code) => return code,
        },
        None => return fail(USAGE, "phase: usage, write needs <name>"),
    };
    let jobdir = ctx.job_dir(&name);
    if !crate::sup::pty::is_pty(&jobdir) {
        return fail(
            USAGE,
            &format!("phase: usage, job {name} has no control channel (start it with --pty)"),
        );
    }
    match crate::sup::pty::write_control(&jobdir, io::stdin().lock()) {
        Ok(total) => {
            println!("written {total}");
            OK
        }
        Err(err) => fail(IO_ERROR, &format!("phase: write, error: {err}")),
    }
}

/// `sup resize <name> <cols> <rows>` — record a new terminal size.
pub fn resize(ctx: &Ctx, args: &[OsString]) -> i32 {
    if args.len() < 3 {
        return fail(USAGE, "phase: usage, resize needs <name> <cols> <rows>");
    }
    let name = match validate_name(&args[0]) {
        Ok(name) => name,
        Err(code) => return code,
    };
    let cols = match args[1].to_str().and_then(|text| text.parse::<u16>().ok()) {
        Some(cols) if cols > 0 => cols,
        _ => return fail(USAGE, "phase: usage, cols must be a positive integer"),
    };
    let rows = match args[2].to_str().and_then(|text| text.parse::<u16>().ok()) {
        Some(rows) if rows > 0 => rows,
        _ => return fail(USAGE, "phase: usage, rows must be a positive integer"),
    };
    let jobdir = ctx.job_dir(&name);
    if !jobdir.exists() {
        return fail(NO_JOB, &format!("phase: resize, error: no job {name}"));
    }
    match crate::sup::pty::write_size(&jobdir, cols, rows) {
        Ok(()) => OK,
        Err(err) => fail(IO_ERROR, &format!("phase: resize, error: {err}")),
    }
}

pub fn kill(ctx: &Ctx, args: &[OsString]) -> i32 {
    if args.len() != 1 {
        return fail(USAGE, "phase: usage, kill takes one name");
    }
    let name = match validate_name(&args[0]) {
        Ok(name) => name,
        Err(code) => return code,
    };
    let jobdir = ctx.job_dir(&name);
    if !jobdir.is_dir() {
        return fail(NO_JOB, &format!("phase: kill, no such job: {name}"));
    }
    let pid = process::read_pid(&jobdir);
    let ticks = process::read_start_ticks(&jobdir);
    if let Some(pid) = pid {
        if process::alive(pid, ticks) {
            process::kill_group(pid);
            process::terminate_survivors(&name);
            println!("killed");
            return OK;
        }
    }
    let state = fsutil::read_trimmed(&jobdir.join("state")).unwrap_or_default();
    // Cover both `starting` and the `starting -> running` Dekker transition
    // where `read_pid()` observed `None` right before the supervisor published
    // `pid`/`state=running`, while preserving PID-reuse (`dead`) semantics when
    // a stale `pid` file was already present on a `running` job.
    if lock_held(&jobdir) && (state == "starting" || (state == "running" && pid.is_none())) {
        if let Err(err) = fsutil::write_atomic(&jobdir, "killed", b"1\n") {
            return fail(
                IO_ERROR,
                &format!("phase: kill, error: cannot record kill sentinel: {err}"),
            );
        }
        // Re-check pid after writing the sentinel so a supervisor that wrote
        // `pid` and transitioned `starting -> running` right before our rename
        // cannot miss the kill.
        let pid = process::read_pid(&jobdir);
        let ticks = process::read_start_ticks(&jobdir);
        if let Some(pid) = pid {
            if process::alive(pid, ticks) {
                process::kill_group(pid);
                process::terminate_survivors(&name);
                println!("killed");
                return OK;
            }
        }
        process::terminate_survivors(&name);
        println!("killing");
        return OK;
    }
    // Idempotent: an already dead job is a successful no-op.
    process::terminate_survivors(&name);
    println!("dead");
    OK
}

// ---------------------------------------------------------------------------
// remove
// ---------------------------------------------------------------------------

pub fn remove(ctx: &Ctx, args: &[OsString]) -> i32 {
    if args.is_empty() {
        return fail(USAGE, "phase: usage, remove needs at least one name");
    }
    let mut names = Vec::with_capacity(args.len());
    for raw in args {
        match validate_name(raw) {
            Ok(name) => names.push(name),
            Err(code) => return code,
        }
    }
    let mut missing = false;
    for name in &names {
        if !ctx.job_dir(name).is_dir() {
            eprintln!("phase: remove, no such job: {name}");
            missing = true;
        }
    }
    if missing {
        println!("missing");
        return NO_JOB;
    }
    for name in &names {
        let jobdir = ctx.job_dir(name);
        if job_alive(&jobdir) {
            println!("busy");
            eprintln!("phase: remove, job is still running: {name}");
            return CONFLICT;
        }
    }
    for name in &names {
        let jobdir = ctx.job_dir(name);
        if let Err(err) = fs::remove_dir_all(&jobdir) {
            return fail(
                IO_ERROR,
                &format!(
                    "phase: remove, error: cannot remove {}: {err}",
                    jobdir.display()
                ),
            );
        }
    }
    println!("removed");
    OK
}
