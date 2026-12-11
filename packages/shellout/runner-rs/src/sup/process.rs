//! Process mechanics: start identity, liveness, pipes, fork/exec and the
//! supervisor's wait/deadline loop.
//!
//! The supervisor is a single thread.  It forks once from `sup start`, calls
//! `setsid()` and ignores `SIGHUP`, redirects 0/1/2 to files, then forks the
//! actual command.  The command gets its own process group (`setpgid(0, 0)`)
//! so `kill <name>` can signal the whole tree with `kill(-pid, ...)`.
//!
//! Two pipes make startup deterministic:
//! * `exec_status` carries the errno text of a failed `execve`; a clean EOF
//!   means the command is executing.  The write end is `O_CLOEXEC`, so a
//!   successful exec closes it automatically.
//! * `ready` is written only after 0/1/2 point at the job files and the exec
//!   outcome is known, so `sup start` never returns before the supervisor is
//!   detached and never reports `started` for an instantly failing command.

use std::ffi::{CStr, CString, OsStr, OsString};
use std::fs;
use std::io::{self, Read};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::io::{IntoRawFd, RawFd};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::sup::fsutil;

/// TERM -> KILL grace period.  Not specified by the design; 5 s keeps a
/// well-behaved command from being SIGKILLed while still bounding `kill`.
pub const KILL_GRACE_MS: u64 = 5_000;
const WAIT_POLL: Duration = Duration::from_millis(25);

/// Pre-built argv/environment inputs for the command.  Built before `fork` so
/// the post-fork child only has to call `execv`.
pub struct ExecSpec {
    pub cwd: CString,
    pub cmd: CString,
    pub argv: Vec<CString>,
    pub fallback_argv: Vec<CString>,
}

impl ExecSpec {
    pub fn new(cwd: &OsStr, cmd_path: &Path, tail: &[OsString]) -> io::Result<Self> {
        let cwd = CString::new(cwd.as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "cwd contains NUL"))?;
        let cmd_text = cmd_path.as_os_str().as_bytes();
        let cmd = CString::new(cmd_text)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL"))?;
        let mut argv = Vec::with_capacity(tail.len() + 1);
        argv.push(cmd.clone());
        for arg in tail {
            argv.push(CString::new(arg.as_bytes()).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidInput, "argument contains NUL")
            })?);
        }
        let mut fallback_argv = Vec::with_capacity(tail.len() + 2);
        fallback_argv.push(c"/bin/sh".to_owned());
        fallback_argv.extend(argv.iter().cloned());
        Ok(Self {
            cwd,
            cmd,
            argv,
            fallback_argv,
        })
    }
}

/// The part of a process identity used for pid-reuse detection.
#[derive(Clone, Copy)]
struct StartIdentity {
    state: u8,
    ticks: u64,
}

#[cfg(target_os = "linux")]
fn start_identity(pid: libc::pid_t) -> Option<StartIdentity> {
    let data = fs::read(format!("/proc/{pid}/stat")).ok()?;
    // The command name is parenthesised and may itself contain spaces or
    // parentheses, so field 3 starts after the *last* ')'.
    let close = data.iter().rposition(|&byte| byte == b')')?;
    let mut fields = data[close + 1..]
        .split(|byte| byte.is_ascii_whitespace())
        .filter(|field| !field.is_empty());
    let state = *fields.next()?.first()?;
    // Field 3 (state) was just consumed; field 22 (starttime) is the 19th
    // remaining token.
    let ticks = std::str::from_utf8(fields.nth(18)?).ok()?.parse().ok()?;
    Some(StartIdentity { state, ticks })
}

#[cfg(target_os = "macos")]
fn start_identity(pid: libc::pid_t) -> Option<StartIdentity> {
    // SAFETY: `libc::proc_bsdinfo` is a plain C struct where all-zero bytes are
    // a valid initial representation before `proc_pidinfo` populates it.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: `&mut info` points to a valid `proc_bsdinfo` buffer of `size` bytes.
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            &mut info as *mut _ as *mut libc::c_void,
            size,
        )
    };
    if read <= 0 {
        return None;
    }
    // SZOMB == 5; libc does not expose the constant on all versions.
    let state = if info.pbi_status == 5 { b'Z' } else { b'R' };
    let ticks = info
        .pbi_start_tvsec
        .wrapping_mul(1_000_000)
        .wrapping_add(info.pbi_start_tvusec);
    Some(StartIdentity { state, ticks })
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn start_identity(_pid: libc::pid_t) -> Option<StartIdentity> {
    None
}

