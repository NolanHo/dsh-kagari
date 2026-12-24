import type { Agent } from "@deepseek-ai/dsh-agent";
import { SessionId, type Session } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-session-data";
import { BridgeAgent } from "./bridge-agent.ts";
import { computeTerminalFact, type AgentPortServiceHost, type LiveChild } from "./service-types.ts";
import type { AgentPortChildRecord, ProviderRuntimeOptions } from "./types.ts";

/**
 * Stop the resident product process and detach the agent while keeping the
 * registry record (and its terminal fact). A later send cold-resumes it.
 */
export async function releaseLiveChild(
  host: AgentPortServiceHost,
  child: LiveChild,
): Promise<boolean> {
  const childId = child.record.childId;
  if (host.children.get(childId) !== child) return false;
  if (!child.published || host.pendingSends.has(childId)) return false;
  if (child.agent.status !== "idle" || child.agent.inbox.hasPending) return false;
  host.clearIdleTimer(child);
  // Persist the closing turn before the process goes away; the idle handler
  // and this release may race, and a released child must keep its terminal.
  await host.refreshTerminal(child).catch(() => undefined);
  await host.ctx.sessions.flush?.(child.agent.session).catch(() => undefined);
  if (host.children.get(childId) !== child) return false;
  if (!child.published || host.pendingSends.has(childId)) return false;
  if (child.agent.status !== "idle" || child.agent.inbox.hasPending) return false;
  host.children.delete(childId);
  const releasing = (async () => {
    await child.agent.dispose().catch((error: unknown) => {
      host.ctx.logger?.warn(
        `agentport: failed to stop released child "${childId}": ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    await Promise.resolve(child.detachAgent()).catch(() => undefined);
    child.detachSession();
    await child.data?.close().catch(() => undefined);
  })();
  host.releasing.set(childId, releasing);
  try {
    await releasing;
  } finally {
    if (host.releasing.get(childId) === releasing) host.releasing.delete(childId);
  }
  return true;
}

/** Cold-resume a previously released external child into a live resident process. */
export async function restoreLiveChild(
  host: AgentPortServiceHost,
  parent: Agent,
  childId: string,
): Promise<LiveChild> {
  if (host.isDisposed()) throw new Error("agentport: service is disposed");
  const live = host.children.get(childId);
  if (live !== undefined) return live;
  const record = host.registry.get(childId);
  if (record === undefined || record.parentId !== parent.id) {
    throw new Error(`agentport: unknown or inactive child "${childId}"`);
  }
  const adapter = host.adapters.get(record.adapter);
  if (adapter === undefined) {
    const available = [...host.adapters.keys(), "dsh"];
    throw new Error(
      `agentport/adapter-unavailable: adapter "${record.adapter}" is not available (available: ${available.join(", ")})`,
    );
  }
  if (adapter.resume === undefined) {
    throw new Error(`agentport: adapter "${record.adapter}" cannot resume`);
  }
  // A cold resume starts a product process too, so it reserves the same slot
  // as a fresh start until the restored child is registered.
  let reservation: number | undefined;
  try {
    const admitted = await host.admit(record.adapter);
    reservation = admitted;
    const data = await host.ctx.sessionData.open(SessionId(childId), { mode: "write" });
    let session: Session;
    try {
      session = host.ctx.sessions.prepare(data, { mode: "restore" });
      await data.flush();
    } catch (error: unknown) {
      await data.close().catch(() => undefined);
      throw error;
    }
    const baseRuntime = host.runtimeFor(record.adapter, record.harness);
    const runtime: ProviderRuntimeOptions = {
      ...baseRuntime,
      ...(record.model === undefined ? {} : { model: record.model }),
      ...(record.reasoningEffort === undefined ? {} : { reasoningEffort: record.reasoningEffort }),
      ...record.runtime,
    };
    const remote = await adapter
      .resume(runtime, record.remoteId, record.cwd)
      .catch(async (error: unknown) => {
        await data.close().catch(() => undefined);
        throw error;
      });
    if (host.isDisposed()) {
      await adapter.dispose(remote).catch(() => undefined);
      await data.close().catch(() => undefined);
      throw new Error("agentport: service is disposed");
    }
    const agent = new BridgeAgent(host.ctx, session, adapter, remote, runtime, host.turnWatchdogMs);
    const detachSession = agent.ctx.sessions.enter(session);
    let detachAgent: (() => Promise<void> | void) | undefined;
    try {
      agent.ctx.sessions.announce(session);
      detachAgent = host.ctx.agents.enter(agent);
      await host.ctx.agents.announce(agent, "resume");
    } catch (error) {
      await Promise.resolve(detachAgent?.()).catch(() => undefined);
      await agent.dispose().catch(() => undefined);
      await data.close().catch(() => undefined);
      detachSession();
      throw error;
    }
    const restoredRecord: AgentPortChildRecord =
      remote.remoteId === record.remoteId ? record : { ...record, remoteId: remote.remoteId };
    if (restoredRecord !== record) {
      await host.registry.set(restoredRecord).catch(() => undefined);
    }
    const restored: LiveChild = {
      agent,
      record: restoredRecord,
      detachAgent,
      detachSession,
      data,
      ready: Promise.resolve(),
      published: true,
      lastActivityAt: Date.now(),
    };
    agent.setTerminalFact(restoredRecord.terminal);
    host.children.set(childId, restored);
    host.releaseReservation(admitted);
    host.watchActivity(restored);
    host.scheduleIdleRelease(restored);
    if (host.releaseAfterRestore.delete(childId)) {
      // Release was requested while the product session was still resuming;
      // honour it when the pending turn settles.
      restored.releaseRequested = true;
    }
    return restored;
  } catch (error) {
    host.releaseAfterRestore.delete(childId);
    throw error;
  } finally {
    if (reservation !== undefined) host.releaseReservation(reservation);
  }
}

/** Snapshot and persist the child's latest turn-end terminal fact. */
export async function refreshChildTerminal(
  host: AgentPortServiceHost,
  child: LiveChild,
): Promise<void> {
  const fact = computeTerminalFact(child);
  if (fact === undefined) return;
  if (host.children.get(child.record.childId) !== child) return;
  child.record = { ...child.record, terminal: fact };
  child.agent.setTerminalFact(fact);
  await host.registry.set(child.record).catch(() => undefined);
}

/** Return an active child, evicting a dead resident or cold-resuming if needed. */
export async function ensureRestoredChild(
  host: AgentPortServiceHost,
  parent: Agent,
  childId: string,
): Promise<LiveChild> {
  const releasing = host.releasing.get(childId);
  if (releasing !== undefined) await releasing;
  const live = host.children.get(childId);
  if (live !== undefined) {
    if (live.record.parentId !== parent.id) {
      throw new Error(`agentport: child "${childId}" is not owned by session "${parent.id}"`);
    }
    if (live.agent.disposed || live.agent.adapter.isAlive?.(live.agent.remote) === false) {
      const released = await host.releaseIfIdle(live);
      if (!released) {
        const pendingRelease = host.releasing.get(childId);
        if (pendingRelease !== undefined) await pendingRelease;
        if (host.children.get(childId) === live) {
          if (live.agent.disposed) {
            throw new Error(`agentport: child "${childId}" is disposed and cannot be evicted`);
          }
          return live;
        }
      }
    } else {
      return live;
    }
  }
  const inFlight = host.restoring.get(childId);
  if (inFlight !== undefined) {
    const restored = await inFlight;
    if (restored.record.parentId !== parent.id) {
      throw new Error(`agentport: child "${childId}" is not owned by session "${parent.id}"`);
    }
    return restored;
  }
  const restoring = restoreLiveChild(host, parent, childId);
  host.restoring.set(childId, restoring);
  try {
    return await restoring;
  } finally {
    if (host.restoring.get(childId) === restoring) host.restoring.delete(childId);
  }
}

/** Permanently dispose one resident child and remove its durable registry record. */
export async function disposeLiveChild(
  host: AgentPortServiceHost,
  child: LiveChild,
  childId: string,
): Promise<void> {
  if (child.publishTimer !== undefined) {
    clearTimeout(child.publishTimer);
    child.publishTimer = undefined;
  }
  if (!child.published && child.cancelPrePublish !== undefined) {
    child.disposedBeforePublish = true;
    await child.cancelPrePublish(
      new Error(`agentport: child "${childId}" was disposed before publication`),
    );
    return;
  }
  host.clearIdleTimer(child);
  host.children.delete(childId);
  const disposing = (async () => {
    let registryError: unknown;
    try {
      await host.registry.delete(childId);
    } catch (error) {
      registryError = error;
    }
    try {
      await child.agent.dispose();
    } finally {
      await Promise.resolve(child.detachAgent()).catch(() => undefined);
      child.detachSession();
      await child.data?.close().catch(() => undefined);
    }
    if (registryError !== undefined) throw registryError;
  })();
  host.releasing.set(childId, disposing);
  try {
    await disposing;
  } finally {
    if (host.releasing.get(childId) === disposing) host.releasing.delete(childId);
  }
}

/** Await in-flight transitions and tear down every remaining resident child. */
export async function disposeAllLiveChildren(host: AgentPortServiceHost): Promise<void> {
  await Promise.allSettled([
    ...host.starting,
    ...host.releasing.values(),
    ...host.restoring.values(),
  ]);
  const children = [...host.children.values()];
  host.children.clear();
  for (const child of children) {
    if (child.publishTimer !== undefined) {
      clearTimeout(child.publishTimer);
      child.publishTimer = undefined;
    }
    if (!child.published && child.cancelPrePublish !== undefined) {
      await child.cancelPrePublish(
        new Error(`agentport: service disposed before child "${child.record.childId}" published`),
      );
      continue;
    }
    host.clearIdleTimer(child);
    await child.agent.dispose().catch(() => undefined);
    await Promise.resolve(child.detachAgent()).catch(() => undefined);
    child.detachSession();
    await child.data?.close().catch(() => undefined);
  }
  if (host.releasing.size > 0) {
    await Promise.allSettled(host.releasing.values());
  }
}
