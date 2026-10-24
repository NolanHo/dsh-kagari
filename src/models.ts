import type { Config, ModelAdapter } from "./config.ts";

/** Every adapter id a model catalog entry may target. */
export const ADAPTER_IDS: readonly ModelAdapter[] = ["omp", "codex", "claude", "dsh"];

/** The native in-process backend: no product process, harness, or allowlist. */
export const NATIVE_ADAPTER: ModelAdapter = "dsh";

/** One model id flattened into the backend a delegate starts. */
export interface ResolvedModel {
	/** Catalog id the caller selected (or the configured default). */
	readonly id: string;
	/** Adapter that runs the child; `dsh` selects the native path. */
	readonly adapter: ModelAdapter;
	/** Configured external harness supplying system/persona/skills channels. */
	readonly harness?: string;
	/** Product model id handed to the adapter or to native `agentOptions`. */
	readonly model: string;
	/** Product reasoning effort for adapters that accept one. */
	readonly reasoningEffort?: string;
}

/** Configured caller-facing model ids, in catalog order. */
export function modelIds(config: Config): string[] {
	return Object.keys(config.models ?? {});
}

/** Configured harness ids, in catalog order. */
export function harnessIds(config: Config): string[] {
	return Object.keys(config.harnesses ?? {});
}

/**
 * Resolve the model a delegate call selected into its fixed backend. A caller
 * names a model id only; the adapter, harness, product model, and effort come
 * from the catalog entry.
 * @param id - Catalog id from the call; the configured `defaultModel` when omitted.
 * @param config - Resolved plugin configuration.
 * @returns The catalog entry flattened for a start.
 */
export function resolveModel(id: string | undefined, config: Config): ResolvedModel {
	const available = modelIds(config);
	if (available.length === 0) {
		throw new Error(
			"agentport/model-unconfigured: no models are configured; declare Config.models (id -> adapter/harness/model) and optionally Config.defaultModel in the agentport plugin config",
		);
	}
	const requested = id ?? config.defaultModel;
	if (requested === undefined) {
		throw new Error(
			`agentport/model-unconfigured: agentport_delegate requires "model"; pass one of ${available.join(", ")} or configure Config.defaultModel`,
		);
	}
	const entry = config.models?.[requested];
	if (entry === undefined) {
		throw new Error(
			`agentport/model-unknown: model "${requested}" is not configured (available: ${available.join(", ")})`,
		);
	}
	return {
		id: requested,
		adapter: entry.adapter,
		model: entry.model,
		...(entry.harness === undefined ? {} : { harness: entry.harness }),
		...(entry.reasoningEffort === undefined ? {} : { reasoningEffort: entry.reasoningEffort }),
	};
}

/**
 * Validate the model catalog at load. A reference the deployment cannot serve —
 * an unknown adapter, a harness that is missing or targets another adapter, a
 * product model outside the adapter allowlist, or a default outside the
 * catalog — fails here instead of on the first delegate call. A known but
 * disabled adapter stays valid: the delegate reports it with the enabled ids.
 * @param config - Resolved plugin configuration.
 */
export function validateModels(config: Config): void {
	const catalog = config.models ?? {};
	const available = Object.keys(catalog);
	for (const [id, entry] of Object.entries(catalog)) {
		if (!ADAPTER_IDS.includes(entry.adapter)) {
			throw new Error(
				`agentport/model-invalid: model "${id}" targets unknown adapter "${entry.adapter}" (known adapters: ${ADAPTER_IDS.join(", ")})`,
			);
		}
		if (entry.model.trim() === "") {
			throw new Error(`agentport/model-invalid: model "${id}" must declare a non-empty "model"`);
		}
		if (entry.adapter === NATIVE_ADAPTER) {
			if (entry.harness !== undefined) {
				throw new Error(
					`agentport/model-invalid: model "${id}" targets native dsh, which uses the host preset; remove "harness"`,
				);
			}
			continue;
		}
		if (entry.harness !== undefined) {
			const harness = config.harnesses?.[entry.harness];
			if (harness === undefined) {
				throw new Error(
					`agentport/harness-unknown: model "${id}" names harness "${entry.harness}", which is not configured (available: ${harnessIds(config).join(", ") || "none"})`,
				);
			}
			if (harness.adapter !== entry.adapter) {
				throw new Error(
					`agentport/harness-adapter-mismatch: model "${id}" targets adapter "${entry.adapter}", but harness "${entry.harness}" targets "${harness.adapter}"`,
				);
			}
		}
		const allowed = config.providers?.[entry.adapter]?.allowedModels;
		if (allowed !== undefined && !allowed.includes(entry.model)) {
			throw new Error(
				`agentport/model-not-allowed: model "${id}" uses "${entry.model}", which is not allowed for adapter "${entry.adapter}" (allowed: ${allowed.join(", ")})`,
			);
		}
	}
	if (config.defaultModel !== undefined && catalog[config.defaultModel] === undefined) {
		throw new Error(
			`agentport/model-unknown: defaultModel "${config.defaultModel}" is not in Config.models (configured: ${available.join(", ") || "none"})`,
		);
	}
}
