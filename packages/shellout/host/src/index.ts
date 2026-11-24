/**
 * Cordis entry for the host plugin.
 *
 * The plugin owns the named-host `shell` tool and the controller connection
 * that tool uses. Local shell execution belongs to the harness's native bash
 * executor; this plugin neither provides nor replaces it.
 *
 * If the controller does not answer within `connectRetryMs`, the plugin logs
 * one warning naming the socket and leaves the named-host tool unavailable.
 *
 * @module dsh-shellout
 */

import { randomUUID } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import { ShelloutClient } from "./core/client.js";
import { resolveConfig, type ResolvedShelloutConfig, type ShelloutConfig } from "./dsh/provider.js";
import { ShelloutHosts } from "./dsh/host-service.js";
import { registerShellTool } from "./dsh/tool.js";

export { resolveConfig, type ShelloutConfig } from "./dsh/provider.js";
export { ShelloutHosts } from "./dsh/host-service.js";
export { registerShellTool } from "./dsh/tool.js";
export { ShelloutClient, ShelloutRpcError } from "./core/client.js";

/** Plugin name used by the loader. */
export const name = "shellout";

/**
 * Connect to the controller, publish the host service, and register the
 * `shell` tool for configured hosts.
 * @param ctx - owning context.
 * @param config - plugin configuration.
 */
export async function apply(ctx: Context, config: ShelloutConfig = {}): Promise<void> {
  const resolved = resolveConfig(config);
  const hosts = new ShelloutHosts({
    hosts: resolved.hosts,
    autoAliases: resolved.autoAliases,
    config: resolved,
  });
  ctx.provide("shelloutHosts", hosts);
  ctx.effect(
    () => () => {
      hosts.close();
    },
    "shellout.host-service",
  );
  const client = await connectWithRetry(resolved);
  if (client === undefined) {
    ctx.logger?.warn?.(
      `shellout: ${described(resolved)} did not answer within ${String(resolved.connectRetryMs)} ms; the named-host shell tool is unavailable`,
    );
    return;
  }
  const connected: ShelloutClient = client;
  // A kill request must not share the connection whose supRun is blocked
  // waiting for the command. Keep a second local service connection for
  // cancellation only.
  const killClient = await ShelloutClient.connect({
    transport: resolved.transport,
    socketPath: resolved.socketPath,
    bootId: randomUUID(),
    clientBuild: "dsh-shellout-kill",
    connectTimeoutMs: resolved.connectTimeoutMs,
    heartbeatMs: resolved.heartbeatMs,
    reconnectDelayMs: resolved.reconnectDelayMs,
  }).catch(() => undefined);
  // Reads may hold a request for its full wait window. A separate data-plane
  // connection keeps supList/supStart/supKill out of that queue.
  const watchClient = await ShelloutClient.connect({
    transport: resolved.transport,
    socketPath: resolved.socketPath,
    bootId: randomUUID(),
    clientBuild: "dsh-shellout-watch",
    connectTimeoutMs: resolved.connectTimeoutMs,
    heartbeatMs: resolved.heartbeatMs,
    reconnectDelayMs: resolved.reconnectDelayMs,
  }).catch(() => undefined);
  hosts.setServiceClient(connected, killClient, watchClient);
  if (killClient !== undefined) {
    ctx.effect(
      () => () => {
        killClient.close();
      },
      "shellout.kill-connection",
    );
  }
  if (watchClient !== undefined) {
    ctx.effect(
      () => () => {
        watchClient.close();
      },
      "shellout.watch-connection",
    );
  } else {
    ctx.logger?.warn?.(
      "shellout: the data-plane connection is unavailable; background output will report a structured failure",
    );
  }
  ctx.effect(
    () => () => {
      connected.close();
    },
    "shellout.connection",
  );
  // The `shell` tool is the only model-visible surface this plugin adds; a
  // deployment that names no hosts keeps exactly the surface it had.
  if (Object.keys(resolved.hosts).length === 0) return;
  await registerShellTool(ctx, {
    hosts,
    readScript: async (path, exec) => {
      const fs = ctx.get("fs") as
        | {
            resolve(path: string, options: { cwd: string; signal: AbortSignal }): Promise<unknown>;
            processPath(target: unknown): string;
            readBytes(
              target: unknown,
              signal: AbortSignal | undefined,
              maxBytes: number,
            ): Promise<Uint8Array>;
          }
        | undefined;
      const workingDirectory = ctx.get("workingDirectory") as
        | { ensure(agent: unknown, signal: AbortSignal): Promise<string> }
        | undefined;
      if (fs === undefined || workingDirectory === undefined || exec.agent === undefined) {
        throw new Error("shell: script upload needs the fs and workingDirectory services");
      }
      const cwd = await workingDirectory.ensure(exec.agent, exec.signal);
      const target = await fs.resolve(path, { cwd, signal: exec.signal });
      const bytes = await fs.readBytes(target, exec.signal, 16 * 1024 * 1024);
      return { path: fs.processPath(target), bytes };
    },
  });
}

/** Name the target a failure refers to. */
function described(config: { transport: { path?: string } }): string {
  return `runner socket ${String(config.transport.path)}`;
}

/**
 * Try to connect until the configured deadline.
 * @param config - resolved plugin configuration.
 * @returns the connected client, or undefined when the deadline passed.
 */
async function connectWithRetry(
  config: ResolvedShelloutConfig,
): Promise<ShelloutClient | undefined> {
  const deadline = Date.now() + config.connectRetryMs;
  for (;;) {
    try {
      return await ShelloutClient.connect({
        transport: config.transport,
        socketPath: config.socketPath,
        bootId: randomUUID(),
        clientBuild: "dsh-shellout",
        connectTimeoutMs: config.connectTimeoutMs,
        heartbeatMs: config.heartbeatMs,
        reconnectDelayMs: config.reconnectDelayMs,
      });
    } catch {
      if (Date.now() >= deadline) return undefined;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 250);
      });
    }
  }
}
