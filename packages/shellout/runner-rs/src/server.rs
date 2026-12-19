//! Unix-socket server: framed requests in, replies and settlement events out.

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Arc;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde_json::{json, Value};
use tokio::net::UnixListener;
use tokio::sync::{Mutex, Semaphore};
use tokio::task::JoinSet;

use crate::protocol::{error_reply, reply, write_frame, Envelope, Frames, HelloRequest};
use crate::render::{render as render_stream, RenderOptions};
use crate::store::{
    epoch_millis, with_store, Store, SupFinishUpdate, SupRunRow, DEFAULT_SUP_LIST_LIMIT,
};
use crate::supclient::{tmux, RunRequest, SupService};

/// Protocol revision this runner accepts.
const SUPPORTED_PROTOCOLS: [&str; 1] = ["2.0"];

/// Minimum negotiated `maxFrameBytes` floor so a tiny client handshake cannot
/// prevent even error replies from being framed.
const MIN_MAX_FRAME_BYTES: usize = 64 * 1024;

/// Requests one connection may have executing at once.
///
/// Reads are allowed to wait for their full window; the cap is backpressure,
/// not a control-plane queue: `supList` and `supKill` still acquire a slot
/// independently of which read is holding another slot.
const MAX_INFLIGHT_REQUESTS: usize = 64;

/// Server configuration.
#[derive(Clone)]
pub struct Config {
    /// Socket path to bind.
    pub socket_path: String,
    /// Default working directory reported to the host.
    pub cwd: String,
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
pub async fn serve(config: Config) -> std::io::Result<()> {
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

    loop {
        let (stream, _) = listener.accept().await?;
        let config = config.clone();
        tokio::spawn(async move {
            let (reader, writer) = stream.into_split();
            let _ = handle_stream(reader, writer, config).await;
        });
    }
}

/// Serve one connected host over any byte channel.
///
/// The unix socket and the ssh stdio transport share this loop: the framing is
/// identical, so only the byte source differs.
pub async fn handle_stream<R, W>(mut reader: R, writer: W, config: Config) -> std::io::Result<()>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let mut frames = Frames::new(&mut reader);
    let mut max_frame_bytes = config.max_frame_bytes;
    let mut boot_id: Option<String> = None;
    let writer = Arc::new(Mutex::new(writer));
    let permits = Arc::new(Semaphore::new(MAX_INFLIGHT_REQUESTS));
    let mut tasks = JoinSet::new();

    let mut write_error: Option<std::io::Error> = None;

    loop {
        let frame = tokio::select! {
            // Reap completed tasks before reading another frame so a long-lived
            // connection does not retain one join handle per request.
            Some(result) = tasks.join_next(), if !tasks.is_empty() => {
                if let Ok(Err(error)) = result {
                    write_error = Some(error);
                    break;
                }
                continue;
            }
            frame = frames.next(max_frame_bytes) => frame,
        };
        let envelope = match frame {
            Ok(Some(envelope)) => envelope,
            Ok(None) | Err(_) => break,
        };

        // `hello` mutates connection state and must finish before anything
        // else on this connection is dispatched.
        if envelope.method == "hello" || boot_id.is_none() {
            let req_id = envelope.id;
            let reply_value = dispatch(envelope, &config, &mut boot_id, &mut max_frame_bytes).await;
            let mut writer = writer.lock().await;
            if let Err(error) =
                write_reply_or_error(&mut *writer, req_id, &reply_value, max_frame_bytes).await
            {
                write_error = Some(error);
                break;
            }
            continue;
        }

        let Ok(permit) = permits.clone().acquire_owned().await else {
            break;
        };
        let task_writer = Arc::clone(&writer);
        let task_config = config.clone();
        let task_boot = boot_id.clone();
        let task_max = max_frame_bytes;
        let req_id = envelope.id;
        tasks.spawn(async move {
            let _permit = permit;
            let mut task_boot = task_boot;
            let mut task_max = task_max;
            let reply_value = dispatch(envelope, &task_config, &mut task_boot, &mut task_max).await;
            let mut writer = task_writer.lock().await;
            write_reply_or_error(&mut *writer, req_id, &reply_value, task_max).await
        });
    }

    tasks.abort_all();
    while tasks.join_next().await.is_some() {}
    match write_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// Write a reply frame; if the reply exceeds `max_frame_bytes` (`InvalidData`),
/// fall back to a compact `error_reply` so the client receives a prompt error
/// instead of hanging forever. Other I/O errors propagate to close the stream.
async fn write_reply_or_error<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    req_id: u64,
    reply_value: &Value,
    max_frame_bytes: usize,
) -> std::io::Result<()> {
    match write_frame(writer, reply_value, max_frame_bytes).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::InvalidData => {
            let fallback = error_reply(req_id, "protocol", &error.to_string());
            write_frame(writer, &fallback, max_frame_bytes).await
        }
        Err(error) => Err(error),
    }
}

/// Structured wire error returned by in-process dispatch.
#[derive(Clone, Debug, serde::Serialize, PartialEq, Eq)]
pub struct WireError {
    /// Wire error code (`protocol`, `version`, `sup`, `store`, `internal`).
    pub code: String,
    /// Actionable single-line error message.
    pub message: String,
    /// Optional failure phase (`install`, `start`, `read`, `kill`, `transport`, `env`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    /// Optional missing interpreter or command name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing: Option<String>,
}

