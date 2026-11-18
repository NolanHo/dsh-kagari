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
    const service = { listByParent: vi.fn(() => [record()]) } as unknown as AgentPortService;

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
    const service = { listByParent: vi.fn(() => [record()]) } as unknown as AgentPortService;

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
    const service = { listByParent: vi.fn(() => [record()]) } as unknown as AgentPortService;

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
});
