import { describe, expect, it } from "vitest";
import { Config as configSchema, type Config, type ModelConfig } from "../src/config.ts";
import { modelIds, resolveModel, validateModels } from "../src/models.ts";

function configOf(overrides: Record<string, unknown> = {}): Config {
	return configSchema({
		models: {},
		providers: {},
		harnesses: {},
		...overrides,
	} as never) as Config;
}

const catalog: Record<string, ModelConfig> = {
	"gpt-reviewer": {
		adapter: "omp",
		harness: "reviewer",
		model: "gpt-6.1-sol",
		reasoningEffort: "high",
	},
	"native-worker": { adapter: "dsh", model: "deepseek-flash" },
	"codex-worker": { adapter: "codex", model: "gpt-6-luna" },
};

function catalogConfig(overrides: Record<string, unknown> = {}): Config {
	return configOf({
		models: catalog,
		harnesses: { reviewer: { adapter: "omp", systemPrompt: "review" } },
		providers: { omp: { enabled: true, allowedModels: ["gpt-6.1-sol"] } },
		...overrides,
	});
}

describe("validateModels", () => {
	it("accepts a catalog whose adapter, harness, and model references resolve", () => {
		expect(() => validateModels(catalogConfig())).not.toThrow();
	});

	it("accepts an entry for a known but disabled adapter", () => {
		const config = catalogConfig();
		expect(config.providers.codex).toBeUndefined();
		expect(() => validateModels(config)).not.toThrow();
	});

	it("rejects an unknown adapter id at config load", () => {
		expect(() =>
			configSchema({ models: { broken: { adapter: "nope", model: "x" } } } as never),
		).toThrow();
	});

	it("rejects an unknown backend adapter with the known ids", () => {
		const config = catalogConfig();
		config.models.broken = { adapter: "nope" as never, model: "x" };
		expect(() => validateModels(config)).toThrow(
			'agentport/model-invalid: model "broken" targets unknown adapter "nope" (known adapters: omp, codex, claude, dsh)',
		);
	});

	it("rejects a harness that is not configured and lists the configured ids", () => {
		const config = catalogConfig({
			models: { broken: { adapter: "omp", harness: "ghost", model: "gpt-6.1-sol" } },
		});
		expect(() => validateModels(config)).toThrow(
			'agentport/harness-unknown: model "broken" names harness "ghost", which is not configured (available: reviewer)',
		);
	});

	it("rejects a harness that targets another adapter", () => {
		const config = catalogConfig({
			models: { broken: { adapter: "codex", harness: "reviewer", model: "gpt-6-luna" } },
		});
		expect(() => validateModels(config)).toThrow(
			'agentport/harness-adapter-mismatch: model "broken" targets adapter "codex", but harness "reviewer" targets "omp"',
		);
	});

	it("rejects a harness on a native dsh entry", () => {
		const config = catalogConfig({
			models: { broken: { adapter: "dsh", harness: "reviewer", model: "deepseek-flash" } },
		});
		expect(() => validateModels(config)).toThrow(
			'agentport/model-invalid: model "broken" targets native dsh, which uses the host preset; remove "harness"',
		);
	});

	it("rejects a product model outside the adapter allowlist", () => {
		const config = catalogConfig({
			models: { broken: { adapter: "omp", model: "not-allowed" } },
		});
		expect(() => validateModels(config)).toThrow(
			'agentport/model-not-allowed: model "broken" uses "not-allowed", which is not allowed for adapter "omp" (allowed: gpt-6.1-sol)',
		);
	});

	it("rejects an empty product model", () => {
		const config = catalogConfig({
			models: { broken: { adapter: "dsh", model: "  " } },
		});
		expect(() => validateModels(config)).toThrow(
			'agentport/model-invalid: model "broken" must declare a non-empty "model"',
		);
	});

	it("rejects a defaultModel outside the catalog", () => {
		const config = catalogConfig({ defaultModel: "ghost" });
		expect(() => validateModels(config)).toThrow(
			'agentport/model-unknown: defaultModel "ghost" is not in Config.models (configured: gpt-reviewer, native-worker, codex-worker)',
		);
	});
});

describe("resolveModel", () => {
	it("resolves a catalog entry into its backend tuple", () => {
		expect(resolveModel("gpt-reviewer", catalogConfig())).toEqual({
			id: "gpt-reviewer",
			adapter: "omp",
			harness: "reviewer",
			model: "gpt-6.1-sol",
			reasoningEffort: "high",
		});
	});

	it("resolves a native dsh entry without a harness", () => {
		expect(resolveModel("native-worker", catalogConfig())).toEqual({
			id: "native-worker",
			adapter: "dsh",
			model: "deepseek-flash",
		});
	});

	it("uses the configured defaultModel when the call omits a model", () => {
		expect(resolveModel(undefined, catalogConfig({ defaultModel: "native-worker" }))).toMatchObject({
			id: "native-worker",
			adapter: "dsh",
		});
	});

	it("requires a model when no default is configured and lists the catalog", () => {
		expect(() => resolveModel(undefined, catalogConfig())).toThrow(
			'agentport/model-unconfigured: agentport_delegate requires "model"; pass one of gpt-reviewer, native-worker, codex-worker or configure Config.defaultModel',
		);
	});

	it("is actionable when no catalog is configured", () => {
		expect(() => resolveModel(undefined, configOf())).toThrow(
			/^agentport\/model-unconfigured: no models are configured; declare Config\.models/,
		);
		expect(() => resolveModel("anything", configOf())).toThrow(/declare Config\.models/);
	});

	it("lists the configured ids for an unknown model", () => {
		expect(() => resolveModel("ghost", catalogConfig())).toThrow(
			'agentport/model-unknown: model "ghost" is not configured (available: gpt-reviewer, native-worker, codex-worker)',
		);
	});

	it("reports the catalog ids in declaration order", () => {
		expect(modelIds(catalogConfig())).toEqual([
			"gpt-reviewer",
			"native-worker",
			"codex-worker",
		]);
	});
});
