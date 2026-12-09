//! One executor per state directory and per controller socket path.
//!
//! Two executors sharing a state directory would each adopt the other's shims,
//! and the older lease would terminate the newer executor's commands. Two
//! executors with different state dirs could otherwise bind one socket path;
//! the second unlink leaves the first listener reachable only by peers that
//! already connected. Both claims are non-blocking `flock`s taken before the
//! socket is unlinked or bound, so a refused start leaves the live executor alone.
use std::fs::{File, OpenOptions};
use std::io;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::io::AsRawFd;
use std::path::Path;

/// An exclusive claim on a state directory; released when this value drops.
#[derive(Debug)]
pub struct StateLock {
    /// Holding the descriptor holds the lock. Closing it releases the claim.
    _file: File,
}

impl StateLock {
    /// Take the exclusive claim on `state` without waiting.
    ///
    /// # Errors
    ///
    /// Returns an error if the state directory cannot be created or locked, or
    /// if another live executor process already holds the claim.
    pub fn acquire(state: &Path) -> io::Result<Self> {
        std::fs::create_dir_all(state)?;
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(state, std::fs::Permissions::from_mode(0o700));
        }
        let path = state.join(".lock");
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(&path)?;
        // SAFETY: `file` owns a valid descriptor for the duration of the call.
        let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if result != 0 {
            let error = io::Error::last_os_error();
            return Err(io::Error::new(
                error.kind(),
                format!(
                    "state directory {} is already owned by another executor; refusing to start ({error})",
                    state.display()
                ),
            ));
        }
        Ok(Self { _file: file })
    }
}

/// An exclusive claim on a controller socket path; released when this value drops.
///
/// The state lock is keyed by state directory, so two executors with different
/// state dirs could both bind the same socket: the second unlinks the first
/// path, leaving the first listener reachable only by already-connected peers.
/// This claim is keyed by the socket path itself.
#[derive(Debug)]
pub struct SocketLock {
    /// Holding the descriptor holds the lock. Closing it releases the claim.
    _file: File,
}

impl SocketLock {
    /// Take the exclusive claim on `socket` without waiting.
    ///
    /// # Errors
    ///
    /// Returns an error if the lock file cannot be created or locked, or if
    /// another live executor process already holds the socket claim.
    pub fn acquire(socket: &str) -> io::Result<Self> {
        let path = std::path::PathBuf::from(format!("{socket}.lock"));
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(&path)?;
        // SAFETY: `file` owns a valid descriptor for the duration of the call.
        let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if result != 0 {
            let error = io::Error::last_os_error();
            return Err(io::Error::new(
                error.kind(),
                format!(
                    "controller socket {socket} is already owned by another executor; refusing to replace it ({error})"
                ),
            ));
        }
        Ok(Self { _file: file })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn a_second_executor_cannot_claim_the_same_state() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join(".test-state/lock");
        let first = StateLock::acquire(&dir).expect("first claim");
        let error = StateLock::acquire(&dir).expect_err("second claim must be refused");
        assert!(
            error
                .to_string()
                .contains("already owned by another executor"),
            "{error}"
        );
        drop(first);
        // The released claim is immediately available again.
        StateLock::acquire(&dir).expect("claim after release");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn separate_state_directories_do_not_contend() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join(".test-state/lock-separate");
        let _first = StateLock::acquire(&root.join("a")).expect("first claim");
        StateLock::acquire(&root.join("b")).expect("independent claim");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_second_executor_cannot_claim_the_same_socket() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join(".test-state/socket-lock");
        let socket = root.join("control.sock").display().to_string();
        let first = SocketLock::acquire(&socket).expect("first claim");
        let error = SocketLock::acquire(&socket).expect_err("second claim must be refused");
        assert!(
            error
                .to_string()
                .contains("already owned by another executor"),
            "{error}"
        );
        drop(first);
        SocketLock::acquire(&socket).expect("claim after release");
        std::fs::remove_dir_all(root).unwrap();
    }
}
