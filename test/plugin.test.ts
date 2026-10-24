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

interface CapturedTool {
	readonly description?: string;
	readonly parameters?: {
		readonly properties?: Record<string, { readonly enum?: readonly string[] }>;
	};
	execute(args: unknown, exec: unknown): Promise<Record<string, unknown>>;
}

interface Mounted {
	readonly tools: Map<string, CapturedTool>;
	readonly registered: string[];
}

async function mount(overrides: Record<string, unknown> = {}): Promise<Mounted> {
	const home = await mkdtemp(join(tmpdir(), "agentport-plugin-"));
	cleanup.push(home);
	vi.stubEnv("DSH_HOME", home);
	const tools = new Map<string, CapturedTool>();
	const registered: string[] = [];
	const childId = SessionId("native-child");
	const activation = {
		childId,
		result: Promise.resolve({
			output: [{ type: "text", text: "native result" }],
			stopReason: "completed",
		}),
		dispose: async () => undefined,
	};
	const subagents = {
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
		getProvider(name: string) {
			return name === "spawn" ? { name } : undefined;
		},
		async startActivation() {
			return activation;
		},
		async listChildren() {
			return [{ id: childId, createdAt: 1, mode: "continuable", label: "native task" }];
		},
	};
	const ctx = new Context();
	ctx.provide("tools", {
		register(definition: { name: string }) {
			registered.push(definition.name);
			tools.set(definition.name, definition as never);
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
		models: {},
		...overrides,
	} as never);
	return { tools, registered };
}

const parent = {
	id: SessionId("parent"),
	session: { header: { cwd: "/tmp" } },
} as unknown as Agent;
const exec = { agent: parent, signal: new AbortController().signal };

describe("agentport plugin", () => {
	it("registers a model-only delegate surface beside the release tool", async () => {
		const { tools, registered } = await mount({
			models: {
				"gpt-review": { adapter: "omp", model: "gpt-6.1-sol" },
				native: { adapter: "dsh", model: "deepseek-flash" },
			},
			defaultModel: "native",
		});

		expect(registered).toEqual([
			"agentport_delegate",
			"agentport_send",
			"agentport_wait",
			"agentport_interrupt",
			"agentport_release",
			"agentport_list",
		]);
		const delegate = tools.get("agentport_delegate")!;
		const properties = delegate.parameters?.properties ?? {};
		expect(properties).toHaveProperty("model");
		expect(properties).toHaveProperty("mode");
		expect(properties).not.toHaveProperty("adapter");
		expect(properties).not.toHaveProperty("harness");
		expect(properties).not.toHaveProperty("reasoningEffort");
		expect(delegate.description).toContain("Configured models: gpt-review, native.");
		expect(delegate.description).toContain('Defaults to "native".');
		expect(delegate.description).toContain("never an adapter or harness");
	});

	it("routes a native delegate by model id and lists residency, model, and effort", async () => {
		const { tools } = await mount({
			models: {
				native: { adapter: "dsh", model: "deepseek-flash", reasoningEffort: "high" },
			},
			defaultModel: "native",
		});
		const delegate = tools.get("agentport_delegate")!;
		await expect(delegate.execute({ model: "native", task: "work" }, exec)).resolves.toMatchObject({
			childId: "native-child",
			model: "native",
			backend: "dsh",
			resolvedModel: "deepseek-flash",
			reasoningEffort: "high",
			mode: "spawn",
			remoteId: "native-child",
		});
		// defaultModel supplies the id when the call omits model.
		await expect(delegate.execute({ task: "work" }, exec)).resolves.toMatchObject({
			model: "native",
			backend: "dsh",
			resolvedModel: "deepseek-flash",
		});
		await expect(tools.get("agentport_list")!.execute({}, exec)).resolves.toEqual([
			expect.objectContaining({
				childId: "native-child",
				source: "native",
				mode: "continuable",
				adapter: "dsh",
				residency: "live",
				model: "deepseek-flash",
				reasoningEffort: "high",
			}),
		]);
		await expect(
			delegate.execute({ model: "native", task: "x", prompt: { system: "system" } }, exec),
		).rejects.toThrow("agentport/prompt-unsupported");
		await expect(
			tools.get("agentport_wait")!.execute({ childId: "native-child" }, exec),
		).resolves.toMatchObject({
			childId: "native-child",
			settled: true,
			output: "native result",
		});
	});

	it("lists configured models on an unknown model and requires one without a default", async () => {
		const { tools } = await mount({
			models: { "gpt-review": { adapter: "omp", model: "gpt-6.1-sol" } },
		});
		const delegate = tools.get("agentport_delegate")!;
		await expect(delegate.execute({ model: "ghost", task: "work" }, exec)).rejects.toThrow(
			'agentport/model-unknown: model "ghost" is not configured (available: gpt-review)',
		);
		await expect(delegate.execute({ task: "work" }, exec)).rejects.toThrow(
			/agentport\/model-unconfigured: agentport_delegate requires "model"; pass one of gpt-review/,
		);
	});

	it("is actionable when no model catalog is configured", async () => {
		const { tools } = await mount();
		const delegate = tools.get("agentport_delegate")!;
		await expect(delegate.execute({ task: "work" }, exec)).rejects.toThrow(
			/no models are configured; declare Config\.models/,
		);
		expect(tools.get("agentport_delegate")?.description).toContain(
			"No models are configured, so calls fail",
		);
	});

	it("reports available backends and keeps mode native-only", async () => {
		const { tools } = await mount({
			models: {
				native: { adapter: "dsh", model: "deepseek-flash" },
				"codex-worker": { adapter: "codex", model: "gpt-6-luna" },
			},
		});
		const delegate = tools.get("agentport_delegate")!;
		await expect(
			delegate.execute({ model: "codex-worker", task: "work" }, exec),
		).rejects.toThrow(
			/agentport\/adapter-unavailable: model "codex-worker" targets adapter "codex", which is not available \(available: .*dsh\)/,
		);
		await expect(
			delegate.execute({ model: "codex-worker", mode: "spawn", task: "work" }, exec),
		).rejects.toThrow(
			'agentport/unsupported-adapter: mode is only valid for native dsh children; model "codex-worker" resolves to adapter "codex"',
		);
	});

	it("reports release as a no-op for a child AgentPort does not own", async () => {
		const { tools } = await mount();
		await expect(
			tools.get("agentport_release")!.execute({ childId: "native-child" }, exec),
		).resolves.toEqual({ childId: "native-child", released: false, state: "native" });
	});
});
