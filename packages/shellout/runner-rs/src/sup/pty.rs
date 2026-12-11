//! PTY support for `sup start --pty`.
//!
//! A plain pipe cannot serve an interactive program: no tty means no line
//! editing, no `SIGINT` from Ctrl-C, no window size, and no way for `ssh` to
//! forward a terminal. The supervisor already lives for the whole run, so it
//! can own a pty master for the run's lifetime — which is exactly what makes the
//! session survive the DSH host: the master lives here, on this machine.
//!
//! Output: a pty merges stdout and stderr into one stream, and the terminal
//! echoes input. Both facts reach the caller unchanged, into `stdout`; a pty run
//! leaves `stderr` empty on purpose rather than pretending the split survived.
//!
//! Input: `sup write` opens the control FIFO and pushes bytes; the supervisor
//! forwards them to the master. Because the supervisor keeps both ends alive,
//! a write that closes its handle does not look like EOF to the program — the
//! caller decides when to send `\u{4}` (Ctrl-D) instead.

use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::io::{AsRawFd, IntoRawFd, RawFd};
use std::path::Path;
use std::time::{Duration, Instant};

use crate::sup::fsutil;
use crate::sup::process::{close_fd, KILL_GRACE_MS};

/// Poll interval for the supervisor loop.
const POLL_MS: libc::c_int = 25;
/// Maximum bytes buffered between the control FIFO and a slow PTY master.
const MAX_PENDING_INPUT: usize = 256 * 1024;
/// Upper bound for draining remaining PTY master bytes after the child exits.
const POST_EXIT_DRAIN_MS: u64 = 200;
/// Default terminal size; the caller can change it with `sup resize`.
pub const DEFAULT_COLS: u16 = 120;
pub const DEFAULT_ROWS: u16 = 30;

/// Allocate a pty pair sized to the defaults, with `O_NONBLOCK` on `master`.
pub fn open_pair(cols: u16, rows: u16) -> std::io::Result<(RawFd, RawFd)> {
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    let mut size: libc::winsize = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // macOS `libc::openpty` takes `*mut winsize` while Linux takes `*const winsize`.
    // SAFETY: `master`, `slave`, and `size` are valid stack pointers for `openpty(3)`.
    #[allow(clippy::unnecessary_mut_passed)]
    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut size,
        )
    };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `master` is a valid open PTY master descriptor returned by `openpty`.
    let flags = unsafe { libc::fcntl(master, libc::F_GETFL) };
    // SAFETY: `master` is a valid open PTY master descriptor; setting `O_NONBLOCK`
    // preserves the existing flags.
    if flags < 0 || unsafe { libc::fcntl(master, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        let err = std::io::Error::last_os_error();
        close_fd(master);
        close_fd(slave);
        return Err(err);
    }
    Ok((master, slave))
}

/// Create the control FIFO a `sup write` handle pushes bytes into.
pub fn create_control(jobdir: &Path) -> std::io::Result<()> {
    let path = jobdir.join("control");
    let name = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path contains NUL"))?;
    // SAFETY: `name` is a valid NUL-terminated `CString` path.
    let rc = unsafe { libc::mkfifo(name.as_ptr(), 0o600) };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::EEXIST) {
            return Err(err);
        }
    }
    Ok(())
}

/// Open both ends of the control FIFO in the supervisor.
///
/// The read end must not block the supervisor's start, and the write end it
/// holds for the run's lifetime is what keeps a caller's disconnect from
/// looking like EOF to the program.
fn open_control(jobdir: &Path) -> std::io::Result<(RawFd, RawFd)> {
    let path = jobdir.join("control");
    let reader = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(&path)?;
    let writer = OpenOptions::new().write(true).open(&path)?;
    Ok((reader.into_raw_fd(), writer.into_raw_fd()))
}

