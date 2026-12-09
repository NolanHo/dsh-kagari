import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ContentBlock, MessageId } from "@deepseek-ai/dsh-llm";
import { SessionId, type SessionId as SessionIdType } from "@deepseek-ai/dsh-session";
import type {
  SubagentInterruptAuthority,
  SubagentPromptReceipt,
  SubagentPromptRequest,
  SubagentSendMessageOptions,
} from "@deepseek-ai/dsh-subagent";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import type { AgentPortChildRecord } from "./types.ts";

const CORDIS_ORIGINAL = Symbol.for("cordis.original");
const MAX_UNWRAP_DEPTH = 8;

/**
 * Follow Cordis's `cordis.original` proxy chain so runtime method patches land
 * on the underlying service instance rather than an ephemeral context shadow.
 * @param value - service proxy or raw instance.
 * @returns the unwrapped target instance.
 */
export function unwrapService<T extends object>(value: T): T {
  let current: unknown = value;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth += 1) {
    const inner = (current as Record<symbol, unknown>)[CORDIS_ORIGINAL];
    if (
      inner === undefined ||
      inner === null ||
      inner === current ||
      (typeof inner !== "object" && typeof inner !== "function")
    ) {
      break;
    }
    current = inner;
  }
  return current as T;
}

/** The subset of AgentPortService the native composer bridge needs. */
export interface ComposerTarget {
  owns(childId: string): boolean;
  record(childId: string): AgentPortChildRecord | undefined;
  get?(childId: string):
    | {
        readonly agent?: {
          readonly status?: string;
          readonly inbox?: { readonly hasPending?: boolean };
        };
      }
    | undefined;
  send(
    parent: Agent,
    childId: string,
    content: readonly ContentBlock[],
    delivery: "queue" | "steer",
  ): Promise<MessageId>;
  interrupt(parent: Agent, childId: string): void;
}

/**
 * Route the native DSH subagent composer (`subagents/prompt`, `sendMessage` and
 * `interrupt`) to AgentPort children. Non-AgentPort children keep the original
 * official continuation behavior.
 *
 * `SubagentPromptRequest` carries no parent identity: the bridge resolves the
 * parent from the AgentPort record and requires that Agent to be live, because
 * delivery and interruption both authorize through it.
 */
export function installComposerBridge(ctx: Context, target: ComposerTarget): void {
  const runtime = unwrapService(ctx.subagents);
  const originalPromptDescriptor = Object.getOwnPropertyDescriptor(runtime, "prompt");
  const originalSendMessageDescriptor = Object.getOwnPropertyDescriptor(runtime, "sendMessage");
  const originalInterruptDescriptor = Object.getOwnPropertyDescriptor(runtime, "interrupt");
  // oxlint-disable-next-line typescript/unbound-method -- preserved for explicit .call(this, ...)
  const originalPrompt = runtime.prompt;
  // oxlint-disable-next-line typescript/unbound-method -- preserved for explicit .call(this, ...)
  const originalSendMessage = runtime.sendMessage;
  // oxlint-disable-next-line typescript/unbound-method -- preserved for explicit .call(this, ...)
  const originalInterrupt = runtime.interrupt;

  Object.defineProperty(runtime, "prompt", {
    configurable: true,
    writable: true,
    value: async function (
      this: typeof runtime,
      request: SubagentPromptRequest,
      signal: AbortSignal,
    ): Promise<SubagentPromptReceipt> {
      if (!target.owns(request.childSessionId)) {
        return await originalPrompt.call(this, request, signal);
      }
      const record = target.record(request.childSessionId);
      if (record === undefined) {
        throw new RemoteError(
          "subagent/unauthorized",
          `unknown AgentPort child "${request.childSessionId}"`,
          { childSessionId: request.childSessionId },
        );
      }
      const parent = ctx.agents.get(SessionId(record.parentId));
      if (parent === undefined) {
        throw new RemoteError(
          "subagent/delivery-unavailable",
          `parent session "${record.parentId}" is not live`,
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

  Object.defineProperty(runtime, "sendMessage", {
    configurable: true,
    writable: true,
    value: async function (
      this: typeof runtime,
      sender: Agent,
      targetId: SessionIdType,
      content: ContentBlock[],
      options: SubagentSendMessageOptions,
    ): Promise<MessageId> {
      if (!target.owns(targetId)) {
        return await originalSendMessage.call(this, sender, targetId, content, options);
      }
      const record = target.record(targetId);
      if (record === undefined || record.parentId !== sender.id) {
        throw new RemoteError("subagent/unauthorized", "subagent does not belong to this parent", {
          childSessionId: targetId,
        });
      }
      return await target.send(sender, targetId, content, "steer");
    },
  });

  Object.defineProperty(runtime, "interrupt", {
    configurable: true,
    writable: true,
    value: function (
      this: typeof runtime,
      targetSessionId: SessionIdType,
      authority: SubagentInterruptAuthority,
    ): void {
      if (!target.owns(targetSessionId)) {
        originalInterrupt.call(this, targetSessionId, authority);
        return;
      }
      const record = target.record(targetSessionId);
      if (authority.kind === "user") {
        // DSH's `interruptByUser` contract treats absent, cold, idle, or
        // offline-parent targets as accepted no-ops rather than errors.
        if (record === undefined) return;
        const parent = ctx.agents.get(SessionId(record.parentId));
        if (parent === undefined) return;
        if (typeof target.get === "function") {
          const live = target.get(targetSessionId);
          if (live === undefined) return;
          if (
            live.agent?.status !== undefined &&
            live.agent.status !== "running" &&
            live.agent.inbox?.hasPending !== true
          ) {
            return;
          }
        }
        target.interrupt(parent, targetSessionId);
        return;
      }
      const parent =
        ctx.agents.get(authority.agent.id) === authority.agent ? authority.agent : undefined;
      if (parent === undefined) {
        throw new RemoteError("subagent/unauthorized", "interrupt authority is not live", {
          childSessionId: targetSessionId,
        });
      }
      if (record === undefined || record.parentId !== parent.id) {
        throw new RemoteError("subagent/unauthorized", "subagent does not belong to this parent", {
          childSessionId: targetSessionId,
        });
      }
      target.interrupt(parent, targetSessionId);
    },
  });

  const restoreProperty = (
    prop: "prompt" | "sendMessage" | "interrupt",
    descriptor: PropertyDescriptor | undefined,
  ): void => {
    if (descriptor !== undefined) {
      Object.defineProperty(runtime, prop, descriptor);
    } else {
      Reflect.deleteProperty(runtime, prop);
    }
  };

  ctx.effect(
    () => () => {
      restoreProperty("prompt", originalPromptDescriptor);
      restoreProperty("sendMessage", originalSendMessageDescriptor);
      restoreProperty("interrupt", originalInterruptDescriptor);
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
