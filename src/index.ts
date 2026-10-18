import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { ClaudeAdapter } from "./adapters/claude.ts";
import { CodexAdapter } from "./adapters/codex.ts";
import { OmpAdapter } from "./adapters/omp.ts";
import { Config, configuredProviderIds, resolveProviderOptions, type Config as AgentPortConfig } from "./config.ts";
import { AgentPortRegistry } from "./registry.ts";
import { installComposerBridge } from "./composer.ts";
import { AgentPortProvider } from "./provider.ts";
import { AgentPortService } from "./service.ts";
import type { ExternalAdapter } from "./types.ts";

export const name = "agentport";
export const inject = ["tools", "sessions", "agents", "sessionPersistence", "subagents", "subprocess", "attachments"];

/**
 * Mount AgentPort: register the external-agent tools and lazily expose every
 * adapter whose executable is available.
 */
export async function apply(ctx: Context, config: AgentPortConfig): Promise<void> {
	const resolved = Config(config) as AgentPortConfig;
	const adapters = new Map<string, ExternalAdapter>();
	const configured = new Set(configuredProviderIds(resolved));
	for (const adapter of [new OmpAdapter(ctx), new CodexAdapter(ctx), new ClaudeAdapter(ctx)]) {
		const runtime = resolveProviderOptions(adapter.id, resolved);
		if (await adapter.available(runtime)) {
			adapters.set(adapter.id, adapter);
		} else if (configured.has(adapter.id)) {
			ctx.logger?.warn(
				`agentport: provider "${adapter.id}" is configured but "${runtime.command}" is not executable`,
			);
		}
	}

	const runtimeFor = (id: string) => resolveProviderOptions(id, resolved);
	const service = new AgentPortService(
		ctx,
		resolved.maxConcurrent,
		adapters,
		runtimeFor,
		new AgentPortRegistry(),
	);
	await service.init();
	installComposerBridge(ctx, service);
	for (const adapter of adapters.values()) {
		ctx.subagents.registerProvider(
			new AgentPortProvider(service, adapter, runtimeFor(adapter.id)),
		);
	}

	ctx.effect(
		() => () => service.disposeAll(),
		"agentport: dispose children",
	);

	const adapterIds = [...adapters.keys()];
	const delegate = ctx.tools.register(
		defineTool({
			name: "agentport_delegate",
			description:
				"Start an external coding agent (OMP, Codex, or Claude Code) as a native DSH subagent. The child has its own session, live transcript, tool cards, usage, follow-up turns, and interrupt.",
			parameters: {
				adapter: {
					type: "string",
					required: true,
					enum: adapterIds,
					description: "External runtime to start.",
				},
				task: {
					type: "string",
					required: true,
					description: "The complete task or prompt for the external agent.",
				},
				description: {
					type: "string",
					description: "Short display label for the child conversation.",
				},
				cwd: {
					type: "string",
					description: "Absolute working directory; defaults to the parent session cwd.",
				},
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						childId: { type: "string", required: true },
						adapter: { type: "string", required: true },
						remoteId: { type: "string", required: true },
					},
				},
				render: (_args, value) => [
					{
						type: "text",
						text: `started ${value.adapter} subagent ${value.childId}`,
					},
				],
			},
			async execute(args, exec) {
				const parent = requireAgent(exec.agent);
				const adapter = adapters.get(args.adapter);
				if (adapter === undefined) {
					throw new Error(`agentport: adapter "${args.adapter}" is not installed`);
				}
				return await service.start({
					adapter,
					runtime: resolveProviderOptions(adapter.id, resolved),
					parent,
					task: args.task,
					label: args.description ?? `${adapter.label} task`,
					...(args.cwd === undefined ? {} : { cwd: args.cwd }),
				});
			},
		}),
	);

	const send = ctx.tools.register(
		defineTool({
			name: "agentport_send",
			description:
				"Send a follow-up turn to a live AgentPort child. The reply streams into the child's native session.",
			parameters: {
				childId: { type: "string", required: true, description: "Child session id." },
				message: { type: "string", required: true, description: "Follow-up prompt." },
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						childId: { type: "string", required: true },
						accepted: { type: "boolean", required: true },
					},
				},
				render: (_args, value) => [
					{ type: "text", text: value.accepted ? "accepted" : "not accepted" },
				],
			},
			async execute(args, exec) {
				const parent = requireAgent(exec.agent);
				await service.send(parent, args.childId, [
					{ type: "text", text: args.message },
				]);
				return { childId: args.childId, accepted: true };
			},
		}),
	);

	const wait = ctx.tools.register(
		defineTool({
			name: "agentport_wait",
			description:
				"Wait until a live AgentPort child finishes its current queued turns, or until the timeout expires.",
			parameters: {
				childId: { type: "string", required: true, description: "Child session id." },
				timeoutMs: {
					type: "integer",
					description: "Maximum wait in milliseconds; 0 waits indefinitely.",
				},
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						childId: { type: "string", required: true },
						settled: { type: "boolean", required: true },
						output: { type: "string", required: true },
					},
				},
				render: (_args, value) => [
					{
						type: "text",
						text: value.settled
							? value.output === ""
								? "settled"
								: value.output
							: "timed out",
					},
				],
			},
			async execute(args, exec) {
				const parent = requireAgent(exec.agent);
				const result = await service.wait(
					parent,
					args.childId,
					args.timeoutMs ?? 600_000,
				);
				return { childId: args.childId, ...result };
			},
		}),
	);

	const interrupt = ctx.tools.register(
		defineTool({
			name: "agentport_interrupt",
			description: "Interrupt the active turn of a live AgentPort child.",
			parameters: {
				childId: { type: "string", required: true, description: "Child session id." },
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						childId: { type: "string", required: true },
						interrupted: { type: "boolean", required: true },
					},
				},
				render: (_args, value) => [
					{ type: "text", text: value.interrupted ? "interrupted" : "not interrupted" },
				],
			},
			async execute(args, exec) {
				const parent = requireAgent(exec.agent);
				service.interrupt(parent, args.childId);
				return { childId: args.childId, interrupted: true };
			},
		}),
	);

	const list = ctx.tools.register(
		defineTool({
			name: "agentport_list",
			description: "List the AgentPort children owned by the current session.",
			parameters: {},
			output: {
				schema: {
					type: "array",
					items: {
						type: "object",
						additionalProperties: false,
						properties: {
							childId: { type: "string", required: true },
							adapter: { type: "string", required: true },
							remoteId: { type: "string", required: true },
							label: { type: "string", required: true },
							cwd: { type: "string", required: true },
						},
					},
				},
				render: (_args, value) => [
					{ type: "text", text: JSON.stringify(value, null, 2) },
				],
			},
			async execute(_args, exec) {
				const parent = requireAgent(exec.agent);
				return service.list(parent).map((record) => ({
					childId: record.childId,
					adapter: record.adapter,
					remoteId: record.remoteId,
					label: record.label,
					cwd: record.cwd,
				}));
			},
		}),
	);

	ctx.effect(
		() => () => {
			delegate();
			send();
			wait();
			interrupt();
			list();
		},
		"agentport: tools",
	);
}

function requireAgent(agent: Agent | undefined): Agent {
	if (agent === undefined) {
		throw new Error("agentport: this tool requires an agent caller");
	}
	return agent;
}
