//! Wire-line parsers for `sup` stdout/stderr, bounded stream capture, v2 stdin
//! framing, and `tmux` carrier delegation glue.

use std::collections::BTreeMap;
use std::time::Duration;

use super::{tmux, Failure, Host, LaunchSpec, ListedJob, RunResult, SupService, CONTROL_TIMEOUT};

impl SupService {
    /// Prove the carrier exists before touching a session. Returns the parsed
    /// version so older servers take the `setenv` environment path.
    async fn probe_tmux(&self, host: Option<&Host>) -> Result<Option<tmux::Version>, Failure> {
        let probe = self
            .invoke_script_any(host, &tmux::probe_script(), None, CONTROL_TIMEOUT)
            .await?;
        if probe.status.success() {
            return Ok(tmux::parse_version(&String::from_utf8_lossy(&probe.stdout)));
        }
        let message = match stderr_text(&probe.stderr) {
            Some(detail) => format!("{} ({detail})", tmux::MISSING_MESSAGE),
            None => tmux::MISSING_MESSAGE.to_string(),
        };
        Err(Failure {
            phase: "install",
            message,
            missing: Some("tmux".into()),
        })
    }

    /// Create the placeholder session, attach `pipe-pane`, and only then send
    /// the command line. The command itself runs from `<root>/tmux/<name>/`.
    pub(super) async fn start_tmux(&self, spec: &LaunchSpec<'_>) -> Result<(), Failure> {
        let version = self.probe_tmux(spec.host).await?;
        let root = self.target_root(spec.host);
        let prepare = tmux::prepare_script(
            &root,
            spec.name,
            spec.cwd.unwrap_or("."),
            spec.timeout_ms,
            version,
            spec.args,
            spec.environment,
        );
        let output = self
            .invoke_script_any(
                spec.host,
                &prepare,
                Some(spec.script.as_bytes()),
                CONTROL_TIMEOUT,
            )
            .await?;
        if output.status.success() {
            return Ok(());
        }
        // A half-created session must not outlive the failed request.
        let _ = self
            .invoke_script_any(
                spec.host,
                &tmux::kill_script(spec.name),
                None,
                CONTROL_TIMEOUT,
            )
            .await;
        Err(Failure::new(
            "start",
            stderr_text(&output.stderr)
                .unwrap_or_else(|| "the tmux session could not be started".into()),
        ))
    }

    /// Wait for the wrapper's authoritative rc, then read the pipe log.
    pub(super) async fn read_tmux(
        &self,
        host: Option<&Host>,
        name: &str,
        timeout_ms: u64,
    ) -> Result<RunResult, Failure> {
        let root = self.target_root(host);
        let wait_ms = timeout_ms.saturating_add(30_000);
        let state = self
            .invoke_script_any(
                host,
                &tmux::wait_script(&root, name, wait_ms),
                None,
                Duration::from_millis(wait_ms.saturating_add(30_000)),
            )
            .await;
        let state = match state {
            Ok(output) if output.status.success() => output,
            Ok(output) => {
                let _ = self
                    .invoke_script_any(host, &tmux::kill_script(name), None, CONTROL_TIMEOUT)
                    .await;
                return Err(Failure::new(
                    "read",
                    stderr_text(&output.stderr)
                        .unwrap_or_else(|| "the tmux session did not settle".into()),
                ));
            }
            Err(error) => {
                let _ = self
                    .invoke_script_any(host, &tmux::kill_script(name), None, CONTROL_TIMEOUT)
                    .await;
                return Err(error);
            }
        };
        let Some(terminal) = tmux::parse_state(&String::from_utf8_lossy(&state.stdout)) else {
            let _ = self
                .invoke_script_any(host, &tmux::kill_script(name), None, CONTROL_TIMEOUT)
                .await;
            return Err(Failure::new(
                "settle",
                "the tmux command settled without terminal facts",
            ));
        };
        let log = self
            .invoke_script_any(
                host,
                &tmux::read_log_script(&root, name, self.max_capture_bytes),
                None,
                CONTROL_TIMEOUT,
            )
            .await?;
        if !log.status.success() {
            return Err(Failure::new(
                "read",
                stderr_text(&log.stderr).unwrap_or_else(|| "reading output failed".into()),
            ));
        }
        let mut captured = Capture::new(self.max_capture_bytes);
        captured.append(&log.stdout);
        // `remain-on-exit` kept the pane for the flush; release it now.
        let _ = self
            .invoke_script_any(host, &tmux::kill_script(name), None, CONTROL_TIMEOUT)
            .await;
        let (exit_code, signal) = tmux::terminal_status(&terminal);
        Ok(RunResult {
            stdout: String::from_utf8_lossy(&captured.bytes).into_owned(),
            stderr: String::new(),
            exit_code,
            signal,
            timed_out: terminal.timed_out,
            truncated: captured.truncated(),
        })
    }

