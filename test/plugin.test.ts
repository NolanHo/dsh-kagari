import { Context } from "@deepseek-ai/cordis";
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
		const ctx = new Context();
		ctx.provide("tools", {
			register(definition: { name: string }) {
				registered.push(definition.name);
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
		});

		expect(registered).toEqual([
			"agentport_delegate",
			"agentport_send",
			"agentport_wait",
			"agentport_interrupt",
			"agentport_list",
		]);
	});
});
