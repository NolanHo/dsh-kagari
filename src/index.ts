import type { Context } from "@deepseek-ai/cordis";
import type { Agent, AgentOptions } from "@deepseek-ai/dsh-agent";
import { createUserMessage, type ContentBlock } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { SubagentResult } from "@deepseek-ai/dsh-subagent";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { ClaudeAdapter } from "./adapters/claude.ts";
import { CodexAdapter } from "./adapters/codex.ts";
import { OmpAdapter } from "./adapters/omp.ts";
import {
	adapterEnabled,
	Config,
	configuredProviderIds,
	defaultAdapter,
	resolveProviderOptions,
	type Config as AgentPortConfig,
	type HarnessConfig,
} from "./config.ts";
import { applyRunOptions, harnessRuntime, validateHarnesses } from "./harness.ts";
import { AgentPortRegistry } from "./registry.ts";
import { installCatalogBridge } from "./catalog.ts";
import { installComposerBridge } from "./composer.ts";
import { NativeChildren, type NativeMode } from "./native.ts";
import { AgentPortProvider } from "./provider.ts";
import { buildPrompt } from "./prompt.ts";
import { AgentPortService } from "./service.ts";
import type {
	AgentPortChildRecord,
	AgentPortRunOptions,
	ExternalAdapter,
	ProviderRuntimeOptions,
} from "./types.ts";

export const name = "agentport";
export const inject = ["tools", "sessions", "agents", "sessionPersistence", "subagents", "subprocess", "attachments"];

/**
 * Mount AgentPort: register the external-agent providers and expose one tool
 * surface for external and native in-process children.
 */