    pub(super) async fn kill_tmux(&self, host: Option<&Host>, name: &str) -> Result<(), Failure> {
        // The wrapper turns the resulting SIGHUP into `signal:HUP`, so the
        // blocked `run` reads a real terminal fact and returns promptly.
        self.invoke_script_any(host, &tmux::kill_script(name), None, CONTROL_TIMEOUT)
            .await?;
        Ok(())
    }
}

/// A bounded tail of one stream. The service keeps the newest bytes because
/// failures usually sit at the end, while still draining the reader so a pipe
/// cannot back-pressure the transport.
pub(super) struct Capture {
    pub(super) bytes: Vec<u8>,
    cap: usize,
    total: usize,
}

impl Capture {
    pub(super) fn new(cap: usize) -> Self {
        Self {
            bytes: Vec::new(),
            cap: cap.max(1),
            total: 0,
        }
    }

    pub(super) fn append(&mut self, chunk: &[u8]) {
        self.total = self.total.saturating_add(chunk.len());
        self.bytes.extend_from_slice(chunk);
        if self.bytes.len() > self.cap {
            let excess = self.bytes.len() - self.cap;
            self.bytes.drain(..excess);
        }
    }

    pub(super) fn truncated(&self) -> bool {
        self.total > self.cap
    }
}

#[derive(Clone, Debug)]
pub(super) struct Settled {
    pub(super) rc: Option<String>,
    pub(super) timed_out: bool,
}

pub(super) fn parse_settled(stderr: &[u8]) -> Option<Settled> {
    let text = String::from_utf8_lossy(stderr);
    let line = text.lines().find(|line| line.starts_with("state\t"))?;
    let fields: Vec<&str> = line.split('\t').collect();
    let mut rc = None;
    let mut timed_out = false;
    // Field 0 is the literal `state`; fields 1.. are key/value pairs.
    let mut index = 2;
    while index + 1 < fields.len() {
        match fields[index] {
            "rc" => rc = Some(fields[index + 1].to_string()),
            "timed_out" => timed_out = fields[index + 1] == "1",
            _ => {}
        }
        index += 2;
    }
    Some(Settled {
        rc: rc.filter(|value| value != "-"),
        timed_out,
    })
}

pub(super) fn stderr_text(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes)
        .lines()
        .filter(|line| !line.starts_with("Warning: Permanently added"))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string();
    (!text.is_empty()).then_some(text)
}

pub(super) fn parse_missing(message: &str) -> Option<String> {
    for marker in ["missing: ", "not found: "] {
        if let Some(index) = message.find(marker) {
            let value = message[index + marker.len()..].trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// Build the v2 stdin: one header line, then the environment block, then the
/// exact script bytes. The supervisor validates every field again.
pub(super) fn versioned_stdin(script: &str, environment: &BTreeMap<String, String>) -> Vec<u8> {
    let mut env_block = Vec::new();
    for (key, value) in environment {
        env_block.extend_from_slice(key.as_bytes());
        env_block.push(0);
        env_block.extend_from_slice(value.as_bytes());
        env_block.push(0);
    }
    let header = format!("dsh-sup\t2\t{}\t{}\n", env_block.len(), script.len());
    let mut payload = Vec::with_capacity(header.len() + env_block.len() + script.len());
    payload.extend_from_slice(header.as_bytes());
    payload.extend_from_slice(&env_block);
    payload.extend_from_slice(script.as_bytes());
    payload
}

pub(super) fn parse_listed_job(line: &str) -> Option<ListedJob> {
    let fields: Vec<&str> = line.split('\t').collect();
    if fields.len() != 9 {
        return None;
    }
    Some(ListedJob {
        name: fields[0].to_string(),
        state: fields[1].to_string(),
        rc: (fields[2] != "-").then(|| fields[2].to_string()),
        timed_out: fields[3] == "1",
        alive: fields[4] == "1",
        pid: fields[5].parse().ok(),
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn settle_line_parsing_ignores_unrelated_stderr() {
        let settled = parse_settled(b"warning\nstate\tsettled\trc\t124\ttimed_out\t1\n").unwrap();
        assert_eq!(settled.rc.as_deref(), Some("124"));
        assert!(settled.timed_out);
        let signal = parse_settled(b"state\tsettled\trc\tsignal:TERM\ttimed_out\t0\n").unwrap();
        assert_eq!(signal.rc.as_deref(), Some("signal:TERM"));
        assert!(!signal.timed_out);
    }

    #[test]
    fn missing_program_is_structured() {
        assert_eq!(
            parse_missing("phase: start, missing: /usr/bin/nope"),
            Some("/usr/bin/nope".into())
        );
    }
}
