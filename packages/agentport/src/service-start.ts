import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { appendPluginRecord } from "@deepseek-ai/dsh-session-store";
import {
  snapshotSubagentDescriptor,
  SUBAGENT_DESCRIPTOR_VERSION,
  type SubagentDescriptorData,
  type SubagentResult,
} from "@deepseek-ai/dsh-subagent";
import { BridgeAgent } from "./bridge-agent.ts";
import { lastAssistantText } from "./session-summary.ts";
import {
  appendSubagentCatalog,
  createChildSession,
  lastTurnStopReason,
  resolveCwd,
  runtimeSnapshot,
  type AgentPortManagedStartResult,
  type AgentPortServiceHost,
  type AgentPortStartRequest,
  type AgentPortStartResult,
  type LiveChild,
} from "./service-types.ts";
import type { AgentPortChildRecord, AgentPortPromptSnapshot } from "./types.ts";

/**
 * Start one external child while holding an admission slot. The slot becomes a
 * resident entry as soon as the child is registered, so the product-process
 * start never holds the admission lock.
 */
export async function startLiveChild(
  host: AgentPortServiceHost,
  request: AgentPortStartRequest,
  reservation: number,
): Promise<AgentPortStartResult> {
  if (host.isDisposed()) throw new Error("agentport: service is disposed");
  const parentCwd = request.parent.session.header.cwd;
  const cwd = resolveCwd(request.cwd ?? parentCwd, "agentport");
  const { data, session } = await createChildSession(host.ctx, request.parent, cwd);
  const label = request.label.trim() === "" ? request.adapter.label : request.label;
  const mode = request.mode ?? "continuable";
  const descriptor: SubagentDescriptorData =
    mode === "one-shot"
      ? {
          version: SUBAGENT_DESCRIPTOR_VERSION,
          mode: "one-shot",
          provider: `agentport:${request.adapter.id}`,
          label,
        }
      : snapshotSubagentDescriptor({
          mode: "continuable",
          provider: `agentport:${request.adapter.id}`,
          label,
        });

  if (host.isDisposed()) {
    await data.close().catch(() => undefined);
    throw new Error("agentport: service is disposed");
  }
  const remote = await request.adapter.start(request.runtime, cwd).catch(async (error: unknown) => {
    await data.close().catch(() => undefined);
    throw error;
  });
  if (host.isDisposed()) {
    await request.adapter.dispose(remote).catch(() => undefined);
    await data.close().catch(() => undefined);
    throw new Error("agentport: service is disposed");
  }
  let agent: BridgeAgent;
  try {
    agent = new BridgeAgent(
      host.ctx,
      session,
      request.adapter,
      remote,
      request.runtime,
      host.turnWatchdogMs,
    );
  } catch (error) {
    await request.adapter.dispose(remote).catch(() => undefined);
    await data.close().catch(() => undefined);
    throw error;
  }
  const record: AgentPortChildRecord = {
    childId: session.id,
    parentId: request.parent.id,
    adapter: request.adapter.id,
    remoteId: remote.remoteId,
    cwd,
    label,
    createdAt: session.header.createdAt,
    mode,
    ...(request.harness === undefined ? {} : { harness: request.harness }),
    ...(request.runtime.model === undefined ? {} : { model: request.runtime.model }),
    ...(request.runtime.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: request.runtime.reasoningEffort }),
    prompt: request.prompt ?? {
      user: request.content ?? [{ type: "text", text: request.task }],
    },
    runtime: runtimeSnapshot(request.runtime),
  };
  const ready = Promise.withResolvers<void>();
  const live: LiveChild = {
    agent,
    record,
    detachAgent: () => undefined,
    detachSession: () => undefined,
    data,
    ready: ready.promise,
    published: false,
    lastActivityAt: Date.now(),
  };

  let failPromise: Promise<void> | undefined;
  const fail = (error: unknown): Promise<void> => {
    if (failPromise !== undefined) return failPromise;
    if (live.publishTimer !== undefined) {
      clearTimeout(live.publishTimer);
      live.publishTimer = undefined;
    }
    failPromise = (async () => {
      void ready.promise.catch(() => undefined);
      ready.reject(error instanceof Error ? error : new Error(String(error)));
      if (host.children.get(session.id) === live) {
        host.children.delete(session.id);
      }
      host.clearIdleTimer(live);
      await agent.dispose().catch(() => undefined);
      await Promise.resolve(live.detachAgent()).catch(() => undefined);
      live.detachSession();
      await data.close().catch(() => undefined);
      await host.registry.delete(session.id).catch(() => undefined);
    })();
    host.releasing.set(session.id, failPromise);
    void failPromise.finally(() => {
      if (host.releasing.get(session.id) === failPromise) {
        host.releasing.delete(session.id);
      }
    });
    return failPromise;
  };
  live.cancelPrePublish = fail;

  try {
    host.children.set(session.id, live);
    // The child now counts as resident; the admission slot is redundant.
    host.releaseReservation(reservation);
    await host.registry.set(record);
    if (host.isDisposed()) {
      throw new Error("agentport: service is disposed");
    }
    if (request.appendCatalog !== false) {
      appendSubagentCatalog(request.parent.session, session, label, mode);
    }
  } catch (error) {
    await fail(error);
    throw error;
  }

  const isDisposedBeforePublish = (): boolean => live.disposedBeforePublish === true;
  const publish = async (): Promise<void> => {
    live.publishTimer = undefined;
    if (live.published || failPromise !== undefined) return;
    if (host.isDisposed()) {
      throw new Error(`agentport: service disposed before child "${session.id}" published`);
    }
    if (request.signal?.aborted) {
      throw new Error(`agentport: child "${session.id}" was aborted before publication`);
    }
    if (isDisposedBeforePublish()) {
      throw new Error(`agentport: child "${session.id}" was disposed before publication`);
    }
    if (host.children.get(session.id) !== live) {
      throw new Error(`agentport: child "${session.id}" was disposed before publication`);
    }
    await data.flush();
    if (host.isDisposed()) {
      throw new Error(`agentport: service disposed before child "${session.id}" published`);
    }
    if (request.signal?.aborted) {
      throw new Error(`agentport: child "${session.id}" was aborted before publication`);
    }
    if (isDisposedBeforePublish() || host.children.get(session.id) !== live) {
      throw new Error(`agentport: child "${session.id}" was disposed before publication`);
    }
    live.detachSession = agent.ctx.sessions.enter(session);
    agent.ctx.sessions.announce(session);
    session.append("subagent/descriptor", descriptor);
    const prompt: AgentPortPromptSnapshot = request.prompt ?? {
      user: request.content ?? [{ type: "text", text: request.task }],
    };
    appendPluginRecord(session, "plugin:agentport/prompt", {
      prompt,
      runtime: runtimeSnapshot(request.runtime),
      ...(request.harness === undefined ? {} : { harness: request.harness }),
    });
    live.detachAgent = host.ctx.agents.enter(agent);
    await host.ctx.agents.announce(agent, "startup");
    host.watchActivity(live);
    live.published = true;
    live.cancelPrePublish = undefined;
    ready.resolve();
    agent.followup(
      createUserMessage({
        content:
          request.content === undefined
            ? [{ type: "text", text: request.task }]
            : [...request.content],
        source: { kind: "user" },
      }),
    );
    void agent
      .whenIdle()
      .catch(() => undefined)
      .then(async () => {
        // Capture the activity moment before the tail's persistence I/O.
        const settledAt = Date.now();
        await host.afterSettlement(live, settledAt);
      })
      .catch((error: unknown) => {
        host.warn(`agentport: settlement handler for "${session.id}" failed`, error);
      });
  };

  if (request.deferPublication === true) {
    live.publishTimer = setTimeout(() => {
      live.publishTimer = undefined;
      void publish().catch((error: unknown) => fail(error));
    }, 0);
  } else {
    await publish().catch(async (error: unknown) => {
      await fail(error);
      throw error;
    });
  }
  return {
    childId: session.id,
    adapter: request.adapter.id,
    remoteId: remote.remoteId,
  };
}

