//! Unix-socket server: framed requests in, replies and settlement events out.

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::net::UnixListener;
use tokio::sync::broadcast;

use crate::protocol::{
    error_reply, reply, write_frame, DrainRequest, Envelope, ExecRequest, ExecutionRef, Frames,
    HelloRequest, PingRequest, ReadStreamRequest,
};
use crate::render::{render as render_stream, RenderOptions};
use crate::store::{Store, SupRunRow};
use crate::supclient::{RunRequest, SupService};

/// Protocol revision this runner accepts.
const SUPPORTED_PROTOCOLS: [&str; 1] = ["2.0"];
use crate::registry::Registry;

/// Server configuration.
#[derive(Clone)]
pub struct Config {
    /// Socket path to bind.
    pub socket_path: String,
    /// Default working directory reported to the host.
    pub cwd: String,
    /// Boot lease lifetime without a ping.
    pub lease_ttl_ms: u64,
    /// Maximum concurrently live executions.
    pub max_concurrent: usize,
    /// Largest frame this runner accepts.
    pub max_frame_bytes: usize,
    /// Timeout policy default caps reported to the host.
    pub timeout_ms: u64,
    /// Deadline cap reported to the host.
    pub max_timeout_ms: u64,
    /// stdout capture cap reported to the host.
    pub max_output_bytes: usize,
    /// Per-command supervisor driver, when this service supports host execution.
    pub sup: Option<Arc<SupService>>,
    /// Supervisor-plane index; optional so unit services can omit history.
    pub store: Option<Arc<Store>>,
}

/// Run the accept loop until the process is told to stop.
pub async fn serve(config: Config, registry: Arc<Registry>) -> std::io::Result<()> {
    let path = Path::new(&config.socket_path);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let _ = std::fs::remove_file(path);
    // AF_UNIX caps a socket path at ~107 bytes; the kernel's own message names
    // neither the limit nor the path, so say both before binding.
    if path.as_os_str().len() >= 104 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "socket path is {} bytes, which exceeds the {} byte limit of a unix socket: {}",
                path.as_os_str().len(),
                107,
                path.display()
            ),
        ));
    }
    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;

    // Settlement is observed by polling each live execution's status file.
    // That poll is cheap and bounds how late a `settled` event can arrive, so
    // it runs far more often than the lease/spill sweep it used to share.
    let poller = Arc::clone(&registry);
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_millis(25));
        loop {
            ticker.tick().await;
            poller.poll();
        }
    });
    let sweeper = Arc::clone(&registry);
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_millis(500));
        loop {
            ticker.tick().await;
            sweeper.sweep();
        }
    });

    loop {
        let (stream, _) = listener.accept().await?;
        let registry = Arc::clone(&registry);
        let config = config.clone();
        tokio::spawn(async move {
            let (reader, writer) = stream.into_split();
            let _ = handle_stream(reader, writer, registry, config).await;
        });
    }
}

/// Serve one connected host over any byte channel.
///
/// The unix socket and the ssh stdio transport share this loop: the framing and
/// the settlement rules are identical, so only the byte source differs.
pub async fn handle_stream<R, W>(
    mut reader: R,
    mut writer: W,
    registry: Arc<Registry>,
    config: Config,
) -> std::io::Result<()>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut frames = Frames::new(&mut reader);
    let mut events: Option<broadcast::Receiver<Value>> = None;
    let mut observer = false;
    let mut max_frame_bytes = config.max_frame_bytes;
    let mut boot_id: Option<String> = None;

    loop {
        tokio::select! {
            frame = frames.next(max_frame_bytes) => {
                let envelope = match frame {
                    Ok(Some(envelope)) => envelope,
                    Ok(None) => break,
                    Err(_) => break,
                };
                // A hello makes this connection a host. Subscribe before the
                // reply is built, so a settlement decided during the handshake
                // is buffered for this connection instead of lost.
                let hello = envelope.kind == "req" && envelope.method == "hello" && events.is_none();
                if hello {
                    events = Some(registry.subscribe());
                }
                let reply_value = dispatch(envelope, &registry, &config, &mut boot_id, &mut observer, &mut max_frame_bytes).await;
                let mut replay = Vec::new();
                if hello {
                    match (&reply_value["kind"], boot_id.as_deref()) {
                        // A settlement decided before this handshake reached no
                        // subscriber; the reply carries its facts, and the
                        // recent ones are announced on this connection only.
                        (Value::String(kind), Some(boot)) if kind == "res" => {
                            replay = registry.replay(boot);
                        }
                        _ => events = None,
                    }
                }
                write_frame(&mut writer, &reply_value, max_frame_bytes).await?;
                for frame in replay {
                    write_frame(&mut writer, &frame, max_frame_bytes).await?;
                }
            }
            event_value = async {
                match events.as_mut() {
                    Some(receiver) => receiver.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                // Only a connection that completed a handshake is a host.
                match event_value {
                    Ok(value) => {
                        if boot_id.is_some() {
                            write_frame(&mut writer, &value, max_frame_bytes).await?;
                        }
                    }
                    // The connection fell behind the settlement stream. Dropping
                    // it makes the host re-handshake, which reports the facts it
                    // missed; silently skipping events would lose settlements.
                    Err(_) => break,
                }
            }
        }
    }
    Ok(())
}

