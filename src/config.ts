import z from "@deepseek-ai/schemastery";
import type { ProviderRuntimeOptions } from "./types.ts";

export type HarnessAdapter = "omp" | "codex" | "claude";

/** Every backend a delegate can run on; `dsh` is the native in-process tier. */
export type ModelAdapter = HarnessAdapter | "dsh";

/** One model catalog entry: the backend a caller selects by model id. */
export interface ModelConfig {
	/** Backend adapter that runs the child. */
	adapter: ModelAdapter;
	/** Configured external harness supplying system/persona/skills channels. */
	harness?: string;
	/** Product model id handed to the adapter (or to native `agentOptions`). */
	model: string;
	/** Product reasoning effort for adapters that accept one. */
	reasoningEffort?: string;
}

export interface HarnessConfig {
	adapter: HarnessAdapter;
	systemPrompt?: string;
	appendSystemPrompt?: string;
	persona?: string;
	skills?: string[];
	tools?: string[];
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
	allowedReasoningEfforts?: string[];
	permissionMode?: string;
	timeoutMs?: number;
	disposeGraceMs?: number;
	codexPath?: string;
}

export interface Config {
	idleTimeoutMs: number;
	maxConcurrent: number;
	permission: "allow" | "reject";
	providers: Record<string, ProviderConfig>;
	harnesses: Record<string, HarnessConfig>;
	/** Caller-facing model ids; each one pins the backend and product model. */
	models: Record<string, ModelConfig>;
	/** Catalog entry a delegate uses when it omits `model`. */
	defaultModel?: string;
	/** Retained for configuration compatibility; dispatch resolves the backend from `models`. */
	defaultAdapter?: string;
}

export const Config: z<Config> = z.object({
	idleTimeoutMs: z.number().default(600_000),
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
				allowedReasoningEfforts: z.array(z.string()),
				permissionMode: z.string(),
				timeoutMs: z.number(),
				disposeGraceMs: z.number(),
				codexPath: z.string(),
			}),
		)
		.default({}),
	harnesses: z
		.dict(
			z.object({
				adapter: z.union(["omp", "codex", "claude"] as const),
				systemPrompt: z.string(),
				appendSystemPrompt: z.string(),
				persona: z.string(),
				skills: z.array(z.string()),
				tools: z.array(z.string()),
				model: z.string(),
				reasoningEffort: z.string(),
			}),
		)
		.default({}),
	models: z
		.dict(
			z.object({
				adapter: z.union(["omp", "codex", "claude", "dsh"] as const),
				harness: z.string(),
				model: z.string(),
				reasoningEffort: z.string(),
			}),
		)
		.default({}),
	defaultModel: z.string(),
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

/** The configured default external adapter, falling back to OMP. */
export function defaultAdapter(config: Config): string {
	return config.defaultAdapter ?? "omp";
}

const DEFAULTS: Record<string, { command: string; args: string[] }> = {
	omp: { command: "omp", args: ["--mode", "rpc"] },
	codex: { command: "codex", args: ["app-server", "--stdio"] },
	claude: { command: "claude", args: [] },
};

export function resolveProviderOptions(
	id: string,
	config: Config,
): ProviderRuntimeOptions {
	const defaults = DEFAULTS[id] ?? { command: id, args: [] };
	const provider = config.providers[id];
	return {
		command: provider?.command ?? defaults.command,
		args: provider?.args !== undefined && provider.args.length > 0 ? provider.args : defaults.args,
		env: provider?.env ?? {},
		...(provider?.cwd === undefined ? {} : { cwd: provider.cwd }),
		...(provider?.model === undefined ? {} : { model: provider.model }),
		...(provider?.reasoningEffort === undefined ? {} : { reasoningEffort: provider.reasoningEffort }),
		permissionMode: provider?.permissionMode ?? config.permission,
		...(provider?.timeoutMs === undefined ? {} : { timeoutMs: provider.timeoutMs }),
		...(provider?.disposeGraceMs === undefined ? {} : { disposeGraceMs: provider.disposeGraceMs }),
		...(provider?.codexPath === undefined ? {} : { codexPath: provider.codexPath }),
	};
}

export function configuredProviderIds(config: Config): string[] {
	return Object.keys(DEFAULTS).filter((id) => config.providers[id] !== undefined);
}
