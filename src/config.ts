import z from "@deepseek-ai/schemastery";
import type { ProviderRuntimeOptions } from "./types.ts";

export interface ProviderConfig {
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	model?: string;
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
}

export const Config: z<Config> = z.object({
	idleTimeoutMs: z.number().default(600_000),
	maxConcurrent: z.number().default(8),
	permission: z.union(["allow", "reject"] as const).default("reject"),
	providers: z
		.dict(
			z.object({
				command: z.string(),
				args: z.array(z.string()),
				env: z.dict(z.string()),
				cwd: z.string(),
				model: z.string(),
				permissionMode: z.string(),
				timeoutMs: z.number(),
				disposeGraceMs: z.number(),
				codexPath: z.string(),
			}),
		)
		.default({}),
});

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
		args: provider?.args ?? defaults.args,
		env: provider?.env ?? {},
		...(provider?.cwd === undefined ? {} : { cwd: provider.cwd }),
		...(provider?.model === undefined ? {} : { model: provider.model }),
		permissionMode: provider?.permissionMode ?? config.permission,
		...(provider?.timeoutMs === undefined ? {} : { timeoutMs: provider.timeoutMs }),
		...(provider?.disposeGraceMs === undefined ? {} : { disposeGraceMs: provider.disposeGraceMs }),
		...(provider?.codexPath === undefined ? {} : { codexPath: provider.codexPath }),
	};
}

export function configuredProviderIds(config: Config): string[] {
	return Object.keys(DEFAULTS).filter((id) => config.providers[id] !== undefined);
}
