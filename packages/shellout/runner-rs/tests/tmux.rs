//! Carrier tests for the explicit `tmux` path (design §4.2, A24/A25/A26).
//!
//! The command builders are pure and always run. Live scenarios run only when
//! `tmux` is installed; they use a private `TMUX_TMPDIR` and a unique session
//! name, so no production or user tmux server is touched.

#![allow(clippy::unwrap_used, clippy::expect_used)]

#[allow(dead_code)]
#[path = "../src/tmux.rs"]
mod tmux;

use std::collections::BTreeMap;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};

use tmux::{Version, MISSING_MESSAGE, SESSION_PREFIX};

#[test]
fn version_parsing_selects_the_environment_path() {
    assert_eq!(
        tmux::parse_version("tmux 3.4\n"),
        Some(Version { major: 3, minor: 4 })
    );
    // Release builds carry a suffix: `3.2a`.
    assert_eq!(
        tmux::parse_version("tmux 3.2a"),
        Some(Version { major: 3, minor: 2 })
    );
    assert_eq!(
        tmux::parse_version("tmux 2.9a"),
        Some(Version { major: 2, minor: 9 })
    );
    // An unknown shape must not claim `-e` support.
    assert_eq!(tmux::parse_version("tmux next-3.5"), None);
    assert_eq!(tmux::parse_version(""), None);

    assert!(tmux::supports_env_options(Some(Version {
        major: 3,
        minor: 2
    })));
    assert!(tmux::supports_env_options(Some(Version {
        major: 3,
        minor: 4
    })));
    assert!(!tmux::supports_env_options(Some(Version {
        major: 3,
        minor: 1
    })));
    assert!(!tmux::supports_env_options(None));
}

#[test]
fn session_names_are_prefixed_and_quoted() {
    assert_eq!(tmux::session_name("run-1"), "dsh-run-1");
    assert!(tmux::session_name("run-1").starts_with(SESSION_PREFIX));
    assert_eq!(tmux::quote("it's"), "'it'\\''s'");
    assert_eq!(tmux::quote("a b"), "'a b'");
}

#[test]
fn capture_is_armed_before_the_command_runs() {
    let script = tmux::prepare_script(
        "'/tmp/root'",
        "run-1",
        ".",
        5_000,
        Some(Version { major: 3, minor: 4 }),
        &[],
        &Default::default(),
    );
    assert!(script.contains("session='dsh-run-1'"));
    assert!(script.contains("tmux new-session -d -P -F '#{window_index}'"));
    assert!(script.contains("-e \"PATH=$PATH\""));
    assert!(script.contains("-e \"HOME=$HOME\""));
    assert!(script.contains("remain-on-exit on"));
    let pipe = script
        .find("tmux pipe-pane -O -t \"$target\"")
        .expect("pipe-pane");
    let send = script
        .find("tmux send-keys -t \"$target\" -l")
        .expect("send-keys");
    assert!(pipe < send, "pipe-pane must precede the command");
    // The carrier must not touch the `sup` job directory.
    assert!(!script.contains("/jobs/"));
    assert!(script.contains("dir=\"$root/tmux/run-1\""));
    assert!(script.contains("stdout.log"));
    assert!(script.contains("cat > \"$dir/cmd\""));
}

#[test]
fn caller_environment_is_exported_before_exec() {
    let mut environment = BTreeMap::new();
    environment.insert("TOKEN".to_string(), "v".to_string());
    let script = tmux::prepare_script(
        "'/tmp/root'",
        "run-1",
        ".",
        1_000,
        Some(Version { major: 3, minor: 4 }),
        &[],
        &environment,
    );
    let export = script.find("TOKEN=").expect("export line");
    let exec = script.find("exec \"$dir/cmd\"").expect("exec line");
    assert!(export < exec, "caller environment must precede exec");
    assert!(
        !script.contains("exec TOKEN="),
        "assignments must not follow exec"
    );
}