export async function apply(ctx: Context, config: AgentPortConfig): Promise<void> {
	const resolved = Config(config) as AgentPortConfig;
	validateHarnesses(resolved);
	const adapters = new Map<string, ExternalAdapter>();
	const configured = new Set(configuredProviderIds(resolved));
	for (const adapter of [new OmpAdapter(ctx), new CodexAdapter(ctx), new ClaudeAdapter(ctx)]) {
		if (!adapterEnabled(adapter.id, resolved)) continue;
		const runtime = resolveProviderOptions(adapter.id, resolved);
		const allowed = resolved.providers[adapter.id]?.allowedModels;
		if (runtime.model !== undefined && allowed !== undefined && !allowed.includes(runtime.model)) {
			throw new Error(
				`agentport/model-not-allowed: configured model "${runtime.model}" is not allowed for adapter "${adapter.id}"`,
			);
		}
		if (await adapter.available(runtime)) {
			adapters.set(adapter.id, adapter);
		} else if (configured.has(adapter.id)) {
			ctx.logger?.warn(
				`agentport: provider "${adapter.id}" is configured but "${runtime.command}" is not executable`,
			);
		}
	}

	const runtimeFor = (id: string, harnessId?: string) => {
		const base = resolveProviderOptions(id, resolved);
		if (harnessId === undefined) return base;
		const harness = resolved.harnesses[harnessId];
		const adapter = adapters.get(id);
		if (harness === undefined) {
			throw new Error(`agentport/harness-unknown: harness "${harnessId}" is not configured`);
		}
		if (adapter === undefined) {
			throw new Error(`agentport/harness-unsupported: adapter "${id}" is not installed`);
		}
		const runtime = harnessRuntime(harnessId, harness, adapter, base);
		const allowed = resolved.providers[id]?.allowedModels;
		if (harness.model !== undefined && allowed !== undefined && !allowed.includes(harness.model)) {
			throw new Error(
				`agentport/model-not-allowed: harness "${harnessId}" model "${harness.model}" is not allowed for adapter "${id}"`,
			);
		}
		return runtime;
	};
	const service = new AgentPortService(
		ctx,
		resolved.maxConcurrent,
		adapters,
		runtimeFor,
		new AgentPortRegistry(),
		resolved.idleTimeoutMs,
	);
	await service.init();
	const native = new NativeChildren(ctx);
	installComposerBridge(ctx, service);
	installCatalogBridge(ctx, service);
	for (const adapter of adapters.values()) {
		const allowedModels = resolved.providers[adapter.id]?.allowedModels;
		ctx.subagents.registerProvider(
			new AgentPortProvider(
				service,
				adapter,
				runtimeFor(adapter.id),
				allowedModels,
				(harnessId) => runtimeFor(adapter.id, harnessId),
			),
		);
	}
	for (const [harnessId, harness] of Object.entries(resolved.harnesses)) {
		if (harness.adapter !== undefined && adapters.has(harness.adapter)) {
			runtimeFor(harness.adapter, harnessId);
		}
	}

	ctx.effect(
		() => () => service.disposeAll(),
		"agentport: dispose children",
	);

	const adapterIds = [...adapters.keys(), "dsh"];
	const configuredDefaultAdapter = defaultAdapter(resolved);
	const delegate = ctx.tools.register(
		defineTool({
			name: "agentport_delegate",
			description:
				"Start an external or native in-process agent as a DSH child. External children keep live transcripts and AgentPort follow-up; dsh children use the host spawn/fork semantics. adapter defaults to the configured default (omp).",
			parameters: {
				adapter: {
					type: "string",
					enum: adapterIds,
					description: `Runtime to start; defaults to "${configuredDefaultAdapter}".`,
				},
				task: {
					type: "string",
					description: "Task text. Use prompt.user when the caller renders explicit prompt channels.",
				},
				prompt: {
					type: "object",
					additionalProperties: false,
					description: "Role-agnostic prompt channels. Inline values override the named harness.",
					properties: {
						system: {
							type: "string",
							description: "Replace the runtime base system prompt.",
						},
						appendSystem: {
							type: "string",
							description: "Append to the system/developer instructions.",
						},
						user: {
							oneOf: [
								{ type: "string", description: "User/task text; takes precedence over task." },
								{
									type: "array",
									items: {
										type: "object",
										additionalProperties: false,
										properties: {
											type: { type: "string", enum: ["text"], required: true },
											text: { type: "string", required: true },
										},
									},
									description: "Text content blocks; takes precedence over task.",
								},
							],
						},
					},
				},
				mode: {
					type: "string",
					description: "Native dsh mode: spawn (fresh) or fork (parent context). Default spawn.",
					enum: ["spawn", "fork"],
				},
				description: {
					type: "string",
					description: "Short display label for the child conversation.",
				},
				cwd: {
					type: "string",
					description: "Absolute working directory; defaults to the parent session cwd.",
				},
				images: {
					type: "array",
					items: { type: "string" },
					description: "Absolute image paths to include in the initial prompt.",
				},
				model: {
					type: "string",
					description: "Provider model id; requires an adapter allowlist.",
				},
				reasoningEffort: {
					type: "string",
					description: "Per-call reasoning effort override.",
				},
				skills: {
					type: "array",
					items: { type: "string" },
					description: "Per-call skills override for adapters that support it.",
				},
				tools: {
					type: "array",
					items: { type: "string" },
					description: "Per-call tool allowlist override for adapters that support it.",
				},
				harness: {
					type: "string",
					description: "Configured external harness id; inline channels override it. Native dsh uses its own preset.",
				},
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						childId: { type: "string", required: true },
						adapter: { type: "string", required: true },
						mode: { type: "string", required: true },
						remoteId: { type: "string" },
						harness: { type: "string" },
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
				const user = args.prompt?.user ?? args.task;
				if (
					user === undefined ||
					(typeof user === "string" ? user.trim() === "" : user.length === 0)
				) {
					throw new Error("agentport/prompt-invalid: task or prompt.user is required");
				}
				const content = await buildPrompt(ctx, user, args.images, exec.signal);
				const adapterId = args.adapter ?? configuredDefaultAdapter;
				if (!adapterIds.includes(adapterId)) {
					throw new Error(
						`agentport/adapter-unavailable: default or requested adapter "${adapterId}" is not enabled`,
					);
				}
				const label = (args.description ?? `${adapterId} task`).trim();
				if (label === "") throw new Error("agentport/label-invalid: child label must not be empty");

				if (adapterId === "dsh") {
					if (args.harness !== undefined) {
						throw new Error(
							"agentport/harness-unsupported: native dsh children use the host preset, not an AgentPort harness",
						);
					}
					if (args.prompt?.system !== undefined || args.prompt?.appendSystem !== undefined) {
						throw new Error(
							"agentport/prompt-unsupported: native dsh has no start-time system/appendSystem channel",
						);
					}
					if (args.skills !== undefined || args.tools !== undefined) {
						throw new Error(
							"agentport/prompt-unsupported: native dsh has no per-call skills/tools channel",
						);
					}
					const mode = (args.mode ?? "spawn") as NativeMode;
					const started = await native.start(
						parent,
						mode,
						content,
						label,
						args.cwd,
						exec.signal,
						{ model: args.model, reasoningEffort: args.reasoningEffort },
					);
					return {
						childId: started.childId,
						adapter: "dsh",
						mode,
						remoteId: started.childId,
					};
				}

				if (args.mode !== undefined) {
					throw new Error("agentport/unsupported-adapter: mode is only valid for adapter \"dsh\"");
				}
				const adapter = adapters.get(adapterId);
				if (adapter === undefined) {
					throw new Error(`agentport: adapter "${adapterId}" is not installed`);
				}
				resolveHarness(args.harness, adapter.id, resolved);
				const baseRuntime = args.harness === undefined
					? runtimeFor(adapter.id)
					: runtimeFor(adapter.id, args.harness);
				const overrides: AgentPortRunOptions = {
					...(args.harness === undefined ? {} : { harness: args.harness }),
					...(args.prompt?.system === undefined ? {} : { systemPrompt: args.prompt.system }),
					...(args.prompt?.appendSystem === undefined
						? {}
						: { appendSystemPrompt: args.prompt.appendSystem }),
					...(args.skills === undefined ? {} : { skills: args.skills }),
					...(args.tools === undefined ? {} : { tools: args.tools }),
					...(args.model === undefined ? {} : { model: args.model }),
					...(args.reasoningEffort === undefined
						? {}
						: { reasoningEffort: args.reasoningEffort }),
				};
				const runtime = applyRunOptions(args.harness ?? "inline", overrides, adapter, baseRuntime);
				const runOptions = runOptionsFromRuntime(runtime, args.harness, label);
				const activation = await ctx.subagents.startActivation({
					provider: `agentport:${adapter.id}`,
					label,
					signal: exec.signal,
					delivery: "caller",
					request: {
						parent,
						prompt: content,
						...(args.cwd === undefined ? {} : { cwd: args.cwd }),
						agentOptions: { agentport: runOptions } as AgentOptions,
					},
				});
				service.appendCatalog(parent, activation.childId, label);
				void activation.result.then(
					(result) => notifySettlement(parent, activation.childId, result),
					() => undefined,
				);
				const record = service.record(activation.childId);
				return {
					childId: activation.childId,
					adapter: adapter.id,
					mode: "external",
					remoteId: record?.remoteId ?? activation.childId,
					...(args.harness === undefined ? {} : { harness: args.harness }),
				};
			},
		}),
	);

	const send = ctx.tools.register(
		defineTool({
			name: "agentport_send",
			description:
				"Send a follow-up turn to a child. External children use AgentPort; native children use the host continuation manager.",
			parameters: {
				childId: { type: "string", required: true, description: "Child session id." },
				message: { type: "string", required: true, description: "Follow-up prompt." },
				delivery: {
					type: "string",
					enum: ["queue", "steer"],
					description: "Queue a later turn or steer the nearest step. Default queue.",
				},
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
				const record = service.record(args.childId);
				if (record !== undefined) {
					if (record.mode === "one-shot" || !service.owns(args.childId)) {
						throw new Error(
							`agentport/not-continuable: child "${args.childId}" was started as one-shot`,
						);
					}
					await service.send(
						parent,
						args.childId,
						[{ type: "text", text: args.message }],
						args.delivery ?? "queue",
					);
				} else {
					await native.send(
						parent,
						args.childId,
						[{ type: "text", text: args.message }],
						exec.signal,
					);
				}
				return { childId: args.childId, accepted: true };
			},
		}),
	);

	const wait = ctx.tools.register(
		defineTool({
			name: "agentport_wait",
			description:
				"Wait until a child finishes its current queued turns, or until the timeout expires.",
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
						stopReason: { type: "string" },
						label: { type: "string" },
						terminal: {
							type: "object",
							additionalProperties: false,
							properties: {
								childId: { type: "string", required: true },
								sessionId: { type: "string", required: true },
								outcome: { type: "string", required: true },
								stopReason: { type: "string", required: true },
								output: { type: "string", required: true },
								failure: {
									type: "object",
									additionalProperties: false,
									properties: { message: { type: "string", required: true } },
								},
								turn: { type: "integer" },
								usage: { type: "object", additionalProperties: true },
								wallClockMs: { type: "number" },
							},
						},
					},
				},
				render: (_args, value) => [
					{
						type: "text",
						text: JSON.stringify(
							{
								settled: value.settled,
								output: value.output,
								...(value.stopReason === undefined ? {} : { stopReason: value.stopReason }),
								...(value.label === undefined ? {} : { label: value.label }),
								...(value.terminal === undefined ? {} : { terminal: value.terminal }),
							},
							null,
							2,
						),
					},
				],
			},
			async execute(args, exec) {
				const parent = requireAgent(exec.agent);
				const timeoutMs = args.timeoutMs ?? 600_000;
				const record = service.record(args.childId);
				const result =
					record === undefined
						? await native.wait(parent, args.childId, timeoutMs)
						: await service.wait(parent, args.childId, timeoutMs);
				return {
					childId: args.childId,
					...(record === undefined ? {} : { label: record.label }),
					...result,
				};
			},
		}),
	);

	const interrupt = ctx.tools.register(
		defineTool({
			name: "agentport_interrupt",
			description: "Interrupt the active turn of a child.",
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
				const record = service.record(args.childId);
				const interrupted =
					record === undefined
						? (native.interrupt(parent, args.childId), true)
						: service.interrupt(parent, args.childId);
				return { childId: args.childId, interrupted };
			},
		}),
	);

	const list = ctx.tools.register(
		defineTool({
			name: "agentport_list",
			description: "List native and external children visible to the current session.",
			parameters: {},
			output: {
				schema: {
					type: "array",
					items: {
						type: "object",
						additionalProperties: false,
						properties: {
							childId: { type: "string", required: true },
							source: { type: "string", required: true },
							mode: { type: "string", required: true },
							adapter: { type: "string" },
							remoteId: { type: "string" },
							harness: { type: "string" },
							label: { type: "string", required: true },
							cwd: { type: "string", required: true },
							status: { type: "string" },
							terminal: {
								type: "object",
								additionalProperties: false,
								properties: {
									childId: { type: "string", required: true },
									sessionId: { type: "string", required: true },
									outcome: { type: "string", required: true },
									stopReason: { type: "string", required: true },
									output: { type: "string", required: true },
									failure: {
										type: "object",
										additionalProperties: false,
										properties: { message: { type: "string", required: true } },
									},
									turn: { type: "integer" },
									usage: { type: "object", additionalProperties: true },
									wallClockMs: { type: "number" },
								},
							},
						},
					},
				},
				render: (_args, value) => [
					{ type: "text", text: JSON.stringify(value, null, 2) },
				],
			},
			async execute(_args, exec) {
				const parent = requireAgent(exec.agent);
				return await listChildren(ctx, service, native, parent);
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

function resolveHarness(
	id: string | undefined,
	adapterId: string,
	config: AgentPortConfig,
): HarnessConfig | undefined {
	if (id === undefined) return undefined;
	const harness = config.harnesses[id];
	if (harness === undefined) {
		throw new Error(`agentport/harness-unknown: harness "${id}" is not configured`);
	}
	if (harness.adapter !== adapterId) {
		throw new Error(
			`agentport/harness-adapter-mismatch: harness "${id}" targets "${harness.adapter}", not "${adapterId}"`,
		);
	}
	return harness;
}

function runOptionsFromRuntime(
	runtime: ProviderRuntimeOptions,
	harness: string | undefined,
	label: string,
): AgentPortRunOptions {
	return {
		harness: harness,
		label,
		...(runtime.systemPrompt === undefined ? {} : { systemPrompt: runtime.systemPrompt }),
		...(runtime.appendSystemPrompt === undefined
			? {}
			: { appendSystemPrompt: runtime.appendSystemPrompt }),
		...(runtime.persona === undefined ? {} : { persona: runtime.persona }),
		...(runtime.skills === undefined ? {} : { skills: runtime.skills }),
		...(runtime.tools === undefined ? {} : { tools: runtime.tools }),
		...(runtime.model === undefined ? {} : { model: runtime.model }),
		...(runtime.reasoningEffort === undefined
			? {}
			: { reasoningEffort: runtime.reasoningEffort }),
	};
}

async function listChildren(
	ctx: Context,
	service: AgentPortService,
	native: NativeChildren,
	parent: Agent,
): Promise<
	Array<{
		childId: string;
		source: string;
		mode: string;
		adapter?: string;
		remoteId?: string;
		label: string;
		cwd: string;
		status?: string;
	}>
> {
	const records = service.list(parent);
	const seen = new Set(records.map((record) => record.childId));
	const external = records.map((record) => externalRow(ctx, record));
	const catalog = await native.catalog(parent);
	const nativeRows = catalog
		.filter((entry) => !seen.has(entry.id))
		.map((entry) => {
			const agent = ctx.agents.get(SessionId(entry.id));
			return {
				childId: entry.id,
				source: "native",
				mode: entry.mode,
				adapter: "dsh",
				remoteId: entry.id,
				label: entry.label ?? "native task",
				cwd: agent?.session.header.cwd ?? "",
				status: agent?.status ?? "inactive",
			};
		});
	return [...external, ...nativeRows];
}

function externalRow(ctx: Context, record: AgentPortChildRecord) {
	const agent = ctx.agents.get(SessionId(record.childId));
	return {
		childId: record.childId,
		source: "external",
		mode: record.mode ?? "continuable",
		adapter: record.adapter,
		remoteId: record.remoteId,
		...(record.harness === undefined ? {} : { harness: record.harness }),
		...(record.terminal === undefined ? {} : { terminal: record.terminal }),
		label: record.label,
		cwd: record.cwd,
		status: agent?.status ?? "inactive",
	};
}

function notifySettlement(parent: Agent, childId: string, result: SubagentResult): void {
	const output = result.output.flatMap((block) => block.type === "text" && block.text.length > 0 ? [block] : []);
	const summary = `Background subagent ${childId} finished and can receive follow-ups through agentport_send.`;
	const message = createUserMessage({
		content: [
			{ type: "text", text: summary },
			...(output.length === 0
				? []
				: [
						{ type: "text" as const, text: "Its closing message:" },
						...output,
					]),
		],
		source: {
			kind: "subagent-settled",
			form: "notice",
			summary,
			senderSessionId: childId as SessionId,
		},
	});
	if (parent.status === "idle") parent.followup(message);
	else parent.steer(message);
}

function requireAgent(agent: Agent | undefined): Agent {
	if (agent === undefined) {
		throw new Error("agentport: this tool requires an agent caller");
	}
	return agent;
}
