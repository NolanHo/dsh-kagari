import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ContentBlock, MessageId } from "@deepseek-ai/dsh-llm";
import type {
	SubagentInterruptReceipt,
	SubagentPromptReceipt,
	SubagentPromptRequest,
} from "@deepseek-ai/dsh-subagent";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import type { AgentPortChildRecord } from "./types.ts";

/** The subset of AgentPortService the native composer bridge needs. */
export interface ComposerTarget {
	owns(childId: string): boolean;
	record(childId: string): AgentPortChildRecord | undefined;
	send(
		parent: Agent,
		childId: string,
		content: readonly ContentBlock[],
		delivery: "queue" | "steer",
	): Promise<MessageId>;
	interrupt(parent: Agent, childId: string): void;
}

/**
 * Route the native DSH subagent composer (`subagents/prompt` and
 * `subagents/interruptByParent`) to AgentPort children. Non-AgentPort children
 * keep the original official continuation behavior.
 */
export function installComposerBridge(ctx: Context, target: ComposerTarget): void {
	const runtime = ctx.subagents;
	const originalPrompt = runtime.prompt;
	const originalInterrupt = runtime.interruptByParent;

	Object.defineProperty(runtime, "prompt", {
		configurable: true,
		value: async function (
			this: typeof runtime,
			request: SubagentPromptRequest,
			signal: AbortSignal,
		): Promise<SubagentPromptReceipt> {
			if (!target.owns(request.childSessionId)) {
				return await originalPrompt.call(this, request, signal);
			}
			const parent = ctx.agents.get(request.parentSessionId);
			if (parent === undefined) {
				throw new RemoteError(
					"subagent/parent-unavailable",
					`parent session "${request.parentSessionId}" is not live`,
					{ parentSessionId: request.parentSessionId },
				);
			}
			const record = target.record(request.childSessionId);
			if (record === undefined || record.parentId !== request.parentSessionId) {
				throw new RemoteError(
					"subagent/unauthorized",
					"subagent does not belong to this parent",
					{ childSessionId: request.childSessionId },
				);
			}
			const messageId = await target.send(
				parent,
				request.childSessionId,
				contentFromParts(request),
				request.delivery,
			);
			return { messageId };
		},
	});

	Object.defineProperty(runtime, "interruptByParent", {
		configurable: true,
		value: function (
			this: typeof runtime,
			childSessionId: SubagentPromptRequest["childSessionId"],
			parentSessionId: SubagentPromptRequest["parentSessionId"],
			mode: "continuable",
		): SubagentInterruptReceipt {
			if (!target.owns(childSessionId)) {
				return originalInterrupt.call(this, childSessionId, parentSessionId, mode);
			}
			const parent = ctx.agents.get(parentSessionId);
			if (parent === undefined) {
				throw new RemoteError(
					"subagent/parent-unavailable",
					`parent session "${parentSessionId}" is not live`,
					{ parentSessionId },
				);
			}
			const record = target.record(childSessionId);
			if (record === undefined || record.parentId !== parentSessionId) {
				throw new RemoteError(
					"subagent/unauthorized",
					"subagent does not belong to this parent",
					{ childSessionId },
				);
			}
			target.interrupt(parent, childSessionId);
			return { accepted: true };
		},
	});

	ctx.effect(
		() => () => {
			Object.defineProperty(runtime, "prompt", {
				configurable: true,
				value: originalPrompt,
			});
			Object.defineProperty(runtime, "interruptByParent", {
				configurable: true,
				value: originalInterrupt,
			});
		},
		"agentport: native composer bridge",
	);
}

function contentFromParts(request: SubagentPromptRequest): ContentBlock[] {
	const content: ContentBlock[] = [];
	for (const part of request.content) {
		if (part.type === "text") {
			content.push({ type: "text", text: part.text });
			continue;
		}
		throw new RemoteError(
			"subagent/attachment-invalid",
			"AgentPort does not support image or file prompt parts yet",
			{ reason: `unsupported part type: ${part.type}` },
		);
	}
	return content;
}