async fn dispatch(
    envelope: Envelope,
    registry: &Arc<Registry>,
    config: &Config,
    boot_id: &mut Option<String>,
    observer: &mut bool,
    max_frame_bytes: &mut usize,
) -> Value {
    let id = envelope.id;
    if envelope.kind != "req" {
        return error_reply(id, "protocol", "expected request frame");
    }
    if envelope.method == "observe" {
        if boot_id.is_some() {
            return error_reply(id, "protocol", "host connections cannot observe");
        }
        *observer = true;
        if !envelope.payload.is_object() {
            return error_reply(id, "protocol", "bad observe payload");
        }
        let execution_id = match envelope.payload.get("executionId") {
            None => None,
            Some(Value::String(id)) => Some(id.as_str()),
            _ => return error_reply(id, "protocol", "bad observe executionId"),
        };
        let mut snapshot = registry.snapshot();
        if let Some(fields) = registry.history_health().as_object() {
            for (key, value) in fields {
                snapshot[key] = value.clone();
            }
        }
        if let Some(execution_id) = execution_id {
            snapshot["detail"] = registry.detail(execution_id).unwrap_or(Value::Null);
        }
        return bounded_snapshot(id, "observe", snapshot, *max_frame_bytes);
    }
    if *observer {
        return error_reply(id, "protocol", "observer connections cannot become hosts");
    }
    if envelope.method != "hello" && boot_id.is_none() {
        return error_reply(id, "protocol", "hello must precede this request");
    }
    match envelope.method.as_str() {
        "supRun" => {
            let Some(sup) = config.sup.clone() else {
                return error_reply(id, "sup", "host execution is not configured");
            };
            let request: RunRequest = match serde_json::from_value(envelope.payload) {
                Ok(request) => request,
                Err(error) => return error_reply(id, "sup", &format!("bad supRun: {error}")),
            };
            let store = config.store.clone();
            let run_id = request.run_id.clone();
            let host = request
                .host
                .as_ref()
                .map(|host| host.target.clone())
                .unwrap_or_else(|| "local".to_string());
            let carrier = if request.tmux { "tmux" } else { "sup" };
            let command = request
                .command
                .clone()
                .or_else(|| request.script.clone())
                .unwrap_or_default();
            let host_json = request
                .host
                .as_ref()
                .and_then(|host| serde_json::to_string(host).ok())
                .unwrap_or_default();
            let root = request
                .host
                .as_ref()
                .and_then(|host| host.root.clone())
                .unwrap_or_default();
            let cwd = request.cwd.clone();
            let started_at = epoch_millis();
            if let Some(store) = store.as_ref() {
                let _ = store.save_sup_run(SupRunRow {
                    owner: String::new(),
                    job_ref: String::new(),
                    id: run_id.clone(),
                    host,
                    host_json,
                    carrier: carrier.to_string(),
                    cmd: command,
                    cwd,
                    root,
                    pid: None,
                    start_ticks: None,
                    out_offset: 0,
                    err_offset: 0,
                    started_at,
                    finished_at: None,
                    state: "starting".to_string(),
                    exit_code: None,
                    signal: None,
                    timed_out: false,
                    keep: false,
                    stdout: String::new(),
                    stderr: String::new(),
                });
            }
            match sup.run(request).await {
                Ok(mut result) => {
                    let options = RenderOptions::new();
                    result.stdout = render_stream(result.stdout.as_bytes(), options).text;
                    result.stderr = render_stream(result.stderr.as_bytes(), options).text;
                    if let Some(store) = store.as_ref() {
                        let state = if result.timed_out || result.signal.is_some() {
                            "killed"
                        } else {
                            "exited"
                        };
                        let _ = store.sup_finish(
                            &run_id,
                            state,
                            result.exit_code.map(i64::from),
                            result.signal.as_deref(),
                            result.timed_out,
                            &result.stdout,
                            &result.stderr,
                            epoch_millis(),
                        );
                        let _ = store.update_sup_offsets(
                            &run_id,
                            result.stdout.len() as i64,
                            result.stderr.len() as i64,
                        );
                    }
                    reply(
                        id,
                        "supRun",
                        serde_json::to_value(result).unwrap_or_default(),
                    )
                }
                Err(failure) => {
                    if let Some(store) = store.as_ref() {
                        let _ = store.sup_finish(
                            &run_id,
                            "lost",
                            None,
                            None,
                            false,
                            "",
                            &failure.message,
                            epoch_millis(),
                        );
                    }
                    sup_error_reply(id, failure)
                }
            }
        }
        "supStart" => {
            let Some(sup) = config.sup.clone() else {
                return error_reply(id, "sup", "host execution is not configured");
            };
            let request: RunRequest = match serde_json::from_value(envelope.payload.clone()) {
                Ok(request) => request,
                Err(error) => return error_reply(id, "sup", &format!("bad supStart: {error}")),
            };
            let owner = envelope
                .payload
                .get("owner")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let job_ref = envelope
                .payload
                .get("jobRef")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let run_id = request.run_id.clone();
            let host_label = request
                .host
                .as_ref()
                .map(|host| host.target.clone())
                .unwrap_or_else(|| "local".to_string());
            let host_json = request
                .host
                .as_ref()
                .and_then(|host| serde_json::to_string(host).ok())
                .unwrap_or_default();
            let command = request
                .command
                .clone()
                .or_else(|| request.script.clone())
                .unwrap_or_default();
            let started = match sup.start(request).await {
                Ok(started) => started,
                Err(failure) => return sup_error_reply(id, failure),
            };
            if let Some(store) = config.store.clone() {
                let _ = store.save_sup_run(SupRunRow {
                    id: run_id.clone(),
                    host: host_label,
                    host_json,
                    carrier: started.carrier.to_string(),
                    cmd: command,
                    cwd: None,
                    root: String::new(),
                    pid: None,
                    start_ticks: None,
                    out_offset: 0,
                    err_offset: 0,
                    started_at: epoch_millis(),
                    finished_at: None,
                    state: "running".to_string(),
                    exit_code: None,
                    signal: None,
                    timed_out: false,
                    keep: false,
                    stdout: String::new(),
                    stderr: String::new(),
                    owner,
                    job_ref,
                });
            }
            reply(
                id,
                "supStart",
                json!({
                    "runId": run_id,
                    "state": "running",
                    "carrier": started.carrier,
                    "tmux": started.tmux,
                    "timeoutMs": started.timeout_ms,
                }),
            )
        }
        "supRead" => {
            let Some(store) = config.store.clone() else {
                return error_reply(id, "store", "no history store is configured");
            };
            let run_id = envelope
                .payload
                .get("runId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if run_id.is_empty() {
                return error_reply(id, "sup", "bad supRead: runId is required");
            }
            let since_out = envelope
                .payload
                .get("sinceOut")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let since_err = envelope
                .payload
                .get("sinceErr")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let limit = envelope
                .payload
                .get("limitBytes")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_READ_LIMIT) as usize;
            let wait_ms = envelope
                .payload
                .get("waitMs")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let row = match store.sup_get(run_id) {
                Ok(Some(row)) => row,
                Ok(None) => return error_reply(id, "sup", "unknown runId"),
                Err(error) => return error_reply(id, "store", &error),
            };
            let terminal = matches!(row.state.as_str(), "exited" | "killed" | "lost");
            // A settled row answers from the index alone: no target is touched,
            // so a completion read costs nothing.
            let (stdout, stderr, alive, pid, settled) = if terminal {
                let out = slice_from(&row.stdout, since_out, limit);
                let err = slice_from(&row.stderr, since_err, limit);
                (out, err, false, row.pid, None)
            } else {
                let Some(sup) = config.sup.clone() else {
                    return error_reply(id, "sup", "host execution is not configured");
                };
                let host = match serde_json::from_str::<crate::supclient::Host>(&row.host_json) {
                    Ok(host) => Some(host),
                    Err(_) if row.host_json.is_empty() => None,
                    Err(error) => {
                        return error_reply(id, "sup", &format!("invalid host entry: {error}"))
                    }
                };
                let out = match sup
                    .read_increment(host.as_ref(), run_id, "stdout", since_out, limit, wait_ms)
                    .await
                {
                    Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
                    Err(failure) => return sup_error_reply(id, failure),
                };
                let err = match sup
                    .read_increment(host.as_ref(), run_id, "stderr", since_err, limit, 0)
                    .await
                {
                    Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
                    Err(failure) => return sup_error_reply(id, failure),
                };
                let listed = sup
                    .list_all(host.as_ref())
                    .await
                    .ok()
                    .and_then(|jobs| jobs.into_iter().find(|job| job.name == run_id));
                let alive = listed.as_ref().map(|job| job.alive).unwrap_or(true);
                let pid = listed.as_ref().and_then(|job| job.pid).or(row.pid);
                // The target -- not this index -- knows a run finished: the
                // blocking path persists that fact when its read returns, and
                // a polling host has no such read. Capture the full streams
                // once and settle the row, so every later read is index-only.
                let settled = match listed.as_ref() {
                    Some(job) if is_settled(&job.state) => {
                        let full_out = sup
                            .read_final(
                                host.as_ref(),
                                run_id,
                                "stdout",
                                DEFAULT_READ_LIMIT as usize,
                            )
                            .await
                            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                            .unwrap_or_default();
                        let full_err = sup
                            .read_final(
                                host.as_ref(),
                                run_id,
                                "stderr",
                                DEFAULT_READ_LIMIT as usize,
                            )
                            .await
                            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                            .unwrap_or_default();
                        let (code, signal) = parse_rc(job.rc.as_deref());
                        let settled_state = settle_state(&job.state, signal.as_deref());
                        let _ = store.sup_finish(
                            run_id,
                            settled_state,
                            code,
                            signal.as_deref(),
                            job.timed_out,
                            &full_out,
                            &full_err,
                            epoch_millis(),
                        );
                        Some((settled_state.to_string(), code, signal, job.timed_out))
                    }
                    _ => None,
                };
                (out, err, alive, pid, settled)
            };
            let next_out = since_out + stdout.len() as u64;
            let next_err = since_err + stderr.len() as u64;
            if !terminal {
                let _ = store.update_sup_offsets(run_id, next_out as i64, next_err as i64);
            }
            let (state, exit_code, signal, timed_out) = match settled {
                Some((state, code, signal, timed_out)) => (state, code, signal, timed_out),
                None => (
                    row.state.clone(),
                    row.exit_code,
                    row.signal.clone(),
                    row.timed_out,
                ),
            };
            reply(
                id,
                "supRead",
                json!({
                    "state": state,
                    "exitCode": exit_code,
                    "signal": signal,
                    "timedOut": timed_out,
                    "alive": alive,
                    "pid": pid,
                    "stdout": stdout,
                    "stderr": stderr,
                    "nextOut": next_out,
                    "nextErr": next_err,
                    "truncated": stdout.len() >= limit || stderr.len() >= limit,
                }),
            )
        }
        "supList" => {
            let Some(store) = config.store.clone() else {
                return error_reply(id, "store", "no history store is configured");
            };
            let owner = envelope.payload.get("owner").and_then(Value::as_str);
            let live_only = envelope
                .payload
                .get("state")
                .and_then(Value::as_str)
                .map(|value| value == "running")
                .unwrap_or(false);
            match store.sup_list(owner, live_only) {
                Ok(rows) => reply(
                    id,
                    "supList",
                    json!({ "runs": rows.iter().map(sup_run_json).collect::<Vec<_>>() }),
                ),
                Err(error) => error_reply(id, "store", &error),
            }
        }
        "supClaim" => {
            let Some(store) = config.store.clone() else {
                return error_reply(id, "store", "no history store is configured");
            };
            let run_id = envelope
                .payload
                .get("runId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if run_id.is_empty() {
                return error_reply(id, "sup", "bad supClaim: runId is required");
            }
            let owner = envelope
                .payload
                .get("owner")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let job_ref = envelope
                .payload
                .get("jobRef")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match store.sup_claim(run_id, owner, job_ref) {
                Ok(claimed) => reply(id, "supClaim", json!({ "claimed": claimed })),
                Err(error) => error_reply(id, "store", &error),
            }
        }
        "supKill" => {
            let Some(sup) = config.sup.clone() else {
                return error_reply(id, "sup", "host execution is not configured");
            };
            let run_id = envelope
                .payload
                .get("runId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if run_id.is_empty() {
                return error_reply(id, "sup", "bad supKill: runId is required");
            }
            match sup.kill(run_id).await {
                Ok(killed) => reply(id, "supKill", json!({ "killed": killed })),
                Err(failure) => sup_error_reply(id, failure),
            }
        }
        "hello" => {
            let request: HelloRequest = match serde_json::from_value(envelope.payload) {
                Ok(request) => request,
                Err(error) => return error_reply(id, "protocol", &format!("bad hello: {error}")),
            };
            if !SUPPORTED_PROTOCOLS.contains(&request.protocol.as_str()) {
                return error_reply(
                    id,
                    "version",
                    &format!(
                        "protocol {} is not supported; this runner speaks {}",
                        request.protocol,
                        SUPPORTED_PROTOCOLS.join(", ")
                    ),
                );
            }
            if let Some(host_max) = request.max_frame_bytes {
                *max_frame_bytes = (*max_frame_bytes).min(host_max);
            }
            *boot_id = Some(request.boot_id.clone());
            let executions = registry.attach(&request.boot_id);
            reply(
                id,
                "hello",
                json!({
                    "protocol": request.protocol,
                    "runnerBuild": format!("rust-{}", env!("CARGO_PKG_VERSION")),
                    "runnerBootId": std::process::id().to_string(),
                    "descriptor": {
                        "cwd": config.cwd,
                        "timeoutMs": config.timeout_ms,
                        "maxTimeoutMs": config.max_timeout_ms,
                        "maxOutputBytes": config.max_output_bytes,
                    },
                    "maxFrameBytes": *max_frame_bytes,
                    "heartbeatMs": 5000,
                    "leaseTtlMs": config.lease_ttl_ms,
                    "executions": executions,
                }),
            )
        }
        "ping" => {
            let request: PingRequest = match serde_json::from_value(envelope.payload) {
                Ok(request) => request,
                Err(error) => return error_reply(id, "protocol", &format!("bad ping: {error}")),
            };
            match registry.ping(&request.boot_id) {
                Ok(()) => reply(id, "ping", json!({ "ok": true })),
                Err(failure) => error_reply(id, failure.code, &failure.message),
            }
        }
        "exec" => {
            let boot = match boot_id {
                Some(boot) => boot.clone(),
                None => return error_reply(id, "protocol", "hello must precede this request"),
            };
            let request = match serde_json::from_value::<ExecRequest>(envelope.payload.clone())
                .map_err(|error| format!("bad exec: {error}"))
            {
                Ok(request) => request,
                Err(message) => return error_reply(id, "protocol", &message),
            };
            // Admission waits for the shim's first report. That wait is file and
            // process I/O, so it runs on a blocking thread: the runtime keeps
            // serving other connections while a command starts.
            let registry = Arc::clone(registry);
            match tokio::task::spawn_blocking(move || registry.exec(request, &boot)).await {
                Ok(Ok(value)) => reply(id, "exec", value),
                Ok(Err(failure)) => error_reply(id, failure.code, &failure.message),
                Err(error) => {
                    error_reply(id, "internal", &format!("admission task failed: {error}"))
                }
            }
        }
        "readStream" => {
            let request: ReadStreamRequest = match serde_json::from_value(envelope.payload) {
                Ok(request) => request,
                Err(error) => {
                    return error_reply(id, "protocol", &format!("bad readStream: {error}"))
                }
            };
            let limit = request.limit.min((*max_frame_bytes / 12).max(1));
            match registry.read_stream(
                &request.execution_id,
                &request.stream,
                request.offset,
                limit,
            ) {
                Ok(value) => reply(id, "readStream", value),
                Err(failure) => error_reply(id, failure.code, &failure.message),
            }
        }
        "readOutput" => {
            let request: ExecutionRef = match serde_json::from_value(envelope.payload) {
                Ok(request) => request,
                Err(error) => {
                    return error_reply(id, "protocol", &format!("bad readOutput: {error}"))
                }
            };
            match registry.read_output(&request.execution_id) {
                Ok(value) => reply(id, "readOutput", value),
                Err(failure) => error_reply(id, failure.code, &failure.message),
            }
        }
        "kill" => {
            let request: ExecutionRef = match serde_json::from_value(envelope.payload) {
                Ok(request) => request,
                Err(error) => return error_reply(id, "protocol", &format!("bad kill: {error}")),
            };
            match registry.kill(&request.execution_id) {
                Ok(value) => reply(id, "kill", value),
                Err(failure) => error_reply(id, failure.code, &failure.message),
            }
        }
        "snapshot" => bounded_snapshot(id, "snapshot", registry.snapshot(), *max_frame_bytes),
        "history" => {
            let limit = envelope
                .payload
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50) as usize;
            // One cap, in the store: asking for more than it keeps would look
            // like a short answer rather than a bounded one.
            let limit = limit.clamp(1, 50);
            match registry.history(limit) {
                Ok(value) => reply(id, "history", value),
                Err(failure) => error_reply(id, failure.code, &failure.message),
            }
        }
        "state" => {
            let request: ExecutionRef = match serde_json::from_value(envelope.payload) {
                Ok(request) => request,
                Err(error) => return error_reply(id, "protocol", &format!("bad state: {error}")),
            };
            match registry.state(&request.execution_id) {
                Ok(value) => reply(id, "state", value),
                Err(failure) => error_reply(id, failure.code, &failure.message),
            }
        }
        "drain" => {
            let request: DrainRequest = match serde_json::from_value(envelope.payload) {
                Ok(request) => request,
                Err(error) => return error_reply(id, "protocol", &format!("bad drain: {error}")),
            };
            reply(id, "drain", registry.drain(request.timeout_ms))
        }
        "shutdown" => reply(id, "shutdown", json!({})),
        other => error_reply(id, "protocol", &format!("unknown method {other}")),
    }
}

