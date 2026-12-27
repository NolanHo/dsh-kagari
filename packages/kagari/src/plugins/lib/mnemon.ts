/**
 * Identity helpers for `dsh-mnemon` background task/review agents.
 * @module plugins/lib/mnemon
 */
import type { AgentLike } from "../../types/dsh.ts";

/** Whether a session/agent id belongs to a `dsh-mnemon` background agent. */
export function isMnemonAgentId(id: unknown): id is string {
  return typeof id === "string" && id.startsWith("mnemon-");
}

/** Whether `agent` is managed by `dsh-mnemon` (or is a child of a Mnemon review owner). */
export function isMnemonManagedAgent(agent: unknown): boolean {
  if (agent === undefined || agent === null || typeof agent !== "object") return false;
  const candidate = agent as Partial<AgentLike>;
  const id = typeof candidate.id === "string" ? candidate.id : candidate.session?.header?.id;
  if (isMnemonAgentId(id)) return true;
  return isMnemonAgentId(candidate.session?.header?.parentSession);
}
