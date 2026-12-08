/**
 * Lightweight session-log peek shared by the list projection.
 * @module plugins/lib/activity
 */
import type { CancellationSignal, KagariContext, SessionEventLike } from "../../types/dsh.ts";
import { readSessionLog } from "./session-read.ts";

export interface ActivityFacts {
  readonly lastActivityAt?: number;
  readonly contextPeak?: number;
  readonly outputTokens: number;
  readonly firstUserText?: string;
  readonly lastActivityKind?: string;
}

const AGENTPORT_ACTIVITY_EVENT = "plugin:agentport/activity";

function isNotice(event: SessionEventLike | null | undefined): boolean {
  const source = event?.data?.source as { form?: unknown; kind?: unknown } | null | undefined;
  if (source === undefined || source === null) return false;
  return (
    source.form === "notice" || (typeof source.kind === "string" && source.kind.startsWith("plugin:"))
  );
}

function textOf(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  let text = "";
  for (const block of blocks) {
    if (
      block !== null &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      text += (block as { text: string }).text;
    }
  }
  return text;
}

/** Newest AgentPort turn-activity record in one event window. */
export function newestAgentPortActivity(
  events: readonly SessionEventLike[],
  inherited = 0,
): { readonly at: number | undefined; readonly kind: string } | undefined {
  let newest: { at: number | undefined; kind: string } | undefined;
  let index = -1;
  for (const event of events) {
    index += 1;
    if (index < inherited) continue;
    if (event.type !== AGENTPORT_ACTIVITY_EVENT) continue;
    const kind = event.data?.kind;
    if (typeof kind !== "string") continue;
    const at = typeof event.data?.at === "number" ? event.data.at : event.time;
    if (
      newest !== undefined &&
      typeof at === "number" &&
      typeof newest.at === "number" &&
      at < newest.at
    ) {
      continue;
    }
    newest = { at, kind };
  }
  return newest;
}

/** Fold a child's session events into list-facing facts. */
export function foldActivity(events: readonly SessionEventLike[], inherited = 0): ActivityFacts {
  let lastActivityAt: number | undefined;
  let firstUserText: string | undefined;
  let sawAssistant = false;
  let contextPeak = 0;
  let outputTokens = 0;
  let index = -1;
  for (const event of events) {
    index += 1;
    if (event.type === "assistant/message" && index >= inherited) sawAssistant = true;
    if (
      index >= inherited &&
      firstUserText === undefined &&
      !sawAssistant &&
      typeof event.type === "string" &&
      event.type.startsWith("user/") &&
      !isNotice(event)
    ) {
      const msg = event.data?.message as { content?: unknown } | undefined;
      const text = textOf(event.data?.content ?? msg?.content);
      if (text !== "") firstUserText = text;
    }
    if (
      typeof event.time === "number" &&
      (lastActivityAt === undefined || event.time > lastActivityAt)
    ) {
      lastActivityAt = event.time;
    }
    if (event.type !== "assistant/message") continue;
    const usage = event.data?.usage as
      | { cacheReadTokens?: number; inputTokens?: number; outputTokens?: unknown }
      | null
      | undefined;
    if (usage === undefined || usage === null || typeof usage !== "object") continue;
    const context = (usage.cacheReadTokens ?? 0) + (usage.inputTokens ?? 0);
    if (context > contextPeak) contextPeak = context;
    if (typeof usage.outputTokens === "number") outputTokens += usage.outputTokens;
  }
  const activity = newestAgentPortActivity(events, inherited);
  return {
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
    ...(contextPeak === 0 ? {} : { contextPeak }),
    outputTokens,
    ...(firstUserText === undefined ? {} : { firstUserText }),
    ...(activity === undefined ? {} : { lastActivityKind: activity.kind }),
  };
}

/** Read and fold one child's log; never throws (list must stay available). */
export async function peekActivity(
  ctx: Pick<KagariContext, "sessionPersistence">,
  id: string,
  signal?: CancellationSignal,
): Promise<ActivityFacts | undefined> {
  const log = await readSessionLog(ctx, id, signal);
  if (log === undefined) return undefined;
  return foldActivity(log.events, log.inherited);
}

/** One-line brief for list output. */
export function usageBrief(facts: Partial<ActivityFacts> | undefined): string | undefined {
  if (facts === undefined) return undefined;
  const parts: string[] = [];
  if (typeof facts.contextPeak === "number" && facts.contextPeak > 0) {
    parts.push(`ctx${Math.round(facts.contextPeak / 1000)}k`);
  }
  if (typeof facts.outputTokens === "number" && facts.outputTokens > 0) {
    parts.push(`out${Math.round(facts.outputTokens / 1000)}k`);
  }
  return parts.length === 0 ? undefined : parts.join(" ");
}

/** Live activity facts a catalog row carries, if any. */
export function rowActivity(
  entry: { readonly lastActivityAt?: unknown; readonly lastActivityKind?: unknown } | null | undefined,
): { readonly lastActivityAt?: number; readonly lastActivityKind?: string } {
  const at = entry?.lastActivityAt;
  const kind = entry?.lastActivityKind;
  return {
    ...(typeof at === "number" ? { lastActivityAt: at } : {}),
    ...(typeof kind === "string" ? { lastActivityKind: kind } : {}),
  };
}
