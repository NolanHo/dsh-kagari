//! `dsh-runner-sup`: the per-job supervisor of the DSH execution plane.
//!
//! One process per started job.  The binary deliberately depends on `std` and
//! `libc` only: there is no JSON, no option parser, no async runtime and no
//! database.  Every piece of state is a plain file under
//! `<root>/jobs/<name>/`, so the whole thing can be reproduced by hand with
//! `ls`, `cat`, `ps` and `kill`.
//!
//! # Command surface
//!
//! Positional-only verbs, one optional flag:
//!
//! ```text
//! sup start  [--pty] <name> <cwd> <deadline_ms> [arg...]   stdin = v1 script or v2 env+script
//! sup list   [name]
//! sup read   <name> <stdout|stderr> <offset> <limit> [max_ms]
//! sup write  <name>                                        bytes from this process' stdin
//! sup resize <name> <cols> <rows>
//! sup kill   <name>
//! sup remove <name> [name...]
//! ```
//!
//! `--pty` runs the command on a terminal instead of pipes: line editing, Ctrl-C
//! and Ctrl-D work, `ssh` can forward a terminal, and `resize` applies. Output
//! merges stdout and stderr into `stdout`, and input goes through `write`, which
//! forwards to the pty master the supervisor keeps for the run's lifetime.
//!
//! Exit codes: `0` success, `1` usage, `2` unknown job, `3` conflict
//! (`remove` on a live job), `4` internal I/O, `10` read still running
//! (`max_ms`/`limit` reached, reconnect with the next offset).
//!
//! # Deliberate interpretations of the design
//!
//! The design leaves a few numeric details open; this implementation picks the
//! conservative reading and records it here so nothing is silently omitted:
//!
//! * `deadline_ms` is a **relative** duration measured from the moment the
//!   supervisor starts (0 means "no deadline").  A relative value cannot be
//!   corrupted by clock skew between controller and worker.
//! * The TERM-to-KILL grace period is 5 s (`KILL_GRACE_MS`).
//! * `read` `limit 0` means "no byte cap"; a non-zero limit caps the bytes
//!   emitted during this connection.
//! * On settle, `read` writes exactly one line to stderr:
//!   `state\t<state>\trc\t<rc|->\ttimed_out\t<0|1>` and exits 0.  On
//!   `max_ms`/`limit` it exits 10 without such a line.
//! * `start` prints exactly `started\n` or `exists\n` on stdout; every
//!   diagnostic goes to stderr.
//! * `list` reports the state file verbatim (or `-` when absent) and derives
//!   `alive` from pid + platform start identity.  It never invents `lost`;
//!   the controller does that.  If an `rc` exists while the state still says
//!   `running` and the process is alive, it prints a `phase: settle` line on
//!   stderr instead of silently trusting the early `rc` (A18).
//! * A job directory left behind by a crashed `start` (state `starting`, no
//!   pid, lock not held) is reclaimed by a retry instead of surfacing an
//!   unusable `exists` (A20).  An advisory `lock` file distinguishes an
//!   in-flight supervisor from a dead one.
//!
//! # Root
//!
//! `DSH_SHELLOUT_ROOT` when set, otherwise the parent of the directory that
//! contains the running executable (so `<root>/bin/sup` resolves `<root>`).
//! Jobs live under `<root>/jobs/<name>`.

mod commands;
mod fsutil;
mod process;
mod pty;

use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const OK: i32 = 0;
pub const USAGE: i32 = 1;
pub const NO_JOB: i32 = 2;
pub const CONFLICT: i32 = 3;
pub const IO_ERROR: i32 = 4;
/// `read` returned a progress slice, or reached `max_ms`/`limit`, while the job was still running.
pub const READ_MORE: i32 = 10;

/// Resolved execution-plane root and its `jobs` directory.  There is
/// deliberately no flag parser: the only accepted form is
/// `sup <verb> <positionals...>`.
pub struct Ctx {
    pub jobs: PathBuf,
}

