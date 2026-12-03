//! Startup reconciliation for the per-command supervisor.
//!
//! The service is restartable: commands own their lifetime through `sup`, and
//! the job directory is the durable truth. At startup each non-terminal row is
//! checked against one `sup list` per host. A missing job or a dead process is
//! recorded as `lost`; a settled job recovers its terminal facts and output; a
//! live job stays `running` so the dashboard can see it. There is deliberately
//! no periodic reconciler.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::task::JoinSet;

use crate::store::{Store, SupRunRow};
use crate::supclient::{Host, ListedJob, SupService};

/// Maximum wall time spent reconciling one target host at startup.
const RECONCILE_HOST_TIMEOUT: Duration = Duration::from_secs(15);

/// Reconcile every non-terminal sup row once, concurrently across target hosts.
///
/// @param store - writable supervisor-plane index.
/// @param sup - service driver that speaks to each target.
/// @returns an error only when the index itself cannot be read; host failures
/// and timeouts are reported and leave their rows untouched for the next restart.
pub async fn reconcile(store: Arc<Store>, sup: Arc<SupService>) -> Result<(), String> {
    let rows = store.sup_running()?;
    if rows.is_empty() {
        return Ok(());
    }
    let mut groups: HashMap<String, Vec<SupRunRow>> = HashMap::new();
    for row in rows {
        groups.entry(row.host_json.clone()).or_default().push(row);
    }
    let mut tasks = JoinSet::new();
    for (host_json, rows) in groups {
        let store = Arc::clone(&store);
        let sup = Arc::clone(&sup);
        tasks.spawn(async move {
            reconcile_host(store, sup, host_json, rows, RECONCILE_HOST_TIMEOUT).await;
        });
    }
    while let Some(result) = tasks.join_next().await {
        if let Err(error) = result {
            eprintln!("sup reconcile: task failed: {error}");
        }
    }
    Ok(())
}

async fn reconcile_host(
    store: Arc<Store>,
    sup: Arc<SupService>,
    host_json: String,
    rows: Vec<SupRunRow>,
    timeout: Duration,
) {
    let host = if host_json.is_empty() {
        None
    } else {
        match serde_json::from_str::<Host>(&host_json) {
            Ok(host) => Some(host),
            Err(error) => {
                eprintln!("sup reconcile: invalid host entry: {error}");
                return;
            }
        }
    };
    let label = host
        .as_ref()
        .map_or("local", |host| host.target.as_str())
        .to_string();
    let work = async {
        let listed = match sup.list_all(host.as_ref()).await {
            Ok(jobs) => jobs,
            Err(error) => {
                eprintln!("sup reconcile: {label}: {}", error.message);
                return;
            }
        };
        let by_name: HashMap<&str, &ListedJob> =
            listed.iter().map(|job| (job.name.as_str(), job)).collect();
        for row in rows {
            let Some(job) = by_name.get(row.id.as_str()).copied() else {
                let _ = store.sup_finish(
                    &row.id,
                    "lost",
                    None,
                    None,
                    false,
                    "",
                    "the job directory is missing after restart",
                    now_millis(),
                );
                continue;
            };
            if job.state == "failed" {
                let _ = store.sup_finish(
                    &row.id,
                    "lost",
                    None,
                    None,
                    false,
                    "",
                    "the supervisor reported a start failure",
                    now_millis(),
                );
                continue;
            }
            if job.state == "settled" {
                let stdout = sup
                    .read_final(host.as_ref(), &row.id, "stdout", 64_000)
                    .await
                    .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                    .unwrap_or_default();
                let stderr = sup
                    .read_final(host.as_ref(), &row.id, "stderr", 64_000)
                    .await
                    .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                    .unwrap_or_default();
                let (state, exit_code, signal) = terminal_facts(job);
                let _ = store.sup_finish(
                    &row.id,
                    state,
                    exit_code,
                    signal.as_deref(),
                    job.timed_out,
                    &stdout,
                    &stderr,
                    now_millis(),
                );
            } else if job.alive {
                let mut live = row.clone();
                live.state = "running".to_string();
                live.pid = job.pid;
                let _ = store.save_sup_run(live);
            } else {
                let _ = store.sup_finish(
                    &row.id,
                    "lost",
                    None,
                    None,
                    false,
                    "",
                    "the supervisor and command are no longer alive",
                    now_millis(),
                );
            }
        }
    };
    if tokio::time::timeout(timeout, work).await.is_err() {
        eprintln!(
            "sup reconcile: {label}: timed out after {}s; leaving rows untouched",
            timeout.as_secs()
        );
    }
}

fn terminal_facts(job: &ListedJob) -> (&'static str, Option<i64>, Option<String>) {
    match job.rc.as_deref() {
        Some(rc) if rc.starts_with("signal:") => (
            "killed",
            None,
            Some(rc.trim_start_matches("signal:").to_string()),
        ),
        Some(rc) => ("exited", rc.parse::<i64>().ok(), None),
        None => ("lost", None, None),
    }
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis() as i64)
        .unwrap_or(0)
}