/// Reserve the envelope bytes as well as payload bytes when limiting summaries.
fn epoch_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis() as i64)
        .unwrap_or(0)
}

/// Model-facing projection of one supervisor-plane row.
///
/// The field names match the hub's history summaries so a host that already
/// renders those cards needs no new case; `owner` and `jobRef` are the
/// caller's own opaque strings, echoed back for the adoption pass.
fn sup_run_json(row: &crate::store::SupRunRow) -> Value {
    json!({
        "id": row.id,
        "command": row.cmd,
        "cwd": row.cwd,
        "host": row.host,
        "carrier": row.carrier,
        "state": row.state,
        "exitCode": row.exit_code,
        "signal": row.signal,
        "timedOut": row.timed_out,
        "pid": row.pid,
        "startedAtMs": row.started_at,
        "finishedAtMs": row.finished_at,
        "outOffset": row.out_offset,
        "errOffset": row.err_offset,
        "owner": row.owner,
        "jobRef": row.job_ref,
    })
}

/// Whether the supervisor reports a run as finished.
///
/// The target's vocabulary is `starting | running | settled | failed`; the
/// index's is `starting | running | exited | killed | lost`, so the two must be
/// translated in one place instead of compared directly.
fn is_settled(state: &str) -> bool {
    matches!(state, "settled" | "failed")
}