/// Dispatch one RPC method in-process, reusing the exact wire handlers.
///
/// # Errors
///
/// Returns [`WireError`] whenever the underlying handler produces an `err` reply.
pub async fn dispatch_in_process(
    method: &str,
    payload: Value,
    config: &Config,
) -> Result<Value, WireError> {
    let envelope = Envelope {
        id: 1,
        kind: "req".to_string(),
        method: method.to_string(),
        payload,
    };
    let mut boot_id = Some("in-process".to_string());
    let mut max_frame_bytes = config.max_frame_bytes;
    let reply_frame = dispatch(envelope, config, &mut boot_id, &mut max_frame_bytes).await;
    match reply_frame.get("kind").and_then(Value::as_str) {
        Some("res") => Ok(reply_frame.get("payload").cloned().unwrap_or(Value::Null)),
        Some("err") => {
            let err_payload = reply_frame.get("payload");
            let code = err_payload
                .and_then(|p| p.get("code"))
                .and_then(Value::as_str)
                .unwrap_or("internal")
                .to_string();
            let message = err_payload
                .and_then(|p| p.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("unknown error")
                .to_string();
            let phase = err_payload
                .and_then(|p| p.get("phase"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let missing = err_payload
                .and_then(|p| p.get("missing"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            Err(WireError {
                code,
                message,
                phase,
                missing,
            })
        }
        other => Err(WireError {
            code: "internal".to_string(),
            message: format!("unexpected dispatch reply kind: {other:?}"),
            phase: None,
            missing: None,
        }),
    }
}

async fn dispatch(
    envelope: Envelope,
    config: &Config,
    boot_id: &mut Option<String>,
    max_frame_bytes: &mut usize,
) -> Value {
    let id = envelope.id;
    if envelope.kind != "req" {
        return error_reply(id, "protocol", "expected request frame");
    }
    if envelope.method != "hello" && boot_id.is_none() {
        return error_reply(id, "protocol", "hello must precede this request");
    }
    match envelope.method.as_str() {
        "supRun" => handle_sup_run(id, envelope.payload, config).await,
        "supStart" => handle_sup_start(id, envelope.payload, config).await,
        "supRead" => handle_sup_read(id, envelope.payload, config).await,
        "supWrite" => handle_sup_write(id, envelope.payload, config).await,
        "supResize" => handle_sup_resize(id, envelope.payload, config).await,
        "supList" => handle_sup_list(id, envelope.payload, config).await,
        "supClaim" => handle_sup_claim(id, envelope.payload, config).await,
        "supKill" => handle_sup_kill(id, envelope.payload, config).await,
        "hello" => handle_hello(id, envelope.payload, config, boot_id, max_frame_bytes),
        "ping" => reply(id, "ping", json!({ "ok": true })),
        "drain" => reply(id, "drain", json!({})),
        "shutdown" => reply(id, "shutdown", json!({})),
        other => error_reply(id, "protocol", &format!("unknown method {other}")),
    }
}

async fn handle_sup_run(id: u64, payload: Value, config: &Config) -> Value {
    let Some(sup) = config.sup.clone() else {
        return error_reply(id, "sup", "host execution is not configured");
    };
    let request: RunRequest = match serde_json::from_value(payload) {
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
        .map(host_json_without_env)
        .unwrap_or_default();
    let root = request
        .host
        .as_ref()
        .and_then(|host| host.root.clone())
        .unwrap_or_default();
    let cwd = request.cwd.clone();
    let pty = request.pty;
    let started_at = epoch_millis();
    if let Some(store) = store.as_ref() {
        let row = SupRunRow {
            owner: String::new(),
            job_ref: String::new(),
            pty,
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
        };
        log_store_err(
            "save_sup_run",
            &run_id,
            with_store(store, move |s| s.save_sup_run(row)).await,
        );
    }
    let run_result = match sup.start(request).await {
        Ok(started) => {
            if let Some(store) = store.as_ref() {
                let mark_id = run_id.clone();
                log_store_err(
                    "sup_mark_running",
                    &run_id,
                    with_store(store, move |s| s.sup_mark_running(&mark_id)).await,
                );
            }
            sup.wait(started).await
        }
        Err(failure) => Err(failure),
    };
    match run_result {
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
                let finish_id = run_id.clone();
                let exit_code = result.exit_code.map(i64::from);
                let signal = result.signal.clone();
                let timed_out = result.timed_out;
                let stdout = result.stdout.clone();
                let stderr = result.stderr.clone();
                let finished_at = epoch_millis();
                log_store_err(
                    "sup_finish",
                    &run_id,
                    with_store(store, move |s| {
                        s.sup_finish(SupFinishUpdate {
                            id: &finish_id,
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
                let offset_id = run_id.clone();
                let out_len = i64::try_from(result.stdout.len()).unwrap_or(i64::MAX);
                let err_len = i64::try_from(result.stderr.len()).unwrap_or(i64::MAX);
                log_store_err(
                    "update_sup_offsets",
                    &run_id,
                    with_store(store, move |s| {
                        s.update_sup_offsets(&offset_id, out_len, err_len)
                    })
                    .await,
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
                let finish_id = run_id.clone();
                let message = failure.message.clone();
                let finished_at = epoch_millis();
                log_store_err(
                    "sup_finish",
                    &run_id,
                    with_store(store, move |s| {
                        s.sup_finish(SupFinishUpdate {
                            id: &finish_id,
                            state: "lost",
                            exit_code: None,
                            signal: None,
                            timed_out: false,
                            stdout: "",
                            stderr: &message,
                            finished_at,
                        })
                    })
                    .await,
                );
            }
            sup_error_reply(id, failure)
        }
    }
}

async fn handle_sup_start(id: u64, payload: Value, config: &Config) -> Value {
    let Some(sup) = config.sup.clone() else {
        return error_reply(id, "sup", "host execution is not configured");
    };
    let request: RunRequest = match serde_json::from_value(payload.clone()) {
        Ok(request) => request,
        Err(error) => return error_reply(id, "sup", &format!("bad supStart: {error}")),
    };
    let owner = payload
        .get("owner")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let job_ref = payload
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
        .map(host_json_without_env)
        .unwrap_or_default();
    let command = request
        .command
        .clone()
        .or_else(|| request.script.clone())
        .unwrap_or_default();
    let pty = request.pty;
    let started = match sup.start(request).await {
        Ok(started) => started,
        Err(failure) => return sup_error_reply(id, failure),
    };
    if let Some(store) = config.store.as_ref() {
        let row = SupRunRow {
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
            pty,
        };
        log_store_err(
            "save_sup_run",
            &run_id,
            with_store(store, move |s| s.save_sup_run(row)).await,
        );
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

async fn handle_sup_read(id: u64, payload: Value, config: &Config) -> Value {
    let Some(store) = config.store.clone() else {
        return error_reply(id, "store", "no history store is configured");
    };
    let run_id = payload
        .get("runId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if run_id.is_empty() {
        return error_reply(id, "sup", "bad supRead: runId is required");
    }
    let stream = match payload.get("stream").and_then(Value::as_str) {
        Some("stdout") => "stdout",
        Some("stderr") => "stderr",
        _ => return error_reply(id, "sup", "bad supRead: stream must be stdout or stderr"),
    };
    let offset = payload.get("offset").and_then(Value::as_u64).unwrap_or(0);
    let wait_ms = payload
        .get("maxMs")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .min(MAX_READ_WAIT_MS);
    let lookup_id = run_id.to_string();
    let row = match with_store(&store, move |s| s.sup_get(&lookup_id)).await {
        Ok(Some(row)) => row,
        Ok(None) => return error_reply(id, "sup", "unknown runId"),
        Err(error) => return error_reply(id, "store", &error),
    };
    let host = match host_from_row(&row) {
        Ok(host) => host,
        Err(error) => return error_reply(id, "sup", &error),
    };
    let terminal = matches!(row.state.as_str(), "exited" | "killed" | "lost");
    let mut exit_code = row.exit_code;
    let mut signal = row.signal.clone();
    let mut timed_out = row.timed_out;
    let read_limit = usize::try_from(DEFAULT_READ_LIMIT).unwrap_or(usize::MAX);
    let (bytes, settled) = if terminal {
        let fallback = match stream {
            "stdout" => row.stdout.as_bytes().to_vec(),
            _ => row.stderr.as_bytes().to_vec(),
        };
        match config.sup.clone() {
            Some(sup) => match sup
                .read_final_from(host.as_ref(), run_id, stream, offset, read_limit)
                .await
            {
                Ok(bytes) => {
                    let settled = bytes.len() < read_limit;
                    (bytes, settled)
                }
                Err(_) => {
                    let bytes = slice_bytes(&fallback, offset, read_limit);
                    let end = offset.saturating_add(bytes.len() as u64);
                    (bytes, end >= fallback.len() as u64)
                }
            },
            None => {
                let bytes = slice_bytes(&fallback, offset, read_limit);
                let end = offset.saturating_add(bytes.len() as u64);
                (bytes, end >= fallback.len() as u64)
            }
        }
    } else {
        let Some(sup) = config.sup.clone() else {
            return error_reply(id, "sup", "host execution is not configured");
        };
        let mut bytes = match sup
            .read_increment(host.as_ref(), run_id, stream, offset, read_limit, wait_ms)
            .await
        {
            Ok(bytes) => bytes,
            Err(failure) => return sup_error_reply(id, failure),
        };
        let mut listed = sup.list_one(host.as_ref(), run_id).await;
        if let Ok(Some(ref job)) = listed {
            if !job.alive && !is_settled(&job.state) && job.rc.is_none() {
                // Brief grace in case the child just exited and the supervisor
                // is mid-rename on `rc`/`state`.
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                listed = sup.list_one(host.as_ref(), run_id).await;
            }
        }
        let mut settled = false;
        match listed {
            Ok(Some(job)) if is_settled(&job.state) || (!job.alive && job.rc.is_some()) => {
                let (code, job_signal) = tmux::parse_rc(job.rc.as_deref());
                exit_code = code.map(i64::from);
                signal = job_signal;
                timed_out = job.timed_out;
                let full_out_text = sup
                    .read_final(host.as_ref(), run_id, "stdout", read_limit)
                    .await
                    .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                    .unwrap_or_default();
                let full_err_text = sup
                    .read_final(host.as_ref(), run_id, "stderr", read_limit)
                    .await
                    .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                    .unwrap_or_default();
                let effective_state = if is_settled(&job.state) {
                    job.state.as_str()
                } else {
                    "settled"
                };
                let settled_state = settle_state(effective_state, signal.as_deref());
                let finish_id = run_id.to_string();
                let finish_signal = signal.clone();
                let finish_timed_out = job.timed_out;
                let finished_at = epoch_millis();
                log_store_err(
                    "sup_finish",
                    run_id,
                    with_store(&store, move |s| {
                        s.sup_finish(SupFinishUpdate {
                            id: &finish_id,
                            state: settled_state,
                            exit_code,
                            signal: finish_signal.as_deref(),
                            timed_out: finish_timed_out,
                            stdout: &full_out_text,
                            stderr: &full_err_text,
                            finished_at,
                        })
                    })
                    .await,
                );
                sup.forget(run_id);
                if let Ok(raw) = sup
                    .read_final_from(host.as_ref(), run_id, stream, offset, read_limit)
                    .await
                {
                    settled = raw.len() < read_limit;
                    bytes = raw;
                }
            }
            Ok(Some(job)) if !job.alive => {
                let full_out_text = sup
                    .read_final(host.as_ref(), run_id, "stdout", read_limit)
                    .await
                    .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                    .unwrap_or_default();
                let full_err_text = sup
                    .read_final(host.as_ref(), run_id, "stderr", read_limit)
                    .await
                    .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                    .unwrap_or_default();
                let finish_id = run_id.to_string();
                let finish_timed_out = job.timed_out;
                let finished_at = epoch_millis();
                log_store_err(
                    "sup_finish",
                    run_id,
                    with_store(&store, move |s| {
                        s.sup_finish(SupFinishUpdate {
                            id: &finish_id,
                            state: "lost",
                            exit_code: None,
                            signal: None,
                            timed_out: finish_timed_out,
                            stdout: &full_out_text,
                            stderr: &full_err_text,
                            finished_at,
                        })
                    })
                    .await,
                );
                sup.forget(run_id);
                if let Ok(raw) = sup
                    .read_final_from(host.as_ref(), run_id, stream, offset, read_limit)
                    .await
                {
                    settled = raw.len() < read_limit;
                    bytes = raw;
                } else {
                    settled = true;
                }
            }
            Ok(None) => {
                let finish_id = run_id.to_string();
                let finished_at = epoch_millis();
                log_store_err(
                    "sup_finish",
                    run_id,
                    with_store(&store, move |s| {
                        s.sup_finish(SupFinishUpdate {
                            id: &finish_id,
                            state: "lost",
                            exit_code: None,
                            signal: None,
                            timed_out: false,
                            stdout: "",
                            stderr: "the job directory is missing",
                            finished_at,
                        })
                    })
                    .await,
                );
                sup.forget(run_id);
                settled = true;
            }
            Ok(Some(_)) | Err(_) => {}
        }
        (bytes, settled)
    };
    let next_offset = offset.saturating_add(bytes.len() as u64);
    let (out, err) = match stream {
        "stdout" => (next_offset, row.err_offset.max(0) as u64),
        _ => (row.out_offset.max(0) as u64, next_offset),
    };
    let offset_id = run_id.to_string();
    let out_i64 = i64::try_from(out).unwrap_or(i64::MAX);
    let err_i64 = i64::try_from(err).unwrap_or(i64::MAX);
    log_store_err(
        "update_sup_offsets",
        run_id,
        with_store(&store, move |s| {
            s.update_sup_offsets(&offset_id, out_i64, err_i64)
        })
        .await,
    );
    // A complete first page can be rendered with the same pure renderer `supRun`
    // uses; larger pages stay raw so the reader can page them.
    let text = if settled {
        let full = if offset == 0 && bytes.len() < read_limit {
            Some(bytes.clone())
        } else {
            match config.sup.clone() {
                Some(sup) => sup
                    .read_final(host.as_ref(), run_id, stream, read_limit)
                    .await
                    .ok()
                    .filter(|raw| raw.len() < read_limit),
                None => None,
            }
        };
        full.map(|raw| render_stream(&raw, RenderOptions::new()).text)
    } else {
        None
    };
    reply(
        id,
        "supRead",
        json!({
            "nextOffset": next_offset,
            "dataBase64": BASE64.encode(&bytes),
            "text": text,
            "settled": settled,
            "exitCode": exit_code,
            "signal": signal,
            "timedOut": timed_out,
        }),
    )
}

async fn handle_sup_write(id: u64, payload: Value, config: &Config) -> Value {
    let Some(store) = config.store.clone() else {
        return error_reply(id, "store", "no history store is configured");
    };
    let Some(sup) = config.sup.clone() else {
        return error_reply(id, "sup", "host execution is not configured");
    };
    let run_id = payload
        .get("runId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if run_id.is_empty() {
        return error_reply(id, "sup", "bad supWrite: runId is required");
    }
    let Some(data) = payload
        .get("data")
        .or_else(|| payload.get("dataBase64"))
        .and_then(Value::as_str)
    else {
        return error_reply(id, "sup", "bad supWrite: data is required");
    };
    let bytes = match BASE64.decode(data) {
        Ok(bytes) => bytes,
        Err(error) => return error_reply(id, "sup", &format!("bad supWrite: {error}")),
    };
    let lookup_id = run_id.to_string();
    let row = match with_store(&store, move |s| s.sup_get(&lookup_id)).await {
        Ok(Some(row)) => row,
        Ok(None) => return error_reply(id, "sup", "unknown runId"),
        Err(error) => return error_reply(id, "store", &error),
    };
    let host = match host_from_row(&row) {
        Ok(host) => host,
        Err(error) => return error_reply(id, "sup", &error),
    };
    match sup.write(host.as_ref(), run_id, &bytes).await {
        Ok(()) => reply(id, "supWrite", json!({ "written": bytes.len() })),
        Err(failure) => sup_error_reply(id, failure),
    }
}

async fn handle_sup_resize(id: u64, payload: Value, config: &Config) -> Value {
    let Some(store) = config.store.clone() else {
        return error_reply(id, "store", "no history store is configured");
    };
    let Some(sup) = config.sup.clone() else {
        return error_reply(id, "sup", "host execution is not configured");
    };
    let run_id = payload
        .get("runId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if run_id.is_empty() {
        return error_reply(id, "sup", "bad supResize: runId is required");
    }
    let cols = payload.get("cols").and_then(Value::as_u64).unwrap_or(0);
    let rows = payload.get("rows").and_then(Value::as_u64).unwrap_or(0);
    let (Ok(cols_u16), Ok(rows_u16)) = (u16::try_from(cols), u16::try_from(rows)) else {
        return error_reply(id, "sup", "bad supResize: cols and rows are required");
    };
    if cols_u16 == 0 || rows_u16 == 0 {
        return error_reply(id, "sup", "bad supResize: cols and rows are required");
    }
    let lookup_id = run_id.to_string();
    let row = match with_store(&store, move |s| s.sup_get(&lookup_id)).await {
        Ok(Some(row)) => row,
        Ok(None) => return error_reply(id, "sup", "unknown runId"),
        Err(error) => return error_reply(id, "store", &error),
    };
    let host = match host_from_row(&row) {
        Ok(host) => host,
        Err(error) => return error_reply(id, "sup", &error),
    };
    match sup.resize(host.as_ref(), run_id, cols_u16, rows_u16).await {
        Ok(()) => reply(id, "supResize", json!({ "cols": cols, "rows": rows })),
        Err(failure) => sup_error_reply(id, failure),
    }
}

async fn handle_sup_list(id: u64, payload: Value, config: &Config) -> Value {
    let Some(store) = config.store.clone() else {
        return error_reply(id, "store", "no history store is configured");
    };
    let owner = payload
        .get("owner")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let live_only = payload
        .get("state")
        .and_then(Value::as_str)
        .map(|value| value == "running")
        .unwrap_or(false);
    let limit = payload
        .get("limit")
        .and_then(Value::as_u64)
        .map(|value| {
            let clamped = value.clamp(1, DEFAULT_SUP_LIST_LIMIT as u64);
            usize::try_from(clamped).unwrap_or(DEFAULT_SUP_LIST_LIMIT)
        })
        .unwrap_or(DEFAULT_SUP_LIST_LIMIT);
    match with_store(&store, move |s| {
        s.sup_list_limited(owner.as_deref(), live_only, limit)
    })
    .await
    {
        Ok(rows) => reply(
            id,
            "supList",
            json!({ "runs": rows.iter().map(sup_run_json).collect::<Vec<_>>() }),
        ),
        Err(error) => error_reply(id, "store", &error),
    }
}

async fn handle_sup_claim(id: u64, payload: Value, config: &Config) -> Value {
    let Some(store) = config.store.clone() else {
        return error_reply(id, "store", "no history store is configured");
    };
    let run_id = payload
        .get("runId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if run_id.is_empty() {
        return error_reply(id, "sup", "bad supClaim: runId is required");
    }
    let owner = payload
        .get("owner")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let job_ref = payload
        .get("jobRef")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    match with_store(&store, move |s| s.sup_claim(&run_id, &owner, &job_ref)).await {
        Ok(claimed) => reply(id, "supClaim", json!({ "claimed": claimed })),
        Err(error) => error_reply(id, "store", &error),
    }
}

async fn handle_sup_kill(id: u64, payload: Value, config: &Config) -> Value {
    let Some(sup) = config.sup.clone() else {
        return error_reply(id, "sup", "host execution is not configured");
    };
    let run_id = payload
        .get("runId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if run_id.is_empty() {
        return error_reply(id, "sup", "bad supKill: runId is required");
    }
    match sup.kill(run_id).await {
        Ok(true) => reply(id, "supKill", json!({ "killed": true })),
        Ok(false) => {
            let row = match config.store.as_ref() {
                Some(store) => {
                    let lookup_id = run_id.to_string();
                    match with_store(store, move |s| s.sup_get(&lookup_id)).await {
                        Ok(row) => row,
                        Err(error) => return error_reply(id, "store", &error),
                    }
                }
                None => None,
            };
            let Some(row) = row else {
                return reply(id, "supKill", json!({ "killed": false }));
            };
            if matches!(row.state.as_str(), "exited" | "killed" | "lost") {
                return reply(id, "supKill", json!({ "killed": false }));
            }
            let host = match host_from_row(&row) {
                Ok(host) => host,
                Err(error) => return error_reply(id, "sup", &error),
            };
            match sup.kill_target(host.as_ref(), run_id, &row.carrier).await {
                Ok(()) => reply(id, "supKill", json!({ "killed": true })),
                Err(failure) => sup_error_reply(id, failure),
            }
        }
        Err(failure) => sup_error_reply(id, failure),
    }
}

fn handle_hello(
    id: u64,
    payload: Value,
    config: &Config,
    boot_id: &mut Option<String>,
    max_frame_bytes: &mut usize,
) -> Value {
    let request: HelloRequest = match serde_json::from_value(payload) {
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
        let floor = MIN_MAX_FRAME_BYTES.min(config.max_frame_bytes);
        *max_frame_bytes = host_max.clamp(floor, config.max_frame_bytes);
    }
    *boot_id = Some(request.boot_id.clone());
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
        }),
    )
}

/// Model-facing projection of one supervisor-plane row.
///
/// `owner` and `jobRef` are the caller's own opaque strings, echoed back for
/// the adoption pass.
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
        "pty": row.pty,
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

/// Default per-call byte budget for one `supRead` stream.
const DEFAULT_READ_LIMIT: u64 = 256 * 1024;
/// Longest a single `supRead` may hold the target connection.
const MAX_READ_WAIT_MS: u64 = 180_000;

/// Persist only routing fields; environment values never enter history.
fn host_json_without_env(host: &crate::supclient::Host) -> String {
    let mut redacted = host.clone();
    redacted.env = None;
    serde_json::to_string(&redacted).unwrap_or_default()
}

/// Decode the host entry persisted with a run.
fn host_from_row(row: &SupRunRow) -> Result<Option<crate::supclient::Host>, String> {
    if row.host_json.is_empty() {
        return Ok(None);
    }
    serde_json::from_str::<crate::supclient::Host>(&row.host_json)
        .map(Some)
        .map_err(|error| format!("invalid host entry: {error}"))
}

/// Take raw bytes from an absolute byte offset, bounded by one read budget.
fn slice_bytes(bytes: &[u8], offset: u64, limit: usize) -> Vec<u8> {
    let start = usize::try_from(offset.min(bytes.len() as u64)).unwrap_or(bytes.len());
    let end = start.saturating_add(limit).min(bytes.len());
    bytes[start..end].to_vec()
}

fn log_store_err(op: &str, run_id: &str, result: Result<(), String>) {
    if let Err(error) = result {
        eprintln!("shellout store: {op}({run_id}) failed: {error}");
    }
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    fn config() -> Config {
        Config {
            socket_path: String::new(),
            cwd: ".".into(),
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
                pty: false,
            })
            .unwrap();
        store
            .sup_finish(SupFinishUpdate {
                id: "run-1",
                state: "exited",
                exit_code: Some(0),
                signal: None,
                timed_out: false,
                stdout: "hello world",
                stderr: "warn",
                finished_at: 2_000,
            })
            .unwrap();

        let mut boot = None;
        let mut cap = 8192;
        let mut config = config();
        config.store = Some(store);
        dispatch(
            request(
                "req",
                "hello",
                json!({"protocol": "2.0", "clientBuild": "test", "bootId": "test"}),
            ),
            &config,
            &mut boot,
            &mut cap,
        )
        .await;
        let response = dispatch(
            request(
                "req",
                "supRead",
                json!({"runId": "run-1", "stream": "stdout", "offset": 6, "maxMs": 0}),
            ),
            &config,
            &mut boot,
            &mut cap,
        )
        .await;
        assert_eq!(response["kind"], "res");
        let payload = &response["payload"];
        assert_eq!(payload["settled"], true);
        assert_eq!(payload["exitCode"], 0);
        assert_eq!(payload["nextOffset"], 11);
        assert_eq!(payload["dataBase64"], BASE64.encode(b"world"));
    }

    #[tokio::test]
    async fn sup_read_rejects_an_unknown_run_and_a_missing_store() {
        let mut boot = None;
        let mut cap = 8192;
        let bare = config();
        dispatch(
            request(
                "req",
                "hello",
                json!({"protocol": "2.0", "clientBuild": "test", "bootId": "test"}),
            ),
            &bare,
            &mut boot,
            &mut cap,
        )
        .await;
        let response = dispatch(
            request(
                "req",
                "supRead",
                json!({"runId": "run-1", "stream": "stdout", "offset": 0}),
            ),
            &bare,
            &mut boot,
            &mut cap,
        )
        .await;
        assert_eq!(response["kind"], "err");

        let mut with_store = config();
        with_store.store = Some(temp_store("unknown"));
        let response = dispatch(
            request(
                "req",
                "supRead",
                json!({"runId": "run-1", "stream": "stdout", "offset": 0}),
            ),
            &with_store,
            &mut boot,
            &mut cap,
        )
        .await;
        assert_eq!(response["kind"], "err");
        assert!(response["payload"]["message"]
            .as_str()
            .unwrap()
            .contains("unknown runId"));
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dsh-server-test-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fake_sup_artifact(dir: &Path, script: &str) -> std::path::PathBuf {
        let path = dir.join("fake-sup");
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    #[tokio::test]
    async fn hello_clamps_max_frame_bytes_to_safe_floor() {
        let mut cfg = config();
        cfg.max_frame_bytes = 8 * 1024 * 1024;
        let mut boot = None;
        let mut cap = cfg.max_frame_bytes;
        let response = dispatch(
            request(
                "req",
                "hello",
                json!({"protocol": "2.0", "bootId": "b1", "maxFrameBytes": 128}),
            ),
            &cfg,
            &mut boot,
            &mut cap,
        )
        .await;
        assert_eq!(response["kind"], "res");
        assert_eq!(cap, MIN_MAX_FRAME_BYTES);
        assert_eq!(response["payload"]["maxFrameBytes"], MIN_MAX_FRAME_BYTES);
    }

    #[tokio::test]
    async fn handle_stream_sends_error_reply_on_oversized_response_frame() {
        let store = temp_store("oversize");
        for i in 0..20 {
            store
                .save_sup_run(crate::store::SupRunRow {
                    id: format!("run-very-long-identifier-{i:04}"),
                    host: "local".into(),
                    host_json: String::new(),
                    carrier: "sup".into(),
                    cmd: "echo hello world with plenty of payload bytes".into(),
                    cwd: Some("/tmp/some/directory".into()),
                    root: "/tmp".into(),
                    pid: Some(i),
                    start_ticks: None,
                    out_offset: 0,
                    err_offset: 0,
                    started_at: 1_000 + i,
                    finished_at: None,
                    state: "running".into(),
                    exit_code: None,
                    signal: None,
                    timed_out: false,
                    keep: false,
                    stdout: String::new(),
                    stderr: String::new(),
                    owner: "owner-1".into(),
                    job_ref: String::new(),
                    pty: false,
                })
                .unwrap();
        }
        let mut cfg = config();
        cfg.max_frame_bytes = 512;
        cfg.store = Some(store);

        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let (server_read, server_write) = tokio::io::split(server);
        let server_task =
            tokio::spawn(async move { handle_stream(server_read, server_write, cfg).await });

        write_frame(
            &mut client,
            &json!({"id": 1, "kind": "req", "method": "hello", "payload": {"protocol": "2.0", "bootId": "b1"}}),
            512,
        )
        .await
        .unwrap();
        let (mut client_read, mut client_write) = tokio::io::split(client);
        let mut frames = Frames::new(&mut client_read);
        let hello = frames.next(512).await.unwrap().unwrap();
        assert_eq!(hello.kind, "res");

        write_frame(
            &mut client_write,
            &json!({"id": 2, "kind": "req", "method": "supList", "payload": {}}),
            512,
        )
        .await
        .unwrap();
        let reply_frame = tokio::time::timeout(std::time::Duration::from_secs(2), frames.next(512))
            .await
            .expect("oversized reply must fall back to compact error instead of hanging")
            .unwrap()
            .unwrap();
        assert_eq!(reply_frame.id, 2);
        assert_eq!(reply_frame.kind, "err");
        assert_eq!(reply_frame.payload["code"], "protocol");

        drop(client_write);
        drop(client_read);
        let _ = server_task.await;
    }

    #[tokio::test]
    async fn sup_kill_falls_back_to_store_for_adopted_runs_after_restart() {
        let dir = temp_dir("kill-fallback");
        let log_path = dir.join("sup.log");
        let artifact = fake_sup_artifact(
            &dir,
            &format!(
                "#!/bin/sh\necho \"$@\" >> '{}'\nif [ \"$1\" = list ]; then echo '#fmt\t2'; exit 0; fi\nif [ \"$1\" = kill ]; then echo killed; exit 0; fi\nexit 0\n",
                log_path.display()
            ),
        );
        let store = temp_store("kill-fallback");
        store
            .save_sup_run(crate::store::SupRunRow {
                id: "adopted-run-1".into(),
                host: "local".into(),
                host_json: String::new(),
                carrier: "sup".into(),
                cmd: "sleep 30".into(),
                cwd: None,
                root: dir.display().to_string(),
                pid: Some(12345),
                start_ticks: None,
                out_offset: 0,
                err_offset: 0,
                started_at: 1_000,
                finished_at: None,
                state: "running".into(),
                exit_code: None,
                signal: None,
                timed_out: false,
                keep: false,
                stdout: String::new(),
                stderr: String::new(),
                owner: "session-a".into(),
                job_ref: String::new(),
                pty: false,
            })
            .unwrap();

        // Fresh SupService has an empty in-memory `runs` map (post-restart).
        let sup = Arc::new(SupService::new(dir.join("root"), artifact, 30_000, 64_000));
        let mut cfg = config();
        cfg.sup = Some(sup);
        cfg.store = Some(store);
        let mut boot = Some("b1".into());
        let mut cap = 65_536;

        let response = dispatch(
            request("req", "supKill", json!({"runId": "adopted-run-1"})),
            &cfg,
            &mut boot,
            &mut cap,
        )
        .await;
        assert_eq!(response["kind"], "res");
        assert_eq!(response["payload"]["killed"], true);
        let log = std::fs::read_to_string(&log_path).unwrap();
        assert!(
            log.lines().any(|line| line == "kill adopted-run-1"),
            "expected kill invocation in log, got:\n{log}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sup_read_queries_single_job_and_settles_dead_unsettled_job_as_lost() {
        let dir = temp_dir("read-lost");
        let log_path = dir.join("sup.log");
        let artifact = fake_sup_artifact(
            &dir,
            &format!(
                "#!/bin/sh\necho \"$@\" >> '{}'\ncase \"$1\" in\n  list)\n    if [ \"$#\" -eq 1 ]; then echo '#fmt\t2'; else printf '%s\trunning\t-\t0\t0\t99999\t0\t0\t1\\n' \"$2\"; fi\n    exit 0\n    ;;\n  read)\n    exit 10\n    ;;\nesac\nexit 0\n",
                log_path.display()
            ),
        );
        let store = temp_store("read-lost");
        store
            .save_sup_run(crate::store::SupRunRow {
                id: "dead-run-1".into(),
                host: "local".into(),
                host_json: String::new(),
                carrier: "sup".into(),
                cmd: "sleep 30".into(),
                cwd: None,
                root: dir.display().to_string(),
                pid: Some(99999),
                start_ticks: None,
                out_offset: 0,
                err_offset: 0,
                started_at: 1_000,
                finished_at: None,
                state: "running".into(),
                exit_code: None,
                signal: None,
                timed_out: false,
                keep: false,
                stdout: String::new(),
                stderr: String::new(),
                owner: "session-a".into(),
                job_ref: String::new(),
                pty: false,
            })
            .unwrap();

        let sup = Arc::new(SupService::new(dir.join("root"), artifact, 30_000, 64_000));
        let mut cfg = config();
        cfg.sup = Some(sup);
        cfg.store = Some(Arc::clone(&store));
        let mut boot = Some("b1".into());
        let mut cap = 65_536;

        let response = dispatch(
            request(
                "req",
                "supRead",
                json!({"runId": "dead-run-1", "stream": "stdout", "offset": 0, "maxMs": 0}),
            ),
            &cfg,
            &mut boot,
            &mut cap,
        )
        .await;
        assert_eq!(response["kind"], "res");
        assert_eq!(response["payload"]["settled"], true);
        let row = store.sup_get("dead-run-1").unwrap().unwrap();
        assert_eq!(row.state, "lost");
        let log = std::fs::read_to_string(&log_path).unwrap();
        assert!(
            log.lines().any(|line| line == "list dead-run-1"),
            "expected single-job `list dead-run-1` invocation, got:\n{log}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sup_start_and_sup_list_persist_and_emit_pty_flag() {
        let dir = temp_dir("pty-flag");
        let artifact = fake_sup_artifact(
            &dir,
            "#!/bin/sh\nif [ \"$1\" = list ]; then printf '#fmt\\t2\\n'; exit 0; fi\nexit 0\n",
        );
        let store = temp_store("pty-flag");
        let sup = Arc::new(SupService::new(dir.join("root"), artifact, 30_000, 64_000));
        let mut cfg = config();
        cfg.sup = Some(sup);
        cfg.store = Some(Arc::clone(&store));
        let mut boot = Some("b1".into());
        let mut cap = 65_536;

        let pty_start = dispatch(
            request(
                "req",
                "supStart",
                json!({
                    "runId": "run-pty-1",
                    "command": "python3",
                    "pty": true,
                    "owner": "session-pty",
                    "jobRef": "job-1"
                }),
            ),
            &cfg,
            &mut boot,
            &mut cap,
        )
        .await;
        assert_eq!(pty_start["kind"], "res", "pty supStart failed: {pty_start}");

        let pipe_start = dispatch(
            request(
                "req",
                "supStart",
                json!({
                    "runId": "run-pipe-1",
                    "command": "sleep 10",
                    "pty": false,
                    "owner": "session-pty",
                    "jobRef": "job-2"
                }),
            ),
            &cfg,
            &mut boot,
            &mut cap,
        )
        .await;
        assert_eq!(
            pipe_start["kind"], "res",
            "pipe supStart failed: {pipe_start}"
        );

        assert!(store.sup_get("run-pty-1").unwrap().unwrap().pty);
        assert!(!store.sup_get("run-pipe-1").unwrap().unwrap().pty);

        let listed = dispatch(
            request(
                "req",
                "supList",
                json!({ "owner": "session-pty", "state": "running" }),
            ),
            &cfg,
            &mut boot,
            &mut cap,
        )
        .await;
        assert_eq!(listed["kind"], "res");
        let runs = listed["payload"]["runs"].as_array().unwrap();
        assert_eq!(runs.len(), 2);
        let pty_json = runs.iter().find(|item| item["id"] == "run-pty-1").unwrap();
        let pipe_json = runs.iter().find(|item| item["id"] == "run-pipe-1").unwrap();
        assert_eq!(pty_json["pty"], true);
        assert_eq!(pipe_json["pty"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sup_run_transitions_persisted_state_from_starting_to_running() {
        let dir = temp_dir("run-running-state");
        let read_entered = dir.join("read-entered");
        let release = dir.join("release");
        let artifact = fake_sup_artifact(
            &dir,
            &format!(
                "#!/bin/sh\ncase \"$1\" in\n  list)\n    printf '#fmt\\t2\\n'\n    exit 0\n    ;;\n  start)\n    printf 'started\\n'\n    exit 0\n    ;;\n  read)\n    if [ \"$3\" = stdout ]; then\n      : > '{}'\n      i=0\n      while [ ! -f '{}' ] && [ \"$i\" -lt 200 ]; do\n        sleep 0.02\n        i=$((i+1))\n      done\n      printf 'done'\n    fi\n    printf 'state\\tsettled\\trc\\t0\\ttimed_out\\t0\\n' >&2\n    exit 0\n    ;;\nesac\nexit 0\n",
                read_entered.display(),
                release.display(),
            ),
        );
        let store = temp_store("run-running-state");
        let sup = Arc::new(SupService::new(dir.join("root"), artifact, 30_000, 64_000));
        let mut cfg = config();
        cfg.sup = Some(sup);
        cfg.store = Some(Arc::clone(&store));

        let store_check = Arc::clone(&store);
        let read_entered_check = read_entered.clone();
        let release_check = release.clone();
        let observer = tokio::spawn(async move {
            for _ in 0..200 {
                if read_entered_check.exists() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            assert!(read_entered_check.exists(), "fake sup read never entered");
            let mid = store_check.sup_get("run-state-1").unwrap().unwrap();
            let _ = std::fs::write(&release_check, b"go");
            mid.state
        });

        let mut boot = Some("b1".into());
        let mut cap = 65_536;
        let response = dispatch(
            request(
                "req",
                "supRun",
                json!({ "runId": "run-state-1", "command": "echo done", "timeoutMs": 5_000 }),
            ),
            &cfg,
            &mut boot,
            &mut cap,
        )
        .await;
        let mid_state = observer.await.unwrap();
        assert_eq!(mid_state, "running");
        assert_eq!(response["kind"], "res", "supRun failed: {response}");
        let final_row = store.sup_get("run-state-1").unwrap().unwrap();
        assert_eq!(final_row.state, "exited");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
