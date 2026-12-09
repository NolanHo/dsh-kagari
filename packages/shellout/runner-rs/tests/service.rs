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