/// Map a finished supervisor state onto the index's terminal state.
fn settle_state(state: &str, signal: Option<&str>) -> &'static str {
    match state {
        "settled" if signal.is_some() => "killed",
        "settled" => "exited",
        _ => "lost",
    }
}

/// Interpret a supervisor `rc` value as an exit code or a signal name.
///
/// `sup` records `signal:TERM` for a signalled death and a bare number
/// otherwise, so one place decides what that means.
fn parse_rc(rc: Option<&str>) -> (Option<i64>, Option<String>) {
    match rc {
        None => (None, None),
        Some(value) => match value.strip_prefix("signal:") {
            Some(name) => (None, Some(name.to_string())),
            None => (value.parse::<i64>().ok(), None),
        },
    }
}

/// Default per-call byte budget for one `supRead` stream.
const DEFAULT_READ_LIMIT: u64 = 256 * 1024;

/// Take at most `limit` bytes of `text` starting at byte offset `since`.
///
/// Cached output is a UTF-8 string while the caller's cursor is a byte offset:
/// slice the bytes and repair a split code point instead of panicking on a
/// non-boundary index.
fn slice_from(text: &str, since: u64, limit: usize) -> String {
    let bytes = text.as_bytes();
    let start = (since as usize).min(bytes.len());
    let end = start.saturating_add(limit).min(bytes.len());
    String::from_utf8_lossy(&bytes[start..end]).into_owned()
}

