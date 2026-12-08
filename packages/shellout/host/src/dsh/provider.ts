/**
 * Shared configuration for the host plugin.
 *
 * The plugin does not provide the harness shell service: host-side local
 * execution belongs to the harness's native bash executor. What remains here
 * defaults the controller connection and named-host surface that the plugin
 * entry and `ShelloutHosts` share.
 *
 * @module dsh-shellout/provider
 */

import { homedir } from "node:os";
import { join } from "node:path";

import type { TransportOptions } from "../core/transport.js";
import type { Hosts } from "./hosts.js";

/** Plugin configuration; every field is optional. */
export interface ShelloutConfig {
  /** Runner socket path; defaults to `$DSH_HOME/shellout/control.sock`. */
  socketPath?: string;
  /** Bound on one startup handshake attempt. */
  connectTimeoutMs?: number;
  /** How long to keep retrying the runner at startup before deciding. */
  connectRetryMs?: number;
  /** Delay before reconnecting after a mid-run connection loss; `0` disables reconnect. */
  reconnectDelayMs?: number;
  /** Boot-lease ping cadence. */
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
  readonly socketPath: string;
  /** How the client reaches the runner. */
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

/**
 * Apply defaults to a plugin configuration.
 * @param config - caller configuration, possibly partial.
 * @param env - environment to read the harness home from.
 * @returns the fully specified configuration.
 */
export function resolveConfig(
  config: ShelloutConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedShelloutConfig {
  const home = env.DSH_HOME ?? join(env.HOME ?? homedir(), ".dsh");
  const socketPath = config.socketPath ?? join(home, "shellout", "control.sock");
  return {
    socketPath,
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
