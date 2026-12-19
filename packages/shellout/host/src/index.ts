/**
 * Cordis entry for the host plugin.
 *
 * The plugin owns the named-host `shell` tool and the controller connection
 * that tool uses. Local shell execution belongs to the harness's native bash
 * executor; this plugin neither provides nor replaces it.
 *
 * By default (`mode: "auto"`), when the compiled Rust N-API addon is present
 * and no explicit `socketPath` is configured, the plugin runs the controller
 * in-process with zero socket latency or reconnect loops. Individual commands
 * are still supervised out-of-process by `dsh-runner-sup` so they survive host
 * restarts. When running in `"socket"` mode, the `shell` tool is registered
 * before the first connection attempt and keeps retrying in the background if
 * the external controller misses the startup window.
 *
 * @module dsh-shellout
 */

import { randomUUID } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import { ShelloutClient, type ShelloutRpcClient } from "./core/client.js";
import { NativeShelloutClient } from "./core/native-client.js";
import { resolveConfig, type ResolvedShelloutConfig, type ShelloutConfig } from "./dsh/provider.js";
import { ShelloutHosts } from "./dsh/host-service.js";
import { registerShellTool } from "./dsh/tool.js";

export {
  resolveConfig,
  type ResolvedShelloutConfig,
  type ResolvedShelloutMode,
  type ShelloutConfig,
  type ShelloutMode,
} from "./dsh/provider.js";
export { ShelloutHosts } from "./dsh/host-service.js";
export { registerShellTool } from "./dsh/tool.js";
export {
  ShelloutClient,
  ShelloutRpcError,
  type ShelloutRequestOptions,
  type ShelloutRpcClient,
} from "./core/client.js";
export {
  NativeShelloutClient,
  isNativeAddonAvailable,
  resolveDefaultSupBinaryPath,
  type NativeClientOptions,
} from "./core/native-client.js";

/** Plugin name used by the loader. */
export const name = "shellout";

