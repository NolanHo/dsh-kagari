//! Binary-level tests for `dsh-runner-sup` (design A4/A7/A10-A15/A18/A19/A21/A22/A32/A40/A41).
//!
//! Every test gets its own scratch `DSH_SHELLOUT_ROOT`; nothing touches the
//! production roots and no dependency beyond `std` is used.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_dsh-runner-sup");

/// Whether the pid still exists, without assuming `/proc` (macOS has none).
fn process_alive(pid: i32) -> bool {
    // A pid we are allowed to signal is alive; EPERM still proves it exists.
    // SAFETY: Signal `0` only checks process existence without delivering a signal.
    let ok = unsafe { libc::kill(pid, 0) } == 0;
    ok || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

struct Scratch {
    root: PathBuf,
}

impl Scratch {
    fn new(tag: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("dsh-sup-test-{}-{tag}-{nanos}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        Self { root }
    }

    fn base(&self) -> Command {
        let mut command = Command::new(BIN);
        command.env("DSH_SHELLOUT_ROOT", &self.root);
        command
    }

    fn job(&self, name: &str) -> PathBuf {
        self.root.join("jobs").join(name)
    }

    fn run(&self, args: &[&str]) -> Output {
        self.base().args(args).output().unwrap()
    }

    fn start(&self, name: &str, script: &[u8], deadline_ms: u64, extra: &[&str]) -> Output {
        let mut command = self.base();
        command
            .arg("start")
            .arg(name)
            .arg(&self.root)
            .arg(deadline_ms.to_string())
            .args(extra)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().unwrap();
        // `start` may exit before reading stdin when the job already exists;
        // a closed pipe is not a test failure.
        let _ = child.stdin.take().expect("stdin").write_all(script);
        child.wait_with_output().unwrap()
    }

    fn read(&self, name: &str, stream: &str, offset: u64, limit: u64, max_ms: u64) -> Output {
        self.run(&[
            "read",
            name,
            stream,
            &offset.to_string(),
            &limit.to_string(),
            &max_ms.to_string(),
        ])
    }

    fn rc(&self, name: &str) -> Option<String> {
        fs::read_to_string(self.job(name).join("rc"))
            .ok()
            .map(|text| text.trim().to_string())
    }

    fn wait_rc(&self, name: &str, timeout: Duration) -> String {
        let started = Instant::now();
        loop {
            if let Some(rc) = self.rc(name) {
                return rc;
            }
            assert!(started.elapsed() < timeout, "job {name} never wrote rc");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Wait until `sup list` reports the run as settled (both `rc` written and
    /// the supervisor process exited), avoiding a race with the final exit syscall.
    fn wait_settled(&self, name: &str, timeout: Duration) -> Vec<String> {
        let started = Instant::now();
        loop {
            let fields = self.fields(name);
            if fields.get(1).map(String::as_str) == Some("settled") {
                return fields;
            }
            assert!(
                started.elapsed() < timeout,
                "job {name} stayed {} after writing rc",
                fields.get(1).map(String::as_str).unwrap_or("missing")
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn wait_running(&self, name: &str, timeout: Duration) {
        let started = Instant::now();
        loop {
            let state = fs::read_to_string(self.job(name).join("state")).unwrap_or_default();
            if state.trim() == "running" {
                return;
            }
            assert!(
                started.elapsed() < timeout,
                "job {name} never reached running (state={state:?})"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn fields(&self, name: &str) -> Vec<String> {
        let output = self.run(&["list", name]);
        assert!(output.status.success(), "list failed: {output:?}");
        let text = String::from_utf8(output.stdout).unwrap();
        let line = text
            .lines()
            .find(|line| line.starts_with(&format!("{name}\t")))
            .unwrap_or_else(|| panic!("no list line for {name} in {text:?}"));
        line.split('\t').map(str::to_string).collect()
    }

    fn pid(&self, name: &str) -> i32 {
        fs::read_to_string(self.job(name).join("pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap()
    }
}

fn code(output: &Output) -> i32 {
    output.status.code().expect("exit code")
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

#[test]
fn start_true_reports_rc_zero() {
    let s = Scratch::new("true");
    let out = s.start("ok", b"#!/bin/sh\nexit 0\n", 5_000, &[]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(stdout(&out), "started\n");
    assert_eq!(s.wait_rc("ok", Duration::from_secs(5)), "0");
    assert_eq!(
        fs::read_to_string(s.job("ok").join("state"))
            .unwrap()
            .trim(),
        "settled"
    );
    assert!(!s.job("ok").join("timed_out").exists());
    assert_eq!(
        fs::read(s.job("ok").join("cmd")).unwrap(),
        b"#!/bin/sh\nexit 0\n"
    );
}

#[test]
fn start_exit_127_is_command_status() {
    let s = Scratch::new("exit127");
    let out = s.start("e127", b"#!/bin/sh\nexit 127\n", 5_000, &[]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(s.wait_rc("e127", Duration::from_secs(5)), "127");
    assert!(!s.job("e127").join("timed_out").exists());
}

#[test]
fn a_read_slice_returns_before_the_command_settles() {
    let s = Scratch::new("wait");
    let script = b"#!/bin/sh\nprintf start\nsleep 1\nprintf end\nexit 0\n";
    let out = s.start("slow", script, 10_000, &[]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    s.wait_running("slow", Duration::from_secs(3));
    let fields = s.fields("slow");
    assert_eq!(fields[1], "running");
    assert_eq!(fields[4], "1", "alive: {fields:?}");

    let started = Instant::now();
    let first = s.read("slow", "stdout", 0, 0, 5_000);
    assert_eq!(code(&first), 10, "{}", stderr(&first));
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "the slice waited"
    );
    assert_eq!(first.stdout, b"start");
    assert!(!stderr(&first).contains("state\t"));

    let second = s.read("slow", "stdout", 5, 0, 5_000);
    assert_eq!(code(&second), 0, "{}", stderr(&second));
    assert_eq!(second.stdout, b"end");
    let line = stderr(&second);
    assert!(
        line.starts_with("state\tsettled\trc\t0\ttimed_out\t0"),
        "{line:?}"
    );
}

#[test]
fn read_slices_are_exact_and_resumable() {
    let s = Scratch::new("slice");
    let script = b"#!/bin/sh\nprintf abcdefghij\nsleep 1\nexit 0\n";
    assert_eq!(code(&s.start("s", script, 10_000, &[])), 0);

    let snapshot_started = Instant::now();
    let snapshot = s.read("s", "stdout", 0, 0, 0);
    assert_eq!(code(&snapshot), 10, "{}", stderr(&snapshot));
    assert!(
        snapshot_started.elapsed() < Duration::from_secs(1),
        "max_ms=0 must be an immediate snapshot"
    );

    let first = s.read("s", "stdout", 0, 4, 3_000);
    assert_eq!(code(&first), 10, "{}", stderr(&first));
    assert_eq!(first.stdout, b"abcd");
    assert!(!stderr(&first).starts_with("state\t"));

    let mut offset = 4u64;
    let mut rest = Vec::new();
    let rest_stderr = loop {
        let read = s.read("s", "stdout", offset, 0, 8_000);
        offset += read.stdout.len() as u64;
        rest.extend_from_slice(&read.stdout);
        match code(&read) {
            10 => continue,
            0 => break stderr(&read),
            other => panic!("unexpected read exit {other}: {}", stderr(&read)),
        }
    };
    assert_eq!(rest, b"efghij");
    assert!(
        rest_stderr.starts_with("state\tsettled\trc\t0\ttimed_out\t0"),
        "rest stderr was {rest_stderr:?}; state={:?} rc={:?}",
        fs::read_to_string(s.job("s").join("state")).ok(),
        fs::read_to_string(s.job("s").join("rc")).ok()
    );
}

#[test]
fn read_offset_beyond_eof_is_not_an_error() {
    let s = Scratch::new("beyond");
    assert_eq!(
        code(&s.start("b", b"#!/bin/sh\nprintf hi\n", 5_000, &[])),
        0
    );
    assert_eq!(s.wait_rc("b", Duration::from_secs(5)), "0");
    let out = s.read("b", "stderr", 0, 0, 0);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert!(out.stdout.is_empty());
    let beyond = s.read("b", "stdout", 999, 0, 0);
    assert_eq!(code(&beyond), 0, "{}", stderr(&beyond));
    assert!(beyond.stdout.is_empty());
    assert!(stderr(&beyond).starts_with("state\t"));
}

#[test]
fn cmd_bytes_and_read_output_are_verbatim() {
    let s = Scratch::new("bytes");
    let script: &[u8] = b"#!/bin/sh\nprintf '%s\\n' 'quote\" back`tick` $HOME \xe4\xb8\xad\xe6\x96\x87'\nprintf '\\377\\376 raw\\n'\n";
    assert_eq!(code(&s.start("b", script, 5_000, &[])), 0);
    assert_eq!(s.wait_rc("b", Duration::from_secs(5)), "0");
    assert_eq!(
        fs::read(s.job("b").join("cmd")).unwrap(),
        script,
        "cmd must be byte-identical to stdin"
    );
    let out = s.read("b", "stdout", 0, 0, 0);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    let mut expected = Vec::new();
    expected.extend_from_slice("quote\" back`tick` $HOME \u{4e2d}\u{6587}\n".as_bytes());
    expected.extend_from_slice(&[0xff, 0xfe]);
    expected.extend_from_slice(b" raw\n");
    assert_eq!(out.stdout, expected, "raw bytes lost");
    // Slice across the replacement-free byte stream: concatenation is exact.
    let head = s.read("b", "stdout", 0, 7, 0);
    let tail = s.read("b", "stdout", 7, 0, 0);
    assert_eq!(head.stdout.as_slice(), &out.stdout[..7]);
    assert_eq!(tail.stdout.as_slice(), &out.stdout[7..]);
}

#[test]
fn deadline_writes_124_and_timed_out() {
    let s = Scratch::new("deadline");
    let out = s.start("d", b"#!/bin/sh\nsleep 10\n", 250, &[]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    let started = Instant::now();
    assert_eq!(s.wait_rc("d", Duration::from_secs(8)), "124");
    assert!(started.elapsed() >= Duration::from_millis(150));
    assert!(s.job("d").join("timed_out").exists());
    let fields = s.wait_settled("d", Duration::from_secs(5));
    assert_eq!(fields[1], "settled");
    assert_eq!(fields[2], "124");
    assert_eq!(fields[3], "1");
    assert_eq!(fields[4], "0");
}

#[test]
fn command_exit_124_has_no_timed_out() {
    let s = Scratch::new("ext124");
    assert_eq!(
        code(&s.start("e", b"#!/bin/sh\nexit 124\n", 10_000, &[])),
        0
    );
    assert_eq!(s.wait_rc("e", Duration::from_secs(5)), "124");
    assert!(!s.job("e").join("timed_out").exists());
    assert_eq!(s.fields("e")[3], "0");
}

#[test]
fn missing_interpreter_is_reported_by_start() {
    let s = Scratch::new("nointerp");
    let out = s.start("bad", b"#!/definitely/not/here\n", 5_000, &[]);
    assert_ne!(code(&out), 0);
    assert!(!stdout(&out).contains("started"));
    let err = stderr(&out);
    assert!(
        err.contains("phase: start, missing: /definitely/not/here"),
        "stderr={err:?}"
    );
    // The synchronous error must not leave a running job behind.
    std::thread::sleep(Duration::from_millis(100));
    let state = fs::read_to_string(s.job("bad").join("state")).unwrap_or_default();
    assert_ne!(state.trim(), "running", "state={state:?}");
    assert_eq!(s.fields("bad")[1], "failed");
    assert_eq!(s.fields("bad")[2], "-");
    let read = s.read("bad", "stdout", 0, 0, 0);
    assert_eq!(code(&read), 0, "{}", stderr(&read));
    assert!(
        stderr(&read).starts_with("state\tfailed\trc\t-\ttimed_out\t0"),
        "{:?}",
        stderr(&read)
    );
}

#[test]
fn start_returns_immediately_for_a_long_command() {
    let s = Scratch::new("immediate");
    let started = Instant::now();
    let out = s.start("long", b"#!/bin/sh\nsleep 10\n", 30_000, &[]);
    let elapsed = started.elapsed();
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert!(
        elapsed < Duration::from_secs(1),
        "start blocked for {elapsed:?}; an fd leak keeps the channel open"
    );
    assert_eq!(stdout(&out), "started\n");
    s.wait_running("long", Duration::from_secs(3));
    let pid = s.pid("long");
    assert!(process_alive(pid));
    assert_eq!(code(&s.run(&["kill", "long"])), 0);
    assert_eq!(s.wait_rc("long", Duration::from_secs(8)), "signal:TERM");
    let _ = s.run(&["remove", "long"]);
}

#[test]
fn start_is_idempotent_for_the_same_name() {
    let s = Scratch::new("idempotent");
    assert_eq!(code(&s.start("i", b"#!/bin/sh\nsleep 5\n", 20_000, &[])), 0);
    s.wait_running("i", Duration::from_secs(3));
    let first_pid = s.pid("i");

    let again = s.start("i", b"#!/bin/sh\nexit 9\n", 20_000, &[]);
    assert_eq!(code(&again), 0, "{}", stderr(&again));
    assert_eq!(stdout(&again), "exists\n");
    assert_eq!(s.pid("i"), first_pid, "a second command was started");
    assert_eq!(s.fields("i")[1], "running");

    assert_eq!(code(&s.run(&["kill", "i"])), 0);
    let _ = s.wait_rc("i", Duration::from_secs(8));
    let _ = s.run(&["remove", "i"]);
}

#[test]
fn list_has_nine_tsv_fields_with_real_facts() {
    let s = Scratch::new("list");
    let script = b"#!/bin/sh\nprintf 1234567\nprintf abc >&2\nexit 0\n";
    assert_eq!(code(&s.start("l", script, 5_000, &[])), 0);
    assert_eq!(s.wait_rc("l", Duration::from_secs(5)), "0");
    let fields = s.fields("l");
    assert_eq!(fields.len(), 9, "{fields:?}");
    assert_eq!(fields[0], "l");
    assert_eq!(fields[1], "settled");
    assert_eq!(fields[2], "0");
    assert_eq!(fields[3], "0");
    assert_eq!(fields[4], "0");
    assert!(fields[5].parse::<i32>().unwrap() > 1);
    assert_eq!(fields[6], "7");
    assert_eq!(fields[7], "3");
    assert!(fields[8].parse::<u64>().unwrap() > 0);

    let all = s.run(&["list"]);
    assert_eq!(code(&all), 0);
    let text = stdout(&all);
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 2, "{text:?}");
    assert_eq!(lines[0], "#fmt\t2");
    assert!(lines[1].starts_with("l\t"));
}

#[test]
fn list_and_read_missing_job_exit_2() {
    let s = Scratch::new("missing");
    assert_eq!(code(&s.run(&["list", "nope"])), 2);
    assert_eq!(code(&s.run(&["list"])), 0);
    assert_eq!(code(&s.run(&["read", "nope", "stdout", "0", "0"])), 2);
    assert_eq!(code(&s.run(&["kill", "nope"])), 2);
    assert_eq!(code(&s.run(&["remove", "nope"])), 2);
}

#[test]
fn names_are_validated_against_traversal() {
    let s = Scratch::new("names");
    let long = "a".repeat(65);
    for bad in ["", "..", ".", "a/b", "a\tb", long.as_str(), "a b"] {
        let out = s.run(&["start", bad, "/tmp", "1000"]);
        assert_eq!(code(&out), 1, "name {bad:?} was accepted");
    }
    // A sane short name still works.
    assert_eq!(
        code(&s.start("my-test_1.2", b"#!/bin/sh\ntrue\n", 5_000, &[])),
        0
    );
    assert_eq!(s.wait_rc("my-test_1.2", Duration::from_secs(5)), "0");
}

#[test]
fn remove_refuses_live_jobs_and_is_idempotent() {
    let s = Scratch::new("remove");
    assert_eq!(
        code(&s.start("r", b"#!/bin/sh\nsleep 10\n", 20_000, &[])),
        0
    );
    s.wait_running("r", Duration::from_secs(3));

    let busy = s.run(&["remove", "r"]);
    assert_eq!(code(&busy), 3, "{}", stderr(&busy));
    assert_eq!(stdout(&busy), "busy\n");
    assert!(s.job("r").exists());

    assert_eq!(code(&s.run(&["kill", "r"])), 0);
    assert_eq!(s.wait_rc("r", Duration::from_secs(8)), "signal:TERM");
    let removed = s.run(&["remove", "r"]);
    assert_eq!(code(&removed), 0, "{}", stderr(&removed));
    assert_eq!(stdout(&removed), "removed\n");
    assert!(!s.job("r").exists());
    assert_eq!(code(&s.run(&["remove", "r"])), 2);
}

#[test]
fn pid_reuse_identity_is_never_signalled() {
    let s = Scratch::new("pidreuse");
    assert_eq!(
        code(&s.start("p", b"#!/bin/sh\nsleep 10\n", 20_000, &[])),
        0
    );
    s.wait_running("p", Duration::from_secs(3));

    // Simulate pid reuse: point the job at another live process while the
    // recorded start identity does not match that process.
    let mut decoy = Command::new("/bin/sleep")
        .arg("15")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let decoy_pid = decoy.id() as i32;
    fs::write(s.job("p").join("pid"), format!("{decoy_pid}\n")).unwrap();
    fs::write(s.job("p").join("start_ticks"), "1\n").unwrap();

    let fields = s.fields("p");
    assert_eq!(
        fields[4], "0",
        "recycled identity must read as dead: {fields:?}"
    );

    let kill = s.run(&["kill", "p"]);
    assert_eq!(code(&kill), 0, "{}", stderr(&kill));
    assert_eq!(stdout(&kill), "dead\n");
    std::thread::sleep(Duration::from_millis(150));
    assert!(
        process_alive(decoy_pid),
        "kill signalled a pid whose start identity did not match"
    );

    // Where a process may read another one's environment, the marker still
    // identifies the genuine command: the supervisor settles it with
    // signal:TERM instead of signalling the recycled pid. darwin has no such
    // source, so there the command simply runs to its own end and settles with
    // its exit status.
    #[cfg(target_os = "linux")]
    assert_eq!(s.wait_rc("p", Duration::from_secs(8)), "signal:TERM");
    #[cfg(not(target_os = "linux"))]
    assert_eq!(s.wait_rc("p", Duration::from_secs(15)), "0");
    let _ = decoy.kill();
    let _ = decoy.wait();
    let _ = s.run(&["remove", "p"]);
}

#[test]
fn kill_is_idempotent() {
    let s = Scratch::new("killidem");
    assert_eq!(code(&s.start("k", b"#!/bin/sh\nexit 0\n", 5_000, &[])), 0);
    assert_eq!(s.wait_rc("k", Duration::from_secs(5)), "0");
    let first = s.run(&["kill", "k"]);
    assert_eq!(code(&first), 0);
    assert_eq!(stdout(&first), "dead\n");
    let second = s.run(&["kill", "k"]);
    assert_eq!(code(&second), 0);
}

#[test]
fn env_baseline_and_arguments_are_fixed() {
    let s = Scratch::new("env");
    let script = b"#!/bin/sh\nprintf '%s|%s|%s|%s|%s|' \"$DSH_JOB_ID\" \"$TERM\" \"$NO_COLOR\" \"$PAGER\" \"$LC_ALL\"\nprintf '<%s>' \"$@\"\n";
    let out = s.start("e", script, 5_000, &["a b", "c"]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(s.wait_rc("e", Duration::from_secs(5)), "0");
    let read = s.read("e", "stdout", 0, 0, 0);
    assert_eq!(code(&read), 0, "{}", stderr(&read));
    assert_eq!(
        String::from_utf8(read.stdout).unwrap(),
        "e|dumb|1|cat|C.UTF-8|<a b><c>"
    );
}

#[test]
fn forged_rc_is_not_trusted_while_the_command_lives() {
    let s = Scratch::new("forged");
    assert_eq!(code(&s.start("f", b"#!/bin/sh\nsleep 4\n", 20_000, &[])), 0);
    s.wait_running("f", Duration::from_secs(3));
    fs::write(s.job("f").join("rc"), "7\n").unwrap();

    let list = s.run(&["list", "f"]);
    assert_eq!(code(&list), 0);
    let line = stdout(&list);
    let fields: Vec<&str> = line.trim().split('\t').collect();
    assert_eq!(fields[1], "running");
    assert_eq!(fields[2], "7");
    assert_eq!(fields[4], "1");
    assert!(
        stderr(&list).contains("phase: settle"),
        "forged rc was silently trusted: {:?}",
        stderr(&list)
    );

    // The stream must keep waiting: an untrusted rc does not mean settled.
    let read = s.read("f", "stdout", 0, 0, 300);
    assert_eq!(code(&read), 10, "{}", stderr(&read));

    assert_eq!(code(&s.run(&["kill", "f"])), 0);
    let _ = s.wait_rc("f", Duration::from_secs(8));
    let _ = s.run(&["remove", "f"]);
}

#[test]
fn remove_accepts_multiple_names() {
    let s = Scratch::new("multi");
    for name in ["m1", "m2"] {
        assert_eq!(code(&s.start(name, b"#!/bin/sh\nexit 0\n", 5_000, &[])), 0);
        assert_eq!(s.wait_rc(name, Duration::from_secs(5)), "0");
    }
    let out = s.run(&["remove", "m1", "m2"]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(stdout(&out), "removed\n");
    assert!(!s.job("m1").exists());
    assert!(!s.job("m2").exists());
}

#[test]
fn non_executable_interpreter_is_reported_by_start() {
    let s = Scratch::new("eacces");
    let out = s.start("x", b"#!/etc/passwd\n", 5_000, &[]);
    assert_ne!(code(&out), 0);
    let err = stderr(&out);
    assert!(err.contains("phase: start"), "stderr={err:?}");
    assert!(
        err.contains("permission denied") || err.contains("missing:"),
        "stderr={err:?}"
    );
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(s.fields("x")[1], "failed");
}

#[test]
fn crashed_start_is_reclaimed_on_retry() {
    let s = Scratch::new("crashstart");
    // Simulate a supervisor that died between committing the directory and
    // forking the command: state=starting, no pid, lock not held.
    fs::create_dir_all(s.job("z")).unwrap();
    fs::write(s.job("z").join("state"), "starting\n").unwrap();
    fs::write(s.job("z").join("lock"), "").unwrap();

    let out = s.start("z", b"#!/bin/sh\nexit 0\n", 5_000, &[]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(stdout(&out), "started\n");
    assert_eq!(s.wait_rc("z", Duration::from_secs(5)), "0");
}

#[test]
fn interrupted_start_can_be_retried() {
    let s = Scratch::new("interrupted");
    let mut command = s.base();
    command
        .arg("start")
        .arg("t")
        .arg(&s.root)
        .arg("5000")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    {
        let mut stdin = child.stdin.take().unwrap();
        // Leave the pipe open so `start` is still blocked reading the script.
        stdin.write_all(b"#!/bin/sh\nsleep 2\n").unwrap();
        std::mem::forget(stdin);
    }
    std::thread::sleep(Duration::from_millis(150));
    let _ = child.kill();
    let _ = child.wait();

    let out = s.start("t", b"#!/bin/sh\nexit 0\n", 5_000, &[]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(stdout(&out), "started\n");
    assert_eq!(s.wait_rc("t", Duration::from_secs(5)), "0");
    let _ = s.run(&["remove", "t"]);
}

#[test]
fn escaped_setsid_processes_are_terminated_after_settle() {
    if std::process::Command::new("setsid")
        .arg("true")
        .status()
        .map_or(true, |status| !status.success())
    {
        eprintln!("skipping: setsid is not available");
        return;
    }
    let s = Scratch::new("escape");
    // The background process gets its own session and would outlive the
    // supervisor's process group; the DSH_JOB_ID environment scan must catch it.
    let script = b"#!/bin/sh\nsetsid sh -c 'echo $$ > escapee.pid; sleep 30' &\nexit 0\n";
    assert_eq!(code(&s.start("esc", script, 20_000, &[])), 0);
    assert_eq!(s.wait_rc("esc", Duration::from_secs(5)), "0");
    let marker = s.root.join("escapee.pid");
    let started = Instant::now();
    while !marker.exists() {
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "escapee never started"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let pid: i32 = fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
    let started = Instant::now();
    while process_alive(pid) {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "escaped process {pid} survived the environment scan"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = s.run(&["remove", "esc"]);
}

#[test]
fn enoexec_without_shebang_falls_back_to_sh() {
    let s = Scratch::new("enoexec");
    let out = s.start("noshebang", b"echo no-shebang\n", 5_000, &[]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(s.wait_rc("noshebang", Duration::from_secs(5)), "0");
    let read = s.read("noshebang", "stdout", 0, 0, 0);
    assert_eq!(code(&read), 0, "{}", stderr(&read));
    assert_eq!(read.stdout, b"no-shebang\n");
}

#[test]
fn deadline_escalates_to_sigkill_when_term_is_ignored() {
    let s = Scratch::new("stubborn");
    let script = b"#!/bin/sh\ntrap '' TERM\nsleep 30\n";
    assert_eq!(code(&s.start("st", script, 200, &[])), 0);
    let started = Instant::now();
    assert_eq!(s.wait_rc("st", Duration::from_secs(12)), "124");
    assert!(
        started.elapsed() >= Duration::from_secs(4),
        "expected a TERM grace period, took {:?}",
        started.elapsed()
    );
    assert!(s.job("st").join("timed_out").exists());
    assert_eq!(s.fields("st")[4], "0");
}

/// A pty run keeps a terminal open: `write` reaches the program, the tty echo
/// and the program's own output land in `stdout`, and `resize` records a size
/// the supervisor applies.
#[test]
fn pty_run_accepts_input_and_reports_output() {
    let scratch = Scratch::new("pty");
    let script = b"#!/bin/bash\nwhile IFS= read -r line; do echo \"got: $line\"; done\n";
    let mut command = scratch.base();
    command
        .args(["start", "--pty", "pty1"])
        .arg(&scratch.root)
        .arg("0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(script)
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "start failed: {out:?}");
    scratch.wait_running("pty1", Duration::from_secs(5));

    let mut write = scratch.base();
    write
        .args(["write", "pty1"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    let mut handle = write.spawn().unwrap();
    handle
        .stdin
        .take()
        .expect("stdin")
        .write_all(b"ping\n")
        .unwrap();
    assert!(handle.wait_with_output().unwrap().status.success());

    // The program answers, and the terminal echoes the input line.
    let started = Instant::now();
    loop {
        let read = scratch.read("pty1", "stdout", 0, 4096, 500);
        let text = String::from_utf8_lossy(&read.stdout).to_string();
        if text.contains("got: ping") {
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "no answer reached stdout: {text:?}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }

    assert!(scratch
        .run(&["resize", "pty1", "90", "30"])
        .status
        .success());
    let size = fs::read_to_string(scratch.job("pty1").join("size")).unwrap();
    assert_eq!(size.trim(), "90x30");

    assert!(scratch.run(&["kill", "pty1"]).status.success());
    let rc = scratch.wait_rc("pty1", Duration::from_secs(5));
    assert!(
        rc.starts_with("signal:") || rc == "143",
        "unexpected rc after kill: {rc}"
    );
    assert_eq!(
        fs::read_to_string(scratch.job("pty1").join("state"))
            .unwrap()
            .trim(),
        "settled"
    );
}

/// A run started without a terminal has no control channel to write into.
#[test]
fn write_rejects_a_run_without_a_terminal() {
    let scratch = Scratch::new("no-pty");
    let script = b"#!/bin/bash\ntrue\n";
    let out = scratch.start("plain1", script, 0, &[]);
    assert!(out.status.success(), "start failed: {out:?}");
    let write = scratch
        .base()
        .args(["write", "plain1"])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(!write.status.success(), "write must refuse a piped run");
    let stderr = String::from_utf8_lossy(&write.stderr);
    assert!(
        stderr.contains("no control channel"),
        "stderr was {stderr:?}"
    );
}

#[test]
fn job_directories_and_cmd_have_0700_permissions() {
    use std::os::unix::fs::PermissionsExt;

    let scratch = Scratch::new("perms");
    let out = scratch.start("perm1", b"#!/bin/sh\nexit 0\n", 5_000, &[]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(scratch.wait_rc("perm1", Duration::from_secs(5)), "0");

    let jobs_mode = fs::metadata(scratch.root.join("jobs"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    let jobdir_mode = fs::metadata(scratch.job("perm1"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    let cmd_mode = fs::metadata(scratch.job("perm1").join("cmd"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(jobs_mode, 0o700);
    assert_eq!(jobdir_mode, 0o700);
    assert_eq!(cmd_mode, 0o700);
}

#[test]
fn pty_write_control_fails_promptly_after_job_exits() {
    let scratch = Scratch::new("pty-dead-write");
    let mut command = scratch.base();
    command
        .args(["start", "--pty", "pty-done"])
        .arg(&scratch.root)
        .arg("5000")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"#!/bin/sh\necho bye\nexit 0\n")
        .unwrap();
    assert!(child.wait_with_output().unwrap().status.success());
    scratch.wait_settled("pty-done", Duration::from_secs(5));

    // Wait briefly for the supervisor to finish closing control_read and exit.
    std::thread::sleep(Duration::from_millis(100));
    let started = Instant::now();
    let mut write = scratch.base();
    write
        .args(["write", "pty-done"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut handle = write.spawn().unwrap();
    let _ = handle.stdin.take().unwrap().write_all(b"late\n");
    let out = handle.wait_with_output().unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "write_control blocked on dead FIFO for {:?}",
        started.elapsed()
    );
    assert!(!out.status.success(), "write must fail on a settled job");
    assert!(
        stderr(&out).contains("job is no longer running"),
        "unexpected stderr: {}",
        stderr(&out)
    );
}

#[test]
fn pty_settles_promptly_when_grandchild_holds_slave_fd() {
    let scratch = Scratch::new("pty-grandchild");
    let pid_file = scratch.root.join("holder.pid");
    // Spawn a grandchild that ignores SIGTERM and holds the PTY slave open,
    // while the direct child exits immediately. The bounded post-exit drain
    // must still write rc=0 and state=settled promptly.
    let script = format!(
        "#!/bin/sh\n(trap '' TERM; echo $$ > {}; sleep 30) &\nfor i in 1 2 3 4 5 6 7 8 9 10; do [ -f {} ] && break; sleep 0.02; done\necho done-parent\nexit 0\n",
        pid_file.display(),
        pid_file.display()
    );
    let mut command = scratch.base();
    command
        .args(["start", "--pty", "pty-gc"])
        .arg(&scratch.root)
        .arg("10000")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(script.as_bytes())
        .unwrap();
    assert!(child.wait_with_output().unwrap().status.success());

    let started = Instant::now();
    assert_eq!(scratch.wait_rc("pty-gc", Duration::from_secs(3)), "0");
    let fields = scratch.wait_settled("pty-gc", Duration::from_secs(3));
    assert_eq!(fields[1], "settled");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "pty settle stalled for {:?}",
        started.elapsed()
    );
    // Clean up the test's stubborn grandchild.
    if let Ok(text) = fs::read_to_string(&pid_file) {
        if let Ok(pid) = text.trim().parse::<i32>() {
            // SAFETY: `pid` is the test grandchild PID recorded to `pid_file`.
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }
    }
}

#[test]
fn kill_during_starting_with_active_lock_writes_sentinel_and_returns_killing() {
    use std::os::unix::io::AsRawFd;

    let scratch = Scratch::new("kill-starting");
    let jobdir = scratch.job("starting-job");
    fs::create_dir_all(&jobdir).unwrap();
    fs::write(jobdir.join("state"), b"starting\n").unwrap();
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(jobdir.join("lock"))
        .unwrap();
    // SAFETY: `lock` owns a valid open descriptor for the duration of the call.
    let rc = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    assert_eq!(rc, 0, "failed to acquire job lock");

    let out = scratch.run(&["kill", "starting-job"]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(stdout(&out), "killing\n");
    assert!(
        jobdir.join("killed").is_file(),
        "expected killed sentinel file to be written while starting"
    );

    // Once the supervisor lock is released and no pid exists, kill reports dead.
    drop(lock);
    let after = scratch.run(&["kill", "starting-job"]);
    assert_eq!(code(&after), 0, "{}", stderr(&after));
    assert_eq!(stdout(&after), "dead\n");
}

#[test]
fn kill_during_running_transition_without_pid_writes_sentinel_and_returns_killing() {
    use std::os::unix::io::AsRawFd;

    let scratch = Scratch::new("kill-running-nopid");
    let jobdir = scratch.job("transition-job");
    fs::create_dir_all(&jobdir).unwrap();
    // Simulate the Dekker TOCTOU window where `read_pid()` observed `None`
    // right as the supervisor transitioned `state` from `starting` to `running`
    // while holding the job lock.
    fs::write(jobdir.join("state"), b"running\n").unwrap();
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(jobdir.join("lock"))
        .unwrap();
    // SAFETY: `lock` owns a valid open descriptor for the duration of the call.
    let rc = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    assert_eq!(rc, 0, "failed to acquire job lock");

    let out = scratch.run(&["kill", "transition-job"]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(stdout(&out), "killing\n");
    assert!(
        jobdir.join("killed").is_file(),
        "expected killed sentinel file to be written during starting->running transition"
    );
    drop(lock);
}