/// Start identity as stored in `jobs/<name>/start_ticks`.
pub fn process_start_id(pid: libc::pid_t) -> Option<u64> {
    start_identity(pid).map(|id| id.ticks)
}

/// A process is alive only when its pid still carries the recorded start
/// identity.  Without an identity we return false: guessing from `kill(pid, 0)`
/// would happily signal a recycled pid, which is exactly what A7 forbids.
pub fn alive(pid: libc::pid_t, expected: Option<u64>) -> bool {
    if pid <= 0 {
        return false;
    }
    let Some(expected) = expected else {
        return false;
    };
    match start_identity(pid) {
        Some(identity) => identity.state != b'Z' && identity.ticks == expected,
        None => false,
    }
}

/// Format a waitpid status as `<code>` or `signal:<NAME>`.
pub fn status_text(status: libc::c_int) -> String {
    if libc::WIFEXITED(status) {
        libc::WEXITSTATUS(status).to_string()
    } else if libc::WIFSIGNALED(status) {
        format!("signal:{}", signal_name(libc::WTERMSIG(status)))
    } else {
        "signal:UNKNOWN".to_string()
    }
}

pub fn signal_name(signal: libc::c_int) -> &'static str {
    match signal {
        libc::SIGHUP => "HUP",
        libc::SIGINT => "INT",
        libc::SIGQUIT => "QUIT",
        libc::SIGILL => "ILL",
        libc::SIGTRAP => "TRAP",
        libc::SIGABRT => "ABRT",
        libc::SIGBUS => "BUS",
        libc::SIGFPE => "FPE",
        libc::SIGKILL => "KILL",
        libc::SIGUSR1 => "USR1",
        libc::SIGSEGV => "SEGV",
        libc::SIGUSR2 => "USR2",
        libc::SIGPIPE => "PIPE",
        libc::SIGALRM => "ALRM",
        libc::SIGTERM => "TERM",
        libc::SIGCHLD => "CHLD",
        libc::SIGCONT => "CONT",
        libc::SIGSTOP => "STOP",
        libc::SIGTSTP => "TSTP",
        libc::SIGTTIN => "TTIN",
        libc::SIGTTOU => "TTOU",
        libc::SIGURG => "URG",
        libc::SIGXCPU => "XCPU",
        libc::SIGXFSZ => "XFSZ",
        libc::SIGVTALRM => "VTALRM",
        libc::SIGPROF => "PROF",
        libc::SIGWINCH => "WINCH",
        #[cfg(target_os = "linux")]
        libc::SIGSTKFLT => "STKFLT",
        libc::SIGIO => "IO",
        #[cfg(target_os = "linux")]
        libc::SIGPWR => "PWR",
        libc::SIGSYS => "SYS",
        _ => "UNKNOWN",
    }
}

/// Fork a pipe with both ends close-on-exec.
pub fn pipe_cloexec() -> io::Result<(RawFd, RawFd)> {
    let mut fds = [0 as libc::c_int; 2];
    // SAFETY: `fds` is a valid 2-element `c_int` array writable by `pipe(2)`.
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    for fd in fds {
        set_cloexec(fd);
    }
    Ok((fds[0], fds[1]))
}

fn set_cloexec(fd: RawFd) {
    // SAFETY: `fd` is a valid open pipe descriptor created by `pipe_cloexec`.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags >= 0 {
            libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
        }
    }
}

pub fn close_fd(fd: RawFd) {
    if fd >= 0 {
        // SAFETY: `fd` is a non-negative descriptor owned by the caller to close.
        unsafe {
            libc::close(fd);
        }
    }
}

/// Write all of `bytes` to a raw file descriptor, stopping on error or EOF.
///
/// # Safety
///
/// `fd` must be a valid open writable file descriptor owned by this process.
unsafe fn write_fd(fd: RawFd, bytes: &[u8]) {
    let mut off = 0;
    while off < bytes.len() {
        // SAFETY: `bytes[off..]` is a valid slice of length `bytes.len() - off`,
        // and the caller guarantees `fd` is a valid open writable descriptor.
        let written = unsafe {
            libc::write(
                fd,
                bytes[off..].as_ptr() as *const libc::c_void,
                bytes.len() - off,
            )
        };
        if written <= 0 {
            return;
        }
        off += written as usize;
    }
}

