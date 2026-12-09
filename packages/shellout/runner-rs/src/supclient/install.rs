//! Artifact caching and atomic local/remote installation of `dsh-runner-sup`.

use std::io::Write as _;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use super::protocol::stderr_text;
use super::transport::remote_root;
use super::{Failure, Host, SupService, CONTROL_TIMEOUT};

static LOCAL_INSTALL_SEQ: AtomicU64 = AtomicU64::new(0);

impl SupService {
    pub(super) async fn invalidate(&self, host: Option<&Host>) {
        if host.is_none() {
            *self.local_installed.lock().await = false;
        } else if let Some(host) = host {
            self.installed.lock().await.remove(&install_key(host));
        }
    }

    pub(super) async fn ensure(&self, host: Option<&Host>) -> Result<(), Failure> {
        if self.is_installed(host).await {
            return Ok(());
        }
        self.install_once(host).await?;
        if self.format_version(host).await? >= 2 {
            self.mark_installed(host).await;
            return Ok(());
        }
        // The artifact is newer than the binary found on the target. Replace it
        // once and verify the replacement; a second failure is an install
        // failure, never a silent downgrade to the v1 stdin.
        self.invalidate(host).await;
        self.install_once(host).await?;
        let version = self.format_version(host).await?;
        if version < 2 {
            let destination = match host {
                Some(host) => format!("{}/bin/sup", remote_root(host)),
                None => self.local_root.join("bin/sup").display().to_string(),
            };
            let artifact = self.artifact.clone();
            let size = tokio::task::spawn_blocking(move || {
                std::fs::metadata(&artifact)
                    .map(|meta| meta.len())
                    .unwrap_or(0)
            })
            .await
            .unwrap_or(0);
            return Err(Failure::new(
                "install",
                format!(
                    "installed sup at {destination} reports format {version} after overwrite ({size} bytes)"
                ),
            ));
        }
        self.mark_installed(host).await;
        Ok(())
    }

    async fn install_once(&self, host: Option<&Host>) -> Result<(), Failure> {
        let Some(host) = host else {
            let artifact = self.artifact.clone();
            let local_root = self.local_root.clone();
            return tokio::task::spawn_blocking(move || {
                install_local_atomic(&artifact, &local_root)
            })
            .await
            .map_err(|error| Failure::new("install", format!("install task failed: {error}")))?;
        };
        let artifact = self.artifact.clone();
        let bytes = tokio::task::spawn_blocking(move || {
            if !artifact.is_file() {
                return Err(Failure::new(
                    "install",
                    format!(
                        "the service is missing its sup artifact: {}",
                        artifact.display()
                    ),
                ));
            }
            std::fs::read(&artifact).map_err(|error| Failure::new("install", error.to_string()))
        })
        .await
        .map_err(|error| Failure::new("install", format!("install task failed: {error}")))??;
        let script = install_script(host);
        // Installation is one remote shell script: mkdir, receive, replace,
        // and prove runnable in the same connection.
        let output = self
            .invoke_script(host, &script, Some(&bytes), CONTROL_TIMEOUT)
            .await?;
        if !output.status.success() {
            return Err(Failure::new(
                "install",
                stderr_text(&output.stderr).unwrap_or_else(|| "sup installation failed".into()),
            ));
        }
        Ok(())
    }

    async fn format_version(&self, host: Option<&Host>) -> Result<u64, Failure> {
        let output = self
            .invoke(host, &["list"], None, CONTROL_TIMEOUT)
            .await
            .map_err(|error| Failure::new("install", error.message))?;
        if !output.status.success() {
            return Ok(0);
        }
        let text = String::from_utf8_lossy(&output.stdout);
        for line in text.lines() {
            if let Some(version) = line.strip_prefix("#fmt\t") {
                return version.parse::<u64>().map_err(|_| {
                    Failure::new("install", "installed sup reports an invalid format")
                });
            }
            if !line.starts_with('#') {
                break;
            }
        }
        Ok(0)
    }

