//! DSH execution plane: the controller, its supervisor index, and a read-only hub.
mod dashboard;
mod hub;
mod lock;
mod protocol;
mod reconcile;
mod render;
mod server;
mod store;
mod supclient;

use std::path::PathBuf;
use std::sync::Arc;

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

fn arg_present(name: &str) -> bool {
    std::env::args()
        .skip(1)
        .any(|arg| arg == name || arg.starts_with(&format!("{name}=")))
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
    listen: String,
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
        let listen = arg_value("--listen")
            .or_else(|| std::env::var("DSH_SHELLOUT_LISTEN").ok())
            .unwrap_or_else(|| "127.0.0.1:3001".into());
        Self {
            state,
            history,
            socket,
            listen,
        }
    }
}

fn main() -> std::io::Result<()> {
    // The executor serves no HTTP face; a deployment still asking for one must
    // not start without a dashboard.
    if arg_present("--dashboard") || std::env::var_os("DSH_SHELLOUT_DASHBOARD").is_some() {
        return Err(std::io::Error::other(
            "--dashboard is removed: the executor has no HTTP listener; start the hub with --mode hub --listen <address>",
        ));
    }
    let paths = Paths::resolve();
    let mode = arg_value("--mode").unwrap_or_else(|| "executor".into());
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(async move {
            if mode == "hub" {
                let store = hub::open_store(&paths.history);
                let hub = Arc::new(hub::Hub::new(store));
                return tokio::select! {
                    result = hub::serve(paths.listen, hub) => result,
                    result = shutdown_signal() => result,
                };
            }
            if mode != "executor" {
                return Err(std::io::Error::other(format!("unknown mode {mode}")));
            }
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
            // The dashboard is opt-in for this process so unit-test services
            // do not contend for a port; a deployment starts it with --listen.
            // Open a dedicated read-only SQLite connection so dashboard HTTP
            // reads do not contend on the executor's Mutex<Connection>, falling
            // back to the shared store only if the history file is not yet openable.
            let dashboard = (arg_present("--listen")
                || std::env::var_os("DSH_SHELLOUT_LISTEN").is_some())
            .then(|| {
                let dashboard_store = store::Store::open_read_only(&paths.history)
                    .map(Arc::new)
                    .ok()
                    .or_else(|| store.clone());
                let hub = Arc::new(hub::Hub::new(dashboard_store));
                (paths.listen.clone(), hub)
            });
            let dashboard_future = async move {
                match dashboard {
                    Some((listen, hub)) => hub::serve(listen, hub).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                result = server::serve(config) => result,
                result = dashboard_future => result,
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