/// Read from a raw file descriptor until EOF or a non-`EINTR` error.
///
/// # Safety
///
/// `fd` must be a valid open readable file descriptor owned by this process.
unsafe fn read_fd_to_end(fd: RawFd) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf = [0u8; 1024];
    loop {
        // SAFETY: `buf` is a valid writable stack buffer of `buf.len()` bytes,
        // and the caller guarantees `fd` is a valid open readable descriptor.
        let read = unsafe { libc::read(fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len()) };
        if read == 0 {
            break;
        }
        if read < 0 {
            if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        out.extend_from_slice(&buf[..read as usize]);
    }
    out
}

fn report_failure(jobdir: &Path, ready: RawFd, message: &str) -> ! {
    let _ = fsutil::write_atomic(jobdir, "state", b"failed\n");
    let line = format!("err\t{message}\n");
    // SAFETY: `ready` is the supervisor's open readiness pipe write end, and
    // `_exit(1)` immediately terminates the forked supervisor without running
    // parent atexit handlers.
    unsafe {
        write_fd(ready, line.as_bytes());
        close_fd(ready);
        libc::_exit(1);
    }
}

fn open_append(path: &Path) -> io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)
}

fn open_stdin(jobdir: &Path) -> io::Result<fs::File> {
    let input = jobdir.join("stdin");
    if input.exists() {
        fs::File::open(input)
    } else {
        fs::File::open("/dev/null")
    }
}

