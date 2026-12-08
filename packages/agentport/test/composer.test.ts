import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { MessageId } from "@deepseek-ai/dsh-llm";
import type {
  SubagentInterruptReceipt,
  SubagentPromptReceipt,
  SubagentPromptRequest,
} from "@deepseek-ai/dsh-subagent";
import { describe, expect, it } from "vitest";
import { installComposerBridge, type ComposerTarget } from "../src/composer.ts";
import type { AgentPortChildRecord } from "../src/types.ts";

const parentId = "session-parent";
const childId = "child-1";
const parent = { id: parentId } as unknown as Agent;
const record: AgentPortChildRecord = {
  childId,
  parentId,
  adapter: "omp",
  remoteId: "remote-1",
  cwd: "/tmp",
  label: "test",
  createdAt: 1,
};

function promptRequest(target: string): SubagentPromptRequest {
  return {
    requestId: "req-1" as never,
    childSessionId: target as never,
    delivery: "queue",
    content: [{ type: "text", text: "hello" }],
  };
}

describe("installComposerBridge", () => {
  it("routes AgentPort children and delegates official children", async () => {
    const official: string[] = [];
    const sent: string[] = [];
    const interrupted: string[] = [];
    const runtime = {
      async prompt(request: SubagentPromptRequest): Promise<SubagentPromptReceipt> {
        official.push(request.childSessionId);
        return { messageId: "official" as MessageId };
      },
      interruptByParent(): SubagentInterruptReceipt {
        official.push("interrupt");
        return { accepted: true };
      },
      async sendMessage(): Promise<MessageId> {
        official.push("sendMessage");
        return "official-message" as MessageId;
      },
      interrupt(): void {
        official.push("interruptAgent");
      },
    };
    const target: ComposerTarget = {
      owns: (id) => id === childId,
      record: (id) => (id === childId ? record : undefined),
      async send(_parent, id) {
        sent.push(id);
        return "message-1" as MessageId;
      },
      interrupt(_parent, id) {
        interrupted.push(id);
      },
    };
    const ctx = new Context();
    ctx.provide("subagents", runtime);
    ctx.provide("attachments", {
      async admitPromptContent() {
        return [{ type: "text", text: "image admitted" }];
      },
    });
    ctx.provide("agents", { get: (id: string) => (id === parentId ? parent : undefined) });
    installComposerBridge(ctx, target);
    await ctx.subagents.prompt(promptRequest(childId), new AbortController().signal);
    expect(sent).toEqual([childId]);
    expect(official).toEqual([]);
    ctx.subagents.interrupt(childId as never, { kind: "user" });
    expect(interrupted).toEqual([childId]);
    const sentId = await ctx.subagents.sendMessage(
      parent,
      childId as never,
      [{ type: "text", text: "again" }],
      { signal: new AbortController().signal },
    );
    expect(sentId).toBe("message-1");
    ctx.subagents.interrupt(childId as never, { kind: "user" });
    expect(interrupted).toEqual([childId, childId]);
    await ctx.subagents.prompt(promptRequest("official-child"), new AbortController().signal);
    expect(official).toEqual(["official-child"]);
    await ctx.subagents.prompt(
      {
        ...promptRequest(childId),
        content: [
          {
            type: "image",
            mediaType: "image/png",
            data: "AA==",
          },
        ],
      },
      new AbortController().signal,
    );
    expect(sent).toEqual([childId, childId, childId]);
  });
});
