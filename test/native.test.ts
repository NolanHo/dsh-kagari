import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { SubagentActivation, SubagentCatalogEntry } from "@deepseek-ai/dsh-subagent";
import { SessionId } from "@deepseek-ai/dsh-session";
import { describe, expect, it, vi } from "vitest";
import { NativeChildren } from "../src/native.ts";

const parentId = SessionId("parent-1");
const childId = SessionId("native-1");
const parent = {
	id: parentId,
	session: {
		header: { cwd: "/tmp" },
		snapshotEvents: () => [{ type: "turn/end" }],
	},
} as unknown as Agent;

function mockContext() {
	let started: unknown;
	const activation: SubagentActivation = {
		childId,
		result: Promise.resolve({
			output: [{ type: "text", text: "native answer" }],
			stopReason: "completed",
		}),
		dispose: vi.fn(async () => undefined),
	};
	const subagents = {
		getProvider: vi.fn(() => ({ name: "spawn" })),
		startActivation: vi.fn(async (spec: unknown) => {
			started = spec;
			return activation;
		}),
		sendMessage: vi.fn(async () => "message-1"),
		interrupt: vi.fn(),
		listChildren: vi.fn(async (): Promise<readonly SubagentCatalogEntry[]> => [
			{ id: childId, createdAt: 1, mode: "continuable", label: "native task" },
		]),
	};
	const agents = { get: vi.fn((): unknown => undefined) };
	const ctx = new Context();
	ctx.provide("subagents", subagents as never);
	ctx.provide("agents", agents as never);
	return { ctx, subagents, agents, activation, started: () => started };
}

describe("NativeChildren", () => {
	it("starts through the host provider with cwd and model options", async () => {
		const { ctx, subagents, started } = mockContext();
		const native = new NativeChildren(ctx);
		const signal = new AbortController().signal;

		const result = await native.start(
			parent,
			"spawn",
			[{ type: "text", text: "do work" }],
			"work",
			"/tmp/project",
			signal,
			{ model: "native-model", reasoningEffort: "high" },
		);

		expect(result).toEqual({ childId, mode: "spawn", provider: "spawn" });
		expect(subagents.startActivation).toHaveBeenCalledOnce();
		expect(started()).toMatchObject({
			provider: "spawn",
			label: "work",
			delivery: "parent",
			signal,
			request: {
				parent,
				prompt: [{ type: "text", text: "do work" }],
				cwd: "/tmp/project",
				agentOptions: { model: "native-model", reasoningEffort: "high" },
			},
		});
		expect(native.record(childId)?.mode).toBe("continuable");
	});

	it("waits for a follow-up turn instead of replaying the first result", async () => {
		const { ctx, agents, activation } = mockContext();
		const native = new NativeChildren(ctx);
		await native.start(parent, "spawn", [{ type: "text", text: "work" }], "work", undefined, new AbortController().signal);
		await expect(native.wait(parent, childId, 1_000)).resolves.toMatchObject({ output: "native answer" });
		await native.send(parent, childId, [{ type: "text", text: "again" }], new AbortController().signal);
		const live = {
			session: {
				header: { parentSession: parentId },
				snapshotEvents: () => [
					{ type: "assistant/message", data: { message: { content: [{ type: "text", text: "second answer" }] } } },
				],
			},
			status: "idle",
			whenIdle: async () => undefined,
		};
		agents.get.mockReturnValue(live);
		await expect(native.wait(parent, childId, 1_000)).resolves.toEqual({
			settled: true,
			output: "second answer",
		});
		expect(activation.dispose).not.toHaveBeenCalled();
	});

	it("routes wait, send, interrupt and catalog through the host", async () => {
		const { ctx, subagents, activation } = mockContext();
		const native = new NativeChildren(ctx);
		await native.start(parent, "fork", [{ type: "text", text: "work" }], "work", undefined, new AbortController().signal);

		await expect(native.wait(parent, childId, 1_000)).resolves.toEqual({
			settled: true,
			output: "native answer",
			stopReason: "completed",
		});
		await native.send(parent, childId, [{ type: "text", text: "again" }], new AbortController().signal);
		expect(subagents.sendMessage).toHaveBeenCalledWith(
			parent,
			childId,
			[{ type: "text", text: "again" }],
			{ signal: expect.any(AbortSignal) },
		);
		native.interrupt(parent, childId);
		expect(subagents.interrupt).toHaveBeenCalledWith(childId, {
			kind: "ancestor",
			agent: parent,
		});
		await expect(native.catalog(parent)).resolves.toHaveLength(1);
		expect(activation.dispose).not.toHaveBeenCalled();
	});

	it("rejects fork when the parent has no completed turn", async () => {
		const { ctx, subagents } = mockContext();
		const native = new NativeChildren(ctx);
		const bareParent = {
			id: parentId,
			session: {
				header: { cwd: "/tmp" },
				snapshotEvents: () => [],
			},
		} as unknown as Agent;
		await expect(
			native.start(bareParent, "fork", [{ type: "text", text: "work" }], "work", undefined, new AbortController().signal),
		).rejects.toThrow("agentport/fork-no-completed-turn");
		expect(subagents.startActivation).not.toHaveBeenCalled();
	});
})