fn dup2_checked(from: RawFd, to: RawFd) -> io::Result<()> {
    if from == to {
        return Ok(());
    }
    // SAFETY: `from` is an open descriptor owned by this process and `to` is a
    // target stdio slot (0/1/2); invalid descriptors fail cleanly with EBADF.
    if unsafe { libc::dup2(from, to) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// First shebang token of `cmd`, used to name a missing interpreter.
fn shebang_interpreter(cmd: &Path) -> Option<String> {
    let mut data = Vec::new();
    fs::File::open(cmd)
        .ok()?
        .take(512)
        .read_to_end(&mut data)
        .ok()?;
    if !data.starts_with(b"#!") {
        return None;
    }
    let line = data[2..].split(|&byte| byte == b'\n').next()?;
    let token = line
        .split(|byte| byte.is_ascii_whitespace())
        .find(|token| !token.is_empty())?;
    Some(String::from_utf8_lossy(token).into_owned())
}

fn describe_exec_error(record: &[u8], cmd: &Path) -> String {
    let text = String::from_utf8_lossy(record);
    let mut parts = text.trim().splitn(2, '\t');
    let kind = parts.next().unwrap_or("launch");
    let detail = parts.next().unwrap_or("");
    match kind {
        "enoent" => {
            let missing = if detail.is_empty() {
                shebang_interpreter(cmd).unwrap_or_else(|| cmd.display().to_string())
            } else {
                detail.to_string()
            };
            format!("phase: start, missing: {missing}")
        }
        "eacces" => {
            // The caller maps the `phase: start` + `missing:` pair, so keep
            // that shape and add the concrete permission fact afterwards.
            let target = if detail.is_empty() {
                cmd.display().to_string()
            } else {
                detail.to_string()
            };
            format!("phase: start, missing: {target} (permission denied)")
        }
        _ => format!("phase: start, error: exec failed ({detail})"),
    }
}

/// Command side of the second fork. Never returns.
///
/// # Safety
///
/// Must be called only in the single-threaded post-fork command child, with
/// `exec_status` as a valid open `O_CLOEXEC` pipe write descriptor.
unsafe fn exec_command(spec: &ExecSpec, exec_status: RawFd) -> ! {
    let mut argv: Vec<*const libc::c_char> = spec.argv.iter().map(|arg| arg.as_ptr()).collect();
    argv.push(std::ptr::null());
    // SAFETY: `spec.cmd` and every `spec.argv` entry are valid NUL-terminated
    // `CString`s alive across the call, and `argv` is NULL-terminated.
    unsafe {
        libc::execv(spec.cmd.as_ptr(), argv.as_ptr());
    }
    let err = io::Error::last_os_error();
    let errno = err.raw_os_error().unwrap_or(0);
    if errno == libc::ENOEXEC {
        // No shebang and not an ELF binary: behave like `sh script`.
        let mut fallback: Vec<*const libc::c_char> =
            spec.fallback_argv.iter().map(|arg| arg.as_ptr()).collect();
        fallback.push(std::ptr::null());
        // SAFETY: `spec.fallback_argv` starts with `c"/bin/sh"` and every entry
        // is a valid NUL-terminated `CString` alive across the call; `fallback`
        // is NULL-terminated.
        unsafe {
            libc::execv(fallback[0], fallback.as_ptr());
        }
    }
    let errno = io::Error::last_os_error().raw_os_error().unwrap_or(errno);
    let cmd = spec.cmd.to_string_lossy();
    let (kind, detail) = if errno == libc::ENOENT {
        let interpreter = shebang_interpreter(Path::new(&*cmd)).unwrap_or_else(|| cmd.to_string());
        ("enoent", interpreter)
    } else if errno == libc::EACCES {
        let interpreter = shebang_interpreter(Path::new(&*cmd)).unwrap_or_else(|| cmd.to_string());
        ("eacces", interpreter)
    } else {
        ("launch", format!("errno {errno}"))
    };
    let record = format!("{kind}\t{detail}\0");
    // SAFETY: Caller guarantees `exec_status` is a valid open pipe write fd,
    // and `_exit(127)` terminates the forked child without unwinding.
    unsafe {
        write_fd(exec_status, record.as_bytes());
        close_fd(exec_status);
        libc::_exit(127);
    }
}

fn baseline_environment(name: &str) {
    // Must be read before clearenv: the child deliberately inherits nothing
    // from the ssh session.
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(home_from_passwd);
    let home_c = CString::new(home.as_os_str().as_bytes()).unwrap_or_else(|_| c"/".to_owned());
    clear_environment();
    let static_vars: [(&CStr, &CStr); 7] = [
        (
            c"PATH",
            c"/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        ),
        (c"LANG", c"C.UTF-8"),
        (c"LC_ALL", c"C.UTF-8"),
        (c"TERM", c"dumb"),
        (c"NO_COLOR", c"1"),
        (c"PAGER", c"cat"),
        (c"GIT_PAGER", c"cat"),
    ];
    for (key, value) in static_vars {
        // SAFETY: Both `key` and `value` are valid NUL-terminated static C
        // strings, and this runs in the single-threaded post-fork child.
        unsafe {
            libc::setenv(key.as_ptr(), value.as_ptr(), 1);
        }
    }
    // SAFETY: `c"HOME"` and `home_c` are valid NUL-terminated C strings in the
    // single-threaded post-fork child.
    unsafe {
        libc::setenv(c"HOME".as_ptr(), home_c.as_ptr(), 1);
    }
    if let Ok(job_id) = CString::new(name) {
        // SAFETY: `c"DSH_JOB_ID"` and `job_id` are valid NUL-terminated C
        // strings in the single-threaded post-fork child.
        unsafe {
            libc::setenv(c"DSH_JOB_ID".as_ptr(), job_id.as_ptr(), 1);
        }
    }
}

/// Apply the caller's environment after the baseline, with block values
/// overriding baseline defaults. `DSH_JOB_ID` is already filtered out.
fn apply_environment(environment: &[(CString, CString)]) {
    for (key, value) in environment {
        // SAFETY: `key` and `value` are valid NUL-terminated `CString`s, and
        // this runs in the single-threaded post-fork child before `execv`.
        unsafe {
            libc::setenv(key.as_ptr(), value.as_ptr(), 1);
        }
    }
}

/// Drop every inherited variable before the baseline is installed.
///
/// `clearenv` is a glibc extension; darwin has no such call, so unset the names
/// read from the live environment instead. The list is collected up front
/// because unsetting mutates the environment being walked.
fn clear_environment() {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    // SAFETY: Runs in the single-threaded post-fork child before `execv`.
    unsafe {
        libc::clearenv();
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        use std::os::unix::ffi::OsStrExt;
        let names: Vec<Vec<u8>> = std::env::vars_os()
            .map(|(key, _)| key.as_bytes().to_vec())
            .collect();
        for name in names {
            if let Ok(key) = CString::new(name) {
                // SAFETY: `key` is a valid NUL-terminated `CString`, and this
                // runs in the single-threaded post-fork child before `execv`.
                unsafe {
                    libc::unsetenv(key.as_ptr());
                }
            }
        }
    }
}

fn home_from_passwd() -> PathBuf {
    // SAFETY: Runs in the single-threaded post-fork child; `entry` and
    // `(*entry).pw_dir` are checked non-null before reading the C string.
    unsafe {
        let entry = libc::getpwuid(libc::geteuid());
        if entry.is_null() || (*entry).pw_dir.is_null() {
            return PathBuf::from("/");
        }
        PathBuf::from(
            CStr::from_ptr((*entry).pw_dir)
                .to_string_lossy()
                .into_owned(),
        )
    }
}

/// Supervisor half of `start`. Runs in the first child and never returns.
///
/// `ready` is written with `ok` only after the command is executing and all
/// state files are on disk; the parent prints `started` from that.
///
/// # Safety
///
/// Must be called only in the single-threaded post-fork supervisor child.
/// `ready`, `exec_read`, and `exec_write` must be valid open pipe descriptors
/// exclusively owned by this supervisor process.
#[allow(clippy::too_many_arguments)]
pub unsafe fn run_supervisor(
    jobdir: &Path,
    name: &str,
    spec: &ExecSpec,
    environment: &[(CString, CString)],
    deadline_ms: u64,
    pty: bool,
    ready: RawFd,
    exec_read: RawFd,
    exec_write: RawFd,
) -> ! {
    // SAFETY: Ignoring SIGHUP, starting a new session via `setsid`, and calling
    // `chdir` with `spec.cwd` (a valid NUL-terminated `CString`) are safe in
    // this single-threaded supervisor process.
    unsafe {
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        if libc::setsid() < 0 {
            let err = io::Error::last_os_error();
            report_failure(
                jobdir,
                ready,
                &format!("phase: start, error: setsid failed: {err}"),
            );
        }
        if libc::chdir(spec.cwd.as_ptr()) != 0 {
            let err = io::Error::last_os_error();
            report_failure(
                jobdir,
                ready,
                &format!(
                    "phase: start, error: cannot chdir to {}: {err}",
                    spec.cwd.to_string_lossy()
                ),
            );
        }
    }

    // A pty run gets a terminal on 0/1/2 instead of the three files. The slave
    // is duplicated in the *child* only: a supervisor that also pointed its own
    // stdio at the slave would keep the terminal alive after the command exits,
    // and the drain read would block forever instead of reporting EIO.
    let mut pty_master: Option<RawFd> = None;
    let mut pty_slave: Option<RawFd> = None;
    if pty {
        if let Err(err) = crate::sup::pty::create_control(jobdir) {
            report_failure(
                jobdir,
                ready,
                &format!("phase: start, error: cannot create control channel: {err}"),
            );
        }
        match crate::sup::pty::open_pair(
            crate::sup::pty::DEFAULT_COLS,
            crate::sup::pty::DEFAULT_ROWS,
        ) {
            Ok((master, slave)) => {
                pty_master = Some(master);
                pty_slave = Some(slave);
            }
            Err(err) => report_failure(
                jobdir,
                ready,
                &format!("phase: start, error: cannot allocate a terminal: {err}"),
            ),
        }
    }

    let stdin = open_stdin(jobdir);
    let stdout = open_append(&jobdir.join("stdout"));
    let stderr = open_append(&jobdir.join("stderr"));
    let (stdin, stdout, stderr) = match (stdin, stdout, stderr) {
        (Ok(a), Ok(b), Ok(c)) => (a, b, c),
        (Err(err), _, _) | (_, Err(err), _) | (_, _, Err(err)) => {
            report_failure(
                jobdir,
                ready,
                &format!("phase: start, error: cannot open job files: {err}"),
            );
        }
    };
    let stdin_fd = stdin.into_raw_fd();
    let stdout_fd = stdout.into_raw_fd();
    let stderr_fd = stderr.into_raw_fd();
    // Redirection must be complete before the parent is told `started`;
    // otherwise the supervisor would hold the ssh channel's stdout open.
    // A pty run already holds the terminal on 0/1/2; its files are only
    // opened so a failed allocation still leaves them behind for diagnosis.
    // A pty run must not keep the caller's streams: the supervisor outlives
    // `start`, so an inherited stdout would hold the caller's pipe open and
    // `wait_with_output` (or a pipe-reading transport) would never see EOF.
    // Point them at /dev/null; the command gets the terminal instead.
    let redirect = (|| -> io::Result<()> {
        if pty_master.is_none() {
            dup2_checked(stdin_fd, 0)?;
            dup2_checked(stdout_fd, 1)?;
            dup2_checked(stderr_fd, 2)?;
        } else {
            let null = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open("/dev/null")?;
            let null_fd = null.into_raw_fd();
            dup2_checked(null_fd, 0)?;
            dup2_checked(null_fd, 1)?;
            dup2_checked(null_fd, 2)?;
            if null_fd > 2 {
                close_fd(null_fd);
            }
        }
        Ok(())
    })();
    for fd in [stdin_fd, stdout_fd, stderr_fd] {
        if fd > 2 {
            close_fd(fd);
        }
    }
    if let Err(err) = redirect {
        report_failure(
            jobdir,
            ready,
            &format!("phase: start, error: cannot redirect job streams: {err}"),
        );
    }

    if jobdir.join("killed").exists() {
        if let Some(master) = pty_master {
            close_fd(master);
        }
        if let Some(slave) = pty_slave {
            close_fd(slave);
        }
        close_fd(exec_read);
        close_fd(exec_write);
        let _ = fsutil::write_atomic(jobdir, "rc", b"signal:TERM\n");
        let _ = fsutil::write_atomic(jobdir, "state", b"settled\n");
        // SAFETY: Caller guarantees `ready` is a valid open pipe write fd owned
        // by this supervisor, and `_exit(0)` terminates cleanly after settling.
        unsafe {
            write_fd(ready, b"ok\n");
            close_fd(ready);
            libc::_exit(0);
        }
    }

    // SAFETY: The supervisor is single-threaded; the child sets its process
    // group, configures environment/stdio, and calls `execv` or `_exit`.
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        let err = io::Error::last_os_error();
        report_failure(
            jobdir,
            ready,
            &format!("phase: start, error: fork failed: {err}"),
        );
    }
    if pid == 0 {
        // Command.
        // SAFETY: We are in the single-threaded post-fork command child;
        // `exec_write` is a valid open pipe fd, and `exec_command` never returns.
        unsafe {
            libc::setpgid(0, 0);
            libc::signal(libc::SIGHUP, libc::SIG_DFL);
            close_fd(exec_read);
            close_fd(ready);
            if let Some(slave) = pty_slave {
                if let Some(master) = pty_master {
                    close_fd(master);
                }
                if dup2_checked(slave, 0).is_err()
                    || dup2_checked(slave, 1).is_err()
                    || dup2_checked(slave, 2).is_err()
                {
                    libc::_exit(127);
                }
                if slave > 2 {
                    close_fd(slave);
                }
            }
            baseline_environment(name);
            apply_environment(environment);
            exec_command(spec, exec_write);
        }
    }

    // Supervisor.
    if let Some(slave) = pty_slave {
        close_fd(slave);
    }
    close_fd(exec_write);
    // SAFETY: Caller guarantees `exec_read` is a valid open pipe read fd owned
    // by this supervisor.
    let failure = unsafe { read_fd_to_end(exec_read) };
    close_fd(exec_read);
    if !failure.is_empty() {
        let message = describe_exec_error(&failure, Path::new(spec.cmd.to_string_lossy().as_ref()));
        report_failure(jobdir, ready, &message);
    }

    // Write `start_ticks` before `pid` so `alive(pid, start_ticks)` never
    // observes a `pid` without its start identity.
    if let Some(ticks) = process_start_id(pid) {
        let _ = fsutil::write_atomic(jobdir, "start_ticks", format!("{ticks}\n").as_bytes());
    }
    let _ = fsutil::write_atomic(jobdir, "pid", format!("{pid}\n").as_bytes());
    if jobdir.join("killed").exists() {
        if let Some(master) = pty_master {
            close_fd(master);
        }
        // SAFETY: Caller guarantees `ready` is a valid open pipe write fd owned
        // by this supervisor.
        unsafe {
            write_fd(ready, b"ok\n");
            close_fd(ready);
        }
        settle_killed(jobdir, name, pid);
    }
    if fsutil::write_atomic(jobdir, "state", b"running\n").is_err() {
        if let Some(master) = pty_master {
            close_fd(master);
        }
        let _ = kill_and_reap(pid);
        terminate_survivors(name);
        report_failure(
            jobdir,
            ready,
            "phase: start, error: cannot write state file",
        );
    }
    // SAFETY: Caller guarantees `ready` is a valid open pipe write fd owned by
    // this supervisor.
    unsafe {
        write_fd(ready, b"ok\n");
        close_fd(ready);
    }
    if jobdir.join("killed").exists() {
        if let Some(master) = pty_master {
            close_fd(master);
        }
        settle_killed(jobdir, name, pid);
    }

    if let Some(master) = pty_master {
        // SAFETY: `master` is a valid open non-blocking PTY master fd owned by
        // this single-threaded supervisor, and `pid` is our direct child.
        unsafe { crate::sup::pty::supervise(jobdir, name, pid, deadline_ms, master) }
    }
    supervise(jobdir, name, pid, deadline_ms)
}

/// Immediately kill, reap, and settle a child when `sup kill` arrived during
/// startup and recorded the `killed` sentinel before `supervise()` began.
fn settle_killed(jobdir: &Path, name: &str, pid: libc::pid_t) -> ! {
    let rc = match kill_and_reap(pid) {
        Some(status) => status_text(status),
        None => "signal:TERM".to_string(),
    };
    let _ = fsutil::write_atomic(jobdir, "rc", format!("{rc}\n").as_bytes());
    let _ = fsutil::write_atomic(jobdir, "state", b"settled\n");
    terminate_survivors(name);
    // SAFETY: Terminates the forked supervisor cleanly after settling state.
    unsafe { libc::_exit(0) }
}

/// Wait for the command, enforce the deadline and write `rc`/`state`.
fn supervise(jobdir: &Path, name: &str, pid: libc::pid_t, deadline_ms: u64) -> ! {
    let deadline = (deadline_ms > 0).then(|| Instant::now() + Duration::from_millis(deadline_ms));
    let mut status: libc::c_int = 0;
    let mut timed_out = false;
    'wait: loop {
        // SAFETY: `pid` is our direct child process and `&mut status` is a
        // valid writable stack pointer.
        let reaped = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
        if reaped == pid {
            break;
        }
        if reaped < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ECHILD) {
                // The child is gone but its status is unavailable (it should
                // not happen when the supervisor is the parent).  Report the
                // only fact we have rather than inventing success.
                let _ = fsutil::write_atomic(jobdir, "rc", b"signal:UNKNOWN\n");
                let _ = fsutil::write_atomic(jobdir, "state", b"settled\n");
                // SAFETY: Terminates the forked supervisor cleanly without
                // running parent atexit handlers.
                unsafe { libc::_exit(0) };
            }
        }
        if let Some(at) = deadline {
            if !timed_out && Instant::now() >= at {
                timed_out = true;
                let _ = fsutil::write_atomic(jobdir, "timed_out", b"1\n");
                signal_job(pid, libc::SIGTERM);
                let grace = Instant::now();
                loop {
                    // SAFETY: `pid` is our direct child and `&mut status` is a
                    // valid writable stack pointer.
                    let reaped = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
                    if reaped == pid || reaped < 0 {
                        break 'wait;
                    }
                    if grace.elapsed() >= Duration::from_millis(KILL_GRACE_MS) {
                        signal_job(pid, libc::SIGKILL);
                        // SAFETY: Blocking wait on our direct child after SIGKILL.
                        unsafe {
                            libc::waitpid(pid, &mut status, 0);
                        }
                        break 'wait;
                    }
                    std::thread::sleep(WAIT_POLL);
                }
            }
        }
        std::thread::sleep(WAIT_POLL);
    }

    // A deadline kill is reported as 124 regardless of which signal actually
    // ended the command; a command that exits 124 itself gets no timed_out.
    let rc = if timed_out {
        "124".to_string()
    } else {
        status_text(status)
    };
    let _ = fsutil::write_atomic(jobdir, "rc", format!("{rc}\n").as_bytes());
    let _ = fsutil::write_atomic(jobdir, "state", b"settled\n");
    terminate_survivors(name);
    // SAFETY: Terminates the forked supervisor cleanly after settling state.
    unsafe { libc::_exit(0) }
}

