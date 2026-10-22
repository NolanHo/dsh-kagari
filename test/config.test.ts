import { describe, expect, it } from "vitest";
import { Config, adapterEnabled, defaultAdapter, resolveProviderOptions } from "../src/config.ts";

describe("adapter enablement", () => {
	it("enables OMP by default and keeps Codex/Claude opt-in", () => {
		const config = Config({} as never);
		expect(adapterEnabled("omp", config)).toBe(true);
		expect(adapterEnabled("codex", config)).toBe(false);
		expect(adapterEnabled("claude", config)).toBe(false);
		expect(defaultAdapter(config)).toBe("omp");
	});

	it("keeps the adapter launch arguments when the provider omits them", () => {
		const config = Config({
			providers: { omp: { model: "gpt-6.1-sol" } },
		} as never);
		expect(resolveProviderOptions("omp", config).args).toEqual(["--mode", "rpc"]);
	});

	it("selects OMP and its configured model by default", () => {
		const config = Config({
			providers: { omp: { model: "gpt-6.1-sol" } },
		} as never);
		expect(defaultAdapter(config)).toBe("omp");
		expect(resolveProviderOptions("omp", config).model).toBe("gpt-6.1-sol");
	});

	it("honors explicit enable, disable, and default selection", () => {
		const config = Config({
			providers: {
				omp: { enabled: false },
				codex: { enabled: true },
				claude: { enabled: false },
			},
			defaultAdapter: "codex",
		} as never);
		expect(adapterEnabled("omp", config)).toBe(false);
		expect(adapterEnabled("codex", config)).toBe(true);
		expect(adapterEnabled("claude", config)).toBe(false);
		expect(defaultAdapter(config)).toBe("codex");
	});
});