impl Ctx {
    pub fn resolve() -> Result<Self, i32> {
        let mut root = match std::env::var_os("DSH_SHELLOUT_ROOT") {
            Some(value) if !value.is_empty() => PathBuf::from(value),
            _ => {
                let exe = std::env::current_exe().map_err(|err| {
                    fail(
                        IO_ERROR,
                        &format!("phase: internal, cannot resolve executable: {err}"),
                    )
                })?;
                exe.parent()
                    .and_then(Path::parent)
                    .map(Path::to_path_buf)
                    .ok_or_else(|| {
                        fail(
                            IO_ERROR,
                            "phase: internal, cannot derive root from executable",
                        )
                    })?
            }
        };
        // The supervisor chdirs into the job cwd, so every state path must be
        // absolute before that happens.
        if root.is_relative() {
            root = std::env::current_dir()
                .map_err(|err| {
                    fail(
                        IO_ERROR,
                        &format!("phase: internal, cannot resolve root: {err}"),
                    )
                })?
                .join(root);
        }
        Ok(Self {
            jobs: root.join("jobs"),
        })
    }

    pub fn job_dir(&self, name: &str) -> PathBuf {
        self.jobs.join(name)
    }
}

/// Print a diagnostic to stderr and return the exit code.
pub fn fail(code: i32, message: &str) -> i32 {
    eprintln!("{message}");
    code
}

/// Entry point for the binary.  `args` excludes `argv[0]`.
pub fn run(args: Vec<OsString>) -> i32 {
    let ctx = match Ctx::resolve() {
        Ok(ctx) => ctx,
        Err(code) => return code,
    };
    let Some(verb) = args.first().and_then(|arg| arg.to_str()) else {
        return usage();
    };
    let rest = &args[1..];
    match verb {
        "start" => commands::start(&ctx, rest),
        "list" => commands::list(&ctx, rest),
        "read" => commands::read(&ctx, rest),
        "write" => commands::write(&ctx, rest),
        "resize" => commands::resize(&ctx, rest),
        "kill" => commands::kill(&ctx, rest),
        "remove" => commands::remove(&ctx, rest),
        _ => usage(),
    }
}

fn usage() -> i32 {
    eprintln!(
        "usage: sup start [--pty] <name> <cwd> <deadline_ms> [arg...]\n       \
         sup list [name]\n       \
         sup read <name> <stdout|stderr> <offset> <limit> [max_ms]\n       \
         sup write <name>\n       \
         sup resize <name> <cols> <rows>\n       \
         sup kill <name>\n       \
         sup remove <name> [name...]"
    );
    USAGE
}

/// Validate a job name.  The name is the only externally supplied string that
/// becomes a path component, so the rule is strict:
/// `[A-Za-z0-9._-]{1,64}`, and `.`/`..` are rejected explicitly.
pub fn validate_name(name: &std::ffi::OsStr) -> Result<String, i32> {
    use std::os::unix::ffi::OsStrExt;
    let bytes = name.as_bytes();
    let bad = |why: &str| fail(USAGE, &format!("phase: usage, invalid job name ({why})"));
    if bytes.is_empty() {
        return Err(bad("empty"));
    }
    if bytes.len() > 64 {
        return Err(bad("longer than 64 bytes"));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(bad("only [A-Za-z0-9._-] allowed"));
    }
    if bytes == b"." || bytes == b".." {
        return Err(bad("dot components are not allowed"));
    }
    Ok(String::from_utf8_lossy(bytes).into_owned())
}

pub fn parse_u64(value: &std::ffi::OsStr, what: &str) -> Result<u64, i32> {
    value
        .to_str()
        .and_then(|text| text.parse::<u64>().ok())
        .ok_or_else(|| {
            fail(
                USAGE,
                &format!("phase: usage, {what} must be a non-negative integer"),
            )
        })
}