/// Pids that still carry `DSH_JOB_ID=<name>` in their environment, excluding
/// ourselves and init.  This is the backstop for a command that escaped its
/// process group with `setsid` (A15).  Linux only; elsewhere the scan is a
/// no-op.
pub fn job_survivors(name: &str) -> Vec<libc::pid_t> {
    #[cfg(not(target_os = "linux"))]
    {
        let _ = name;
        return Vec::new();
    }
    #[cfg(target_os = "linux")]
    {
        let marker = format!("DSH_JOB_ID={name}");
        let mut pids = Vec::new();
        let Ok(entries) = fs::read_dir("/proc") else {
            return pids;
        };
        let self_pid = std::process::id() as libc::pid_t;
        for entry in entries.flatten() {
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|text| text.parse::<libc::pid_t>().ok())
            else {
                continue;
            };
            if pid <= 1 || pid == self_pid {
                continue;
            }
            let Ok(environ) = fs::read(format!("/proc/{pid}/environ")) else {
                continue;
            };
            if environ
                .split(|&byte| byte == 0)
                .any(|item| item == marker.as_bytes())
            {
                pids.push(pid);
            }
        }
        pids
    }
}

pub fn terminate_survivors(name: &str) {
    for pid in job_survivors(name) {
        // SAFETY: `pid` is a positive non-init PID matched by `DSH_JOB_ID`.
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
    }
}