fn apply_size(master: RawFd, jobdir: &Path) {
    let Ok(text) = fs::read_to_string(jobdir.join("size")) else {
        return;
    };
    let mut parts = text.trim().split('x');
    let (Some(cols), Some(rows)) = (parts.next(), parts.next()) else {
        return;
    };
    let (Ok(cols), Ok(rows)) = (cols.parse::<u16>(), rows.parse::<u16>()) else {
        return;
    };
    if cols == 0 || rows == 0 {
        return;
    }
    let size: libc::winsize = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: `master` is a valid PTY master fd and `&size` points to an
    // initialized `libc::winsize` matching `TIOCSWINSZ`.
    unsafe {
        libc::ioctl(master, libc::TIOCSWINSZ, &size);
    }
}

/// Drain buffered control bytes into the non-blocking PTY master without
/// ever blocking the supervisor loop.
///
/// # Safety
///
/// `master` must be a valid open non-blocking PTY master file descriptor owned
/// by this supervisor.
unsafe fn flush_pending_input(
    master: RawFd,
    pending_input: &mut VecDeque<u8>,
    master_writable: &mut bool,
) {
    while !pending_input.is_empty() && *master_writable {
        let (front, _) = pending_input.as_slices();
        // SAFETY: `front` is a valid byte slice of length `front.len()`, and
        // caller guarantees `master` is a valid open PTY master descriptor.
        let put = unsafe { libc::write(master, front.as_ptr().cast(), front.len()) };
        if put > 0 {
            pending_input.drain(..put as usize);
        } else if put == 0 {
            break;
        } else {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            if err.kind() == std::io::ErrorKind::WouldBlock {
                break;
            }
            // EIO / EPIPE when the slave side has closed.
            *master_writable = false;
            pending_input.clear();
            break;
        }
    }
}

fn abort_pty_supervise(
    jobdir: &Path,
    name: &str,
    pid: libc::pid_t,
    control_fds: Option<(RawFd, RawFd)>,
    master: RawFd,
    message: &str,
) -> ! {
    if let Some((control_read, control_keepalive)) = control_fds {
        close_fd(control_read);
        close_fd(control_keepalive);
    }
    close_fd(master);
    let reaped = crate::sup::process::kill_and_reap(pid);
    let rc = resolve_pty_rc(false, true, reaped);
    let _ = fsutil::write_atomic(jobdir, "rc", format!("{rc}\n").as_bytes());
    let _ = fsutil::write_atomic(jobdir, "state", b"settled\n");
    crate::sup::process::terminate_survivors(name);
    eprintln!("{message}");
    // SAFETY: Terminates the forked supervisor without running parent atexit handlers.
    unsafe { libc::_exit(1) }
}

/// Compute the terminal `rc` text for a PTY run, guaranteeing an unreaped child
/// or supervisor `poll()` failure can never be reported as exit code `0`.
fn resolve_pty_rc(
    timed_out: bool,
    poll_failed: bool,
    reaped_status: Option<libc::c_int>,
) -> String {
    if timed_out {
        return "124".to_string();
    }
    match reaped_status {
        Some(status) if !poll_failed => crate::sup::process::status_text(status),
        Some(status) if !libc::WIFEXITED(status) || libc::WEXITSTATUS(status) != 0 => {
            crate::sup::process::status_text(status)
        }
        _ => "signal:UNKNOWN".to_string(),
    }
}

