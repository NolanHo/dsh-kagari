//! N-API class and object definitions exported to Node.js.

use napi_derive::napi;

use crate::bridge::{BridgeConfig, RunnerBridge};

/// Contract signature checked by the TypeScript host loader before creating a
/// runner instance. Bump whenever any N-API config/RPC contract changes so a
/// stale `.node` binary falls back cleanly to socket mode.
pub const NATIVE_CONTRACT_SIGNATURE: &str =
    "dsh-shellout-native:v1:NativeShelloutRunner(create,request,close)";

/// Return the compiled addon's N-API contract signature.
#[napi]
pub fn native_contract_signature() -> &'static str {
    NATIVE_CONTRACT_SIGNATURE
}

#[napi_derive::module_init]
fn init_bounded_tokio_runtime() {
    if let Ok(rt) = napi::tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(4)
        .thread_name("dsh-sh-napi")
        .enable_all()
        .build()
    {
        napi::bindgen_prelude::create_custom_tokio_runtime(rt);
    }
}

/// Configuration passed from Node to [`NativeShelloutRunner::create`].
#[napi(object)]
pub struct NativeRunnerConfig {
    /// Controller state directory (parent becomes local `sup` root when named `state`).
    pub state_dir: String,
    /// Path to the SQLite `sup_runs` history file.
    pub history_path: String,
    /// Default working directory reported in `hello` descriptors.
    pub cwd: Option<String>,
    /// Path to the `dsh-runner-sup` supervisor binary.
    pub sup_binary_path: String,
    /// Default per-command timeout in milliseconds.
    pub timeout_ms: Option<f64>,
    /// Maximum per-command timeout in milliseconds.
    pub max_timeout_ms: Option<f64>,
    /// Maximum captured output bytes per stream.
    pub max_output_bytes: Option<f64>,
    /// Maximum frame size reported in `hello` descriptors.
    pub max_frame_bytes: Option<f64>,
}

/// In-process N-API wrapper around [`dsh_shellout_runner::InProcessRunner`].
#[napi]
pub struct NativeShelloutRunner {
    bridge: RunnerBridge,
}

#[napi]
impl NativeShelloutRunner {
    /// Create an in-process runner, open SQLite history, and launch startup
    /// reconciliation on the background Tokio runtime.
    ///
    /// # Errors
    ///
    /// Returns a N-API error if the Tokio runtime, state directory, or SQLite
    /// store cannot be initialized.
    #[napi(factory)]
    pub fn create(config: NativeRunnerConfig) -> napi::Result<Self> {
        let bridge = RunnerBridge::open(BridgeConfig {
            state_dir: config.state_dir,
            history_path: config.history_path,
            cwd: config.cwd,
            sup_binary_path: config.sup_binary_path,
            timeout_ms: config.timeout_ms,
            max_timeout_ms: config.max_timeout_ms,
            max_output_bytes: config.max_output_bytes,
            max_frame_bytes: config.max_frame_bytes,
        })
        .map_err(napi::Error::from_reason)?;
        Ok(Self { bridge })
    }

    /// Dispatch one protocol method asynchronously and return a JSON envelope:
    /// `{"ok":true,"payload":...}` or `{"ok":false,"error":{"code":...,"message":...,"phase"?:...,"missing"?:...}}`.
    ///
    /// # Errors
    ///
    /// Returns a N-API error only on internal task or serialization failure;
    /// protocol and supervisor failures are encoded inside the returned JSON.
    #[napi]
    pub async fn request(&self, method: String, payload_json: String) -> napi::Result<String> {
        let handle = self.bridge.handle();
        RunnerBridge::dispatch_json(handle, method, payload_json)
            .await
            .map_err(napi::Error::from_reason)
    }

    /// Mark the runner closed, abort background reconciliation, and drop
    /// internal handles (SQLite connection and supervisor service) cleanly.
    ///
    /// # Errors
    ///
    /// Returns a N-API error if closing the underlying handles fails.
    #[napi]
    pub async fn close(&self) -> napi::Result<()> {
        let handle = self.bridge.handle();
        RunnerBridge::close_handle(handle)
            .await
            .map_err(napi::Error::from_reason)
    }
}
