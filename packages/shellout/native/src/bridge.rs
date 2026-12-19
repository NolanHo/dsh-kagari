//! Core runtime and JSON-RPC bridge backing the N-API binding.
//!
//! Kept free of `napi_sys` calls so `cargo test` can link and exercise the
//! exact dispatch, error-encoding, concurrency, and close semantics without
//! embedding Node.js.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use dsh_shellout_runner::protocol::DEFAULT_MAX_FRAME_BYTES;
use dsh_shellout_runner::server::WireError;
use dsh_shellout_runner::{InProcessRunner, RunnerConfig};
use serde::Serialize;

const DEFAULT_TIMEOUT_MS: u64 = 120_000;
const DEFAULT_MAX_TIMEOUT_MS: u64 = 600_000;
const DEFAULT_MAX_OUTPUT_BYTES: usize = 64_000;

const MAX_TOKIO_WORKERS: usize = 2;
const MAX_TOKIO_BLOCKING: usize = 4;

static RUNTIME: OnceLock<Result<tokio::runtime::Runtime, String>> = OnceLock::new();

pub fn runtime() -> Result<&'static tokio::runtime::Runtime, String> {
    let entry = RUNTIME.get_or_init(|| {
        let cpus = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        let workers = (cpus / 2).clamp(1, MAX_TOKIO_WORKERS);
        let blocking = cpus.clamp(2, MAX_TOKIO_BLOCKING);
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(workers)
            .max_blocking_threads(blocking)
            .enable_all()
            .thread_name("dsh-shellout-rt")
            .build()
            .map_err(|error| format!("failed to build tokio runtime: {error}"))
    });
    match entry {
        Ok(rt) => Ok(rt),
        Err(message) => Err(message.clone()),
    }
}

fn positive_u64(value: Option<f64>, default: u64) -> u64 {
    match value {
        Some(v) if v.is_finite() && v >= 1.0 => v.min(u64::MAX as f64) as u64,
        _ => default,
    }
}

fn positive_usize(value: Option<f64>, default: usize) -> usize {
    usize::try_from(positive_u64(value, default as u64)).unwrap_or(usize::MAX)
}

#[derive(Serialize)]
#[serde(untagged)]
enum RpcOutcome {
    Ok {
        ok: bool,
        payload: serde_json::Value,
    },
    Err {
        ok: bool,
        error: WireError,
    },
}

fn encode_ok(payload: serde_json::Value) -> Result<String, String> {
    serde_json::to_string(&RpcOutcome::Ok { ok: true, payload })
        .map_err(|error| format!("encode response failed: {error}"))
}

fn encode_err(error: WireError) -> Result<String, String> {
    serde_json::to_string(&RpcOutcome::Err { ok: false, error })
        .map_err(|err| format!("encode error response failed: {err}"))
}

pub struct BridgeConfig {
    pub state_dir: String,
    pub history_path: String,
    pub cwd: Option<String>,
    pub sup_binary_path: String,
    pub timeout_ms: Option<f64>,
    pub max_timeout_ms: Option<f64>,
    pub max_output_bytes: Option<f64>,
    pub max_frame_bytes: Option<f64>,
}

pub struct RunnerBridge {
    inner: Arc<Mutex<Option<Arc<InProcessRunner>>>>,
}

impl RunnerBridge {
    pub fn open(config: BridgeConfig) -> Result<Self, String> {
        let rt = runtime()?;
        let cwd = match config.cwd {
            Some(cwd) if !cwd.is_empty() => cwd,
            _ => std::env::current_dir()
                .map_err(|error| format!("resolve cwd failed: {error}"))?
                .display()
                .to_string(),
        };
        let runner_config = RunnerConfig {
            state_dir: PathBuf::from(config.state_dir),
            history_path: PathBuf::from(config.history_path),
            cwd,
            sup_binary_path: PathBuf::from(config.sup_binary_path),
            timeout_ms: positive_u64(config.timeout_ms, DEFAULT_TIMEOUT_MS),
            max_timeout_ms: positive_u64(config.max_timeout_ms, DEFAULT_MAX_TIMEOUT_MS),
            max_output_bytes: positive_usize(config.max_output_bytes, DEFAULT_MAX_OUTPUT_BYTES),
            max_frame_bytes: positive_usize(config.max_frame_bytes, DEFAULT_MAX_FRAME_BYTES),
        };
        let runner = InProcessRunner::new(runner_config).map_err(|error| error.to_string())?;
        runner.spawn_reconcile(rt.handle());
        Ok(Self {
            inner: Arc::new(Mutex::new(Some(Arc::new(runner)))),
        })
    }

    pub fn handle(&self) -> Arc<Mutex<Option<Arc<InProcessRunner>>>> {
        Arc::clone(&self.inner)
    }

    pub async fn dispatch_json(
        inner: Arc<Mutex<Option<Arc<InProcessRunner>>>>,
        method: String,
        payload_json: String,
    ) -> Result<String, String> {
        let runner = {
            let guard = inner
                .lock()
                .map_err(|error| format!("runner lock poisoned: {error}"))?;
            guard.as_ref().map(Arc::clone)
        };
        let Some(runner) = runner else {
            return encode_err(WireError {
                code: "protocol".to_string(),
                message: "runner connection is closed".to_string(),
                phase: None,
                missing: None,
            });
        };
        let payload = if payload_json.trim().is_empty() {
            serde_json::json!({})
        } else {
            match serde_json::from_str::<serde_json::Value>(&payload_json) {
                Ok(value) => value,
                Err(error) => {
                    return encode_err(WireError {
                        code: "protocol".to_string(),
                        message: format!("invalid request payload JSON: {error}"),
                        phase: None,
                        missing: None,
                    });
                }
            }
        };
        let rt = runtime()?;
        let outcome = rt
            .spawn(async move { runner.dispatch(&method, payload).await })
            .await
            .map_err(|error| format!("runner task failed: {error}"))?;
        match outcome {
            Ok(value) => encode_ok(value),
            Err(error) => encode_err(error),
        }
    }

