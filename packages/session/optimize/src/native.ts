/**
 * Optional Rust N-API acceleration bridge for `dsh-session-optimize`.
 *
 * Delegates directly to the standalone `dsh-rust-optimize/native` package,
 * which enforces contract-signature verification and transparently falls back
 * to pure TypeScript when unavailable or disabled.
 * @module native
 */
export * from "dsh-rust-optimize/native";
