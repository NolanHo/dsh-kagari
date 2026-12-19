//! Startup reconciliation for the per-command supervisor.
//!
//! The service is restartable: commands own their lifetime through `sup`, and
//! the job directory is the durable truth. At startup each non-terminal row is
//! checked against one `sup list` per host. A missing job or a dead process is
//! recorded as `lost`; a settled job recovers its terminal facts and output; a
//! live job stays `running` so callers can adopt or read it. There is deliberately
//! no periodic reconciler.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::task::JoinSet;

use crate::store::{epoch_millis, with_store, Store, SupFinishUpdate, SupRunRow};
use crate::supclient::{tmux, Host, ListedJob, SupService};

/// Maximum wall time spent reconciling one target host at startup.
const RECONCILE_HOST_TIMEOUT: Duration = Duration::from_secs(15);

/// Reconcile every non-terminal sup row once, concurrently across target hosts.
///
/// Queries the writable supervisor-plane index `store` and reconciles each
/// target host via `sup`.
///
/// # Errors
///
/// Returns an error only when the index itself cannot be read; per-host
/// failures and timeouts are reported to stderr and leave their rows untouched
/// for the next restart.
pub async fn reconcile(store: Arc<Store>, sup: Arc<SupService>) -> Result<(), String> {
    let rows = with_store(&store, Store::sup_running).await?;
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
                let run_id = row.id.clone();
                let finished_at = epoch_millis();
                log_store_err(
                    "sup_finish",
                    &row.id,
                    with_store(&store, move |s| {
                        s.sup_finish(SupFinishUpdate {
                            id: &run_id,
                            state: "lost",
                            exit_code: None,
                            signal: None,
                            timed_out: false,
                            stdout: "",
                            stderr: "the job directory is missing after restart",
                            finished_at,
                        })
                    })
                    .await,
                );
                continue;
            };
            if job.state == "failed" {
                let run_id = row.id.clone();
                let finished_at = epoch_millis();
                log_store_err(
                    "sup_finish",
                    &row.id,
                    with_store(&store, move |s| {
                        s.sup_finish(SupFinishUpdate {
                            id: &run_id,
                            state: "lost",
                            exit_code: None,
                            signal: None,
                            timed_out: false,
                            stdout: "",
                            stderr: "the supervisor reported a start failure",
                            finished_at,
                        })
                    })
                    .await,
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
                let run_id = row.id.clone();
                let timed_out = job.timed_out;
                let finished_at = epoch_millis();
                log_store_err(
                    "sup_finish",
                    &row.id,
                    with_store(&store, move |s| {
                        s.sup_finish(SupFinishUpdate {
                            id: &run_id,
                            state,
                            exit_code,
                            signal: signal.as_deref(),
                            timed_out,
                            stdout: &stdout,
                            stderr: &stderr,
                            finished_at,
                        })
                    })
                    .await,
                );
            } else if job.alive {
                let mut live = row.clone();
                live.state = "running".to_string();
                live.pid = job.pid;
                log_store_err(
                    "save_sup_run",
                    &row.id,
                    with_store(&store, move |s| s.save_sup_run(live)).await,
                );
            } else {
                let run_id = row.id.clone();
                let finished_at = epoch_millis();
                log_store_err(
                    "sup_finish",
                    &row.id,
                    with_store(&store, move |s| {
                        s.sup_finish(SupFinishUpdate {
                            id: &run_id,
                            state: "lost",
                            exit_code: None,
                            signal: None,
                            timed_out: false,
                            stdout: "",
                            stderr: "the supervisor and command are no longer alive",
                            finished_at,
                        })
                    })
                    .await,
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

fn log_store_err(op: &str, run_id: &str, result: Result<(), String>) {
    if let Err(error) = result {
        eprintln!("sup reconcile: {op}({run_id}) failed: {error}");
    }
}

fn terminal_facts(job: &ListedJob) -> (&'static str, Option<i64>, Option<String>) {
    if job.rc.is_none() {
        return ("lost", None, None);
    }
    let (exit_code, signal) = tmux::parse_rc(job.rc.as_deref());
    let state = if signal.is_some() { "killed" } else { "exited" };
    (state, exit_code.map(i64::from), signal)
}