    pub async fn close_handle(
        inner: Arc<Mutex<Option<Arc<InProcessRunner>>>>,
    ) -> Result<(), String> {
        let taken = {
            let mut guard = inner
                .lock()
                .map_err(|error| format!("runner lock poisoned: {error}"))?;
            guard.take()
        };
        if let Some(runner) = taken {
            runner.shutdown();
            let rt = runtime()?;
            rt.spawn_blocking(move || drop(runner))
                .await
                .map_err(|error| format!("runner close failed: {error}"))?;
        }
        Ok(())
    }
}

impl Drop for RunnerBridge {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(runner) = guard.take() {
                runner.shutdown();
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn scratch_dir(tag: &str) -> PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "dsh-shellout-native-{tag}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn test_config(dir: &std::path::Path) -> BridgeConfig {
        BridgeConfig {
            state_dir: dir.join("state").display().to_string(),
            history_path: dir.join("history.sqlite").display().to_string(),
            cwd: Some(dir.display().to_string()),
            sup_binary_path: dir.join("missing-sup").display().to_string(),
            timeout_ms: Some(10_000.0),
            max_timeout_ms: Some(30_000.0),
            max_output_bytes: Some(32_000.0),
            max_frame_bytes: None,
        }
    }

    #[tokio::test]
    async fn dispatch_handles_hello_ping_errors_and_close() {
        let dir = scratch_dir("dispatch");
        let bridge = RunnerBridge::open(test_config(&dir)).unwrap();

        let hello_raw = RunnerBridge::dispatch_json(
            bridge.handle(),
            "hello".into(),
            r#"{"protocol":"2.0","bootId":"boot-1","clientBuild":"test"}"#.into(),
        )
        .await
        .unwrap();
        let hello: serde_json::Value = serde_json::from_str(&hello_raw).unwrap();
        assert_eq!(hello["ok"], true);
        assert_eq!(hello["payload"]["protocol"], "2.0");
        assert_eq!(hello["payload"]["descriptor"]["timeoutMs"], 10_000);

        let ping_raw = RunnerBridge::dispatch_json(bridge.handle(), "ping".into(), "{}".into())
            .await
            .unwrap();
        let ping: serde_json::Value = serde_json::from_str(&ping_raw).unwrap();
        assert_eq!(ping["ok"], true);
        assert_eq!(ping["payload"]["ok"], true);

        let bad_proto_raw = RunnerBridge::dispatch_json(
            bridge.handle(),
            "hello".into(),
            r#"{"protocol":"1.0","bootId":"boot-1"}"#.into(),
        )
        .await
        .unwrap();
        let bad_proto: serde_json::Value = serde_json::from_str(&bad_proto_raw).unwrap();
        assert_eq!(bad_proto["ok"], false);
        assert_eq!(bad_proto["error"]["code"], "version");

        let unknown_run_raw = RunnerBridge::dispatch_json(
            bridge.handle(),
            "supRead".into(),
            r#"{"runId":"nonexistent","stream":"stdout","offset":0}"#.into(),
        )
        .await
        .unwrap();
        let unknown_run: serde_json::Value = serde_json::from_str(&unknown_run_raw).unwrap();
        assert_eq!(unknown_run["ok"], false);
        assert_eq!(unknown_run["error"]["code"], "sup");

        // Close rejects subsequent requests cleanly.
        RunnerBridge::close_handle(bridge.handle()).await.unwrap();
        let after_close_raw =
            RunnerBridge::dispatch_json(bridge.handle(), "ping".into(), "{}".into())
                .await
                .unwrap();
        let after_close: serde_json::Value = serde_json::from_str(&after_close_raw).unwrap();
        assert_eq!(after_close["ok"], false);
        assert_eq!(after_close["error"]["code"], "protocol");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn dispatch_preserves_phase_on_sup_errors_and_handles_invalid_json() {
        let dir = scratch_dir("errors");
        let bridge = RunnerBridge::open(test_config(&dir)).unwrap();

        let bad_json_raw =
            RunnerBridge::dispatch_json(bridge.handle(), "ping".into(), "{not-json".into())
                .await
                .unwrap();
        let bad_json: serde_json::Value = serde_json::from_str(&bad_json_raw).unwrap();
        assert_eq!(bad_json["ok"], false);
        assert_eq!(bad_json["error"]["code"], "protocol");

        // Missing both command and script fails in the `start` phase.
        let bad_start_raw = RunnerBridge::dispatch_json(
            bridge.handle(),
            "supStart".into(),
            r#"{"runId":"bad-start-1","timeoutMs":5000}"#.into(),
        )
        .await
        .unwrap();
        let bad_start: serde_json::Value = serde_json::from_str(&bad_start_raw).unwrap();
        assert_eq!(bad_start["ok"], false);
        assert_eq!(bad_start["error"]["code"], "sup");
        assert_eq!(bad_start["error"]["phase"], "start");

        RunnerBridge::close_handle(bridge.handle()).await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
