import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { SessionId } from "@deepseek-ai/dsh-session";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apply } from "../src/index.ts";

const cleanup: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const dir of cleanup.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

describe("agentport plugin", () => {
	it("registers the external-agent tools under a host context", async () => {
		const home = await mkdtemp(join(tmpdir(), "agentport-home-"));
		cleanup.push(home);
		vi.stubEnv("DSH_HOME", home);

		const registered: string[] = [];
		let delegateEnum: string[] | undefined;
		const ctx = new Context();
		ctx.provide("tools", {
			register(definition: {
				name: string;
				parameters?: { properties?: { adapter?: { enum?: string[] } } };
			}) {
				registered.push(definition.name);
				if (definition.name === "agentport_delegate") {
					delegateEnum = definition.parameters?.properties?.adapter?.enum;
				}
				return () => undefined;
			},
		});
		ctx.provide("subagents", {
			async prompt() {
				return { messageId: "m" };
			},
			interruptByParent() {
				return { accepted: true };
			},
			async sendMessage() {
				return "message";
			},
			interrupt() {},
			registerProvider() {
				return () => undefined;
			},
		});
		ctx.provide("subprocess", { spawn() { throw new Error("not used"); } });
		ctx.provide("sessions", {});
		ctx.provide("agents", {});

		await apply(ctx, {
			idleTimeoutMs: 600_000,
			maxConcurrent: 8,
			permission: "reject",
			providers: {},
			harnesses: {},
		});

		expect(registered).toEqual([
			"agentport_delegate",
			"agentport_send",
			"agentport_wait",
			"agentport_interrupt",
			"agentport_list",
		]);
		expect(delegateEnum).toContain("dsh");
		expect(delegateEnum).not.toContain("codex");
		expect(delegateEnum).not.toContain("claude");
	});

	it("routes a native dsh delegate and lists the child", async () => {
		const home = await mkdtemp(join(tmpdir(), "agentport-native-home-"));
		cleanup.push(home);
		vi.stubEnv("DSH_HOME", home);
		const definitions = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>();
		const childId = SessionId("native-child");
		const signal = new AbortController().signal;
		const activation = {
			childId,
			result: Promise.resolve({ output: [{ type: "text", text: "native result" }], stopReason: "completed" }),
			dispose: async () => undefined,
		};
		const subagents = {
			async prompt() { return { messageId: "m" }; },
			interruptByParent() { return { accepted: true }; },
			async sendMessage() { return "message"; },
			interrupt() {},
			registerProvider() { return () => undefined; },
			getProvider(name: string) { return name === "spawn" ? { name } : undefined; },
			async startActivation() { return activation; },
			async listChildren() {
				return [{ id: childId, createdAt: 1, mode: "continuable", label: "native task" }];
			},
		};
		const ctx = new Context();
		ctx.provide("tools", {
			register(definition: { name: string }) {
				definitions.set(definition.name, definition as never);
				return () => undefined;
			},
		});
		ctx.provide("subagents", subagents as never);
		ctx.provide("subprocess", { spawn() { throw new Error("not used"); } });
		ctx.provide("sessions", {});
		ctx.provide("agents", { get() { return undefined; } });
		await apply(ctx, {
			idleTimeoutMs: 600_000,
			maxConcurrent: 8,
			permission: "reject",
			providers: {},
			harnesses: {},
		});
		const parent = {
			id: SessionId("parent"),
			session: { header: { cwd: "/tmp" } },
		} as unknown as Agent;
		const exec = { agent: parent, signal };
		const delegate = definitions.get("agentport_delegate")!;
		await expect(delegate.execute({ adapter: "dsh", task: "work" }, exec)).resolves.toMatchObject({
			childId: "native-child",
			adapter: "dsh",
			mode: "spawn",
		});
		const list = definitions.get("agentport_list")!;
		await expect(list.execute({}, exec)).resolves.toEqual([
			expect.objectContaining({ childId: "native-child", source: "native", mode: "continuable" }),
		]);
		await expect(
			delegate.execute({ adapter: "dsh", task: "x", prompt: { system: "system" } }, exec),
		).rejects.toThrow("agentport/prompt-unsupported");
		const wait = definitions.get("agentport_wait")!;
		await expect(wait.execute({ childId: "native-child" }, exec)).resolves.toMatchObject({
			childId: "native-child",
			settled: true,
			output: "native result",
		});
	});
})
