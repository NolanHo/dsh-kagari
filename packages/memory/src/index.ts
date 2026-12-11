/**
 * `dsh-kagari-memory` — unified layered memory plugin for DeepSeek Harness.
 *
 * Bridges a deployment-configured Kanon docs tree (`knowledge/` + `memory/` + `worklog/`)
 * into `dsh-mnemon` as its sole `narrative` Source (replacing built-in
 * `dsh-mnemon-source-documents`) and registers the read-only `kanon_search`
 * tool for the minimal 2-tool Step-1 memory surface (`mnemon_recall` + `kanon_search`).
 */

import type { Context } from "@deepseek-ai/cordis";
import { installMemory } from "dsh-mnemon/extension-sdk";
import { DEFAULT_KANON_ENDPOINT, DEFAULT_KANON_TIMEOUT_MS, KanonClient } from "./kanon-client.ts";
import {
  createKanonMemorySource,
  KANON_MEMORY_PLUGIN_DESCRIPTOR,
  resolveKanonDocsRoot,
} from "./kanon-source.ts";
import { registerKanonSearchTool, type ToolRegistryLike } from "./kanon-tool.ts";

export {
  DEFAULT_KANON_ENDPOINT,
  DEFAULT_KANON_TIMEOUT_MS,
  KanonClient,
  type KanonIndexHealth,
  type KanonMatch,
  type KanonSearchMode,
  type KanonSearchRequest,
  type KanonSearchResponse,
} from "./kanon-client.ts";
export {
  createKanonMemorySource,
  DEFAULT_HEALTH_TIMEOUT_MS,
  DEFAULT_OFFLINE_BACKOFF_INITIAL_MS,
  DEFAULT_OFFLINE_BACKOFF_MAX_MS,
  KANON_MEMORY_PLUGIN_DESCRIPTOR,
  resolveKanonDocsRoot,
  validateKanonWritePath,
  type KanonSourceConfig,
} from "./kanon-source.ts";
export { registerKanonSearchTool } from "./kanon-tool.ts";

export const name = "dsh-kagari-memory";

// Declare only `tools` as a hard Cordis 4 injection; `mnemonMemory` is attached
// reactively in `apply()` via `ctx.inject(["mnemonMemory"], ...)` so `kanon_search`
// stays mounted even when `dsh-mnemon` is absent.
export const inject = ["tools"] as const;

export interface KagariMemoryConfig {
  /** Base URL of `kanon-server` (default `http://127.0.0.1:39090`). */
  readonly endpoint?: string;
  /** Local root directory of the Kanon docs tree; set in deployment `cordis.patch.yml` to enable local writes and path hints. */
  readonly cwd?: string;
  /** Alias for `cwd` retained for backward compatibility. */
  readonly docsRoot?: string;
  /** HTTP timeout in ms for Kanon queries (default 15000). */
  readonly timeoutMs?: number;
  /** Bounded timeout in ms for Kanon turn health probes (default 1500). */
  readonly healthTimeoutMs?: number;
  /** Initial backoff in ms after an offline health probe before retrying (default 15000). */
  readonly offlineBackoffInitialMs?: number;
  /** Maximum exponential backoff in ms while Kanon stays offline (default 300000). */
  readonly offlineBackoffMaxMs?: number;
  /** Allow controlled writes under `knowledge/`, `memory/`, and `worklog/` via Mnemon actions when `cwd` is set (default true). */
  readonly writeEnabled?: boolean;
  /** Register the `kanon_search` named tool (default true). */
  readonly registerSearchTool?: boolean;
}

interface HostMemoryContext extends Context {
  tools: ToolRegistryLike;
}

export function apply(ctx: Context, config: KagariMemoryConfig = {}): void {
  const endpoint = config.endpoint?.trim() || DEFAULT_KANON_ENDPOINT;
  const docsRoot = resolveKanonDocsRoot(config);
  const timeoutMs =
    typeof config.timeoutMs === "number" &&
    Number.isFinite(config.timeoutMs) &&
    config.timeoutMs >= 1
      ? Math.floor(config.timeoutMs)
      : DEFAULT_KANON_TIMEOUT_MS;
  const writeEnabled = docsRoot !== undefined && config.writeEnabled !== false;
  const registerSearch = config.registerSearchTool !== false;

  const client = new KanonClient({ endpoint, timeoutMs });
  const source = createKanonMemorySource({
    endpoint,
    cwd: docsRoot,
    timeoutMs,
    healthTimeoutMs: config.healthTimeoutMs,
    offlineBackoffInitialMs: config.offlineBackoffInitialMs,
    offlineBackoffMaxMs: config.offlineBackoffMaxMs,
    writeEnabled,
    client,
  });

  // Register Kanon as `dsh-mnemon`'s sole `narrative` Source reactively whenever `mnemonMemory` is live.
  const mountSource = (scope: Context): void => {
    installMemory(
      scope,
      {
        plugin: KANON_MEMORY_PLUGIN_DESCRIPTOR,
        sources: [source],
      },
      { instanceId: "kagari-kanon-source" },
    );
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["mnemonMemory"], (scope) => {
      mountSource(scope);
    });
  } else if (ctx.get("mnemonMemory") !== undefined) {
    mountSource(ctx);
  }

  if (registerSearch) {
    const tools = (ctx as HostMemoryContext).tools;
    ctx.effect(() => registerKanonSearchTool(tools, { client, cwd: docsRoot }));
  }
}
