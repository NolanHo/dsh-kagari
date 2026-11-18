import type { Context } from "@deepseek-ai/cordis";
import { SessionId, type SessionId as SessionIdType } from "@deepseek-ai/dsh-session";
import type { SubagentDescendantListEntry } from "@deepseek-ai/dsh-subagent";
import type { AgentPortService } from "./service.ts";

/** One catalog row with the additive AgentPort fields readers may look for. */
type BridgedRow = SubagentDescendantListEntry & {
  readonly source?: "native" | "external";
  readonly adapter?: string;
  readonly terminal?: unknown;
};

/**
 * Merge AgentPort's external records into the host's durable descendant
 * listing. The host owns native rows; extra fields are additive and ignored by
 * readers that only know the base row shape.
 *
 * `listDescendants` returns every descendant of the requested root with its
 * `parentId` and `depth`, so a record whose `parentId` is the root contributes
 * one depth-1 row. AgentPort children carry no catalog of their own.
 */
export function installCatalogBridge(ctx: Context, service: AgentPortService): void {
  const runtime = ctx.subagents;
  const original = runtime.listDescendants;
  if (typeof original !== "function") return;

  Object.defineProperty(runtime, "listDescendants", {
    configurable: true,
    value: async function (
      this: typeof runtime,
      rootSessionId: SessionIdType,
      signal?: AbortSignal,
    ): Promise<readonly SubagentDescendantListEntry[]> {
      const rows = await original.call(this, rootSessionId, signal);
      const merged: BridgedRow[] = rows.map((row) => ({
        ...row,
        source: "native",
      }));
      for (const record of service.listByParent(rootSessionId)) {
        const childId = SessionId(record.childId);
        if (merged.some((row) => row.kind === "child" && row.id === childId)) continue;
        merged.push({
          kind: "child",
          id: childId,
          parentId: rootSessionId,
          depth: 1,
          activity: ctx.agents.get(childId)?.status === "running" ? "running" : "inactive",
          mode: "continuable",
          label: record.label,
          hasChildren: false,
          source: "external",
          adapter: record.adapter,
          ...(record.terminal === undefined ? {} : { terminal: record.terminal }),
        });
      }
      return merged;
    },
  });

  ctx.effect(
    () => () => {
      Object.defineProperty(runtime, "listDescendants", {
        configurable: true,
        value: original,
      });
    },
    "agentport: catalog bridge",
  );
}
