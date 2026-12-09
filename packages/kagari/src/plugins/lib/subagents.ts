/**
 * Host adapters for the subagent surface.
 * @module plugins/lib/subagents
 */
import type {
  AgentLike,
  CancellationSignal,
  KagariContext,
  SubagentEntry,
} from "../../types/dsh.ts";
import { isMnemonAgentId } from "./mnemon.ts";
import { readChildName } from "./name.ts";

export type { SubagentEntry };

const CAPABILITY_KEYS: readonly (readonly [string, string])[] = [
  ["systemPrompt", "systemPrompt"],
  ["appendSystemPrompt", "appendSystemPrompt"],
  ["maxDepth", "depthLimit"],
];

/** Flatten a nested start request into the activation spec the host expects. */
export function startActivation(
  ctx: Pick<KagariContext, "subagents">,
  spec: Record<string, unknown> & {
    readonly provider?: string;
    readonly request?: Record<string, unknown>;
  },
): Promise<Record<string, unknown>> {
  const subagents = ctx.subagents;
  if (subagents === undefined) throw new Error("kagari: subagents service is unavailable");
  const { request, ...rest } = spec;
  if (request === undefined) return subagents.startActivation(rest);
  const capabilities =
    typeof spec.provider === "string"
      ? (subagents.getProvider?.(spec.provider)?.capabilities ?? {})
      : {};
  const flat: Record<string, unknown> = { ...rest, ...request };
  for (const [key, capability] of CAPABILITY_KEYS) {
    if (capabilities[capability] !== true) delete flat[key];
  }
  return subagents.startActivation(flat);
}

/** Whether one direct child is running, decided the same way everywhere. */
export function childStatus(
  ctx: Pick<KagariContext, "agents">,
  child: SubagentEntry,
): "running" | "inactive" {
  const live = ctx.agents?.get?.(child.id);
  if (live !== undefined) return live.status === "running" ? "running" : "inactive";
  const external = child.mode === "external" || child.source === "external";
  return external && child.activity === "running" ? "running" : "inactive";
}

/** List a parent's direct children under either host surface. */
export async function directChildren(
  ctx: Pick<KagariContext, "subagents">,
  parentId: string,
  signal?: CancellationSignal,
): Promise<SubagentEntry[]> {
  const subagents = ctx.subagents;
  if (subagents === undefined) return [];
  if (typeof subagents.listDescendants === "function") {
    const entries = await subagents.listDescendants(parentId, signal);
    return entries.filter(
      (entry) => entry.depth === 1 && entry.parentId === parentId && !isMnemonAgentId(entry.id),
    );
  }
  if (typeof subagents.listChildren === "function") {
    const entries = await subagents.listChildren(parentId, signal);
    return entries.filter((entry) => !isMnemonAgentId(entry.id));
  }
  return [];
}

/** Resolve one caller-supplied child reference (id, host agent name, catalog name/label, or durable session title). */
export async function resolveChildRef(
  ctx: Pick<KagariContext, "subagents" | "sessionPersistence">,
  caller: AgentLike,
  ref: string,
  entries: readonly SubagentEntry[],
  signal?: CancellationSignal,
): Promise<string | undefined> {
  const trimmed = typeof ref === "string" ? ref.trim() : "";
  if (trimmed === "") return undefined;
  const known = new Set(entries.map((entry) => entry.id));
  if (known.has(trimmed)) return trimmed;
  if (typeof ctx.subagents?.resolveName === "function") {
    try {
      const resolved = await ctx.subagents.resolveName(caller, trimmed, signal);
      if (typeof resolved === "string" && known.has(resolved)) return resolved;
    } catch {
      // Fall back to catalog name/label/title matching below.
    }
  }
  const byName = entries.filter((entry) => entry.name === trimmed || entry.path === trimmed);
  if (byName.length === 1) return byName[0]?.id;
  if (byName.length > 1) {
    throw new Error(`ambiguous child name "${trimmed}" matches multiple direct children`);
  }
  const byLabel = entries.filter(
    (entry) => entry.label === trimmed || entry.label === `[L1] ${trimmed}`,
  );
  if (byLabel.length === 1) return byLabel[0]?.id;
  if (byLabel.length > 1) {
    throw new Error(`ambiguous child label "${trimmed}" matches multiple direct children`);
  }
  if (ctx.sessionPersistence !== undefined && entries.length > 0) {
    const nativeEntries = entries.filter(
      (entry) => entry.mode !== "external" && entry.source !== "external",
    );
    if (nativeEntries.length > 0) {
      const titled = await Promise.all(
        nativeEntries.map(async (entry) => ({
          id: entry.id,
          title: await readChildName(ctx, entry.id, signal),
        })),
      );
      const byTitle = titled.filter((item) => item.title === trimmed);
      if (byTitle.length === 1) return byTitle[0]?.id;
      if (byTitle.length > 1) {
        throw new Error(`ambiguous child title "${trimmed}" matches multiple direct children`);
      }
    }
  }
  return undefined;
}
