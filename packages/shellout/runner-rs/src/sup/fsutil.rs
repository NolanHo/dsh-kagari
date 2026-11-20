//! Small filesystem helpers: optional reads, atomic writes and byte lengths.
//!
//! Every state transition in the supervisor goes through [`write_atomic`]
//! (`tmp` + `rename` in the same directory), so a reader either sees the old
//! file or the new one, never a half-written value.  `cmd` is the exception:
//! it is written once into a private staging directory that is then renamed to
//! `jobs/<name>`, which makes the whole job directory appear atomically.

use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

/// Read a file, mapping `NotFound` to `None`.
pub fn read_optional(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

/// Read a small utf-8 file and trim surrounding whitespace/newlines.
pub fn read_trimmed(path: &Path) -> Option<String> {
    let bytes = read_optional(path).ok().flatten()?;
    Some(String::from_utf8_lossy(&bytes).trim().to_string())
}

/// Write `data` atomically to `dir/name` with mode `0600`.
pub fn write_atomic(dir: &Path, name: &str, data: &[u8]) -> io::Result<()> {
    write_atomic_mode(dir, name, data, 0o600)
}

/// Write `data` atomically to `dir/name` with an explicit mode.
pub fn write_atomic_mode(dir: &Path, name: &str, data: &[u8], mode: u32) -> io::Result<()> {
    let seq = WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".{name}.tmp.{}.{}", std::process::id(), seq));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(mode)
            .open(&tmp)?;
        file.write_all(data)?;
        file.sync_all()?;
        fs::rename(&tmp, dir.join(name))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Copy everything from `reader` into `path` with `mode`, returning the bytes
/// written.  Used for `start` stdin, which must be stored verbatim.
pub fn copy_to_file<R: Read>(path: &Path, reader: &mut R, mode: u32) -> io::Result<u64> {
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(mode)
        .open(path)?;
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let read = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };
        file.write_all(&buf[..read])?;
        total += read as u64;
    }
    file.sync_all()?;
    file.set_permissions(fs::Permissions::from_mode(mode))?;
    Ok(total)
}

/// Length of a file, or 0 when it does not exist.
pub fn file_len(path: &Path) -> u64 {
    fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

/// Modification time in whole seconds since the unix epoch, or 0.
pub fn mtime_secs(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|dur| dur.as_secs())
        .unwrap_or(0)
}

/// Unique staging directory for a not-yet-committed job.
pub fn staging_dir(jobs: &Path, name: &str) -> PathBuf {
    let seq = WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    jobs.join(format!(".staging-{name}-{}-{seq}", std::process::id()))
}
