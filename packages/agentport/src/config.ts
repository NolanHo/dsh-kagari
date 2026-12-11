import z from "@deepseek-ai/schemastery";
import type { ProviderRuntimeOptions } from "./types.ts";

export type HarnessAdapter = "omp" | "codex" | "claude";

export interface HarnessConfig {
  adapter: HarnessAdapter;
  appendSystemPrompt?: string;
  model?: string;
  reasoningEffort?: string;
}

export interface ProviderConfig {
  enabled?: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
  allowedModels?: string[];
  permissionMode?: string;
  /** Startup and control-request deadline; adapters apply their own default. */
  timeoutMs?: number;
  /** Codex `turn/start` acknowledgement deadline; defaults to 60s. */
  turnStartTimeoutMs?: number;
  /** Codex inactivity deadline between notifications; 0 disables it. */
  turnIdleTimeoutMs?: number;
  disposeGraceMs?: number;
  codexPath?: string;
  /** Opt-in flag enabling Codex experimental dynamic tool callbacks when handlers are registered. */
  enableDynamicTools?: boolean;
  /** Per-adapter resident-process ceiling; never above the global limit. */
  maxConcurrent?: number;
}

export interface Config {
  idleTimeoutMs: number;
  /** Turn-level deadline in ms; a non-positive value disables it. */
  turnWatchdogMs: number;
  maxConcurrent: number;
  permission: "allow" | "reject";
  providers: Record<string, ProviderConfig>;
  harnesses: Record<string, HarnessConfig>;
  /** Retained for configuration compatibility; providers are selected by registration. */
  defaultAdapter?: string;
}

/**
 * Default silence a child turn tolerates before `BridgeAgent` ends it itself.
 * Disabled (`0`) by default: external runtimes such as Codex can spend long
 * intervals silently reasoning without emitting chunks, and real failures are
 * surfaced by the adapter's own error/exit events while KAGARI's phase-aware
 * monitor handles `llm-stream` freezes and 10m parent check-in reminders.
 * Operators may still opt in to a hard turn ceiling via `turnWatchdogMs > 0`.
 */
export const DEFAULT_TURN_WATCHDOG_MS = 0;

export const Config: z<Config> = z.object({
  idleTimeoutMs: z.number().default(600_000),
  turnWatchdogMs: z.number().default(DEFAULT_TURN_WATCHDOG_MS),
  maxConcurrent: z.number().default(8),
  permission: z.union(["allow", "reject"] as const).default("reject"),
  providers: z
    .dict(
      z.object({
        enabled: z.boolean(),
        command: z.string(),
        args: z.array(z.string()),
        env: z.dict(z.string()),
        cwd: z.string(),
        model: z.string(),
        reasoningEffort: z.string(),
        allowedModels: z.array(z.string()),
        permissionMode: z.string(),
        timeoutMs: z.number(),
        turnStartTimeoutMs: z.number().min(1),
        turnIdleTimeoutMs: z.number().min(0),
        disposeGraceMs: z.number(),
        codexPath: z.string(),
        enableDynamicTools: z.boolean(),
        maxConcurrent: z.number().step(1).min(1),
      }),
    )
    .default({}),
  harnesses: z
    .dict(
      z.object({
        adapter: z.union(["omp", "codex", "claude"] as const),
        appendSystemPrompt: z.string(),
        model: z.string(),
        reasoningEffort: z.string(),
      }),
    )
    .default({}),
  defaultAdapter: z.string(),
});

const DEFAULT_ENABLED: Record<string, boolean> = {
  omp: true,
  codex: false,
  claude: false,
};

/** Whether an external adapter is explicitly selected for this deployment. */
export function adapterEnabled(id: string, config: Config): boolean {
  return config.providers[id]?.enabled ?? DEFAULT_ENABLED[id] ?? false;
}

const DEFAULTS: Record<string, { command: string; args: string[] }> = {
  omp: { command: "omp", args: ["--mode", "rpc"] },
  codex: { command: "codex", args: ["app-server", "--stdio"] },
  claude: { command: "claude", args: [] },
};

export function resolveProviderOptions(id: string, config: Config): ProviderRuntimeOptions {
  const defaults = DEFAULTS[id] ?? { command: id, args: [] };
  const provider = config.providers[id];
  return {
    command: provider?.command ?? defaults.command,
    args: provider?.args !== undefined && provider.args.length > 0 ? provider.args : defaults.args,
    env: provider?.env ?? {},
    ...(provider?.cwd === undefined ? {} : { cwd: provider.cwd }),
    ...(provider?.model === undefined ? {} : { model: provider.model }),
    ...(provider?.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: provider.reasoningEffort }),
    permissionMode: provider?.permissionMode ?? config.permission,
    ...(provider?.timeoutMs === undefined ? {} : { timeoutMs: provider.timeoutMs }),
    ...(provider?.turnStartTimeoutMs === undefined
      ? {}
      : { turnStartTimeoutMs: provider.turnStartTimeoutMs }),
    ...(provider?.turnIdleTimeoutMs === undefined
      ? {}
      : { turnIdleTimeoutMs: provider.turnIdleTimeoutMs }),
    ...(provider?.disposeGraceMs === undefined ? {} : { disposeGraceMs: provider.disposeGraceMs }),
    ...(provider?.codexPath === undefined ? {} : { codexPath: provider.codexPath }),
    ...(provider?.enableDynamicTools === undefined
      ? {}
      : { enableDynamicTools: provider.enableDynamicTools }),
  };
}

export function configuredProviderIds(config: Config): string[] {
  return Object.keys(DEFAULTS).filter((id) => config.providers[id] !== undefined);
}
