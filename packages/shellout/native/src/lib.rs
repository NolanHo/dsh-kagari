//! In-process Rust N-API binding for the DSH-shellout execution controller.
//!
//! Wraps [`dsh_shellout_runner::InProcessRunner`] on a shared multi-thread
//! Tokio runtime so the Node host plugin can dispatch `sup*` RPCs concurrently
//! without Unix domain sockets, heartbeats, or reconnect loops, while
//! `dsh-runner-sup` continues to supervise individual commands out-of-process.

mod bridge;
#[cfg(not(test))]
mod napi_binding;

#[cfg(not(test))]
pub use napi_binding::{
    native_contract_signature, NativeRunnerConfig, NativeShelloutRunner, NATIVE_CONTRACT_SIGNATURE,
};
