import { SessionId } from "@deepseek-ai/dsh-session";
import { describe, expect, it } from "vitest";
import { externalListRow, nativeListRow } from "../src/rows.ts";
import type { AgentPortChildRecord } from "../src/types.ts";

const record: AgentPortChildRecord = {
	childId: "child-1",
	parentId: "parent-1",
	adapter: "omp",
	remoteId: "remote-1",
	cwd: "/workspace",
	label: "review",
	createdAt: 1,
	mode: "continuable",
	harness: "reviewer",
	model: "gpt-6.1-sol",
	reasoningEffort: "high",
	terminal: {
		childId: "child-1",
		sessionId: "remote-1",
		outcome: "success",
		stopReason: "completed",
		output: "done",
		turn: 1,
		usage: { inputTokens: 7, outputTokens: 11 },
		wallClockMs: 5,
	},
};

describe("externalListRow", () => {
	it("carries residency, model, and effort for a live child", () => {
		expect(externalListRow(record, "live", "idle")).toMatchObject({
			childId: "child-1",
			source: "external",
			mode: "continuable",
			adapter: "omp",
			remoteId: "remote-1",
			harness: "reviewer",
			residency: "live",
			model: "gpt-6.1-sol",
			reasoningEffort: "high",
			label: "review",
			cwd: "/workspace",
			status: "idle",
			terminal: { output: "done", usage: { inputTokens: 7, outputTokens: 11 } },
		});
	});

	it("reports a released child that keeps its terminal fact", () => {
		const row = externalListRow(record, "released", "inactive");
		expect(row.residency).toBe("released");
		expect(row.status).toBe("inactive");
		expect(row.terminal?.output).toBe("done");
	});

	it("omits model, harness, and terminal when the record predates them", () => {
		const row = externalListRow(
			{
				childId: "child-2",
				parentId: "parent-1",
				adapter: "omp",
				remoteId: "remote-2",
				cwd: "/workspace",
				label: "old child",
				createdAt: 2,
			},
			"released",
			"inactive",
		);
		expect(row).not.toHaveProperty("model");
		expect(row).not.toHaveProperty("harness");
		expect(row).not.toHaveProperty("terminal");
		expect(row.mode).toBe("continuable");
	});
});

describe("nativeListRow", () => {
	const entry = {
		id: SessionId("native-1"),
		createdAt: 1,
		mode: "continuable" as const,
		label: "native task",
	};

	it("reports live residency and the native dsh backend", () => {
		expect(
			nativeListRow(entry, {
				status: "running",
				cwd: "/tmp",
				model: "deepseek-flash",
				reasoningEffort: "max",
			}),
		).toMatchObject({
			childId: "native-1",
			source: "native",
			mode: "continuable",
			adapter: "dsh",
			remoteId: "native-1",
			residency: "live",
			model: "deepseek-flash",
			reasoningEffort: "max",
			label: "native task",
			cwd: "/tmp",
			status: "running",
		});
	});

	it("omits an unrecorded model selection", () => {
		const row = nativeListRow(
			{ id: SessionId("native-2"), createdAt: 2, mode: "one-shot" },
			{ status: "inactive", cwd: "" },
		);
		expect(row.model).toBeUndefined();
		expect(row.reasoningEffort).toBeUndefined();
		expect(row.label).toBe("native task");
		expect(row.residency).toBe("live");
	});
});