/// Forward the master's output into `stdout` and the control stream into the
/// master, until the command exits.
///
/// Runs in the supervisor, so it must not allocate unboundedly: one read buffer
/// and one bounded input queue are reused for the whole run.
///
/// # Safety
///
/// Must be called only in the single-threaded post-fork supervisor process.
/// `master` must be a valid open non-blocking PTY master descriptor exclusively
/// owned by this process, and `pid` must be its direct child process.
pub unsafe fn supervise(
    jobdir: &Path,
    name: &str,
    pid: libc::pid_t,
    deadline_ms: u64,
    master: RawFd,
) -> ! {
    // A write to a master whose slave side closed raises SIGPIPE, whose default
    // action is death: the supervisor would vanish mid-run and leave the job
    // "running" forever with no rc. Ignore it and let the drain loop report EIO.
    // SAFETY: Ignoring `SIGPIPE` in this single-threaded supervisor is safe.
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    let (control_read, control_keepalive) = match open_control(jobdir) {
        Ok(pair) => pair,
        Err(err) => {
            abort_pty_supervise(
                jobdir,
                name,
                pid,
                None,
                master,
                &format!("phase: start, error: cannot open control channel: {err}"),
            );
        }
    };
    let mut output = match OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(jobdir.join("stdout"))
    {
        Ok(file) => file,
        Err(err) => {
            abort_pty_supervise(
                jobdir,
                name,
                pid,
                Some((control_read, control_keepalive)),
                master,
                &format!("phase: start, error: cannot open stdout: {err}"),
            );
        }
    };

    let deadline = (deadline_ms > 0).then(|| Instant::now() + Duration::from_millis(deadline_ms));
    let mut buffer = vec![0u8; 64 * 1024];
    let mut pending_input: VecDeque<u8> = VecDeque::new();
    let mut master_readable = true;
    let mut master_writable = true;
    let mut reaped_status: Option<libc::c_int> = None;
    let mut child_gone = false;
    let mut timed_out = false;
    let mut poll_failed = false;
    let mut size_tick: u32 = 0;

    'wait: loop {
        let mut master_events: libc::c_short = 0;
        if master_readable {
            master_events |= libc::POLLIN;
        }
        if !pending_input.is_empty() && master_writable {
            master_events |= libc::POLLOUT;
        }
        let control_fd = if pending_input.len() < MAX_PENDING_INPUT && master_writable {
            control_read
        } else {
            -1
        };
        let mut fds = [
            libc::pollfd {
                fd: if master_events != 0 { master } else { -1 },
                events: master_events,
                revents: 0,
            },
            libc::pollfd {
                fd: control_fd,
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        // SAFETY: `fds` is a valid 2-element `pollfd` array live for the call.
        let ready = unsafe { libc::poll(fds.as_mut_ptr(), 2, POLL_MS) };
        if ready < 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() != std::io::ErrorKind::Interrupted {
                poll_failed = true;
                break 'wait;
            }
        }
        if ready > 0 {
            if master_readable
                && fds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0
            {
                loop {
                    // SAFETY: `buffer` is valid for `buffer.len()` bytes and
                    // `master` is a valid open descriptor per caller contract.
                    let read =
                        unsafe { libc::read(master, buffer.as_mut_ptr().cast(), buffer.len()) };
                    if read > 0 {
                        let _ = output.write_all(&buffer[..read as usize]);
                        let _ = output.flush();
                        break;
                    }
                    if read == 0 {
                        master_readable = false;
                        break;
                    }
                    let err = std::io::Error::last_os_error();
                    if err.kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    if err.kind() == std::io::ErrorKind::WouldBlock {
                        // Once POLLHUP is raised with no readable bytes, stop
                        // polling master for POLLIN so poll() cannot busy-spin.
                        if fds[0].revents & libc::POLLHUP != 0 {
                            master_readable = false;
                        }
                        break;
                    }
                    // EIO or another terminal read error once the slave closes.
                    master_readable = false;
                    break;
                }
            }
            if fds[0].revents & libc::POLLOUT != 0 {
                // SAFETY: `master` is a valid open non-blocking PTY master fd.
                unsafe {
                    flush_pending_input(master, &mut pending_input, &mut master_writable);
                }
            } else if fds[0].revents & (libc::POLLERR | libc::POLLNVAL) != 0
                && !pending_input.is_empty()
            {
                master_writable = false;
                pending_input.clear();
            }
            if fds[1].revents & libc::POLLIN != 0 {
                let room = MAX_PENDING_INPUT
                    .saturating_sub(pending_input.len())
                    .min(buffer.len());
                if room > 0 {
                    // SAFETY: `room <= buffer.len()` and `control_read` is a
                    // valid open FIFO descriptor owned by this supervisor.
                    let read =
                        unsafe { libc::read(control_read, buffer.as_mut_ptr().cast(), room) };
                    if read > 0 {
                        pending_input.extend(&buffer[..read as usize]);
                        // SAFETY: `master` is a valid open non-blocking PTY master fd.
                        unsafe {
                            flush_pending_input(master, &mut pending_input, &mut master_writable);
                        }
                    }
                }
            }
        }
        // The size file is tiny; reading it a few times a second is cheaper
        // than building a watcher into a fork's child.
        size_tick = size_tick.wrapping_add(1);
        if size_tick.is_multiple_of(10) {
            apply_size(master, jobdir);
        }

        let mut status: libc::c_int = 0;
        // SAFETY: `pid` is our direct child and `&mut status` is a valid stack pointer.
        let reaped = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
        if reaped == pid {
            reaped_status = Some(status);
            break;
        }
        if reaped < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD) {
            let _ = fsutil::write_atomic(jobdir, "rc", b"signal:UNKNOWN\n");
            let _ = fsutil::write_atomic(jobdir, "state", b"settled\n");
            // SAFETY: Terminates the forked supervisor cleanly after settling state.
            unsafe { libc::_exit(0) };
        }
        if let Some(at) = deadline {
            if !timed_out && Instant::now() >= at {
                timed_out = true;
                let _ = fsutil::write_atomic(jobdir, "timed_out", b"1\n");
                crate::sup::process::signal_job(pid, libc::SIGTERM);
                let grace = Instant::now();
                loop {
                    // SAFETY: `pid` is our direct child and `&mut status` is a valid stack pointer.
                    let reaped = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
                    if reaped == pid {
                        reaped_status = Some(status);
                        break 'wait;
                    }
                    if reaped < 0 {
                        let err = std::io::Error::last_os_error().raw_os_error();
                        if err == Some(libc::EINTR) {
                            continue;
                        }
                        if err == Some(libc::ECHILD) {
                            child_gone = true;
                        }
                        break 'wait;
                    }
                    if grace.elapsed() >= Duration::from_millis(KILL_GRACE_MS) {
                        crate::sup::process::signal_job(pid, libc::SIGKILL);
                        // Ensure the direct child is killed even if it switched
                        // process groups while a descendant kept `-pid` alive.
                        // SAFETY: `pid` is our direct un-reaped child process.
                        unsafe {
                            libc::kill(pid, libc::SIGKILL);
                        }
                        loop {
                            // SAFETY: Blocking wait on our direct child after SIGKILL.
                            let final_reap = unsafe { libc::waitpid(pid, &mut status, 0) };
                            if final_reap == pid {
                                reaped_status = Some(status);
                                break;
                            }
                            if final_reap < 0 {
                                let err = std::io::Error::last_os_error().raw_os_error();
                                if err == Some(libc::EINTR) {
                                    continue;
                                }
                                if err == Some(libc::ECHILD) {
                                    child_gone = true;
                                }
                                break;
                            }
                        }
                        break 'wait;
                    }
                    std::thread::sleep(Duration::from_millis(POLL_MS as u64));
                }
            }
        }
    }

    if reaped_status.is_none() && !child_gone {
        // Exited `'wait` abnormally (e.g. non-EINTR `poll()` failure) before
        // reaping the leader: terminate and reap it now instead of falling
        // through with an uninitialized exit status.
        reaped_status = crate::sup::process::kill_and_reap(pid);
    }

    // Signal any surviving members of the job's process group (and DSH_JOB_ID
    // escapees) before draining, so a lingering grandchild cannot hold the
    // slave fd open indefinitely. Only signal the process group (`-pid`), never
    // bare `pid`, since the leader has already been reaped.
    if !child_gone {
        // SAFETY: `-pid` targets the job's process group after the leader exited.
        unsafe {
            libc::kill(-pid, libc::SIGTERM);
        }
    }
    crate::sup::process::terminate_survivors(name);

    // Bounded post-exit drain of remaining buffered PTY output; always finishes
    // within POST_EXIT_DRAIN_MS even if a grandchild ignores SIGTERM while
    // holding the slave fd open.
    if master_readable && !poll_failed {
        let drain_deadline = Instant::now() + Duration::from_millis(POST_EXIT_DRAIN_MS);
        loop {
            let remaining = drain_deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            let mut pfd = libc::pollfd {
                fd: master,
                events: libc::POLLIN,
                revents: 0,
            };
            let wait_ms = remaining.as_millis().min(50) as libc::c_int;
            // SAFETY: `&mut pfd` points to one initialized `pollfd` struct.
            let ready = unsafe { libc::poll(&mut pfd, 1, wait_ms) };
            if ready < 0 {
                if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            if ready == 0 {
                continue;
            }
            // SAFETY: `buffer` is valid for `buffer.len()` bytes and `master`
            // is a valid open PTY master descriptor.
            let read = unsafe { libc::read(master, buffer.as_mut_ptr().cast(), buffer.len()) };
            if read > 0 {
                let _ = output.write_all(&buffer[..read as usize]);
            } else if read == 0 {
                break;
            } else {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                if err.kind() == std::io::ErrorKind::WouldBlock {
                    if pfd.revents & libc::POLLHUP != 0 {
                        break;
                    }
                    continue;
                }
                break;
            }
        }
    }
    let _ = output.flush();
    close_fd(control_read);
    close_fd(control_keepalive);
    close_fd(master);

    let rc = resolve_pty_rc(timed_out, poll_failed, reaped_status);
    let _ = fsutil::write_atomic(jobdir, "rc", format!("{rc}\n").as_bytes());
    let _ = fsutil::write_atomic(jobdir, "state", b"settled\n");
    crate::sup::process::terminate_survivors(name);
    // SAFETY: Terminates the forked supervisor cleanly after settling state.
    unsafe { libc::_exit(if poll_failed { 1 } else { 0 }) }
}