#[test]
fn older_tmux_sets_the_session_environment_before_the_window() {
    let script = tmux::prepare_script(
        "'/tmp/root'",
        "run-1",
        ".",
        5_000,
        Some(Version { major: 3, minor: 1 }),
        &[],
        &Default::default(),
    );
    assert!(script.contains("tmux setenv -t \"$session\" PATH \"$PATH\""));
    assert!(script.contains("tmux setenv -t \"$session\" HOME \"$HOME\""));
    let setenv = script.find("tmux setenv -t").expect("setenv");
    let window = script.find("tmux new-window -d -P -F").expect("new-window");
    assert!(setenv < window, "setenv must precede the real window");
    assert!(!script.contains("-e \"PATH="));
}

#[test]
fn arguments_are_shell_quoted_into_the_launch_line() {
    let script = tmux::prepare_script(
        "'/tmp/root'",
        "run-1",
        ".",
        1_000,
        Some(Version { major: 3, minor: 4 }),
        &["a b".to_string(), "it's".to_string()],
        &Default::default(),
    );
    // Argument fidelity is proven end-to-end by `live_arguments_reach_the_command`;
    // the builder must route the quoted suffix through the launch file without
    // interpolating `$dir` into generated shell code.
    assert!(script.contains("'exec \"$dir/cmd\" '\\''a b'\\'' '\\''it'\\''\\'\\'''\\''s'\\'''"));
    assert!(script.contains("'#!/bin/sh' > \"$dir/launch\""));
    assert!(!script.contains("exec /bin/sh -c \"$line\""));
}

#[test]
fn terminal_facts_parse_from_the_wrapper_and_metadata() {
    let terminal = tmux::parse_state("rc\t4\ntimed_out\t0\n").expect("state");
    assert_eq!(
        terminal,
        tmux::Terminal {
            rc: Some("4".into()),
            timed_out: false
        }
    );
    assert_eq!(tmux::terminal_status(&terminal), (Some(4), None));

    let signal = tmux::parse_state("noise\nrc\tsignal:HUP\ntimed_out\t0\n").expect("state");
    assert_eq!(tmux::terminal_status(&signal), (None, Some("HUP".into())));

    let timeout = tmux::parse_state("rc\t124\ntimed_out\t1\n").expect("state");
    assert!(timeout.timed_out);
    assert_eq!(tmux::terminal_status(&timeout), (Some(124), None));
}

#[test]
fn missing_tmux_failure_is_actionable() {
    assert!(MISSING_MESSAGE.contains("tmux is not installed"));
    assert!(MISSING_MESSAGE.contains("dnf install -y tmux"));
    assert!(!MISSING_MESSAGE.contains('\n'));
}

#[test]
fn wait_and_read_only_use_the_carrier_directory() {
    let wait = tmux::wait_script("'/tmp/root'", "run-1", 5_000);
    assert!(wait.contains("dir='/tmp/root'/tmux/run-1"));
    assert!(wait.contains("while [ ! -f \"$dir/rc\" ]"));
    let read = tmux::read_log_script("'/tmp/root'", "run-1", 1_024);
    assert!(read.contains("tail -c 1025"));
    assert!(read.contains("stdout.log"));

    let kill = tmux::kill_script("run-1");
    assert!(kill.contains("tmux kill-session -t 'dsh-run-1'"));
}

// ---------------------------------------------------------------------------
// Live scenarios (skipped when tmux is absent)
// ---------------------------------------------------------------------------

struct Scratch {
    root: PathBuf,
    sockets: PathBuf,
    name: String,
}