/**
 * Start an external child for a host-managed activation. The activation
 * result covers the first turn; disposing the run stops the resident product
 * process once that turn settles while preserving the durable child (session
 * log and registry record) for a later AgentPort follow-up.
 */
export async function startManagedChild(
  host: AgentPortServiceHost,
  request: AgentPortStartRequest,
): Promise<AgentPortManagedStartResult> {
  if (request.signal?.aborted) throw new Error("agentport: request aborted before start");
  const started = await host.start({
    ...request,
    mode: "continuable",
    appendCatalog: false,
    deferPublication: true,
  });
  const live = host.children.get(started.childId);
  if (live === undefined) throw new Error("agentport: child disappeared during publication");
  const onAbort = (): void => {
    host.cancel(request.parent, started.childId, true);
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });
  // Adding a listener to an already-aborted signal does not invoke it; the
  // abort may have landed while start() awaited the product handshake.
  if (request.signal?.aborted) onAbort();
  const result = live.ready
    .then(() => live.agent.whenIdle())
    .then(async (): Promise<SubagentResult> => {
      await host.refreshTerminal(live).catch(() => undefined);
      const terminal = live.record.terminal;
      const text = lastAssistantText(live.agent.session);
      const stopReason =
        terminal?.outcome === "failure" && lastTurnStopReason(live.agent.session) === "completed"
          ? "error"
          : (terminal?.stopReason ?? lastTurnStopReason(live.agent.session));
      return {
        output: text === "" ? [] : [{ type: "text", text }],
        stopReason,
        ...(terminal?.outcome === "failure" && terminal.failure?.message !== undefined
          ? { diagnostic: terminal.failure.message }
          : {}),
      };
    })
    .finally(() => request.signal?.removeEventListener("abort", onAbort));
  return {
    childId: started.childId,
    remoteId: started.remoteId,
    result,
    dispose: async () => {
      request.signal?.removeEventListener("abort", onAbort);
      host.cancel(request.parent, started.childId, true);
      const child = host.children.get(started.childId);
      if (child === undefined) {
        await host.releasing.get(started.childId);
        return;
      }
      if (!child.published) {
        // The deferred publication has not landed yet; cancel the timer and
        // tear down subprocess/handles deterministically before returning.
        child.releaseRequested = true;
        child.disposedBeforePublish = true;
        void result.catch(() => undefined);
        if (child.cancelPrePublish !== undefined) {
          await child.cancelPrePublish(
            new Error(`agentport: child "${started.childId}" was disposed before publication`),
          );
        }
        return;
      }
      void host.releaseWhenSettled(child).catch((error: unknown) => {
        host.warn(`agentport: release for "${child.record.childId}" failed`, error);
      });
    },
  };
}
