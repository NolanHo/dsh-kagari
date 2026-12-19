/**
 * In-process Rust N-API client for DSH-shellout.
 *
 * Loads `packages/shellout/native/dsh_shellout_native.node` and dispatches
 * `sup*` RPCs directly on the embedded Rust Tokio runtime without Unix domain
 * sockets, heartbeats, or reconnect loops.
 *
 * @module dsh-shellout/core/native-client
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { WireError, WireErrorCode } from "dsh-shellout-protocol";

import { ShelloutRpcError, type ShelloutRequestOptions, type ShelloutRpcClient } from "./client.js";

/** Configuration passed to {@link NativeShelloutClient.create}. */
export interface NativeClientOptions {
  /** Controller state directory; parent becomes local `sup` root when named `state`. */
  readonly stateDir: string;
  /** SQLite path for durable supervisor-plane run history. */
  readonly historyPath: string;
  /** Default working directory reported in `hello` descriptors. */
  readonly cwd?: string;
  /** Path to the `dsh-runner-sup` supervisor binary. */
  readonly supBinaryPath: string;
  /** Default per-command timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** Upper bound applied to per-command deadlines in milliseconds. */
  readonly maxTimeoutMs?: number;
  /** Per-stream output capture budget in bytes. */
  readonly maxOutputBytes?: number;
  /** Maximum frame size reported in `hello` descriptors. */
  readonly maxFrameBytes?: number;
}

interface NativeRunnerHandle {
  request(method: string, payloadJson: string): Promise<string>;
  close(): Promise<void>;
}

/**
 * Contract signature that the compiled Rust N-API addon must return from
 * `nativeContractSignature()`. Any mismatch causes the host loader to reject
 * a stale `.node` binary and fall back cleanly to socket mode.
 */
export const EXPECTED_NATIVE_CONTRACT_SIGNATURE =
  "dsh-shellout-native:v1:NativeShelloutRunner(create,request,close)";

interface NativeAddonModule {
  nativeContractSignature(): string;
  NativeShelloutRunner: {
    create(config: NativeClientOptions): NativeRunnerHandle;
  };
}

/**
 * Validate that a loaded module matches both the expected N-API contract
 * signature and the `NativeShelloutRunner.create` factory export.
 * @param candidate - module object returned by `require()` (or test double).
 * @returns true when the candidate satisfies the current native contract.
 */
export function isMatchingNativeAddon(candidate: unknown): candidate is NativeAddonModule {
  if (candidate === null || typeof candidate !== "object") return false;
  const loaded = candidate as Partial<NativeAddonModule>;
  if (typeof loaded.nativeContractSignature !== "function") return false;
  try {
    if (loaded.nativeContractSignature() !== EXPECTED_NATIVE_CONTRACT_SIGNATURE) return false;
  } catch {
    return false;
  }
  return (
    loaded.NativeShelloutRunner !== undefined &&
    typeof loaded.NativeShelloutRunner.create === "function"
  );
}

type DecodedRpcOutcome =
  | { readonly ok: true; readonly payload: unknown }
  | { readonly ok: false; readonly error: WireError };

const SHELLOUT_PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const NATIVE_DIR = join(SHELLOUT_PACKAGE_ROOT, "native");
const NATIVE_ADDON_CANDIDATES = [
  join(NATIVE_DIR, "dsh_shellout_native.node"),
  join(NATIVE_DIR, `dsh_shellout.${process.platform}-${process.arch}.node`),
];

let cachedAddon: NativeAddonModule | null | undefined;

function loadNativeAddon(env: NodeJS.ProcessEnv = process.env): NativeAddonModule | undefined {
  if (env.DSH_SHELLOUT_DISABLE_NATIVE === "1") return undefined;
  if (cachedAddon !== undefined) return cachedAddon ?? undefined;
  const require = createRequire(import.meta.url);
  for (const candidatePath of NATIVE_ADDON_CANDIDATES) {
    try {
      const loaded: unknown = require(candidatePath);
      if (isMatchingNativeAddon(loaded)) {
        cachedAddon = loaded;
        return cachedAddon;
      }
    } catch {
      // Try next candidate path; callers fall back to socket mode in auto mode.
    }
  }
  cachedAddon = null;
  return undefined;
}

/**
 * Check whether the compiled Rust N-API addon is loadable and not disabled.
 * @param env - environment to inspect for `DSH_SHELLOUT_DISABLE_NATIVE`.
 * @returns true when in-process native mode is available.
 */
export function isNativeAddonAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return loadNativeAddon(env) !== undefined;
}

