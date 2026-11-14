import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ContentBlock, MessageId } from "@deepseek-ai/dsh-llm";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type {
	SubagentInterruptAuthority,
	SubagentInterruptReceipt,
	SubagentPromptReceipt,
	SubagentPromptRequest,
	SubagentSendMessageOptions,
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
	const originalInterruptByParent = runtime.interruptByParent;
	const originalSendMessage = runtime.sendMessage;
	const originalInterrupt = runtime.interrupt;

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
				await contentFromParts(ctx, request),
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
				return originalInterruptByParent.call(this, childSessionId, parentSessionId, mode);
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

	Object.defineProperty(runtime, "sendMessage", {
		configurable: true,
		value: async function (
			this: typeof runtime,
			sender: Agent,
			targetId: SessionId,
			content: ContentBlock[],
			options: SubagentSendMessageOptions,
		): Promise<MessageId> {
			if (!target.owns(targetId)) {
				return await originalSendMessage.call(this, sender, targetId, content, options);
			}
			const record = target.record(targetId);
			if (record === undefined || record.parentId !== sender.id) {
				throw new RemoteError(
					"subagent/unauthorized",
					"subagent does not belong to this parent",
					{ childSessionId: targetId },
				);
			}
			return await target.send(sender, targetId, content, "steer");
		},
	});

	Object.defineProperty(runtime, "interrupt", {
		configurable: true,
		value: function (
			this: typeof runtime,
			targetSessionId: SessionId,
			authority: SubagentInterruptAuthority,
		): void {
			if (!target.owns(targetSessionId)) {
				originalInterrupt.call(this, targetSessionId, authority);
				return;
			}
			let parent: Agent | undefined;
			if (authority.kind === "ancestor") {
				parent =
					ctx.agents.get(authority.agent.id) === authority.agent
						? authority.agent
						: undefined;
				if (parent === undefined) {
					throw new RemoteError(
						"subagent/unauthorized",
						"interrupt authority is not live",
						{ childSessionId: targetSessionId },
					);
				}
			} else {
				parent = ctx.agents.get(authority.parentSessionId);
				if (parent === undefined) {
					throw new RemoteError(
						"subagent/parent-unavailable",
						"parent session is not live",
						{ parentSessionId: authority.parentSessionId },
					);
				}
			}
			const record = target.record(targetSessionId);
			if (record === undefined || record.parentId !== parent.id) {
				throw new RemoteError(
					"subagent/unauthorized",
					"subagent does not belong to this parent",
					{ childSessionId: targetSessionId },
				);
			}
			target.interrupt(parent, targetSessionId);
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
				value: originalInterruptByParent,
			});
			Object.defineProperty(runtime, "sendMessage", {
				configurable: true,
				value: originalSendMessage,
			});
			Object.defineProperty(runtime, "interrupt", {
				configurable: true,
				value: originalInterrupt,
			});
		},
		"agentport: native composer bridge",
	);
}

async function contentFromParts(
	ctx: Context,
	request: SubagentPromptRequest,
): Promise<ContentBlock[]> {
	if (request.content.every((part) => part.type === "text")) {
		return request.content.map((part) => ({ type: "text", text: part.text }));
	}
	if (ctx.attachments === undefined) {
		throw new RemoteError(
			"subagent/attachment-invalid",
			"image prompt requires an attachment store",
			{ reason: "attachments service is unavailable" },
		);
	}
	return await ctx.attachments.admitPromptContent(request.content);
}