/// Push bytes into a run's control FIFO.
///
/// Opens non-blocking so a dead supervisor fails immediately with a clear error
/// instead of blocking until the control timeout expires; once connected, clears
/// `O_NONBLOCK` so multi-chunk writes back-pressure cleanly.
pub fn write_control(jobdir: &Path, mut input: impl Read) -> std::io::Result<u64> {
    let path = jobdir.join("control");
    let mut handle = match OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(&path)
    {
        Ok(file) => file,
        Err(err) if err.raw_os_error() == Some(libc::ENXIO) => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "job is no longer running",
            ));
        }
        Err(err) => return Err(err),
    };
    let fd = handle.as_raw_fd();
    // SAFETY: `fd` is the open FIFO descriptor owned by `handle`.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags >= 0 {
        // SAFETY: `fd` is the open FIFO descriptor owned by `handle`; clearing
        // `O_NONBLOCK` switches writes to blocking back-pressure.
        unsafe {
            libc::fcntl(fd, libc::F_SETFL, flags & !libc::O_NONBLOCK);
        }
    }
    let mut buffer = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let read = input.read(&mut buffer)?;
        if read == 0 {
            return Ok(total);
        }
        handle.write_all(&buffer[..read]).map_err(|err| {
            if err.kind() == std::io::ErrorKind::BrokenPipe {
                std::io::Error::new(std::io::ErrorKind::BrokenPipe, "job is no longer running")
            } else {
                err
            }
        })?;
        total += read as u64;
    }
}