/**
 * Connect to the controller (in-process native or Unix socket), publish the
 * host service, and register the `shell` tool for configured hosts.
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

  // The `shell` tool is the only model-visible surface this plugin adds; a
  // deployment that names no hosts keeps exactly the surface it had. It is
  // registered BEFORE the first connection attempt in socket mode so a slow
  // runner never removes the tool for the process's lifetime.
  const exposesTool = resolved.registerTool && Object.keys(resolved.hosts).length > 0;
  if (exposesTool) {
    await registerShellTool(ctx, {
      hosts,
      readScript: async (path, exec) => {
        const fs = ctx.get("fs") as
          | {
              resolve(
                path: string,
                options: { cwd: string; signal: AbortSignal },
              ): Promise<unknown>;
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

  if (resolved.mode === "native") {
    const nativeClient = NativeShelloutClient.create({
      stateDir: resolved.stateDir,
      historyPath: resolved.historyPath,
      cwd: resolved.cwd,
      supBinaryPath: resolved.supBinaryPath,
      timeoutMs: resolved.timeoutMs,
      maxTimeoutMs: resolved.maxTimeoutMs,
      maxOutputBytes: resolved.maxOutputBytes,
    });
    hosts.setServiceClient(nativeClient, nativeClient, nativeClient);
    ctx.effect(
      () => () => {
        nativeClient.close();
      },
      "shellout.connection",
    );
    ctx.logger?.info?.(`shellout: in-process native runner ready (${resolved.stateDir})`);
    return;
  }

  // Socket mode: one live connection set, replaced when a retry lands.
  let connection:
    | { sup: ShelloutRpcClient; kill?: ShelloutRpcClient; watch?: ShelloutRpcClient }
    | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const stopController = new AbortController();

  const closeConnection = (): void => {
    connection?.kill?.close();
    connection?.watch?.close();
    connection?.sup.close();
    connection = undefined;
  };

  /**
   * Connect the control, kill and watch planes and publish them to the host
   * service.
   * @returns true when the control plane answered.
   */
  const connectOnce = async (): Promise<boolean> => {
    if (stopped) return false;
    const sup = await connectWithRetry(resolved, stopController.signal);
    if (sup === undefined) return false;
    if (stopped) {
      sup.close();
      return false;
    }
    // A kill request must not share the connection whose supRun is blocked
    // waiting for the command. Keep a second local service connection for
    // cancellation only. Reads may hold a request for its full wait window, so
    // a separate data-plane connection keeps supList/supStart/supKill out of
    // that queue. If either auxiliary plane fails to connect, tear down the
    // partial set and let the retry loop establish all three together.
    let kill: ShelloutClient | undefined;
    let watch: ShelloutClient | undefined;
    try {
      kill = await ShelloutClient.connect({
        transport: resolved.transport,
        socketPath: resolved.socketPath,
        bootId: randomUUID(),
        clientBuild: "dsh-shellout-kill",
        connectTimeoutMs: resolved.connectTimeoutMs,
        heartbeatMs: resolved.heartbeatMs,
        reconnectDelayMs: resolved.reconnectDelayMs,
      });
      if (stopped) {
        kill.close();
        sup.close();
        return false;
      }
      watch = await ShelloutClient.connect({
        transport: resolved.transport,
        socketPath: resolved.socketPath,
        bootId: randomUUID(),
        clientBuild: "dsh-shellout-watch",
        connectTimeoutMs: resolved.connectTimeoutMs,
        heartbeatMs: resolved.heartbeatMs,
        reconnectDelayMs: resolved.reconnectDelayMs,
      });
    } catch {
      kill?.close();
      watch?.close();
      sup.close();
      return false;
    }
    if (stopped) {
      kill.close();
      watch.close();
      sup.close();
      return false;
    }
    connection = { sup, kill, watch };
    hosts.setServiceClient(sup, kill, watch);
    return true;
  };

  /** Keep trying after the startup window, so a slow runner does not cost the process its surface. */
  const scheduleRetry = (): void => {
    if (stopped || retryTimer !== undefined) return;
    const delayMs = Math.min(Math.max(resolved.connectRetryMs, 1_000), 10_000);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void connectOnce().then((connected) => {
        if (connected) {
          ctx.logger?.info?.(`shellout: connected to ${described(resolved)}`);
          return;
        }
        scheduleRetry();
      });
    }, delayMs);
    retryTimer.unref?.();
  };

  ctx.effect(
    () => () => {
      stopped = true;
      stopController.abort();
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      closeConnection();
    },
    "shellout.connection",
  );

  if (!(await connectOnce()) && !stopped) {
    ctx.logger?.warn?.(
      `shellout: ${described(resolved)} did not answer within ${String(resolved.connectRetryMs)} ms; ` +
        (exposesTool
          ? "the shell tool stays registered and reports the runner as unavailable until it answers"
          : "the named-host service is unavailable until the runner answers"),
    );
    scheduleRetry();
  }
}

/** Name the target a failure refers to. */
function described(config: { transport: { path?: string } }): string {
  return `runner socket ${String(config.transport.path)}`;
}

/** Wait for `ms` or return early when `signal` aborts. */
function waitRetryDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Try to connect until the configured deadline or plugin disposal.
 * @param config - resolved plugin configuration.
 * @param signal - abort signal fired when the plugin is disposed.
 * @returns the connected client, or undefined when stopped or the deadline passed.
 */
async function connectWithRetry(
  config: ResolvedShelloutConfig,
  signal: AbortSignal,
): Promise<ShelloutClient | undefined> {
  const deadline = Date.now() + config.connectRetryMs;
  for (;;) {
    if (signal.aborted) return undefined;
    try {
      const client = await ShelloutClient.connect({
        transport: config.transport,
        socketPath: config.socketPath,
        bootId: randomUUID(),
        clientBuild: "dsh-shellout",
        connectTimeoutMs: config.connectTimeoutMs,
        heartbeatMs: config.heartbeatMs,
        reconnectDelayMs: config.reconnectDelayMs,
      });
      if (signal.aborted) {
        client.close();
        return undefined;
      }
      return client;
    } catch {
      if (signal.aborted || Date.now() >= deadline) return undefined;
      await waitRetryDelay(250, signal);
    }
  }
}
