import { describe, expect, it } from "vitest";
import { ompHarnessArgs } from "../src/adapters/omp.ts";

describe("OMP launch arguments", () => {
	it("passes the configured model and harness channels", () => {
		const args = ompHarnessArgs({
			command: "omp",
			args: ["--mode", "rpc"],
			env: {},
			model: "gpt-6.1-sol",
			reasoningEffort: "high",
			systemPrompt: "system",
			appendSystemPrompt: "append",
		});
		expect(args).toEqual(
			expect.arrayContaining([
				"--model=gpt-6.1-sol",
				"--thinking=high",
				"--system-prompt=system",
				"--append-system-prompt=append",
			]),
		);
	});
});