fn sup_error_reply(id: u64, failure: crate::supclient::Failure) -> Value {
    let mut payload = json!({
        "code": "sup",
        "message": failure.message,
        "phase": failure.phase,
    });
    if let Some(missing) = failure.missing {
        payload["missing"] = Value::String(missing);
    }
    json!({ "id": id, "kind": "err", "method": "error", "payload": payload })
}

fn bounded_snapshot(id: u64, method: &str, snapshot: Value, cap: usize) -> Value {
    let mut frame = reply(id, method, snapshot);
    if let Some(rows) = frame["payload"]["executions"].as_array_mut() {
        for row in rows {
            if let Some(object) = row.as_object_mut() {
                object.remove("stdout");
                object.remove("stderr");
            }
        }
    }
    while serde_json::to_vec(&frame).map_or(true, |bytes| bytes.len() > cap) {
        if frame["payload"]["executions"]
            .as_array_mut()
            .is_some_and(|rows| rows.pop().is_some())
        {
            continue;
        }
        return error_reply(id, "frameTooLarge", "observation exceeds frame budget");
    }
    frame
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Frames;
    use tokio::io::AsyncWriteExt;

    fn config() -> Config {
        Config {
            socket_path: String::new(),
            cwd: ".".into(),
            lease_ttl_ms: 10000,
            max_concurrent: 8,
            max_frame_bytes: 8192,
            timeout_ms: 1000,
            max_timeout_ms: 10000,
            max_output_bytes: 4096,
            sup: None,
            store: None,
        }
    }

    fn request(kind: &str, method: &str, payload: Value) -> Envelope {
        serde_json::from_value(json!({"id": 9, "kind": kind, "method": method, "payload": payload}))
            .unwrap()
    }

    /// A store at a unique temporary path, so each test owns its history.
    fn temp_store(tag: &str) -> std::sync::Arc<crate::store::Store> {
        let path = std::env::temp_dir().join(format!(
            "dsh-supread-{tag}-{}-{}.sqlite",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::sync::Arc::new(crate::store::Store::open(&path).unwrap())
    }

    #[tokio::test]
    async fn sup_read_answers_a_settled_row_without_touching_a_target() {
        let store = temp_store("settled");
        store
            .save_sup_run(crate::store::SupRunRow {
                id: "run-1".to_string(),
                host: "local".to_string(),
                host_json: String::new(),
                carrier: "sup".to_string(),
                cmd: "echo hi".to_string(),
                cwd: None,
                root: "/tmp".to_string(),
                pid: Some(7),
                start_ticks: None,
                out_offset: 0,
                err_offset: 0,
                started_at: 1_000,
                finished_at: None,
                state: "running".to_string(),
                exit_code: None,
                signal: None,
                timed_out: false,
                keep: false,
                stdout: String::new(),
                stderr: String::new(),
                owner: "session-a".to_string(),
                job_ref: "bash-1".to_string(),
            })
            .unwrap();
        store
            .sup_finish(
                "run-1",
                "exited",
                Some(0),
                None,
                false,
                "hello world",
                "warn",
                2_000,
            )
            .unwrap();

        let mut boot = None;
        let mut observer = false;
        let mut cap = 8192;
        let mut config = config();
        config.store = Some(store);
        dispatch(
            request(
                "req",
                "hello",
                json!({"protocol": "2.0", "clientBuild": "test", "bootId": "test"}),
            ),
            &Registry::new(8, std::time::Duration::from_secs(10)),
            &config,
            &mut boot,
            &mut observer,
            &mut cap,
        )
        .await;
        let response = dispatch(
            request("req", "supRead", json!({"runId": "run-1", "sinceOut": 6})),
            &Registry::new(8, std::time::Duration::from_secs(10)),
            &config,
            &mut boot,
            &mut observer,
            &mut cap,
        )
        .await;
        assert_eq!(response["kind"], "res");
        let payload = &response["payload"];
        assert_eq!(payload["state"], "exited");
        assert_eq!(payload["exitCode"], 0);
        assert_eq!(payload["stdout"], "world");
        assert_eq!(payload["stderr"], "warn");
        assert_eq!(payload["nextOut"], 11);
        assert_eq!(payload["alive"], false);
    }

    #[tokio::test]
    async fn sup_read_rejects_an_unknown_run_and_a_missing_store() {
        let mut boot = None;
        let mut observer = false;
        let mut cap = 8192;
        let bare = config();
        dispatch(
            request(
                "req",
                "hello",
                json!({"protocol": "2.0", "clientBuild": "test", "bootId": "test"}),
            ),
            &Registry::new(8, std::time::Duration::from_secs(10)),
            &bare,
            &mut boot,
            &mut observer,
            &mut cap,
        )
        .await;
        let response = dispatch(
            request("req", "supRead", json!({"runId": "run-1"})),
            &Registry::new(8, std::time::Duration::from_secs(10)),
            &bare,
            &mut boot,
            &mut observer,
            &mut cap,
        )
        .await;
        assert_eq!(response["kind"], "err");

        let mut with_store = config();
        with_store.store = Some(temp_store("unknown"));
        let response = dispatch(
            request("req", "supRead", json!({"runId": "run-1"})),
            &Registry::new(8, std::time::Duration::from_secs(10)),
            &with_store,
            &mut boot,
            &mut observer,
            &mut cap,
        )
        .await;
        assert_eq!(response["kind"], "err");
        assert!(response["payload"]["message"]
            .as_str()
            .unwrap()
            .contains("unknown runId"));
    }

    #[tokio::test]
    async fn observer_has_no_lease_and_cannot_become_host() {
        let registry = Registry::new(8, std::time::Duration::from_secs(10));
        let mut boot = None;
        let mut observer = false;
        let mut cap = 8192;
        let before = registry.snapshot();
        let response = dispatch(
            request("req", "observe", json!({})),
            &registry,
            &config(),
            &mut boot,
            &mut observer,
            &mut cap,
        )
        .await;
        assert_eq!(response["kind"], "res");
        assert_eq!(response["method"], "observe");
        assert!(observer);
        assert!(boot.is_none());
        assert_eq!(before["leases"], registry.snapshot()["leases"]);
        let response = dispatch(
            request(
                "req",
                "hello",
                json!({"protocol": "2.0", "clientBuild": "test", "bootId": "test"}),
            ),
            &registry,
            &config(),
            &mut boot,
            &mut observer,
            &mut cap,
        )
        .await;
        assert_eq!(response["kind"], "err");
        assert_eq!(response["method"], "error");
        assert!(boot.is_none());
    }

    #[tokio::test]
    async fn host_cannot_observe_and_nonrequests_cannot_dispatch() {
        let registry = Registry::new(8, std::time::Duration::from_secs(10));
        let mut boot = Some("host".to_string());
        let mut observer = false;
        let mut cap = 8192;
        for (kind, method) in [("req", "observe"), ("res", "observe"), ("evt", "kill")] {
            let response = dispatch(
                request(kind, method, json!({})),
                &registry,
                &config(),
                &mut boot,
                &mut observer,
                &mut cap,
            )
            .await;
            assert_eq!(response["kind"], "err");
            assert!(!observer);
        }
    }

    #[tokio::test]
    async fn a_request_split_around_an_event_still_replies() {
        let (mut client, server) = tokio::net::UnixStream::pair().unwrap();
        let registry = Registry::new(8, std::time::Duration::from_secs(10));
        let (reader, writer) = server.into_split();
        let task = tokio::spawn(handle_stream(
            reader,
            writer,
            Arc::clone(&registry),
            config(),
        ));
        let (mut reader, mut writer) = client.split();
        let mut replies = Frames::new(&mut reader);

        let hello = json!({"id": 1, "kind": "req", "method": "hello",
            "payload": {"protocol": "2.0", "clientBuild": "test", "bootId": "test"}});
        write_frame(&mut writer, &hello, 8192).await.unwrap();
        assert_eq!(replies.next(8192).await.unwrap().unwrap().id, 1);

        // Two writes with the handler parked on the second half; the settlement
        // event wins the select and must not consume the request bytes.
        let body = serde_json::to_vec(
            &json!({"id": 2, "kind": "req", "method": "state", "payload": {"executionId": "x"}}),
        )
        .unwrap();
        let mut frame = u32::try_from(body.len()).unwrap().to_be_bytes().to_vec();
        frame.extend_from_slice(&body);
        writer.write_all(&frame[..6]).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        registry.publish(crate::protocol::event(
            "settled",
            json!({"executionId": "x"}),
        ));
        let event_frame = replies.next(8192).await.unwrap().unwrap();
        assert_eq!(event_frame.kind, "evt");
        writer.write_all(&frame[6..]).await.unwrap();

        let reply = replies.next(8192).await.unwrap().unwrap();
        assert_eq!(reply.id, 2);
        assert_eq!(reply.method, "error");
        task.abort();
    }

    #[tokio::test]
    async fn a_lagged_connection_is_dropped_so_the_host_rehandshakes() {
        let (mut client, server) = tokio::net::UnixStream::pair().unwrap();
        let registry = Registry::new(8, std::time::Duration::from_secs(10));
        let (reader, writer) = server.into_split();
        let task = tokio::spawn(handle_stream(
            reader,
            writer,
            Arc::clone(&registry),
            config(),
        ));
        let (mut reader, mut writer) = client.split();
        let mut replies = Frames::new(&mut reader);
        write_frame(
            &mut writer,
            &json!({"id": 1, "kind": "req", "method": "hello",
                "payload": {"protocol": "2.0", "clientBuild": "test", "bootId": "test"}}),
            8192,
        )
        .await
        .unwrap();
        assert_eq!(replies.next(8192).await.unwrap().unwrap().id, 1);
        // Overflow the connection's settlement channel before it can consume any
        // of it: the receiver gives up on order, so the stream is no longer a
        // faithful settlement channel.
        for index in 0..64 {
            registry.publish(crate::protocol::event(
                "settled",
                json!({"executionId": format!("e{index}")}),
            ));
        }
        let next = tokio::time::timeout(std::time::Duration::from_secs(2), replies.next(8192))
            .await
            .expect("the connection settles")
            .unwrap();
        assert!(
            next.is_none(),
            "a lagged connection must be closed so the host re-handshakes, not silently skipped: {next:?}"
        );
        task.abort();
    }

    #[test]
    fn snapshot_budget_includes_envelope_and_strips_output() {
        let snapshot = json!({"executions": (0..20).map(|id| json!({"id": id.to_string(), "argv": ["x".repeat(100)], "stdout": "not a summary", "stderr": "not a summary"})).collect::<Vec<_>>()});
        let frame = bounded_snapshot(1, "observe", snapshot, 512);
        assert!(serde_json::to_vec(&frame).unwrap().len() <= 512);
        assert_eq!(frame["kind"], "res");
        assert!(frame["payload"]["executions"].as_array().unwrap().len() < 20);
        for row in frame["payload"]["executions"].as_array().unwrap() {
            assert!(row.get("stdout").is_none());
            assert!(row.get("stderr").is_none());
        }
    }
}
