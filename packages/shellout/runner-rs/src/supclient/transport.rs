//! Transport layer for `sup`: SSH command construction, ControlPath private
//! directory management, local/remote process invocation, and input validation.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use super::{tmux, Failure, Host, SupService};

/// Upper bound on the SSH `ControlPath` directory length so `<dir>/%C` (40 hex
/// chars) plus OpenSSH's 17-byte atomic rename suffix and NUL stay under
/// macOS's 104-byte `sockaddr_un.sun_path` limit (44 + 1 + 40 + 18 = 103).
const MAX_CONTROL_DIR_LEN: usize = 44;

impl SupService {
    pub(super) fn target_root(&self, host: Option<&Host>) -> String {
        match host {
            Some(host) => remote_root(host),
            None => tmux::quote(&self.local_root.display().to_string()),
        }
    }

    pub(super) async fn invoke(
        &self,
        host: Option<&Host>,
        words: &[&str],
        stdin: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<std::process::Output, Failure> {
        let command_line = command_line(host, words, &self.local_root);
        self.invoke_inner(host, command_line, stdin, timeout).await
    }

    pub(super) async fn invoke_script(
        &self,
        host: &Host,
        script: &str,
        stdin: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<std::process::Output, Failure> {
        self.invoke_inner(Some(host), script.to_string(), stdin, timeout)
            .await
    }

    pub(super) async fn invoke_script_any(
        &self,
        host: Option<&Host>,
        script: &str,
        stdin: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<std::process::Output, Failure> {
        self.invoke_inner(host, script.to_string(), stdin, timeout)
            .await
    }

    async fn invoke_inner(
        &self,
        host: Option<&Host>,
        command_line: String,
        stdin: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<std::process::Output, Failure> {
        let mut command = match host {
            Some(host) => ssh_command(host, &command_line)?,
            None => {
                let mut command = Command::new("/bin/sh");
                command.arg("-c").arg(command_line);
                command
            }
        };
        command
            .stdin(if stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = command.spawn().map_err(|error| {
            Failure::new("transport", format!("cannot start transport: {error}"))
        })?;
        let mut write_error = None;
        if let Some(bytes) = stdin {
            let mut pipe = child
                .stdin
                .take()
                .ok_or_else(|| Failure::new("transport", "no stdin pipe"))?;
            if let Err(error) = pipe.write_all(bytes).await {
                write_error = Some(error);
            }
            let _ = pipe.shutdown().await;
        }
        let output = tokio::time::timeout(timeout, child.wait_with_output())
            .await
            .map_err(|_| {
                Failure::new(
                    "transport",
                    format!(
                        "the remote operation did not finish within {}s",
                        timeout.as_secs()
                    ),
                )
            })?
            .map_err(|error| Failure::new("transport", error.to_string()))?;
        if let Some(error) = write_error {
            if output.status.success() {
                return Err(Failure::new("transport", error.to_string()));
            }
            // The remote side rejected the payload; its stderr is the useful
            // fact (for example a read-only root), so let the caller map it.
        }
        Ok(output)
    }
}

pub(super) fn valid_environment_key(key: &str) -> bool {
    let mut bytes = key.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

pub(super) fn redact_host_env(host: &Host) -> Host {
    let mut copy = host.clone();
    copy.env = None;
    copy
}

pub(super) fn validate_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.len() > 64 {
        return Err("invalid run id length".into());
    }
    if name == "." || name == ".." {
        return Err("dot components are not allowed".into());
    }
    if name
        .chars()
        .any(|character| !(character.is_ascii_alphanumeric() || ".-_".contains(character)))
    {
        return Err("invalid run id characters".into());
    }
    Ok(())
}

pub(super) fn cwd_expression(_host: Option<&Host>, cwd: Option<&str>) -> String {
    // A relative `.` keeps ssh's login-directory behavior and avoids passing a
    // shell expression through a second quoting layer.
    cwd.unwrap_or(".").to_string()
}

pub(super) fn remote_root(host: &Host) -> String {
    match &host.root {
        Some(root) => tmux::quote(root),
        None => "\"${DSH_SHELLOUT_ROOT:-$HOME/.dsh-shellout}\"".into(),
    }
}

fn command_line(host: Option<&Host>, words: &[&str], local_root: &Path) -> String {
    let root = match host {
        Some(host) => remote_root(host),
        None => tmux::quote(&local_root.display().to_string()),
    };
    let mut line =
        format!("root={root}; export DSH_SHELLOUT_ROOT=\"$root\"; exec \"$root/bin/sup\"");
    for word in words {
        line.push(' ');
        line.push_str(&tmux::quote(word));
    }
    line
}

/// Ensure `candidate` is a real, non-symlink `0700` directory owned by `uid`,
/// returning `<candidate>/%C` when valid and short enough for Unix sockets.
fn ensure_private_control_dir(candidate: &Path, uid: u32) -> Option<String> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    if !candidate.is_absolute() {
        return None;
    }
    let dir_str = candidate.to_str()?;
    if dir_str.len() > MAX_CONTROL_DIR_LEN {
        return None;
    }
    if dir_str
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '%' || c == '"')
    {
        return None;
    }

    let mut builder = std::fs::DirBuilder::new();
    builder.mode(0o700);
    match builder.create(candidate) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return None,
    }

    let meta = std::fs::symlink_metadata(candidate).ok()?;
    if !meta.file_type().is_dir() || meta.uid() != uid {
        return None;
    }
    if (meta.mode() & 0o777) != 0o700 {
        std::fs::set_permissions(candidate, std::fs::Permissions::from_mode(0o700)).ok()?;
        let meta = std::fs::symlink_metadata(candidate).ok()?;
        if !meta.file_type().is_dir() || meta.uid() != uid || (meta.mode() & 0o777) != 0o700 {
            return None;
        }
    }
    Some(format!("{dir_str}/%C"))
}

fn prepare_control_path(
    xdg_runtime_dir: Option<&str>,
    tmp_base: &Path,
    uid: u32,
    pid: u32,
) -> Option<String> {
    if let Some(xdg) = xdg_runtime_dir.filter(|value| !value.is_empty()) {
        if let Some(path) = ensure_private_control_dir(&Path::new(xdg).join("dsh-so"), uid) {
            return Some(path);
        }
    }
    if let Some(path) = ensure_private_control_dir(&tmp_base.join(format!("dsh-so-{uid}")), uid) {
        return Some(path);
    }
    ensure_private_control_dir(&tmp_base.join(format!("dsh-so-{uid}-{pid}")), uid)
}

fn default_control_path() -> Option<String> {
    let xdg = std::env::var("XDG_RUNTIME_DIR").ok();
    // SAFETY: `geteuid(2)` is always safe to call and has no preconditions.
    let uid = unsafe { libc::geteuid() };
    prepare_control_path(xdg.as_deref(), Path::new("/tmp"), uid, std::process::id())
}

fn ssh_command(host: &Host, line: &str) -> Result<Command, Failure> {
    let mut words = match &host.ssh {
        Some(words) if words.is_empty() || words[0].trim().is_empty() => {
            return Err(Failure::new(
                "transport",
                "host ssh command must be non-empty",
            ));
        }
        Some(words) => words.clone(),
        None => vec!["ssh".into(), "-o".into(), "BatchMode=yes".into()],
    };
    let carries_control = words.iter().any(|word| word.contains("ControlMaster"));
    let carries_path = words.iter().any(|word| word.contains("ControlPath"));
    let carries_connect_timeout = words.iter().any(|word| word.contains("ConnectTimeout"));
    let carries_server_alive = words
        .iter()
        .any(|word| word.contains("ServerAliveInterval"));
    if !carries_connect_timeout {
        // Bound TCP/SSH handshake against dead or unreachable hosts so a single
        // offline target cannot stall startup reconciliation or RPCs for minutes.
        words.push("-o".into());
        words.push("ConnectTimeout=10".into());
    }
    if !carries_server_alive {
        words.push("-o".into());
        words.push("ServerAliveInterval=15".into());
        words.push("-o".into());
        words.push("ServerAliveCountMax=3".into());
    }
    if !carries_control {
        // A sup call is one short request; without a master every read pays a
        // fresh SSH handshake. Keep one master per target for a minute and let
        // OpenSSH multiplex the request. An explicit ControlMaster or
        // ControlPath word remains the caller's decision.
        if carries_path {
            words.push("-o".into());
            words.push("ControlMaster=auto".into());
            words.push("-o".into());
            words.push("ControlPersist=60s".into());
        } else if let Some(control_path) = default_control_path() {
            words.push("-o".into());
            words.push("ControlMaster=auto".into());
            words.push("-o".into());
            words.push("ControlPersist=60s".into());
            words.push("-o".into());
            words.push(format!("ControlPath={control_path}"));
        }
    }
    let Some((program, rest)) = words.split_first() else {
        return Err(Failure::new(
            "transport",
            "host ssh command must be non-empty",
        ));
    };
    let mut command = Command::new(program);
    command.args(rest);
    command.arg("--").arg(&host.target).arg(line);
    Ok(command)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn name_validation_rejects_paths_and_options() {
        assert!(validate_name("0190f3a2-7c41").is_ok());
        assert!(validate_name("my test").is_err());
        assert!(validate_name("../x").is_err());
        assert!(validate_name(".").is_err());
        assert!(validate_name("..").is_err());
        assert!(validate_name("").is_err());
        assert!(validate_name(&"x".repeat(65)).is_err());
    }

    #[test]
    fn ssh_defaults_to_a_reusable_control_master() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let host = Host {
            target: "target".into(),
            ssh: None,
            root: None,
            cwd: None,
            env: None,
        };
        let command = ssh_command(&host, "root=.; sup list").unwrap();
        let args: Vec<_> = command
            .as_std()
            .get_args()
            .map(|word| word.to_string_lossy().into_owned())
            .collect();
        assert!(args
            .windows(2)
            .any(|pair| pair == ["-o", "ControlMaster=auto"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["-o", "ControlPersist=60s"]));
        let control_path = args
            .windows(2)
            .find_map(|pair| {
                (pair[0] == "-o")
                    .then(|| pair[1].strip_prefix("ControlPath="))
                    .flatten()
            })
            .expect("default ssh command should include a ControlPath");
        assert_ne!(control_path, "/tmp/dsh-shellout-%C");
        let dir = control_path
            .strip_suffix("/%C")
            .expect("ControlPath should end with /%C");
        // `%C` expands to 40 hex chars; keep room for OpenSSH's temp suffix under macOS's 104-byte limit.
        assert!(dir.len() + 1 + 40 + 18 <= 103);
        let meta = std::fs::symlink_metadata(dir).expect("control dir should exist");
        assert!(meta.file_type().is_dir());
        // SAFETY: `geteuid(2)` is always safe to call and has no preconditions.
        assert_eq!(meta.uid(), unsafe { libc::geteuid() });
        assert_eq!(meta.permissions().mode() & 0o777, 0o700);
    }

    #[test]
    fn control_path_uses_xdg_or_falls_back_to_private_tmp_dir() {
        use std::os::unix::fs::PermissionsExt;

        // SAFETY: `geteuid(2)` is always safe to call and has no preconditions.
        let uid = unsafe { libc::geteuid() };
        let pid = std::process::id();
        let scratch = PathBuf::from(format!("/tmp/dso-{pid}"));
        let _ = std::fs::remove_dir_all(&scratch);
        std::fs::create_dir_all(&scratch).unwrap();

        let xdg = scratch.join("xdg");
        std::fs::create_dir_all(&xdg).unwrap();
        let chosen = prepare_control_path(Some(xdg.to_str().unwrap()), &scratch, uid, pid)
            .expect("short XDG_RUNTIME_DIR should be used");
        assert_eq!(chosen, format!("{}/dsh-so/%C", xdg.display()));
        let xdg_meta = std::fs::symlink_metadata(xdg.join("dsh-so")).unwrap();
        assert_eq!(xdg_meta.permissions().mode() & 0o777, 0o700);

        // Overly long XDG_RUNTIME_DIR falls back to `<tmp_base>/dsh-so-<uid>`.
        let long_xdg = format!("/tmp/{}", "a".repeat(60));
        let fallback = prepare_control_path(Some(&long_xdg), &scratch, uid, pid)
            .expect("fallback dir should succeed");
        let fallback_dir = scratch.join(format!("dsh-so-{uid}"));
        assert_eq!(fallback, format!("{}/%C", fallback_dir.display()));
        let fb_meta = std::fs::symlink_metadata(&fallback_dir).unwrap();
        assert_eq!(fb_meta.permissions().mode() & 0o777, 0o700);

        // Pre-existing overly permissive directory owned by us is tightened to 0700.
        std::fs::set_permissions(&fallback_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let tightened = prepare_control_path(None, &scratch, uid, pid).unwrap();
        assert_eq!(tightened, format!("{}/%C", fallback_dir.display()));
        let tightened_meta = std::fs::symlink_metadata(&fallback_dir).unwrap();
        assert_eq!(tightened_meta.permissions().mode() & 0o777, 0o700);

        // A symlink at `<tmp_base>/dsh-so-<uid>` is rejected and falls back to the pid-scoped dir.
        std::fs::remove_dir_all(&fallback_dir).unwrap();
        std::os::unix::fs::symlink(&xdg, &fallback_dir).unwrap();
        let pid_fallback = prepare_control_path(None, &scratch, uid, pid)
            .expect("pid fallback should be used when primary path is a symlink");
        let pid_dir = scratch.join(format!("dsh-so-{uid}-{pid}"));
        assert_eq!(pid_fallback, format!("{}/%C", pid_dir.display()));
        assert!(std::fs::symlink_metadata(&pid_dir)
            .unwrap()
            .file_type()
            .is_dir());

        let _ = std::fs::remove_dir_all(&scratch);
    }

    #[test]
    fn an_explicit_control_master_is_not_duplicated() {
        let host = Host {
            target: "target".into(),
            ssh: Some(vec!["ssh".into(), "-o".into(), "ControlMaster=no".into()]),
            root: None,
            cwd: None,
            env: None,
        };
        let command = ssh_command(&host, "root=.; sup list").unwrap();
        let args: Vec<_> = command
            .as_std()
            .get_args()
            .map(|word| word.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args.iter()
                .filter(|word| word.contains("ControlMaster"))
                .count(),
            1
        );
        assert!(!args.iter().any(|word| word.starts_with("ControlPath=")));
    }

    #[test]
    fn ssh_defaults_include_connect_timeout_and_keepalive() {
        let host = Host {
            target: "target".into(),
            ssh: None,
            root: None,
            cwd: None,
            env: None,
        };
        let command = ssh_command(&host, "root=.; sup list").unwrap();
        let args: Vec<_> = command
            .as_std()
            .get_args()
            .map(|word| word.to_string_lossy().into_owned())
            .collect();
        assert!(args
            .windows(2)
            .any(|pair| pair == ["-o", "ConnectTimeout=10"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["-o", "ServerAliveInterval=15"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["-o", "ServerAliveCountMax=3"]));
    }

    #[test]
    fn explicit_connect_timeout_and_keepalive_are_not_duplicated() {
        let host = Host {
            target: "target".into(),
            ssh: Some(vec![
                "ssh".into(),
                "-o".into(),
                "ConnectTimeout=5".into(),
                "-o".into(),
                "ServerAliveInterval=30".into(),
            ]),
            root: None,
            cwd: None,
            env: None,
        };
        let command = ssh_command(&host, "root=.; sup list").unwrap();
        let args: Vec<_> = command
            .as_std()
            .get_args()
            .map(|word| word.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args.iter()
                .filter(|word| word.contains("ConnectTimeout"))
                .count(),
            1
        );
        assert_eq!(
            args.iter()
                .filter(|word| word.contains("ServerAliveInterval"))
                .count(),
            1
        );
    }

    #[test]
    fn ssh_command_rejects_empty_ssh_words() {
        let empty = Host {
            target: "target".into(),
            ssh: Some(vec![]),
            root: None,
            cwd: None,
            env: None,
        };
        let err = ssh_command(&empty, "root=.; sup list").unwrap_err();
        assert_eq!(err.phase, "transport");
        assert!(err.message.contains("non-empty"), "{}", err.message);

        let blank = Host {
            target: "target".into(),
            ssh: Some(vec!["   ".into()]),
            root: None,
            cwd: None,
            env: None,
        };
        let err = ssh_command(&blank, "root=.; sup list").unwrap_err();
        assert_eq!(err.phase, "transport");
    }
}
