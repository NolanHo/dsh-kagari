import { describe, expect, it } from "vitest";
import type { Config, HarnessConfig } from "../src/config.ts";
import {
	applyRunOptions,
	harnessRuntime,
	resolveHarness,
	validateHarnesses,
} from "../src/harness.ts";
import type { ExternalAdapter, ProviderRuntimeOptions } from "../src/types.ts";

const adapter: ExternalAdapter = {
	id: "omp",
	label: "OMP",
	async available() {
		return true;
	},
	async start() {
		return { remoteId: "remote", cwd: "/tmp" };
	},
	async *prompt() {},
	async cancel() {},
	async dispose() {},
};

const base: ProviderRuntimeOptions = { command: "omp", args: [], env: {} };

describe("harnessRuntime", () => {
	it("maps every supported OMP field into an immutable run runtime", () => {
		const harness: HarnessConfig = {
			adapter: "omp",
			systemPrompt: "system",
			appendSystemPrompt: "append",
			persona: "persona",
			skills: ["git"],
			tools: ["read"],
			model: "model-a",
			reasoningEffort: "high",
		};
		const runtime = harnessRuntime("reviewer", harness, adapter, base);
		expect(runtime).toMatchObject({
			systemPrompt: "system",
			appendSystemPrompt: "append",
			persona: "persona",
			skills: ["git"],
			tools: ["read"],
			model: "model-a",
			reasoningEffort: "high",
		});
		expect(runtime).not.toBe(base);
	});


	it("applies inline runtime overrides over a harness base", () => {
		const runtime = applyRunOptions(
			"inline",
			{ systemPrompt: "inline", skills: ["a"], tools: ["b"], reasoningEffort: "low" },
			adapter,
			{ ...base, systemPrompt: "harness", model: "base-model" },
		);
		expect(runtime).toMatchObject({
			systemPrompt: "inline",
			skills: ["a"],
			tools: ["b"],
			reasoningEffort: "low",
			model: "base-model",
		});
	});
	it("rejects unsupported fields, adapter mismatch, and empty prompts", () => {
		expect(() =>
			harnessRuntime("codex-review", { adapter: "codex", skills: ["git"] }, { ...adapter, id: "codex" }, base),
		).toThrow("agentport/harness-unsupported");
		expect(() =>
			harnessRuntime("mismatch", { adapter: "claude" }, adapter, base),
		).toThrow("agentport/harness-adapter-mismatch");
		expect(() =>
			harnessRuntime("empty", { adapter: "omp", systemPrompt: "  " }, adapter, base),
		).toThrow("agentport/harness-unsupported");
	});
});

describe("validateHarnesses", () => {
	const empty: Config = {
		idleTimeoutMs: 1,
		maxConcurrent: 1,
		permission: "reject",
		providers: {},
		harnesses: {},
		models: {},
	};

	it("rejects a harness without an adapter", () => {
		expect(() =>
			validateHarnesses({ ...empty, harnesses: { broken: {} as HarnessConfig } }),
		).toThrow("agentport/harness-unsupported");
	});
});

describe("resolveHarness", () => {
	const config: Config = {
		idleTimeoutMs: 1,
		maxConcurrent: 1,
		permission: "reject",
		providers: {},
		harnesses: {
			reviewer: { adapter: "omp", systemPrompt: "review" },
			coder: { adapter: "codex" },
		},
		models: {},
	};

	it("selects no harness when none was requested", () => {
		expect(resolveHarness(undefined, "omp", config)).toBeUndefined();
	});

	it("resolves a harness that targets the running adapter", () => {
		expect(resolveHarness("reviewer", "omp", config)).toEqual({
			adapter: "omp",
			systemPrompt: "review",
		});
	});

	it("lists the configured harness ids for an unknown harness", () => {
		expect(() => resolveHarness("ghost", "omp", config)).toThrow(
			'agentport/harness-unknown: harness "ghost" is not configured (available: reviewer, coder)',
		);
		expect(() => resolveHarness("ghost", "omp", { ...config, harnesses: {} })).toThrow(
			"(available: none)",
		);
	});

	it("rejects a harness that targets another adapter", () => {
		expect(() => resolveHarness("coder", "omp", config)).toThrow(
			'agentport/harness-adapter-mismatch: harness "coder" targets "codex", not "omp"',
		);
	});
});
