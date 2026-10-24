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
	resolveProviderOptions,
	type Config as AgentPortConfig,
} from "./config.ts";
import { applyRunOptions, harnessRuntime, resolveHarness, validateHarnesses } from "./harness.ts";
import { modelIds, resolveModel, validateModels } from "./models.ts";
import { externalListRow, nativeListRow, type AgentPortListRow } from "./rows.ts";
import { AgentPortRegistry } from "./registry.ts";
import { installCatalogBridge } from "./catalog.ts";
import { installComposerBridge } from "./composer.ts";
import { NativeChildren, type NativeMode } from "./native.ts";
import { AgentPortProvider } from "./provider.ts";
import { buildPrompt } from "./prompt.ts";
import { AgentPortService } from "./service.ts";
import type {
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
	validateModels(resolved);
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

	const availableAdapters = [...adapters.keys(), "dsh"];
	const runtimeFor = (id: string, harnessId?: string) => {
		const base = resolveProviderOptions(id, resolved);
		if (harnessId === undefined) return base;
		const harness = resolveHarness(harnessId, id, resolved);
		if (harness === undefined) return base;
		const adapter = adapters.get(id);
		if (adapter === undefined) {
			throw new Error(
				`agentport/adapter-unavailable: adapter "${id}" is not available (available: ${availableAdapters.join(", ")})`,
			);
		}
		const runtime = harnessRuntime(harnessId, harness, adapter, base);
		const allowed = resolved.providers[id]?.allowedModels;
		if (harness.model !== undefined && allowed !== undefined && !allowed.includes(harness.model)) {
			throw new Error(
				`agentport/model-not-allowed: harness "${harnessId}" model "${harness.model}" is not allowed for adapter "${id}" (allowed: ${allowed.join(", ")})`,
			);
		}
		return runtime;
	};
	const harnessIds = Object.keys(resolved.harnesses);
	const capacityHint = (): string =>
		`configured adapters: ${availableAdapters.join(", ")}; harnesses: ${harnessIds.length === 0 ? "none" : harnessIds.join(", ")}`;
	const service = new AgentPortService(
		ctx,
		resolved.maxConcurrent,
		adapters,
		runtimeFor,
		new AgentPortRegistry(),
		resolved.idleTimeoutMs,
		capacityHint,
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

	const configuredModelIds = modelIds(resolved);
	const delegateDescription = [
		"Start an external or native in-process agent as a DSH child. The backend (adapter, harness, product model, reasoning effort) is fixed by the deployment's model catalog; a caller selects a model id and never an adapter or harness.",
		configuredModelIds.length === 0
			? "No models are configured, so calls fail until Config.models names at least one model."
			: `Configured models: ${configuredModelIds.join(", ")}.${
					resolved.defaultModel === undefined
						? " Pass a model id explicitly; Config.defaultModel is not set."
						: ` Defaults to "${resolved.defaultModel}".`
				}`,
		"External children keep live transcripts and AgentPort follow-up; native dsh children use the host spawn/fork semantics.",
	].join(" ");
	const delegate = ctx.tools.register(
		defineTool({
			name: "agentport_delegate",
			description: delegateDescription,
			parameters: {
				model: {
					type: "string",
					description:
						"Configured model id; its catalog entry pins the backend adapter, harness, product model, and reasoning effort. Omit only when Config.defaultModel is set.",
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
					description:
						"Native dsh mode: spawn (fresh) or fork (parent context). Default spawn; valid only for a model whose backend is dsh.",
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
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						childId: { type: "string", required: true },
						model: { type: "string", required: true },
						backend: { type: "string", required: true },
						resolvedModel: { type: "string", required: true },
						reasoningEffort: { type: "string" },
						mode: { type: "string", required: true },
						remoteId: { type: "string" },
					},
				},
				render: (_args, value) => [
					{
						type: "text",
						text: `started ${value.backend} subagent ${value.childId} (model ${value.model} -> ${value.resolvedModel}${
							value.reasoningEffort === undefined ? "" : `, effort ${value.reasoningEffort}`
						})`,
					},
				],
			},
			async execute(args, exec) {
				const parent = requireAgent(exec.agent);
				const selected = resolveModel(args.model, resolved);
				const effort =
					selected.reasoningEffort === undefined
						? {}
						: { reasoningEffort: selected.reasoningEffort };
				const user = args.prompt?.user ?? args.task;
				if (
					user === undefined ||
					(typeof user === "string" ? user.trim() === "" : user.length === 0)
				) {
					throw new Error("agentport/prompt-invalid: task or prompt.user is required");
				}
				const content = await buildPrompt(ctx, user, args.images, exec.signal);
				const label = (args.description ?? `${selected.adapter} task`).trim();
				if (label === "") throw new Error("agentport/label-invalid: child label must not be empty");

				if (selected.adapter === "dsh") {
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
						{ model: selected.model, ...effort },
					);
					return {
						childId: started.childId,
						model: selected.id,
						backend: "dsh",
						resolvedModel: selected.model,
						...effort,
						mode,
						remoteId: started.childId,
					};
				}

				if (args.mode !== undefined) {
					throw new Error(
						`agentport/unsupported-adapter: mode is only valid for native dsh children; model "${selected.id}" resolves to adapter "${selected.adapter}"`,
					);
				}
				const adapter = adapters.get(selected.adapter);
				if (adapter === undefined) {
					throw new Error(
						`agentport/adapter-unavailable: model "${selected.id}" targets adapter "${selected.adapter}", which is not available (available: ${availableAdapters.join(", ")})`,
					);
				}
				const baseRuntime = runtimeFor(adapter.id, selected.harness);
				const overrides: AgentPortRunOptions = {
					...(selected.harness === undefined ? {} : { harness: selected.harness }),
					...(args.prompt?.system === undefined ? {} : { systemPrompt: args.prompt.system }),
					...(args.prompt?.appendSystem === undefined
						? {}
						: { appendSystemPrompt: args.prompt.appendSystem }),
					...(args.skills === undefined ? {} : { skills: args.skills }),
					...(args.tools === undefined ? {} : { tools: args.tools }),
					model: selected.model,
					...effort,
				};
				const runtime = applyRunOptions(
					selected.harness ?? selected.id,
					overrides,
					adapter,
					baseRuntime,
				);
				const runOptions = runOptionsFromRuntime(runtime, selected.harness, label);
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
					model: selected.id,
					backend: adapter.id,
					resolvedModel: selected.model,
					...effort,
					mode: "external",
					remoteId: record?.remoteId ?? activation.childId,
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

	const release = ctx.tools.register(
		defineTool({
			name: "agentport_release",
			description:
				"Stop a child's resident product process now and free its capacity slot. The durable child, its transcript, and its terminal fact stay; agentport_send cold-resumes it. A child with an active turn is released when that turn settles.",
			parameters: {
				childId: { type: "string", required: true, description: "Child session id." },
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						childId: { type: "string", required: true },
						released: { type: "boolean", required: true },
						state: { type: "string", required: true },
					},
				},
				render: (_args, value) => [
					{
						type: "text",
						text: `${value.childId}: ${value.state}${value.released ? " (process stopped)" : ""}`,
					},
				],
			},
			async execute(args, exec) {
				const parent = requireAgent(exec.agent);
				const result = await service.release(parent, args.childId);
				return { childId: args.childId, ...result };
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
							residency: { type: "string", required: true },
							model: { type: "string" },
							reasoningEffort: { type: "string" },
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
			release();
			list();
		},
		"agentport: tools",
	);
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
): Promise<AgentPortListRow[]> {
	const records = service.list(parent);
	const seen = new Set(records.map((record) => record.childId));
	const external = records.map((record) => {
		const live = service.get(record.childId);
		const agent = ctx.agents.get(SessionId(record.childId));
		const status = agent?.status ?? (live?.published === true ? "idle" : "inactive");
		return externalListRow(record, live === undefined ? "released" : "live", status);
	});
	const catalog = await native.catalog(parent);
	const nativeRows = catalog
		.filter((entry) => !seen.has(entry.id))
		.map((entry) => {
			const agent = ctx.agents.get(SessionId(entry.id));
			const record = native.record(entry.id);
			return nativeListRow(entry, {
				status: agent?.status ?? "inactive",
				cwd: agent?.session.header.cwd ?? "",
				...(record?.model === undefined ? {} : { model: record.model }),
				...(record?.reasoningEffort === undefined
					? {}
					: { reasoningEffort: record.reasoningEffort }),
			});
		});
	return [...external, ...nativeRows];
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
