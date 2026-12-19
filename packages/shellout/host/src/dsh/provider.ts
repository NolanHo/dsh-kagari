/**
 * Shared configuration for the host plugin.
 *
 * The plugin does not provide the harness shell service: host-side local
 * execution belongs to the harness's native bash executor. What remains here
 * defaults the controller connection (in-process native or Unix socket) and
 * named-host surface that the plugin entry and `ShelloutHosts` share.
 *
 * @module dsh-shellout/provider
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { isNativeAddonAvailable, resolveDefaultSupBinaryPath } from "../core/native-client.js";
import type { TransportOptions } from "../core/transport.js";
import type { Hosts } from "./hosts.js";

/** Requested controller mode: in-process N-API, external Unix socket, or automatic selection. */
export type ShelloutMode = "native" | "socket" | "auto";

/** Effective controller mode after resolving `"auto"`. */
export type ResolvedShelloutMode = "native" | "socket";

/** Plugin configuration; every field is optional. */
export interface ShelloutConfig {
  /**
   * Controller execution mode. Defaults to `"auto"`: selects `"native"` when
   * the compiled Rust N-API addon is available, `DSH_SHELLOUT_DISABLE_NATIVE`
   * is not `"1"`, and `socketPath` is not explicitly provided; otherwise falls
   * back to `"socket"`.
   */
  mode?: ShelloutMode;
  /** Runner socket path; defaults to `$DSH_HOME/shellout/control.sock`. */
  socketPath?: string;
  /** Controller state directory for native mode; defaults to `$DSH_HOME/shellout/state`. */
  stateDir?: string;
  /** SQLite history path for native mode; defaults to `$DSH_HOME/shellout/history.sqlite`. */
  historyPath?: string;
  /** Path to the `dsh-runner-sup` binary for native mode. */
  supBinaryPath?: string;
  /** Default working directory reported in `hello` descriptors for native mode. */
  cwd?: string;
  /** Default command timeout reported in descriptors; defaults to `120_000`. */
  timeoutMs?: number;
  /** Per-stream output capture budget in bytes for native mode; defaults to `64_000`. */
  maxOutputBytes?: number;
  /** Bound on one startup handshake attempt (socket mode). */
  connectTimeoutMs?: number;
  /** How long to keep retrying the runner at startup before deciding (socket mode). */
  connectRetryMs?: number;
  /** Delay before reconnecting after a mid-run connection loss; `0` disables reconnect (socket mode). */
  reconnectDelayMs?: number;
  /** Boot-lease ping cadence (socket mode). */
  heartbeatMs?: number;
  /** Upper bound on a per-call `shell` deadline. */
  maxTimeoutMs?: number;
  /**
   * Named hosts the `shell` tool can target. Empty keeps the surface as it is;
   * a non-empty map adds the tool.
   */
  hosts?: Hosts;
  /**
   * Accept host names from the account's `~/.ssh/config` as targets, so a
   * deployment does not have to list machines ssh already defines. Defaults to
   * true; `false` restricts the tool to configured entries.
   */
  autoAliases?: boolean;
  /**
   * Register the standalone `shell` tool when `hosts` is non-empty. Defaults to
   * true; set to `false` when another tool (such as unified `bash`) owns the
   * model-facing surface over `shelloutHosts`.
   */
  registerTool?: boolean;
}

/** Configuration after defaulting. */
export interface ResolvedShelloutConfig {
  /** Resolved controller mode (`"native"` or `"socket"`). */
  readonly mode: ResolvedShelloutMode;
  readonly socketPath: string;
  /** Controller state directory used by native mode. */
  readonly stateDir: string;
  /** SQLite history path used by native mode. */
  readonly historyPath: string;
  /** Supervisor binary path used by native mode. */
  readonly supBinaryPath: string;
  /** Default working directory reported by native mode. */
  readonly cwd: string;
  /** Default command timeout in milliseconds. */
  readonly timeoutMs: number;
  /** Per-stream output capture budget in bytes. */
  readonly maxOutputBytes: number;
  /** How the socket client reaches the runner. */
  readonly transport: TransportOptions;
  readonly connectTimeoutMs: number;
  readonly connectRetryMs: number;
  readonly reconnectDelayMs: number;
  readonly heartbeatMs: number;
  /** Upper bound applied to a per-call `shell` deadline. */
  readonly maxTimeoutMs: number;
  /** Configured hosts for the `shell` tool. */
  readonly hosts: Hosts;
  /** Whether ssh config aliases are accepted as hosts; defaults to true. */
  readonly autoAliases: boolean;
  /** Whether this plugin registers its own `shell` tool; defaults to true. */
  readonly registerTool: boolean;
}

function resolveMode(config: ShelloutConfig, env: NodeJS.ProcessEnv): ResolvedShelloutMode {
  if (config.mode === "native") return "native";
  if (config.mode === "socket") return "socket";
  if (config.socketPath !== undefined) return "socket";
  if (env.DSH_SHELLOUT_DISABLE_NATIVE === "1") return "socket";
  return isNativeAddonAvailable(env) ? "native" : "socket";
}

/**
 * Apply defaults to a plugin configuration.
 * @param config - caller configuration, possibly partial.
 * @param env - environment to read the harness home and feature flags from.
 * @returns the fully specified configuration.
 */
export function resolveConfig(
  config: ShelloutConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedShelloutConfig {
  const home = env.DSH_HOME ?? join(env.HOME ?? homedir(), ".dsh");
  const base = join(home, "shellout");
  const socketPath = config.socketPath ?? join(base, "control.sock");
  const stateDir = config.stateDir ?? env.DSH_SHELLOUT_STATE ?? join(base, "state");
  const historyPath =
    config.historyPath ?? env.DSH_SHELLOUT_HISTORY ?? join(base, "history.sqlite");
  const supBinaryPath = config.supBinaryPath ?? resolveDefaultSupBinaryPath(env);
  const mode = resolveMode(config, env);
  return {
    mode,
    socketPath,
    stateDir,
    historyPath,
    supBinaryPath,
    cwd: config.cwd ?? process.cwd(),
    timeoutMs: config.timeoutMs ?? 120_000,
    maxOutputBytes: config.maxOutputBytes ?? 64_000,
    transport: { kind: "socket", path: socketPath },
    connectTimeoutMs: config.connectTimeoutMs ?? 5_000,
    connectRetryMs: config.connectRetryMs ?? 10_000,
    reconnectDelayMs: config.reconnectDelayMs ?? 2_000,
    heartbeatMs: config.heartbeatMs ?? 5_000,
    maxTimeoutMs: config.maxTimeoutMs ?? 600_000,
    hosts: config.hosts ?? {},
    autoAliases: config.autoAliases ?? true,
    registerTool: config.registerTool ?? true,
  };
}
