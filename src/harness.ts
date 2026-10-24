import type { AgentPortRunOptions, ExternalAdapter, ProviderRuntimeOptions } from "./types.ts";
import type { Config, HarnessAdapter, HarnessConfig } from "./config.ts";

export interface HarnessCapabilities {
	readonly systemPrompt: boolean;
	readonly appendSystemPrompt: boolean;
	readonly persona: boolean;
	readonly skills: boolean;
	readonly tools: boolean;
	readonly model: boolean;
	readonly reasoningEffort: boolean;
}

export const HARNESS_CAPABILITIES: Readonly<Record<HarnessAdapter, HarnessCapabilities>> = {
	omp: {
		systemPrompt: true,
		appendSystemPrompt: true,
		persona: true,
		skills: true,
		tools: true,
		model: true,
		reasoningEffort: true,
	},
	codex: {
		systemPrompt: true,
		appendSystemPrompt: true,
		persona: true,
		skills: false,
		tools: false,
		model: true,
		reasoningEffort: false,
	},
	claude: {
		systemPrompt: true,
		appendSystemPrompt: true,
		persona: true,
		skills: true,
		tools: true,
		model: true,
		reasoningEffort: true,
	},
};

/** Validate and merge per-call runtime channels over a base runtime. */
export function applyRunOptions(
	id: string,
	options: AgentPortRunOptions,
	adapter: ExternalAdapter,
	base: ProviderRuntimeOptions,
): ProviderRuntimeOptions {
	if (!(adapter.id in HARNESS_CAPABILITIES)) {
		throw new Error(`agentport/harness-unsupported: adapter "${adapter.id}" has no harness capabilities`);
	}
	const capabilities = HARNESS_CAPABILITIES[adapter.id as HarnessAdapter];
	for (const field of [
		"systemPrompt",
		"appendSystemPrompt",
		"persona",
		"skills",
		"tools",
		"model",
		"reasoningEffort",
	] as const) {
		const value = options[field];
		if (Array.isArray(value) && value.length === 0) continue;
		if (value !== undefined && !capabilities[field]) {
			throw new Error(
				`agentport/harness-unsupported: "${field}" is not supported by adapter "${adapter.id}"`,
			);
		}
	}
	if (options.systemPrompt !== undefined && options.systemPrompt.trim() === "") {
		throw new Error("agentport/harness-unsupported: empty systemPrompt");
	}
	return {
		...base,
		...(options.systemPrompt === undefined ? {} : { systemPrompt: options.systemPrompt }),
		...(options.appendSystemPrompt === undefined
			? {}
			: { appendSystemPrompt: options.appendSystemPrompt }),
		...(options.persona === undefined ? {} : { persona: options.persona }),
		...(options.skills === undefined || options.skills.length === 0
			? {}
			: { skills: [...options.skills] }),
		...(options.tools === undefined || options.tools.length === 0
			? {}
			: { tools: [...options.tools] }),
		...(options.model === undefined ? {} : { model: options.model }),
		...(options.reasoningEffort === undefined
			? {}
			: { reasoningEffort: options.reasoningEffort }),
	};
}

/** Resolve and validate one configured harness for one external adapter. */

export function harnessRuntime(
	id: string,
	harness: HarnessConfig,
	adapter: ExternalAdapter,
	base: ProviderRuntimeOptions,
): ProviderRuntimeOptions {
	if (harness.adapter !== adapter.id) {
		throw new Error(
			`agentport/harness-adapter-mismatch: harness "${id}" targets "${harness.adapter}", not "${adapter.id}"`,
		);
	}
	return applyRunOptions(id, harness, adapter, base);
}

/**
 * Resolve a harness id for one adapter, listing the configured ids on failure so
 * a caller never has to probe the registry by trial and error.
 * @param id - Requested harness id; `undefined` selects no harness.
 * @param adapterId - Adapter the harness must target.
 * @param config - Resolved plugin configuration.
 * @returns The harness, or `undefined` when none was requested.
 */
export function resolveHarness(
	id: string | undefined,
	adapterId: string,
	config: Config,
): HarnessConfig | undefined {
	if (id === undefined) return undefined;
	const harness = config.harnesses?.[id];
	if (harness === undefined) {
		const available = Object.keys(config.harnesses ?? {});
		throw new Error(
			`agentport/harness-unknown: harness "${id}" is not configured (available: ${available.join(", ") || "none"})`,
		);
	}
	if (harness.adapter !== adapterId) {
		throw new Error(
			`agentport/harness-adapter-mismatch: harness "${id}" targets "${harness.adapter}", not "${adapterId}"`,
		);
	}
	return harness;
}

/** Validate the harness registry shape and return a consistent error early. */
export function validateHarnesses(config: Config): void {
	for (const [id, harness] of Object.entries(config.harnesses)) {
		if (harness.adapter === undefined) {
			throw new Error(`agentport/harness-unsupported: harness "${id}" must declare adapter`);
		}
		const adapter = harness.adapter;
		if (!(adapter in HARNESS_CAPABILITIES)) {
			throw new Error(
				`agentport/harness-unsupported: harness "${id}" targets unsupported adapter "${adapter}"`,
			);
		}
	}
}