/// Record a new terminal size for the supervisor to apply.
pub fn write_size(jobdir: &Path, cols: u16, rows: u16) -> std::io::Result<()> {
    fsutil::write_atomic(jobdir, "size", format!("{cols}x{rows}\n").as_bytes())
}

/// Whether the run was started with a pty.
pub fn is_pty(jobdir: &Path) -> bool {
    jobdir.join("control").exists()
}

#[cfg(test)]
mod tests {
    use super::resolve_pty_rc;

    #[test]
    fn resolve_pty_rc_never_reports_zero_on_poll_error_or_unreaped_child() {
        assert_eq!(resolve_pty_rc(false, false, Some(0)), "0");
        assert_eq!(resolve_pty_rc(false, false, Some(7 << 8)), "7");
        assert_eq!(
            resolve_pty_rc(false, false, Some(libc::SIGTERM)),
            "signal:TERM"
        );
        assert_eq!(resolve_pty_rc(true, false, None), "124");
        assert_eq!(resolve_pty_rc(true, true, Some(0)), "124");
        assert_eq!(resolve_pty_rc(false, true, None), "signal:UNKNOWN");
        assert_eq!(resolve_pty_rc(false, true, Some(0)), "signal:UNKNOWN");
        assert_eq!(
            resolve_pty_rc(false, true, Some(libc::SIGTERM)),
            "signal:TERM"
        );
        assert_eq!(resolve_pty_rc(false, false, None), "signal:UNKNOWN");
    }
}