/**
 * Locate the default `dsh-runner-sup` supervisor binary.
 * @param env - environment to inspect for `DSH_SHELLOUT_SUP_BIN`.
 * @returns the preferred path to `dsh-runner-sup`.
 */
export function resolveDefaultSupBinaryPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DSH_SHELLOUT_SUP_BIN !== undefined && env.DSH_SHELLOUT_SUP_BIN.length > 0) {
    return env.DSH_SHELLOUT_SUP_BIN;
  }
  const candidates = [
    join(NATIVE_DIR, "dsh-runner-sup"),
    join(NATIVE_DIR, `dsh-runner-sup.${process.platform}-${process.arch}`),
    join(SHELLOUT_PACKAGE_ROOT, "runner-rs", "target", "release", "dsh-runner-sup"),
    join(SHELLOUT_PACKAGE_ROOT, "runner-rs", "target", "debug", "dsh-runner-sup"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[2] as string;
}

/** In-process N-API RPC client implementing {@link ShelloutRpcClient}. */
export class NativeShelloutClient implements ShelloutRpcClient {
  private closed = false;
  private closeTask: Promise<void> | undefined;

  private constructor(private readonly handle: NativeRunnerHandle) {}

  /**
   * Create an in-process native runner client.
   * @param options - runner paths, binary path, and policy caps.
   * @returns a ready-to-use client.
   * @throws Error when the native `.node` addon is unavailable or initialization fails.
   */
  static create(options: NativeClientOptions): NativeShelloutClient {
    const addon = loadNativeAddon();
    if (addon === undefined) {
      throw new Error(
        `shellout: native addon is unavailable in ${NATIVE_DIR} (or disabled via DSH_SHELLOUT_DISABLE_NATIVE=1)`,
      );
    }
    const handle = addon.NativeShelloutRunner.create(options);
    return new NativeShelloutClient(handle);
  }

  /** True while the in-process runner has not been closed. */
  get connected(): boolean {
    return !this.closed;
  }

  /**
   * Dispatch one protocol method asynchronously on the embedded Tokio runtime.
   * @param method - protocol method name.
   * @param payload - method payload.
   * @param options - optional local deadline.
   * @returns the decoded reply payload.
   * @throws ShelloutRpcError carrying the runner's `code`, `phase`, and `missing` fields.
   */
  async request<T>(
    method: string,
    payload: unknown,
    options: ShelloutRequestOptions = {},
  ): Promise<T> {
    if (this.closed) {
      throw new ShelloutRpcError("protocol", "runner connection is closed");
    }
    let payloadJson: string;
    try {
      payloadJson = JSON.stringify(payload ?? {});
    } catch (error: unknown) {
      throw new ShelloutRpcError(
        "protocol",
        error instanceof Error ? error.message : String(error),
      );
    }
    const call = this.handle.request(method, payloadJson);
    const raw = await withOptionalDeadline(call, method, options.deadlineMs);
    let decoded: DecodedRpcOutcome;
    try {
      decoded = JSON.parse(raw) as DecodedRpcOutcome;
    } catch (error: unknown) {
      throw new ShelloutRpcError(
        "internal",
        `native runner returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (decoded.ok) {
      return decoded.payload as T;
    }
    const err = decoded.error;
    throw new ShelloutRpcError(
      (err?.code ?? "internal") as WireErrorCode,
      err?.message ?? "unknown native runner error",
      err?.phase,
      err?.missing,
    );
  }

  /** Mark closed synchronously and release native runner resources in the background. */
  close(): void {
    void this.closeAsync();
  }

  /** Mark closed and wait for native runner handles (SQLite, reconcile task) to drop. */
  async closeAsync(): Promise<void> {
    this.closed = true;
    if (this.closeTask === undefined) {
      this.closeTask = this.handle.close().catch(() => {
        // Closing during teardown is best-effort and idempotent.
      });
    }
    await this.closeTask;
  }
}

async function withOptionalDeadline(
  promise: Promise<string>,
  method: string,
  deadlineMs: number | undefined,
): Promise<string> {
  const mapped = promise.catch((error: unknown) => {
    throw error instanceof ShelloutRpcError
      ? error
      : new ShelloutRpcError("internal", error instanceof Error ? error.message : String(error));
  });
  if (deadlineMs === undefined || deadlineMs <= 0) {
    return await mapped;
  }
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new ShelloutRpcError("internal", `${method} did not answer within ${String(deadlineMs)}ms`),
      );
    }, deadlineMs);
    timer.unref();
  });
  try {
    return await Promise.race([mapped, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
