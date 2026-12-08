/**
 * Standardized plugin notice message builder shared across watchdog, guard,
 * and job-settlement plugins.
 * @module plugins/lib/notice
 */
import { randomUUID } from "node:crypto";
import type { AgentLike, PluginNoticeMessage } from "../../types/dsh.ts";

/**
 * Construct a plugin-originated user notice envelope.
 * @param sourceKind - e.g. `"plugin:kagari-watchdog:stalled"`.
 * @param text - full notice text body.
 * @param summary - compact one-line UI summary.
 * @returns a properly shaped notice message with a fresh UUID.
 */
export function createNoticeMessage(
  sourceKind: string,
  text: string,
  summary: string,
): PluginNoticeMessage {
  return {
    role: "user",
    id: randomUUID(),
    content: [{ type: "text", text }],
    source: { kind: sourceKind, form: "notice", summary },
  };
}

/**
 * Deliver a notice to a target agent via `followup` (when idle) or `inject`
 * (when running). Swallows host delivery errors cleanly and returns whether
 * delivery succeeded.
 * @param target - receiving Agent.
 * @param message - notice payload created by {@link createNoticeMessage}.
 * @returns `true` if accepted by the host, `false` if rejected.
 */
export function deliverNotice(target: AgentLike, message: PluginNoticeMessage): boolean {
  try {
    if (target.status === "idle") target.followup?.(message);
    else target.inject?.(message);
    return true;
  } catch {
    // A target that rejects delivery already has its durable log record.
    return false;
  }
}
