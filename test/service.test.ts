import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import { SessionId } from "@deepseek-ai/dsh-session";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentPortService } from "../src/service.ts";
import type { ExternalAdapter, ExternalEvent, ExternalSession } from "../src/types.ts";

const cleanup: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const dir of cleanup.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

let fakeSessionCount = 0;

class FakeSession {
	readonly id = SessionId(`child-${++fakeSessionCount}`);
	readonly header = { createdAt: Date.now(), cwd: "/tmp", version: 4 as const, id: this.id, isSeeded: false };
	readonly events: Array<{ type: string; data: unknown; options?: unknown }> = [];

	append(type: string, data: unknown, options?: unknown): SessionEvent {
		this.events.push({ type, data, options });
		return { seq: this.events.length - 1, type, data } as unknown as SessionEvent;
	}

	snapshotEvents(): readonly SessionEvent[] {
		return this.events.map(
			(event, seq) => ({ seq, type: event.type, data: event.data }) as unknown as SessionEvent,
		);
	}

}

function fakeAdapter(events: ExternalEvent[]): ExternalAdapter {
	const session: ExternalSession = { remoteId: "remote-1", cwd: "/tmp" };
	return {
		id: "fake",
		label: "Fake",
		async available() {
			return true;
		},
		async start() {
			return session;
		},
		async *prompt() {
			for (const event of events) yield event;
		},
		async cancel() {},
		async dispose() {},
	};
}

describe("AgentPortService", () => {
	it("writes a native child transcript for a delegate and a follow-up", async () => {
		const home = await mkdtemp(join(tmpdir(), "agentport-service-"));
		cleanup.push(home);
		vi.stubEnv("DSH_HOME", home);

		const parentSession = new FakeSession();
		const parent = { id: parentSession.id, session: parentSession } as unknown as Agent;
		const childSession = new FakeSession();
		const disposers: Array<() => void> = [];
		const ctx = new Context();
		ctx.provide("sessions", {
			prepare: () => childSession,
			enter: () => () => undefined,
			announce: () => undefined,
		});
		ctx.provide("sessionPersistence", {
			async create() {
				return { async close() {}, async flush() {} };
			},
		});
		ctx.provide("agents", {
			register: () => {
				disposers.push(() => undefined);
				return () => undefined;
			},
		});

		const adapter = fakeAdapter([
			{ kind: "text_delta", text: "hello" },
			{ kind: "tool_start", id: "tool-1", name: "bash", input: { command: "echo hi" } },
			{ kind: "tool_end", id: "tool-1", output: "hi", isError: false },
			{ kind: "turn_end", stopReason: "end_turn" },
		]);

		const service = new AgentPortService(
			ctx,
			4,
			new Map([["fake", adapter]]),
			() => ({ command: "fake", args: [], env: {} }),
		);
		await service.init();
		const frames: Array<{ type?: string }> = [];
		const started = await service.start({
			adapter,
			runtime: { command: "fake", args: [], env: {} },
			parent,
			task: "say hello",
			label: "fake task",
		});
		const child = service.get(started.childId);
		expect(child).toBeDefined();
		child!.agent.ctx.on("agent/assistant-stream", (payload) => {
			frames.push(payload.frame as { type?: string });
		});
		await child!.agent.whenIdle();

		const types = childSession.events.map((event) => event.type);
		expect(types).toContain("turn/start");
		expect(types).toContain("user/message");
		expect(types).toContain("step/start");
		expect(types).toContain("tool/call");
		expect(types).toContain("tool/result");
		expect(types).toContain("assistant/message");
		expect(types).toContain("step/end");
		expect(types).toContain("turn/end");
		expect(parentSession.events.map((event) => event.type)).toContain("subagent/catalog");
		expect(frames.map((frame) => frame.type)).toEqual(
			expect.arrayContaining(["start", "chunk", "end"]),
		);
		const assistant = childSession.events.find((event) => event.type === "assistant/message");
		expect(assistant?.data).toMatchObject({ stream: expect.any(Array) });

		const first = await service.wait(parent, started.childId, 1_000);
		expect(first.settled).toBe(true);
		expect(first.output).toBe("hello");

		await service.send(parent, started.childId, [{ type: "text", text: "again" }]);
		await child!.agent.whenIdle();
		const turns = childSession.events.filter((event) => event.type === "turn/start");
		expect(turns).toHaveLength(2);
		expect(disposers).toHaveLength(1);
	});
});
