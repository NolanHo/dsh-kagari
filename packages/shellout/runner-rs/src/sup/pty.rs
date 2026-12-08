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

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::io::{IntoRawFd, RawFd};
use std::path::Path;
use std::time::{Duration, Instant};

use crate::sup::fsutil;
use crate::sup::process::{close_fd, KILL_GRACE_MS};

/// Poll interval for the supervisor loop.
const POLL_MS: libc::c_int = 25;
/// Default terminal size; the caller can change it with `sup resize`.
pub const DEFAULT_COLS: u16 = 120;
pub const DEFAULT_ROWS: u16 = 30;

/// Allocate a pty pair sized to the defaults.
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
    Ok((master, slave))
}

/// Create the control FIFO a `sup write` handle pushes bytes into.
pub fn create_control(jobdir: &Path) -> std::io::Result<()> {
    let path = jobdir.join("control");
    let name = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path contains NUL"))?;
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
    unsafe {
        libc::ioctl(master, libc::TIOCSWINSZ, &size);
    }
}

/// Forward the master's output into `stdout` and the control stream into the
/// master, until the command exits.
///
/// Runs in the supervisor, so it must not allocate unboundedly: one read buffer
/// is reused for the whole run.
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
    libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    let (control_read, control_keepalive) = match open_control(jobdir) {
        Ok(pair) => pair,
        Err(err) => {
            let _ = fsutil::write_atomic(jobdir, "rc", b"signal:UNKNOWN\n");
            let _ = fsutil::write_atomic(jobdir, "state", b"settled\n");
            eprintln!("phase: start, error: cannot open control channel: {err}");
            libc::_exit(1);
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
            eprintln!("phase: start, error: cannot open stdout: {err}");
            libc::_exit(1);
        }
    };

    let deadline = (deadline_ms > 0).then(|| Instant::now() + Duration::from_millis(deadline_ms));
    let mut buffer = vec![0u8; 64 * 1024];
    let mut status: libc::c_int = 0;
    let mut timed_out = false;
    let mut size_tick: u32 = 0;

    'wait: loop {
        let mut fds = [
            libc::pollfd {
                fd: master,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: control_read,
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        let ready = libc::poll(fds.as_mut_ptr(), 2, POLL_MS);
        if ready < 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::EINTR) {
                break 'wait;
            }
        }
        if fds[0].revents & (libc::POLLIN | libc::POLLHUP) != 0 {
            let read = libc::read(master, buffer.as_mut_ptr().cast(), buffer.len());
            if read > 0 {
                let _ = output.write_all(&buffer[..read as usize]);
                let _ = output.flush();
            }
        }
        if fds[1].revents & libc::POLLIN != 0 {
            let read = libc::read(control_read, buffer.as_mut_ptr().cast(), buffer.len());
            if read > 0 {
                let mut written = 0usize;
                let chunk = &buffer[..read as usize];
                while written < chunk.len() {
                    let put = libc::write(
                        master,
                        chunk[written..].as_ptr().cast(),
                        chunk.len() - written,
                    );
                    if put <= 0 {
                        break;
                    }
                    written += put as usize;
                }
            }
        }
        // The size file is tiny; reading it a few times a second is cheaper
        // than building a watcher into a fork's child.
        size_tick = size_tick.wrapping_add(1);
        if size_tick.is_multiple_of(10) {
            apply_size(master, jobdir);
        }

        let reaped = libc::waitpid(pid, &mut status, libc::WNOHANG);
        if reaped == pid {
            break;
        }
        if reaped < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD) {
            let _ = fsutil::write_atomic(jobdir, "rc", b"signal:UNKNOWN\n");
            let _ = fsutil::write_atomic(jobdir, "state", b"settled\n");
            libc::_exit(0);
        }
        if let Some(at) = deadline {
            if !timed_out && Instant::now() >= at {
                timed_out = true;
                let _ = fsutil::write_atomic(jobdir, "timed_out", b"1\n");
                crate::sup::process::signal_job(pid, libc::SIGTERM);
                let grace = Instant::now();
                loop {
                    let reaped = libc::waitpid(pid, &mut status, libc::WNOHANG);
                    if reaped == pid || reaped < 0 {
                        break 'wait;
                    }
                    if grace.elapsed() >= Duration::from_millis(KILL_GRACE_MS) {
                        crate::sup::process::signal_job(pid, libc::SIGKILL);
                        libc::waitpid(pid, &mut status, 0);
                        break 'wait;
                    }
                    std::thread::sleep(Duration::from_millis(POLL_MS as u64));
                }
            }
        }
    }

    // Drain what the command wrote before it exited; a slave close reports EIO.
    loop {
        let read = libc::read(master, buffer.as_mut_ptr().cast(), buffer.len());
        if read <= 0 {
            break;
        }
        let _ = output.write_all(&buffer[..read as usize]);
    }
    let _ = output.flush();
    close_fd(control_read);
    close_fd(control_keepalive);
    close_fd(master);

    let rc = if timed_out {
        "124".to_string()
    } else {
        crate::sup::process::status_text(status)
    };
    let _ = fsutil::write_atomic(jobdir, "rc", format!("{rc}\n").as_bytes());
    let _ = fsutil::write_atomic(jobdir, "state", b"settled\n");
    crate::sup::process::terminate_survivors(name);
    libc::_exit(0)
}

/// Push bytes into a run's control FIFO.
///
/// Opens blocking: the supervisor holds the read end for the run's lifetime, so
/// there is always a reader once the run exists.
pub fn write_control(jobdir: &Path, mut input: impl Read) -> std::io::Result<u64> {
    let path = jobdir.join("control");
    let mut handle = OpenOptions::new().write(true).open(&path)?;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let read = input.read(&mut buffer)?;
        if read == 0 {
            return Ok(total);
        }
        handle.write_all(&buffer[..read])?;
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
