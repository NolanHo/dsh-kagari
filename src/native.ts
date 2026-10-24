import type { Context } from "@deepseek-ai/cordis";
import type { Agent, AgentOptions } from "@deepseek-ai/dsh-agent";
import type { ContentBlock, MessageId } from "@deepseek-ai/dsh-llm";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type {
	SubagentActivation,
	SubagentCatalogEntry,
	SubagentResult,
	SubagentStopReason,
} from "@deepseek-ai/dsh-subagent";
import { lastAssistantText, textFromBlocks } from "./session-summary.ts";

export type NativeMode = "spawn" | "fork";

export interface NativeChildRecord {
	readonly childId: SessionId;
	readonly parentId: SessionId;
	readonly mode: "continuable";
	readonly provider: string;
	readonly label: string;
	readonly cwd?: string;
	/** Product model the child was started with, when the caller selected one. */
	readonly model?: string;
	/** Reasoning effort the child was started with, when the caller selected one. */
	readonly reasoningEffort?: string;
	readonly activation: SubagentActivation;
	followUps: number;
	lastOutput: string;
}

export interface NativeStartResult {
	readonly childId: string;
	readonly mode: NativeMode;
	readonly provider: string;
}

export interface NativeWaitResult {
	readonly settled: boolean;
	readonly output: string;
	readonly stopReason?: SubagentStopReason;
}

/**
 * Owns the AgentPort-side view of native in-process children. The host
 * continuation manager owns their identity, composition, prompt delivery and
 * teardown; this registry only remembers the activation handle for tools.
 */
export class NativeChildren {
	readonly #ctx: Context;
	readonly #children = new Map<string, NativeChildRecord>();

	constructor(ctx: Context) {
		this.#ctx = ctx;
	}

	async start(
		parent: Agent,
		mode: NativeMode,
		prompt: readonly ContentBlock[],
		label: string,
		cwd: string | undefined,
		signal: AbortSignal,
		options: { readonly model?: string; readonly reasoningEffort?: string } = {},
	): Promise<NativeStartResult> {
		const provider = mode === "fork" ? "fork" : "spawn";
		if (mode === "fork" && !hasCompletedTurn(parent)) {
			throw new Error(
				"agentport/fork-no-completed-turn: fork requires a completed parent turn; use spawn, or put the needed context in the task prompt",
			);
		}
		if (this.#ctx.subagents.getProvider(provider) === undefined) {
			throw new Error(
				`agentport/native-provider-unavailable: host provider "${provider}" is not registered`,
			);
		}
		const activation = await this.#ctx.subagents.startActivation({
			provider,
			label,
			signal,
			delivery: "parent",
			request: {
				parent,
				prompt: [...prompt],
				...(cwd === undefined ? {} : { cwd }),
				...(options.model === undefined && options.reasoningEffort === undefined
					? {}
					: {
							agentOptions: {
								...(options.model === undefined ? {} : { model: options.model }),
								...(options.reasoningEffort === undefined
									? {}
									: { reasoningEffort: options.reasoningEffort as AgentOptions["reasoningEffort"] }),
							},
						}),
			},
		});
		this.#children.set(activation.childId, {
			childId: activation.childId,
			parentId: parent.id,
			mode: "continuable",
			provider,
			label,
			...(cwd === undefined ? {} : { cwd }),
			...(options.model === undefined ? {} : { model: options.model }),
			...(options.reasoningEffort === undefined
				? {}
				: { reasoningEffort: options.reasoningEffort }),
			activation,
			followUps: 0,
			lastOutput: "",
		});
		return { childId: activation.childId, mode, provider };
	}

	record(childId: string): NativeChildRecord | undefined {
		return this.#children.get(childId);
	}

	async send(
		parent: Agent,
		childId: string,
		content: readonly ContentBlock[],
		signal: AbortSignal,
	): Promise<MessageId> {
		const record = this.#children.get(childId);
		const messageId = await this.#ctx.subagents.sendMessage(parent, childId as SessionId, [...content], {
			signal,
		});
		if (record !== undefined) record.followUps += 1;
		return messageId;
	}

	async wait(
		parent: Agent,
		childId: string,
		timeoutMs: number,
	): Promise<NativeWaitResult> {
		const record = this.#children.get(childId);
		if (record !== undefined && record.followUps > 0) {
			const result = await this.#waitForFollowUp(parent, childId, record, timeoutMs);
			if (result.settled) {
				record.followUps -= 1;
				record.lastOutput = result.output;
			}
			return result;
		}
		// A live Agent covers the initial turn. The stored activation result is
		// the fallback after the host has released a settled child.
		const agent = this.#ctx.agents.get(childId as SessionId);
		if (agent !== undefined) {
			if (agent.session.header.parentSession !== parent.id) {
				throw new Error(`agentport/unknown-child: native child "${childId}" belongs to another parent`);
			}
			const settled = await settleWithin(agent.whenIdle().then(() => true), timeoutMs);
			const output = settled === true ? lastAssistantText(agent.session) : "";
			if (record !== undefined && settled === true) record.lastOutput = output;
			return { settled: settled === true, output };
		}
		if (record !== undefined) {
			const result = await settleWithin(record.activation.result, timeoutMs);
			if (result === undefined) return { settled: false, output: "" };
			const output = textFromBlocks(result.output);
			record.lastOutput = output;
			return { ...resultFromActivation(result), output };
		}
		throw new Error(`agentport/unknown-child: native child "${childId}" is not live`);
	}

	async #waitForFollowUp(
		parent: Agent,
		childId: string,
		record: NativeChildRecord,
		timeoutMs: number,
	): Promise<NativeWaitResult> {
		const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;
		while (true) {
			const agent = this.#ctx.agents.get(childId as SessionId);
			if (agent !== undefined) {
				if (agent.session.header.parentSession !== parent.id) {
					throw new Error(`agentport/unknown-child: native child "${childId}" belongs to another parent`);
				}
				if (agent.status === "running") {
					const settled = await settleWithin(
						agent.whenIdle().then(() => true),
						Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : 0,
					);
					if (settled === true) {
						return { settled: true, output: lastAssistantText(agent.session) };
					}
					return { settled: false, output: "" };
				}
				const output = lastAssistantText(agent.session);
				if (output !== record.lastOutput && output !== "") {
					return { settled: true, output };
				}
			}
			if (Date.now() >= deadline) return { settled: false, output: "" };
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
		}
	}

	interrupt(parent: Agent, childId: string): void {
		const record = this.#children.get(childId);
		if (record !== undefined && record.parentId !== parent.id) {
			throw new Error(`agentport/unknown-child: native child "${childId}" belongs to another parent`);
		}
		this.#ctx.subagents.interrupt(childId as SessionId, {
			kind: "ancestor",
			agent: parent,
		});
	}

	async catalog(parent: Agent): Promise<readonly SubagentCatalogEntry[]> {
		return await this.#ctx.subagents.listChildren(parent.id);
	}

	list(parent: Agent): NativeChildRecord[] {
		return [...this.#children.values()].filter((record) => record.parentId === parent.id);
	}
}

function resultFromActivation(result: SubagentResult): NativeWaitResult {
	return {
		settled: true,
		output: textFromBlocks(result.output),
		stopReason: result.stopReason,
	};
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
	if (timeoutMs <= 0) return await promise;
	const timeout = Promise.withResolvers<T | undefined>();
	const timer = setTimeout(() => timeout.resolve(undefined), timeoutMs);
	try {
		return await Promise.race([promise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

function hasCompletedTurn(parent: Agent): boolean {
	return parent.session.snapshotEvents().some((event) => event.type === "turn/end");
}
