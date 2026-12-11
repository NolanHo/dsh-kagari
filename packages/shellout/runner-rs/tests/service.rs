//! Service-side sup driver: a flaky ssh transport must reconnect at the same
//! offset and preserve terminal facts, without duplicating a command.

#![allow(clippy::unwrap_used, clippy::expect_used)]

#[allow(dead_code)]
#[path = "../src/supclient/mod.rs"]
mod supclient;

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use supclient::{Host, RunRequest, SupService};

fn scratch(name: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("dsh-service-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    root
}

fn flaky_ssh(root: &Path, fail_reads: u32) -> PathBuf {
    let path = root.join("ssh");
    let script = format!(
        r#"#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
[ "$#" -gt 0 ] && shift
shift
line=$1
shift
echo "$line" >> "$SSH_LOG"
case "$line" in
  *"'read'"*)
    n=$(cat "$COUNT" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$COUNT"
    if [ "$n" -le {fail_reads} ]; then exit 255; fi
    ;;
esac
exec /bin/sh -c "$line"
"#,
    );
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    path
}

#[tokio::test]
async fn a_flaky_read_reconnects_at_the_same_offset() {
    let root = scratch("flaky");
    let remote = root.join("remote");
    std::fs::create_dir_all(&remote).unwrap();
    let ssh = flaky_ssh(&root, 2);
    let log = root.join("ssh.log");
    let count = root.join("count");
    // The fake ssh inherits the service process environment; set the two
    // variables only around this test's run.
    std::env::set_var("SSH_LOG", &log);
    std::env::set_var("COUNT", &count);
    let service = SupService::new(
        root.join("local"),
        PathBuf::from(env!("CARGO_BIN_EXE_dsh-runner-sup")),
        30_000,
        64_000,
    );
    let result = service
        .run(RunRequest {
            run_id: format!("flaky-{}", std::process::id()),
            host: Some(Host {
                target: "fake".into(),
                ssh: Some(vec![ssh.display().to_string()]),
                root: Some(remote.display().to_string()),
                cwd: None,
                env: None,
            }),
            command: Some("sleep 0.3; printf retry-ok; printf err >&2; exit 5".into()),
            script: None,
            args: None,
            cwd: None,
            timeout_ms: Some(5_000),
            tmux: false,
            pty: false,
            env: None,
        })
        .await
        .expect("run completes after reconnect");
    assert_eq!(result.stdout, "retry-ok");
    assert_eq!(result.stderr, "err");
    assert_eq!(result.exit_code, Some(5));
    assert!(!result.timed_out);
    let count: u32 = std::fs::read_to_string(count)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(
        (3..=4).contains(&count),
        "expected the two failing read attempts plus one or two successful reads, got {count}"
    );
    std::env::remove_var("SSH_LOG");
    std::env::remove_var("COUNT");
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn kill_during_in_flight_start_cancels_promptly() {
    let root = scratch("kill-inflight-start");
    let remote = root.join("remote");
    std::fs::create_dir_all(&remote).unwrap();
    let start_entered = root.join("start-entered");
    let kill_called = root.join("kill-called");

    // Fake ssh that pauses `sup start` before creating the job directory until
    // `sup kill` has run (which hits NO_JOB), deterministically exercising the
    // in-flight start/kill cancellation race.
    let ssh = root.join("ssh");
    let script = format!(
        r#"#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
[ "$#" -gt 0 ] && shift
shift
line=$1
case "$line" in
  *"'start'"*)
    : > '{start_entered}'
    i=0
    while [ ! -f '{kill_called}' ] && [ "$i" -lt 250 ]; do
      sleep 0.02
      i=$((i+1))
    done
    ;;
  *"'kill'"*)
    : > '{kill_called}'
    ;;
esac
exec /bin/sh -c "$line"
"#,
        start_entered = start_entered.display(),
        kill_called = kill_called.display(),
    );
    std::fs::write(&ssh, script).unwrap();
    std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o700)).unwrap();

    let service = std::sync::Arc::new(SupService::new(
        root.join("local"),
        PathBuf::from(env!("CARGO_BIN_EXE_dsh-runner-sup")),
        30_000,
        64_000,
    ));
    let run_id = format!("inflight-kill-{}", std::process::id());
    let host = Host {
        target: "fake".into(),
        ssh: Some(vec![ssh.display().to_string()]),
        root: Some(remote.display().to_string()),
        cwd: None,
        env: None,
    };

    let run_service = std::sync::Arc::clone(&service);
    let run_id_clone = run_id.clone();
    let run_task = tokio::spawn(async move {
        run_service
            .run(RunRequest {
                run_id: run_id_clone,
                host: Some(host),
                command: Some("sleep 30".into()),
                script: None,
                args: None,
                cwd: None,
                timeout_ms: Some(15_000),
                tmux: false,
                pty: false,
                env: None,
            })
            .await
    });

    for _ in 0..250 {
        if start_entered.exists() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        start_entered.exists(),
        "fake ssh never entered sup start phase"
    );

    let kill_started = std::time::Instant::now();
    let killed = service
        .kill(&run_id)
        .await
        .expect("kill during in-flight start must succeed");
    assert!(killed, "kill reported no matching live run");

    let result = run_task
        .await
        .expect("run task joined")
        .expect("killed run settles with terminal facts");
    assert!(
        kill_started.elapsed() < std::time::Duration::from_secs(5),
        "killed run waited too long ({:?}) instead of cancelling promptly",
        kill_started.elapsed()
    );
    assert!(!result.timed_out, "killed run hit deadline instead of kill");
    assert!(
        result.signal.is_some() || result.exit_code.is_some_and(|code| code != 0),
        "killed run reported neither signal nor non-zero exit: {result:?}"
    );
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn kill_target_reports_error_on_missing_job_when_not_staging() {
    let root = scratch("kill-missing");
    let service = SupService::new(
        root.join("local"),
        PathBuf::from(env!("CARGO_BIN_EXE_dsh-runner-sup")),
        30_000,
        64_000,
    );
    let err = service
        .kill_target(None, "no-such-job", "sup")
        .await
        .expect_err("kill_target must not ignore NO_JOB when run is not staging");
    assert_eq!(err.phase, "kill");
    let _ = std::fs::remove_dir_all(root);
}
