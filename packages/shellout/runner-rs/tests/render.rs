//! Unit tests for the pure output renderer (design §4.11, A27/A28).
//!
//! The renderer lives in `src/render.rs` and is intentionally not yet declared
//! by the binaries; this target includes the file directly so it is compiled
//! and tested without changing `main.rs`. When the service wires the module in,
//! these become ordinary crate-internal tests.

#![allow(clippy::unwrap_used, clippy::expect_used)]

#[path = "../src/render.rs"]
mod render;
