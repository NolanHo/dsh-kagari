//! DSH-shellout execution plane core library.
//!
//! Exposes the controller dispatch engine (`InProcessRunner`), supervisor
//! driver (`supclient::SupService`), SQLite run index (`store::Store`), and
//! startup reconciliation (`reconcile::reconcile`) so both the standalone Unix
//! socket daemon (`dsh-shellout-runner`) and the in-process N-API addon share
//! the exact same handler and persistence logic.

pub mod lock;
pub mod protocol;
pub mod reconcile;
pub mod render;
pub mod server;
pub mod store;
pub mod supclient;

use std::ffi::OsStr;
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::server::WireError;
use crate::store::Store;
use crate::supclient::SupService;

/// Configuration for creating an [`InProcessRunner`].
#[derive(Clone, Debug)]
pub struct RunnerConfig {
    /// State directory for the controller; when its final segment is `state`,
    /// its parent is used as the local `sup` root (matching the standalone CLI).
    pub state_dir: PathBuf,
    /// SQLite path for durable supervisor-plane run history.
    pub history_path: PathBuf,
    /// Default working directory reported in `hello` descriptors.
    pub cwd: String,
    /// Path to the `dsh-runner-sup` supervisor binary.
    pub sup_binary_path: PathBuf,
    /// Default per-command timeout reported in `hello` descriptors.
    pub timeout_ms: u64,
    /// Upper bound applied to per-command deadlines.
    pub max_timeout_ms: u64,
    /// Per-stream stdout/stderr capture budget in bytes.
    pub max_output_bytes: usize,
    /// Maximum frame size reported in `hello` descriptors.
    pub max_frame_bytes: usize,
}

/// In-process execution controller sharing the exact dispatch engine as the
/// standalone socket server, without Unix-socket framing or connection locks.
pub struct InProcessRunner {
    config: server::Config,
    reconcile_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl InProcessRunner {
    /// Initialize the local state directory, SQLite history store, and
    /// supervisor service.
    ///
    /// Call [`Self::spawn_reconcile`] on a Tokio runtime handle to reconcile
    /// any non-terminal runs left from a prior process lifetime.
    ///
    /// # Errors
    ///
    /// Returns an I/O error if the state directory cannot be created or the
    /// SQLite history store cannot be opened.
    pub fn new(cfg: RunnerConfig) -> io::Result<Self> {
        std::fs::create_dir_all(&cfg.state_dir)?;
        let sup_root = if cfg.state_dir.file_name() == Some(OsStr::new("state")) {
            cfg.state_dir
                .parent()
                .map(PathBuf::from)
                .unwrap_or_else(|| cfg.state_dir.clone())
        } else {
            cfg.state_dir.clone()
        };
        let sup = Arc::new(SupService::new(
            sup_root,
            cfg.sup_binary_path,
            cfg.max_timeout_ms,
            cfg.max_output_bytes,
        ));
        let store = Store::open(&cfg.history_path)
            .map(Arc::new)
            .map_err(|error| {
                io::Error::other(format!(
                    "open history {}: {error}",
                    cfg.history_path.display()
                ))
            })?;
        let config = server::Config {
            socket_path: String::new(),
            cwd: cfg.cwd,
            max_frame_bytes: cfg.max_frame_bytes,
            timeout_ms: cfg.timeout_ms,
            max_timeout_ms: cfg.max_timeout_ms,
            max_output_bytes: cfg.max_output_bytes,
            sup: Some(sup),
            store: Some(store),
        };
        Ok(Self {
            config,
            reconcile_task: Mutex::new(None),
        })
    }

    /// Spawn startup reconciliation on `handle` so an unreachable remote host
    /// never blocks initialization.
    pub fn spawn_reconcile(&self, handle: &tokio::runtime::Handle) {
        let (Some(store), Some(sup)) = (self.config.store.clone(), self.config.sup.clone()) else {
            return;
        };
        let task = handle.spawn(async move {
            if let Err(error) = reconcile::reconcile(store, sup).await {
                eprintln!("sup reconcile: {error}");
            }
        });
        if let Ok(mut slot) = self.reconcile_task.lock() {
            if let Some(prev) = slot.replace(task) {
                prev.abort();
            }
        }
    }

    /// Dispatch one protocol method using the exact handler logic as the Unix
    /// socket server. Safe to invoke concurrently across tasks.
    ///
    /// # Errors
    ///
    /// Returns a structured [`WireError`] when validation, store access, or
    /// supervisor execution fails.
    pub async fn dispatch(&self, method: &str, payload: Value) -> Result<Value, WireError> {
        server::dispatch_in_process(method, payload, &self.config).await
    }

    /// Abort any still-running background reconciliation task.
    pub fn shutdown(&self) {
        if let Ok(mut slot) = self.reconcile_task.lock() {
            if let Some(task) = slot.take() {
                task.abort();
            }
        }
    }
}

impl Drop for InProcessRunner {
    fn drop(&mut self) {
        self.shutdown();
    }
}