/// Signal the job's process group, falling back to the leader pid when
/// `setpgid` did not take effect.  The fallback matters: a missed group lead
/// would otherwise make the deadline timer unable to kill anything.
pub fn signal_job(pid: libc::pid_t, signal: libc::c_int) {
    // SAFETY: `pid` is a positive job leader PID; `-pid` targets its process group.
    let group = unsafe { libc::kill(-pid, signal) };
    if group != 0 {
        // SAFETY: Fallback to signaling the leader PID directly if process group signaling failed.
        unsafe {
            libc::kill(pid, signal);
        }
    }
}

fn job_running(pid: libc::pid_t) -> bool {
    // SAFETY: Signal `0` performs an existence check without delivering a signal.
    unsafe { libc::kill(-pid, 0) == 0 || libc::kill(pid, 0) == 0 }
}

/// Terminate a direct child process group (SIGTERM, escalating to SIGKILL after
/// `KILL_GRACE_MS`) and reap the leader via `waitpid` so it cannot linger as a
/// zombie. Returns the leader's wait status when reaped.
pub fn kill_and_reap(pid: libc::pid_t) -> Option<libc::c_int> {
    if pid <= 0 {
        return None;
    }
    signal_job(pid, libc::SIGTERM);
    let mut status: libc::c_int = 0;
    let grace = Instant::now();
    loop {
        // SAFETY: `pid` is our direct child and `&mut status` is a valid stack pointer.
        let reaped = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
        if reaped == pid {
            return Some(status);
        }
        if reaped < 0 {
            if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return None;
        }
        if grace.elapsed() >= Duration::from_millis(KILL_GRACE_MS) {
            signal_job(pid, libc::SIGKILL);
            // Target the direct child PID explicitly in addition to `-pid`: if
            // the child moved to another process group while a descendant kept
            // pgrp `pid` alive, `signal_job`'s fallback would not fire and
            // blocking `waitpid` below would hang.
            // SAFETY: `pid` is our direct un-reaped child process.
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
            loop {
                // SAFETY: Blocking wait on our direct child after SIGKILL.
                let reaped = unsafe { libc::waitpid(pid, &mut status, 0) };
                if reaped == pid {
                    return Some(status);
                }
                if reaped < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                return None;
            }
        }
        std::thread::sleep(WAIT_POLL);
    }
}

/// `kill -TERM` a job's process group, escalating to SIGKILL after the grace
/// period.  Returns true when a signal was sent (the caller distinguishes
/// "already dead" from "missing job").
pub fn kill_group(pid: libc::pid_t) -> bool {
    if pid <= 0 {
        return false;
    }
    signal_job(pid, libc::SIGTERM);
    let grace = Instant::now();
    loop {
        if !job_running(pid) {
            return true;
        }
        if grace.elapsed() >= Duration::from_millis(KILL_GRACE_MS) {
            signal_job(pid, libc::SIGKILL);
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Parse the `pid` file.
pub fn read_pid(jobdir: &Path) -> Option<libc::pid_t> {
    fsutil::read_trimmed(&jobdir.join("pid"))?.parse().ok()
}

pub fn read_start_ticks(jobdir: &Path) -> Option<u64> {
    fsutil::read_trimmed(&jobdir.join("start_ticks"))?
        .parse()
        .ok()
}