impl Scratch {
    fn new(tag: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!(
            "dsh-tmux-carrier-{}-{tag}-{nanos}",
            std::process::id()
        ));
        let root = base.join("root");
        let sockets = base.join("sockets");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&sockets).unwrap();
        Self {
            root,
            sockets,
            name: format!("t{}-{}", std::process::id(), nanos % 1_000_000),
        }
    }

    fn shell(&self, script: &str, stdin: Option<&[u8]>) -> std::process::Output {
        let mut command = Command::new("/bin/sh");
        command
            .arg("-c")
            .arg(script)
            .env("TMUX_TMPDIR", &self.sockets)
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .stdin(if stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().expect("spawn sh");
        if let Some(bytes) = stdin {
            child.stdin.take().unwrap().write_all(bytes).unwrap();
        }
        child.wait_with_output().expect("wait sh")
    }

    fn version(&self) -> Option<Version> {
        let output = Command::new("tmux")
            .arg("-V")
            .env("TMUX_TMPDIR", &self.sockets)
            .output()
            .ok()?;
        tmux::parse_version(&String::from_utf8_lossy(&output.stdout))
    }

    fn prepare(&self, script: &str, timeout_ms: u64, args: &[String]) -> std::process::Output {
        let version = self.version();
        let prepare = tmux::prepare_script(
            &tmux::quote(&self.root.display().to_string()),
            &self.name,
            ".",
            timeout_ms,
            version,
            args,
            &Default::default(),
        );
        self.shell(&prepare, Some(script.as_bytes()))
    }

    fn wait(&self, wait_ms: u64) -> tmux::Terminal {
        let wait = tmux::wait_script(
            &tmux::quote(&self.root.display().to_string()),
            &self.name,
            wait_ms,
        );
        let output = self.shell(&wait, None);
        assert!(
            output.status.success(),
            "wait failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        tmux::parse_state(&String::from_utf8_lossy(&output.stdout)).expect("state")
    }

    fn log(&self, cap: usize) -> String {
        let read = tmux::read_log_script(
            &tmux::quote(&self.root.display().to_string()),
            &self.name,
            cap,
        );
        let output = self.shell(&read, None);
        assert!(output.status.success());
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    fn kill(&self) {
        self.shell(&tmux::kill_script(&self.name), None);
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        self.kill();
        if let Some(base) = self.root.parent() {
            let _ = std::fs::remove_dir_all(base);
        }
    }
}

#[test]
fn live_command_merges_streams_and_keeps_the_exit_code() {
    let scratch = Scratch::new("run");
    if scratch.version().is_none() {
        eprintln!("skipping: tmux is not installed");
        return;
    }
    let output = scratch.prepare(
        "#!/bin/sh\nprintf 'tmux-ok\\n'\nprintf 'oops\\n' >&2\nexit 4\n",
        30_000,
        &[],
    );
    assert!(
        output.status.success(),
        "prepare failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let terminal = scratch.wait(20_000);
    assert_eq!(terminal.rc.as_deref(), Some("4"));
    assert!(!terminal.timed_out);
    assert_eq!(scratch.log(64_000), "tmux-ok\noops\n");
}

#[test]
fn live_arguments_reach_the_command() {
    let scratch = Scratch::new("args");
    if scratch.version().is_none() {
        eprintln!("skipping: tmux is not installed");
        return;
    }
    let output = scratch.prepare(
        "#!/bin/sh\nprintf '%s\\n' \"$#\"\nprintf '%s\\n' \"$@\"\nexit 0\n",
        30_000,
        &["a b".to_string(), "it's".to_string()],
    );
    assert!(output.status.success());
    let terminal = scratch.wait(20_000);
    assert_eq!(terminal.rc.as_deref(), Some("0"));
    assert_eq!(scratch.log(64_000), "2\na b\nit's\n");
}

#[test]
fn live_deadline_is_reported_as_timed_out() {
    let scratch = Scratch::new("timeout");
    if scratch.version().is_none() {
        eprintln!("skipping: tmux is not installed");
        return;
    }
    let output = scratch.prepare("#!/bin/sh\nsleep 5\nexit 0\n", 500, &[]);
    assert!(output.status.success());
    let terminal = scratch.wait(20_000);
    assert!(terminal.timed_out, "deadline marker missing: {terminal:?}");
    assert_eq!(terminal.rc.as_deref(), Some("124"));
}

#[test]
fn live_kill_settles_with_a_signal() {
    let scratch = Scratch::new("kill");
    if scratch.version().is_none() {
        eprintln!("skipping: tmux is not installed");
        return;
    }
    let output = scratch.prepare("#!/bin/sh\nsleep 30\nexit 0\n", 60_000, &[]);
    assert!(output.status.success());
    std::thread::sleep(std::time::Duration::from_millis(500));
    scratch.kill();
    let terminal = scratch.wait(5_000);
    assert!(
        terminal
            .rc
            .as_deref()
            .is_some_and(|rc| rc.starts_with("signal:")),
        "kill did not yield a signal fact: {terminal:?}"
    );
}

#[test]
fn live_root_with_shell_metacharacters_does_not_inject_commands() {
    let scratch = Scratch::new("inject");
    if scratch.version().is_none() {
        eprintln!("skipping: tmux is not installed");
        return;
    }
    let sentinel = scratch.root.join("pwned");
    let tricky_root = scratch.root.join(format!(
        "r\"$(touch {})`touch {}`'end",
        sentinel.display(),
        sentinel.display()
    ));
    std::fs::create_dir_all(&tricky_root).unwrap();
    let version = scratch.version();
    let quoted_root = tmux::quote(&tricky_root.display().to_string());
    let prepare = tmux::prepare_script(
        &quoted_root,
        &scratch.name,
        ".",
        20_000,
        version,
        &["arg1".to_string()],
        &Default::default(),
    );
    let out = scratch.shell(&prepare, Some(b"#!/bin/sh\nprintf 'safe:%s\\n' \"$1\"\n"));
    assert!(
        out.status.success(),
        "prepare failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let wait = scratch.shell(
        &tmux::wait_script(&quoted_root, &scratch.name, 20_000),
        None,
    );
    assert!(
        wait.status.success(),
        "wait failed: {}",
        String::from_utf8_lossy(&wait.stderr)
    );
    let terminal = tmux::parse_state(&String::from_utf8_lossy(&wait.stdout)).expect("state");
    assert_eq!(terminal.rc.as_deref(), Some("0"));
    let log = scratch.shell(
        &tmux::read_log_script(&quoted_root, &scratch.name, 64_000),
        None,
    );
    assert!(log.status.success());
    assert_eq!(String::from_utf8_lossy(&log.stdout), "safe:arg1\n");
    assert!(
        !sentinel.exists(),
        "shell metacharacters in root executed a command"
    );
}

#[test]
fn live_timeout_terminates_child_process_group() {
    let scratch = Scratch::new("pgrp-timeout");
    if scratch.version().is_none() {
        eprintln!("skipping: tmux is not installed");
        return;
    }
    let pid_file = scratch.root.join("grandchild.pid");
    let script = format!(
        "#!/bin/sh\nsleep 30 &\necho $! > {}\nwait\n",
        tmux::quote(&pid_file.display().to_string())
    );
    let out = scratch.prepare(&script, 1_000, &[]);
    assert!(
        out.status.success(),
        "prepare failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let terminal = scratch.wait(15_000);
    assert!(terminal.timed_out, "expected timeout: {terminal:?}");
    assert_eq!(terminal.rc.as_deref(), Some("124"));
    let grandchild: i32 = std::fs::read_to_string(&pid_file)
        .expect("grandchild pid written")
        .trim()
        .parse()
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    // SAFETY: Signal `0` only checks process existence without delivering a signal.
    while unsafe { libc::kill(grandchild, 0) } == 0 {
        assert!(
            std::time::Instant::now() < deadline,
            "grandchild {grandchild} survived tmux timeout"
        );
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}
