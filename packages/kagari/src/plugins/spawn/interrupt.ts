/**
 * Execution handler for the `interrupt_agent` tool.
 * @module plugins/spawn/interrupt
 */

import type { KagariContext, ToolExecLike } from "../../types/dsh.ts";
import { childStatus, directChildren, resolveChildRef } from "../lib/subagents.ts";
import type { InterruptOutput } from "./present.ts";

/**
 * Interrupt a direct child's active turn while preserving its queued inbox.
 */
export async function executeInterruptAgent(
  ctx: KagariContext,
  args: Record<string, unknown>,
  exec: ToolExecLike,
): Promise<InterruptOutput> {
  const parent = exec.agent;
  if (parent === undefined) throw new Error("interrupt_agent requires a calling agent");
  const agentRef =
    typeof args.agent === "string"
      ? args.agent
      : typeof args.agent === "number"
        ? String(args.agent)
        : "";
  const children = await directChildren(ctx, parent.id, exec.signal);
  const targetId = await resolveChildRef(ctx, parent, agentRef, children, exec.signal);
  if (targetId === undefined) {
    throw new Error(`interrupt_agent: "${agentRef}" is not a direct child of this agent`);
  }
  const entry = children.find((candidate) => candidate.id === targetId);
  const running = entry !== undefined && childStatus(ctx, entry) === "running";
  // The manager owns the signal, so it reaches an external child that has no
  // resident Agent at all — the same rule the guard and the roster use to
  // decide whether that child is running.
  const service = ctx.subagents;
  if (typeof service?.interrupt === "function") {
    try {
      await service.interrupt(targetId, { kind: "ancestor", agent: parent });
    } catch {
      // A child that settled between the check and the signal, or one this
      // caller does not own, is not an interrupted turn.
      return { interrupted: false, childId: targetId };
    }
    return { interrupted: running, childId: targetId };
  }
  const child = ctx.agents?.get(targetId);
  if (child === undefined || child.status !== "running") {
    return { interrupted: false, childId: targetId };
  }
  try {
    child.cancel?.({ kind: "user" }, { keepInbox: true });
  } catch {
    // The child may stop between the status check and the cancel; that is
    // not an interrupted turn.
    return { interrupted: false, childId: targetId };
  }
  const statusAfter = (ctx.agents?.get(targetId) ?? child).status;
  return { interrupted: statusAfter !== "idle", childId: targetId };
}
