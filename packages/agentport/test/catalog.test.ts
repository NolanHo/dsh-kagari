import { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { SubagentDescendantListEntry } from "@deepseek-ai/dsh-subagent";
import { describe, expect, it, vi } from "vitest";
import { installCatalogBridge } from "../src/catalog.ts";
import type { AgentPortService } from "../src/service.ts";
import type { AgentPortChildRecord, AgentPortTerminalFact } from "../src/types.ts";

const parentId = SessionId("parent");
const nativeId = SessionId("native-child");
const externalId = "external-child";

const terminal: AgentPortTerminalFact = {
  childId: externalId,
  sessionId: "remote-1",
  outcome: "success",
  stopReason: "completed",
  output: "done",
};

function record(): AgentPortChildRecord {
  return {
    childId: externalId,
    parentId,
    adapter: "omp",
    remoteId: "remote-1",
    cwd: "/tmp",
    label: "external task",
    createdAt: 2,
    mode: "continuable",
    terminal,
  };
}

/** The live activity facts a running AgentPort child must contribute. */
type LiveFacts = {
  readonly lastActivityAt: number;
  readonly lastActivityKind: "text" | "thinking" | "tool";
};

/**
 * Service stub. `listByParent` answers the durable external records; `get`
 * answers the live child the bridge must consult, shaped like the real one: the
 * LiveChild owns its admission clock (`lastActivityAt`), and the BridgeAgent it
 * exposes answers the turn status and the newest sign of work through the R7
 * getters.
 * @param live - live facts per child id; omitted means no live child exists.
 */
function serviceStub(live?: (childId: string) => LiveFacts | undefined): AgentPortService {
  return {
    listByParent: vi.fn(() => [record()]),
    get: vi.fn((childId: string) => {
      const facts = live?.(childId);
      if (facts === undefined) return undefined;
      return {
        lastActivityAt: 0,
        agent: {
          // A live child is the same instance the host registry holds, so this
          // status is the one `ctx.agents.get` reports for it above.
          status: "running",
          lastActivityAt: () => facts.lastActivityAt,
          lastActivityKind: () => facts.lastActivityKind,
        },
      };
    }),
  } as unknown as AgentPortService;
}

describe("installCatalogBridge", () => {
  it("merges external records with native catalog rows", async () => {
    const nativeRow: SubagentDescendantListEntry = {
      kind: "child",
      id: nativeId,
      parentId,
      depth: 1,
      activity: "inactive",
      mode: "continuable",
      label: "native task",
      hasChildren: false,
    };
    const listDescendants = vi.fn(async () => [nativeRow]);
    const ctx = new Context();
    ctx.provide("subagents", { listDescendants } as never);
    ctx.provide("agents", {
      get: vi.fn((id: string) => ({
        status: id === externalId ? "running" : "idle",
      })),
    } as never);
    const service = serviceStub();

    installCatalogBridge(ctx, service);
    const rows = await ctx.subagents.listDescendants(parentId);

    expect(rows).toEqual([
      expect.objectContaining({ id: nativeId, source: "native", activity: "inactive" }),
      expect.objectContaining({
        id: externalId,
        source: "external",
        adapter: "omp",
        activity: "running",
        label: "external task",
        terminal,
      }),
    ]);
  });

  it("enriches the host row DSH already cataloged instead of adding a second one", async () => {
    // DSH 0.2.2 catalogs the parent-delivered external execution itself: the row
    // carries mode "external" and no `source`. The bridge's extra facts must land
    // on that row; a skipped record leaves the child without source/adapter.
    const hostRow: SubagentDescendantListEntry = {
      kind: "child",
      id: SessionId(externalId),
      parentId,
      depth: 1,
      activity: "inactive",
      mode: "external",
      label: "external task",
      name: "external-task",
      hasChildren: false,
    };
    const listDescendants = vi.fn(async () => [hostRow]);
    const ctx = new Context();
    ctx.provide("subagents", { listDescendants } as never);
    ctx.provide("agents", {
      get: vi.fn((id: string) => ({
        status: id === externalId ? "running" : "idle",
      })),
    } as never);
    const service = serviceStub();

    installCatalogBridge(ctx, service);
    const rows = await ctx.subagents.listDescendants(parentId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      ...hostRow,
      source: "external",
      adapter: "omp",
      terminal,
      activity: "running",
    });
  });

  it("keeps the host activity when no live agent backs the record", async () => {
    const hostRow: SubagentDescendantListEntry = {
      kind: "child",
      id: SessionId(externalId),
      parentId,
      depth: 1,
      activity: "running",
      mode: "external",
      label: "external task",
      hasChildren: false,
    };
    const listDescendants = vi.fn(async () => [hostRow]);
    const ctx = new Context();
    ctx.provide("subagents", { listDescendants } as never);
    ctx.provide("agents", { get: vi.fn(() => undefined) } as never);
    const service = serviceStub();

    installCatalogBridge(ctx, service);
    const rows = await ctx.subagents.listDescendants(parentId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      ...hostRow,
      source: "external",
      adapter: "omp",
      terminal,
    });
  });

  it("adds the live activity timestamp and kind to the enriched row", async () => {
    // A running AgentPort child flushes its session log only at settlement, so
    // the durable row says nothing about the turn in flight. The bridge must
    // carry the live facts itself; without them every reader falls back to a
    // log that is stale by the whole turn (issue #40).
    const hostRow: SubagentDescendantListEntry = {
      kind: "child",
      id: SessionId(externalId),
      parentId,
      depth: 1,
      activity: "running",
      mode: "external",
      label: "external task",
      hasChildren: false,
    };
    const listDescendants = vi.fn(async () => [hostRow]);
    const ctx = new Context();
    ctx.provide("subagents", { listDescendants } as never);
    ctx.provide("agents", {
      get: vi.fn((id: string) => ({ status: id === externalId ? "running" : "idle" })),
    } as never);
    const service = serviceStub(() => ({ lastActivityAt: 7_000, lastActivityKind: "thinking" }));

    installCatalogBridge(ctx, service);
    const rows = await ctx.subagents.listDescendants(parentId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      ...hostRow,
      source: "external",
      adapter: "omp",
      terminal,
      lastActivityAt: 7_000,
      lastActivityKind: "thinking",
    });
  });

  it("omits both live activity fields when no live child backs the record", async () => {
    // A released child keeps its durable record but has no LiveChild left, so
    // there is no live clock to report. `toEqual` ignores undefined-valued keys,
    // hence the own-property checks: an unconditional
    // `lastActivityAt: live?.lastActivityAt` would otherwise pass while putting
    // a null-ish value in front of every reader.
    const hostRow: SubagentDescendantListEntry = {
      kind: "child",
      id: SessionId(externalId),
      parentId,
      depth: 1,
      activity: "running",
      mode: "external",
      label: "external task",
      hasChildren: false,
    };
    const listDescendants = vi.fn(async () => [hostRow]);
    const ctx = new Context();
    ctx.provide("subagents", { listDescendants } as never);
    ctx.provide("agents", { get: vi.fn(() => undefined) } as never);
    const service = serviceStub();

    installCatalogBridge(ctx, service);
    const rows = await ctx.subagents.listDescendants(parentId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      ...hostRow,
      source: "external",
      adapter: "omp",
      terminal,
    });
    expect(Object.hasOwn(rows[0], "lastActivityAt")).toBe(false);
    expect(Object.hasOwn(rows[0], "lastActivityKind")).toBe(false);
  });

  it("keeps the host's durable activity values when no live child backs the record", async () => {
    // `lastActivityAt`/`lastActivityKind` already exist on the row vocabulary
    // (the durable fold fills them for native children). A bridge row without a
    // live child must pass them through untouched instead of clearing them.
    const hostRow = {
      kind: "child",
      id: SessionId(externalId),
      parentId,
      depth: 1,
      activity: "inactive",
      mode: "external",
      label: "external task",
      hasChildren: false,
      lastActivityAt: 1_234,
      lastActivityKind: "text",
    } as unknown as SubagentDescendantListEntry;
    const listDescendants = vi.fn(async () => [hostRow]);
    const ctx = new Context();
    ctx.provide("subagents", { listDescendants } as never);
    ctx.provide("agents", { get: vi.fn(() => undefined) } as never);
    const service = serviceStub();

    installCatalogBridge(ctx, service);
    const rows = await ctx.subagents.listDescendants(parentId);

    expect(rows).toHaveLength(1);
    const row = rows[0] as unknown as {
      readonly lastActivityAt?: number;
      readonly lastActivityKind?: string;
    };
    expect(row.lastActivityAt).toBe(1_234);
    expect(row.lastActivityKind).toBe("text");
  });

  it("unwraps Cordis shadow proxies and restores prototype listDescendants cleanly on disposal", async () => {
    const CORDIS_ORIGINAL = Symbol.for("cordis.original");
    const calls: string[] = [];
    const nativeRow: SubagentDescendantListEntry = {
      kind: "child",
      id: nativeId,
      parentId,
      depth: 1,
      activity: "inactive",
      mode: "continuable",
      label: "native task",
      hasChildren: false,
    };

    class FakeSubagentRuntime {
      async listDescendants(
        rootSessionId: typeof parentId,
        _signal?: AbortSignal,
      ): Promise<readonly SubagentDescendantListEntry[]> {
        calls.push(`proto:listDescendants:${rootSessionId}`);
        return [nativeRow];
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

    const root = new Context();
    root.provide("subagents", shadowProxy as never);
    root.provide("agents", { get: vi.fn(() => undefined) } as never);
    const service = serviceStub();
    const scope = root.plugin((pluginCtx) => {
      installCatalogBridge(pluginCtx, service);
    });
    await scope;

    // While active, underlying receives a writable own override that merges external rows.
    const activeDescriptor = Object.getOwnPropertyDescriptor(underlying, "listDescendants");
    expect(activeDescriptor?.configurable).toBe(true);
    expect(activeDescriptor?.writable).toBe(true);
    const bridged = await underlying.listDescendants(parentId);
    expect(bridged).toHaveLength(2);
    expect(bridged.map((row) => row.id)).toEqual([nativeId, externalId]);

    // Dispose plugin scope and mark the old Cordis shadow proxy dead.
    await scope.dispose();
    shadowAlive = false;

    // Own property must be deleted (prototype restored), never replaced with a dead shadow proxy.
    expect(Object.prototype.hasOwnProperty.call(underlying, "listDescendants")).toBe(false);
    expect(underlying.listDescendants).toBe(FakeSubagentRuntime.prototype.listDescendants);
    await expect(underlying.listDescendants(parentId)).resolves.toEqual([nativeRow]);
    expect(calls).toEqual([
      `proto:listDescendants:${parentId}`,
      `proto:listDescendants:${parentId}`,
    ]);
  });

  it("restores an original own listDescendants descriptor cleanly on disposal", async () => {
    const CORDIS_ORIGINAL = Symbol.for("cordis.original");
    const originalFn = vi.fn(async () => [] as readonly SubagentDescendantListEntry[]);
    const underlying: Record<string, unknown> = {};
    Object.defineProperty(underlying, "listDescendants", {
      value: originalFn,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const proxy = new Proxy(underlying, {
      get(targetObj, prop, receiver) {
        if (prop === CORDIS_ORIGINAL) return targetObj;
        return Reflect.get(targetObj, prop, receiver);
      },
    });

    const root = new Context();
    root.provide("subagents", proxy as never);
    root.provide("agents", { get: vi.fn(() => undefined) } as never);
    const scope = root.plugin((pluginCtx) => {
      installCatalogBridge(pluginCtx, serviceStub());
    });
    await scope;

    expect(underlying.listDescendants).not.toBe(originalFn);
    await scope.dispose();
    expect(Object.getOwnPropertyDescriptor(underlying, "listDescendants")).toEqual({
      value: originalFn,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  });
});
