import { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { SubagentCatalogEntry } from "@deepseek-ai/dsh-subagent";
import { describe, expect, it, vi } from "vitest";
import { installCatalogBridge } from "../src/catalog.ts";
import type { AgentPortService } from "../src/service.ts";
import type { AgentPortChildRecord, AgentPortTerminalFact } from "../src/types.ts";

const parentId = SessionId("parent");
const nativeId = SessionId("native-child");
const externalId = "external-child";

const terminal: AgentPortTerminalFact = {
	childId: externalId,
	sessionId: "remote-1",
	outcome: "success",
	stopReason: "completed",
	output: "done",
};

function record(): AgentPortChildRecord {
	return {
		childId: externalId,
		parentId,
		adapter: "omp",
		remoteId: "remote-1",
		cwd: "/tmp",
		label: "external task",
		createdAt: 2,
		mode: "continuable",
		terminal,
	};
}

describe("installCatalogBridge", () => {
	it("merges external records with native catalog rows", async () => {
		const nativeRow: SubagentCatalogEntry = {
			id: nativeId,
			createdAt: 1,
			mode: "continuable",
			label: "native task",
		};
		const listChildren = vi.fn(async () => [nativeRow]);
		const ctx = new Context();
		ctx.provide("subagents", { listChildren } as never);
		ctx.provide("agents", {
			get: vi.fn((id: string) => ({
				status: id === externalId ? "running" : "idle",
			})),
		} as never);
		const service = { listByParent: vi.fn(() => [record()]) } as unknown as AgentPortService;

		installCatalogBridge(ctx, service);
		const rows = await ctx.subagents.listChildren(parentId);

		expect(rows).toEqual([
			expect.objectContaining({ id: nativeId, source: "native", status: "idle" }),
			expect.objectContaining({
				id: externalId,
				source: "external",
				adapter: "omp",
				status: "running",
				label: "external task",
				terminal,
			}),
		]);
	});
});
