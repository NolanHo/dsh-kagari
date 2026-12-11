import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-session-data";
import { ClaudeAdapter } from "./adapters/claude.ts";
import { CodexAdapter } from "./adapters/codex.ts";
import { OmpAdapter } from "./adapters/omp.ts";
import {
  adapterEnabled,
  Config,
  configuredProviderIds,
  resolveProviderOptions,
  type Config as AgentPortConfig,
} from "./config.ts";
import { harnessRuntime, resolveHarness, validateHarnesses } from "./harness.ts";
import { installCatalogBridge } from "./catalog.ts";
import { installComposerBridge } from "./composer.ts";
import { AgentPortProvider } from "./provider.ts";
import { AgentPortService } from "./service.ts";
import type { ExternalAdapter } from "./types.ts";

export { AgentPortError, isAgentPortError } from "./error.ts";
export type { AgentPortErrorCode, AgentPortErrorOptions } from "./error.ts";

export const name = "agentport";
export const inject = [
  "sessions",
  "sessionData",
  "agents",
  "sessionPersistence",
  "subagents",
  "subprocess",
  "attachments",
];

/**
 * Mount AgentPort as an implementation layer only.
 *
 * The plugin registers one `ctx.subagents` provider per available external
 * adapter. It registers no model-facing tools: the scheduler's delegation
 * surface owns every model-visible operation, while AgentPort supplies the
 * external execution behind that surface. Native children belong to the host's
 * own spawn/fork providers and never pass through this plugin.
 */
export async function apply(ctx: Context, config: AgentPortConfig): Promise<void> {
  const resolved = Config(config) as AgentPortConfig;
  const legacy = config as AgentPortConfig & {
    readonly models?: unknown;
    readonly defaultModel?: unknown;
  };
  if (legacy.models !== undefined || legacy.defaultModel !== undefined) {
    ctx.logger?.warn?.(
      "agentport: config.models/config.defaultModel are ignored; model aliases now live in the scheduler",
    );
  }
  validateHarnesses(resolved);
  const adapters = new Map<string, ExternalAdapter>();
  const configured = new Set(configuredProviderIds(resolved));
  for (const adapter of [new OmpAdapter(ctx), new CodexAdapter(ctx), new ClaudeAdapter(ctx)]) {
    if (!adapterEnabled(adapter.id, resolved)) continue;
    const runtime = resolveProviderOptions(adapter.id, resolved);
    const allowed = resolved.providers[adapter.id]?.allowedModels;
    if (runtime.model !== undefined && allowed !== undefined && !allowed.includes(runtime.model)) {
      throw new Error(
        `agentport/model-not-allowed: configured model "${runtime.model}" is not allowed for adapter "${adapter.id}"`,
      );
    }
    if (await adapter.available(runtime)) {
      adapters.set(adapter.id, adapter);
    } else if (configured.has(adapter.id)) {
      ctx.logger?.warn(
        `agentport: provider "${adapter.id}" is configured but "${runtime.command}" is not executable`,
      );
    }
  }

  const availableAdapters = [...adapters.keys()];
  const runtimeFor = (id: string, harnessId?: string) => {
    const base = resolveProviderOptions(id, resolved);
    if (harnessId === undefined) return base;
    const harness = resolveHarness(harnessId, id, resolved);
    if (harness === undefined) return base;
    const adapter = adapters.get(id);
    if (adapter === undefined) {
      throw new Error(
        `agentport/adapter-unavailable: adapter "${id}" is not available (available: ${availableAdapters.join(", ")})`,
      );
    }
    const runtime = harnessRuntime(harnessId, harness, adapter, base);
    const allowed = resolved.providers[id]?.allowedModels;
    if (harness.model !== undefined && allowed !== undefined && !allowed.includes(harness.model)) {
      throw new Error(
        `agentport/model-not-allowed: harness "${harnessId}" model "${harness.model}" is not allowed for adapter "${id}" (allowed: ${allowed.join(", ")})`,
      );
    }
    return runtime;
  };
  const harnessIds = Object.keys(resolved.harnesses);
  const adapterLimits = new Map<string, number>();
  for (const [id, provider] of Object.entries(resolved.providers)) {
    const limit = provider.maxConcurrent;
    if (limit === undefined) continue;
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(
        `agentport/max-concurrent-invalid: providers.${id}.maxConcurrent must be a positive integer`,
      );
    }
    if (limit > resolved.maxConcurrent) {
      throw new Error(
        `agentport/max-concurrent-invalid: providers.${id}.maxConcurrent (${limit}) must not exceed the global maxConcurrent (${resolved.maxConcurrent})`,
      );
    }
    adapterLimits.set(id, limit);
  }
  const capacityHint = (): string =>
    `configured adapters: ${availableAdapters.join(", ")}; harnesses: ${harnessIds.length === 0 ? "none" : harnessIds.join(", ")}`;
  // Validate every configured harness BEFORE initializing the service or registering
  // providers/bridges so a misconfiguration fails loud with zero partial side effects.
  for (const [harnessId, harness] of Object.entries(resolved.harnesses)) {
    if (harness.adapter !== undefined && adapters.has(harness.adapter)) {
      runtimeFor(harness.adapter, harnessId);
    }
  }
  const service = new AgentPortService(
    ctx,
    resolved.maxConcurrent,
    adapters,
    runtimeFor,
    undefined,
    {
      idleTimeoutMs: resolved.idleTimeoutMs,
      capacityHint,
      adapterLimits,
      turnWatchdogMs: resolved.turnWatchdogMs,
    },
  );
  // Register teardown before awaiting init() so scope disposal during startup still cleans up.
  ctx.effect(() => () => service.disposeAll(), "agentport: dispose children");
  await service.init();
  installComposerBridge(ctx, service);
  installCatalogBridge(ctx, service);
  for (const adapter of adapters.values()) {
    const allowedModels = resolved.providers[adapter.id]?.allowedModels;
    ctx.subagents.registerProvider(
      new AgentPortProvider(service, adapter, runtimeFor(adapter.id), allowedModels, (harnessId) =>
        runtimeFor(adapter.id, harnessId),
      ),
    );
  }
}
