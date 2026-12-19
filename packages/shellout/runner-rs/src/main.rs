//! Standalone Unix-socket controller binary for DSH-shellout.

use std::path::PathBuf;
use std::sync::Arc;

use dsh_shellout_runner::{lock, protocol, reconcile, server, store, supclient};

fn arg_value(name: &str) -> Option<String> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == name {
            return args.next();
        }
        if let Some(value) = arg.strip_prefix(&format!("{name}=")) {
            return Some(value.into());
        }
    }
    None
}

fn arg_number(name: &str, default: u64) -> u64 {
    arg_value(name)
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

struct Paths {
    state: PathBuf,
    history: PathBuf,
    socket: String,
}

impl Paths {
    fn resolve() -> Self {
        let home = std::env::var_os("DSH_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(std::env::var_os("HOME").unwrap_or_else(|| ".".into())).join(".dsh")
            });
        let base = home.join("shellout");
        let state = arg_value("--state")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("DSH_SHELLOUT_STATE").map(PathBuf::from))
            .unwrap_or_else(|| base.join("state"));
        let history = arg_value("--history")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("DSH_SHELLOUT_HISTORY").map(PathBuf::from))
            .unwrap_or_else(|| base.join("history.sqlite"));
        let socket = arg_value("--socket")
            .or_else(|| std::env::var("DSH_SHELLOUT_SOCKET").ok())
            .unwrap_or_else(|| base.join("control.sock").display().to_string());
        Self {
            state,
            history,
            socket,
        }
    }
}

fn main() -> std::io::Result<()> {
    let paths = Paths::resolve();
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(async move {
            // One executor owns a state directory and one owns a socket path.
            // Take both claims before the socket is unlinked, so a refused start
            // leaves the live process intact. Two state dirs cannot steal one
            // socket and leave the first listener reachable only to its existing
            // connections.
            let _socket_claim = lock::SocketLock::acquire(&paths.socket)?;
            let _claim = lock::StateLock::acquire(&paths.state)?;
            let cwd = match arg_value("--cwd") {
                Some(cwd) => cwd,
                None => std::env::current_dir()?.display().to_string(),
            };
            let sup_root = paths
                .state
                .parent()
                .map(PathBuf::from)
                .unwrap_or_else(|| paths.state.clone());
            let artifact = std::env::current_exe()?
                .parent()
                .map(|parent| parent.join("dsh-runner-sup"))
                .unwrap_or_else(|| PathBuf::from("dsh-runner-sup"));
            let max_output_bytes =
                usize::try_from(arg_number("--max-output-bytes", 64_000)).unwrap_or(usize::MAX);
            let max_frame_bytes = usize::try_from(arg_number(
                "--max-frame-bytes",
                protocol::DEFAULT_MAX_FRAME_BYTES as u64,
            ))
            .unwrap_or(usize::MAX);
            let sup = Arc::new(supclient::SupService::new(
                sup_root,
                artifact,
                arg_number("--max-timeout-ms", 600_000),
                max_output_bytes,
            ));
            let mut config = server::Config {
                socket_path: paths.socket.clone(),
                cwd,
                sup: Some(sup),
                store: None,
                max_frame_bytes,
                timeout_ms: arg_number("--timeout-ms", 120_000),
                max_timeout_ms: arg_number("--max-timeout-ms", 600_000),
                max_output_bytes,
            };
            let store = match store::Store::open(&paths.history) {
                Ok(store) => Some(Arc::new(store)),
                Err(error) => {
                    eprintln!("history {}: {error}", paths.history.display());
                    None
                }
            };
            config.store = store.clone();
            // Run startup reconciliation in the background so an unreachable
            // remote host cannot delay binding `control.sock` and serving local
            // or healthy remote commands.
            if let (Some(reconcile_store), Some(reconcile_sup)) =
                (store.clone(), config.sup.clone())
            {
                tokio::spawn(async move {
                    if let Err(error) = reconcile::reconcile(reconcile_store, reconcile_sup).await {
                        eprintln!("sup reconcile: {error}");
                    }
                });
            }
            eprintln!(
                "dsh-shellout-runner {} listening on {}",
                env!("CARGO_PKG_VERSION"),
                paths.socket
            );
            tokio::select! {
                result = server::serve(config) => result,
                result = shutdown_signal() => result,
            }
        })
}

async fn shutdown_signal() -> std::io::Result<()> {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        _ = term.recv() => Ok(()),
        result = tokio::signal::ctrl_c() => result,
    }
}
