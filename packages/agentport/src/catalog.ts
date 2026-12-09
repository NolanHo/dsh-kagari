import type { Context } from "@deepseek-ai/cordis";
import { SessionId, type SessionId as SessionIdType } from "@deepseek-ai/dsh-session";
import type { SubagentDescendantListEntry } from "@deepseek-ai/dsh-subagent";
import { unwrapService } from "./composer.ts";
import type { AgentPortService } from "./service.ts";

/** One catalog row with the additive AgentPort fields readers may look for. */
type BridgedRow = SubagentDescendantListEntry & {
  readonly source?: "native" | "external";
  readonly adapter?: string;
  readonly terminal?: unknown;
  readonly lastActivityAt?: number;
  readonly lastActivityKind?: "text" | "thinking" | "tool";
  readonly phase?: string;
  readonly phaseStartedAt?: number;
};

/**
 * Merge AgentPort's external records into the host's durable descendant
 * listing. The host owns native rows; extra fields are additive and ignored by
 * readers that only know the base row shape.
 *
 * `listDescendants` returns every descendant of the requested root with its
 * `parentId` and `depth`, so a record whose `parentId` is the root contributes
 * one depth-1 row. AgentPort children carry no catalog of their own.
 *
 * DSH catalogs a parent-delivered external execution itself, as a row with
 * `mode: "external"` and no `source`. That row is the child, so the record's
 * facts are added to it in place instead of appending a second one.
 */
export function installCatalogBridge(ctx: Context, service: AgentPortService): void {
  const runtime = unwrapService(ctx.subagents);
  const originalDescriptor = Object.getOwnPropertyDescriptor(runtime, "listDescendants");
  // oxlint-disable-next-line typescript/unbound-method -- preserved for explicit .call(this, ...)
  const original = runtime.listDescendants;
  if (typeof original !== "function") return;

  Object.defineProperty(runtime, "listDescendants", {
    configurable: true,
    writable: true,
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
        // The service's resident child and the host registry answer the same
        // BridgeAgent: the service registers exactly that instance into
        // `ctx.agents` on publication and detaches it on release, so the host
        // lookup only covers the window where the service entry is gone first.
        // Without either, the host's durable values stand.
        const live = service.get(record.childId);
        const liveAgent = live?.agent ?? ctx.agents.get(childId);
        // The live Agent is turn-level; `status` alone decides `activity`.
        const activity =
          liveAgent === undefined
            ? undefined
            : liveAgent.status === "running"
              ? "running"
              : "inactive";
        // The activity clock lives on the BridgeAgent. `LiveChild.lastActivityAt`
        // is the admission/LRU clock (last start, send, or settled turn), not a
        // sign of work, so it is never read here.
        const liveActivityAt = live?.agent.lastActivityAt();
        const liveActivityKind = live?.agent.lastActivityKind();
        const liveProgress = live?.agent.liveProgress?.();
        const liveFacts = {
          ...(liveActivityAt === undefined ? {} : { lastActivityAt: liveActivityAt }),
          ...(liveActivityKind === undefined ? {} : { lastActivityKind: liveActivityKind }),
          ...(liveProgress === undefined
            ? {}
            : { phase: liveProgress.phase, phaseStartedAt: liveProgress.phaseStartedAt }),
        };
        const index = merged.findIndex((row) => row.kind === "child" && row.id === childId);
        if (index >= 0) {
          merged[index] = {
            ...merged[index],
            source: "external",
            adapter: record.adapter,
            ...(record.terminal === undefined ? {} : { terminal: record.terminal }),
            ...(activity === undefined ? {} : { activity }),
            ...liveFacts,
          };
          continue;
        }
        merged.push({
          kind: "child",
          id: childId,
          parentId: rootSessionId,
          depth: 1,
          activity: activity ?? "inactive",
          mode: "continuable",
          label: record.label,
          hasChildren: false,
          source: "external",
          adapter: record.adapter,
          ...(record.terminal === undefined ? {} : { terminal: record.terminal }),
          ...liveFacts,
        });
      }
      return merged;
    },
  });

  ctx.effect(
    () => () => {
      if (originalDescriptor !== undefined) {
        Object.defineProperty(runtime, "listDescendants", originalDescriptor);
      } else {
        Reflect.deleteProperty(runtime, "listDescendants");
      }
    },
    "agentport: catalog bridge",
  );
}