    async fn is_installed(&self, host: Option<&Host>) -> bool {
        match host {
            None => *self.local_installed.lock().await,
            Some(host) => self.installed.lock().await.contains(&install_key(host)),
        }
    }

    async fn mark_installed(&self, host: Option<&Host>) {
        match host {
            None => *self.local_installed.lock().await = true,
            Some(host) => {
                self.installed.lock().await.insert(install_key(host));
            }
        }
    }
}

pub(super) fn helper_is_missing(error: &Failure) -> bool {
    let text = error.message.to_ascii_lowercase();
    text.contains("no such file")
        || text.contains("not found")
        || text.contains("permission denied")
        || text.contains("exec format error")
}

fn install_key(host: &Host) -> String {
    format!("{}\0{}", host.target, host.root.clone().unwrap_or_default())
}

fn install_script(host: &Host) -> String {
    let root = remote_root(host);
    format!(
        "set -eu\nroot={root}\nmkdir -p \"$root/bin\"\ntmp=\"$root/bin/.sup.$$\"\ncat > \"$tmp\"\nchmod 700 \"$tmp\"\nmv -f \"$tmp\" \"$root/bin/sup\"\n\"$root/bin/sup\" list >/dev/null\n"
    )
}

/// Install `artifact` to `<local_root>/bin/sup` atomically via a unique temp
/// file in the same directory followed by `rename(2)`, avoiding `ETXTBSY` and
/// partial-write races on concurrent cold starts.
fn install_local_atomic(artifact: &Path, local_root: &Path) -> Result<(), Failure> {
    use std::os::unix::fs::OpenOptionsExt;

    if !artifact.is_file() {
        return Err(Failure::new(
            "install",
            format!(
                "the service is missing its sup artifact: {}",
                artifact.display()
            ),
        ));
    }
    let bytes =
        std::fs::read(artifact).map_err(|error| Failure::new("install", error.to_string()))?;
    let bin = local_root.join("bin");
    std::fs::create_dir_all(&bin).map_err(|error| Failure::new("install", error.to_string()))?;
    let seq = LOCAL_INSTALL_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = bin.join(format!(".sup.tmp.{}.{}", std::process::id(), seq));
    let destination = bin.join("sup");
    let result = (|| -> Result<(), Failure> {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o700)
            .open(&tmp)
            .map_err(|error| Failure::new("install", error.to_string()))?;
        file.write_all(&bytes)
            .map_err(|error| Failure::new("install", error.to_string()))?;
        file.sync_all()
            .map_err(|error| Failure::new("install", error.to_string()))?;
        drop(file);
        set_executable(&tmp)?;
        std::fs::rename(&tmp, &destination)
            .map_err(|error| Failure::new("install", error.to_string()))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

fn set_executable(path: &Path) -> Result<(), Failure> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| Failure::new("install", error.to_string()))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_sup_install_is_atomic_and_concurrent_safe() {
        use std::os::unix::fs::PermissionsExt;

        let scratch = std::env::temp_dir().join(format!(
            "dsh-sup-atomic-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&scratch).unwrap();
        let artifact = scratch.join("dsh-runner-sup");
        let payload = b"#!/bin/sh\necho '#fmt\t2'\n";
        std::fs::write(&artifact, payload).unwrap();
        std::fs::set_permissions(&artifact, std::fs::Permissions::from_mode(0o700)).unwrap();

        let root = scratch.join("root");
        let service = std::sync::Arc::new(SupService::new(root.clone(), artifact, 30_000, 64_000));

        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..8 {
            let service = std::sync::Arc::clone(&service);
            tasks.spawn(async move { service.install_once(None).await });
        }
        while let Some(res) = tasks.join_next().await {
            res.unwrap().unwrap();
        }

        let installed = root.join("bin/sup");
        assert_eq!(std::fs::read(&installed).unwrap(), payload);
        let mode = std::fs::metadata(&installed).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
        let leftovers: Vec<_> = std::fs::read_dir(root.join("bin"))
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".sup.tmp."))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");
        let _ = std::fs::remove_dir_all(&scratch);
    }
}
