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

  it("treats user interrupt on an offline-parent or cold/idle child as an accepted no-op", () => {
    const interrupted: string[] = [];
    let liveChild: { agent?: { status?: string; inbox?: { hasPending?: boolean } } } | undefined;
    let liveParent: Agent | undefined = undefined;

    const runtime = {
      async prompt(): Promise<SubagentPromptReceipt> {
        return { messageId: "official" as MessageId };
      },
      async sendMessage(): Promise<MessageId> {
        return "official-message" as MessageId;
      },
      interrupt(): void {},
    };
    const target: ComposerTarget = {
      owns: (id) => id === childId,
      record: (id) => (id === childId ? record : undefined),
      get: (id) => (id === childId ? liveChild : undefined),
      async send() {
        return "message-1" as MessageId;
      },
      interrupt(_parent, id) {
        interrupted.push(id);
      },
    };
    const ctx = new Context();
    ctx.provide("subagents", runtime);
    ctx.provide("agents", { get: (id: string) => (id === parentId ? liveParent : undefined) });
    installComposerBridge(ctx, target);

    // Offline parent: user interrupt is an accepted no-op, while ancestor interrupt still rejects.
    expect(() => ctx.subagents.interrupt(childId as never, { kind: "user" })).not.toThrow();
    expect(interrupted).toEqual([]);
    expect(() =>
      ctx.subagents.interrupt(childId as never, { kind: "ancestor", agent: parent }),
    ).toThrow(/interrupt authority is not live/);

    // Live parent, cold (non-resident) child: user interrupt is an accepted no-op.
    liveParent = parent;
    liveChild = undefined;
    expect(() => ctx.subagents.interrupt(childId as never, { kind: "user" })).not.toThrow();
    expect(interrupted).toEqual([]);

    // Live parent, idle child with empty inbox: user interrupt is an accepted no-op.
    liveChild = { agent: { status: "idle", inbox: { hasPending: false } } };
    expect(() => ctx.subagents.interrupt(childId as never, { kind: "user" })).not.toThrow();
    expect(interrupted).toEqual([]);

    // Live parent, running child: user interrupt reaches target.interrupt.
    liveChild = { agent: { status: "running", inbox: { hasPending: false } } };
    ctx.subagents.interrupt(childId as never, { kind: "user" });
    expect(interrupted).toEqual([childId]);
  });

  it("unwraps Cordis shadow proxies and restores prototype methods cleanly on disposal", async () => {
    const CORDIS_ORIGINAL = Symbol.for("cordis.original");
    const calls: string[] = [];
    class FakeSubagentRuntime {
      async prompt(
        request: SubagentPromptRequest,
        _signal: AbortSignal,
      ): Promise<SubagentPromptReceipt> {
        calls.push(`proto:prompt:${request.childSessionId}`);
        return { messageId: "proto-msg" as MessageId };
      }
      async sendMessage(): Promise<MessageId> {
        calls.push("proto:sendMessage");
        return "proto-send" as MessageId;
      }
      interrupt(): void {
        calls.push("proto:interrupt");
      }
    }

    const underlying = new FakeSubagentRuntime();
    let shadowAlive = true;
    const shadowProxy = new Proxy(underlying, {
      get(targetObj, prop, receiver) {
        if (prop === CORDIS_ORIGINAL) return targetObj;
        const value = Reflect.get(targetObj, prop, receiver);
        if (typeof value === "function") {
          return function (this: unknown, ...args: unknown[]) {
            if (!shadowAlive) throw new Error("called dead Cordis shadow proxy");
            return value.apply(targetObj, args);
          };
        }
        return value;
      },
    });

    const target: ComposerTarget = {
      owns: (id) => id === childId,
      record: (id) => (id === childId ? record : undefined),
      async send() {
        return "ap-msg" as MessageId;
      },
      interrupt() {},
    };

    const root = new Context();
    root.provide("subagents", shadowProxy);
    root.provide("agents", { get: (id: string) => (id === parentId ? parent : undefined) });
    const scope = root.plugin((pluginCtx) => {
      installComposerBridge(pluginCtx, target);
    });
    await scope;

    // While active, AgentPort child routes to target, official child routes to prototype.
    expect(Object.prototype.hasOwnProperty.call(underlying, "prompt")).toBe(true);
    const routed = await underlying.prompt(promptRequest(childId), new AbortController().signal);
    expect(routed).toEqual({ messageId: "ap-msg" });
    const official = await underlying.prompt(
      promptRequest("other-child"),
      new AbortController().signal,
    );
    expect(official).toEqual({ messageId: "proto-msg" });

    // Dispose plugin scope and mark the old Cordis shadow proxy dead.
    await scope.dispose();
    shadowAlive = false;

    // Own properties must be deleted (prototype restored), never replaced with dead shadow proxies.
    expect(Object.prototype.hasOwnProperty.call(underlying, "prompt")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(underlying, "sendMessage")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(underlying, "interrupt")).toBe(false);
    expect(underlying.prompt).toBe(FakeSubagentRuntime.prototype.prompt);
    expect(underlying.sendMessage).toBe(FakeSubagentRuntime.prototype.sendMessage);
    expect(underlying.interrupt).toBe(FakeSubagentRuntime.prototype.interrupt);

    // Calling underlying methods directly must succeed without hitting the dead shadow proxy.
    await expect(
      underlying.prompt(promptRequest("after-dispose"), new AbortController().signal),
    ).resolves.toEqual({ messageId: "proto-msg" });
    expect(calls).toEqual(["proto:prompt:other-child", "proto:prompt:after-dispose"]);
  });
});
