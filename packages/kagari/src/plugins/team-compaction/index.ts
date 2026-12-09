/**
 * `kagari-team-compaction` — put the active Team task board into the
 * summarization request.
 *
 * Team tasks live in the root Session log and are not part of the conversation
 * surface. Without this adapter a compaction summary would retain the goal and
 * recent children but lose the durable task ownership that the next turn needs.
 * The adapter wraps the engine's `summarize()` hook, appends one bounded
 * user-context message, and leaves the engine's transaction and checkpoint
 * format untouched.
 */

import type { AgentLike, Disposer, KagariContext } from "../../types/dsh.ts";
import { unwrapService } from "../lib/cordis-identity.ts";
import type { AgentTeamsServiceLike, TeamTaskLike } from "../lib/host-services.ts";

export type { TeamTaskLike };

export interface SummarizeInput {
  readonly messages: readonly unknown[];
  readonly [key: string]: unknown;
}

export interface CompactionEngineLike {
  summarize(input: SummarizeInput, agent: unknown, signal?: AbortSignal): Promise<unknown>;
}

export interface TeamCompactionContext extends KagariContext {
  readonly compaction?: CompactionEngineLike;
  effect(run: () => Disposer | void, label?: string): Disposer;
}

export const name = "kagari-team-compaction";

/** The compaction service is owned by the engine row in this isolation group. */
export const inject = ["compaction"];

/** Maximum active tasks rendered into one summary request. */
const MAX_TASKS = 24;
/** Maximum characters for one task subject or description. */
const MAX_TASK_CHARS = 240;

/**
 * Clip one model-facing field and collapse its whitespace.
 */
function clipped(value: unknown, limit = MAX_TASK_CHARS): string {
  const raw =
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : "";
  const text = raw.replace(/\s+/gu, " ").trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/** Read active state from the Team service, or nothing when unavailable. */
function activeTasks(ctx: Pick<KagariContext, "get">, agent: unknown): TeamTaskLike[] {
  try {
    const teams =
      typeof ctx.get === "function"
        ? (ctx.get("agentTeams") as AgentTeamsServiceLike | undefined)
        : undefined;
    if (teams === undefined || agent === undefined || agent === null || typeof agent !== "object") {
      return [];
    }
    const target = agent as AgentLike;
    if (teams.isEnabled?.(target) !== true) return [];
    const tasks = teams.listTasks?.(target);
    if (!Array.isArray(tasks)) return [];
    return tasks.filter((task): task is TeamTaskLike => {
      if (task === null || typeof task !== "object") return false;
      const status = (task as { status?: unknown }).status;
      return status === "pending" || status === "in_progress";
    });
  } catch {
    return [];
  }
}

/**
 * Render one bounded authoritative task-board message.
 */
export function teamContextText(tasks: readonly TeamTaskLike[]): string {
  const shown = tasks.slice(0, MAX_TASKS);
  const lines = [
    "## KAGARI Team task board at compaction time",
    "",
    "Authoritative state from the root Session. This is coordination state, not conversation history.",
    "Preserve these task ids, owners, dependencies, and statuses. After compaction, call",
    "`team_task_list` before acting; the task board is not replayed by the summary.",
    "",
  ];
  for (const task of shown) {
    const owner = task.ownerName ?? task.ownerId ?? "unowned";
    const blockers =
      Array.isArray(task.blockedBy) && task.blockedBy.length > 0
        ? task.blockedBy.join(", ")
        : "none";
    const scopes =
      Array.isArray(task.writeScopes) && task.writeScopes.length > 0
        ? task.writeScopes.join(", ")
        : "none";
    lines.push(
      `- ${clipped(task.id, 80)} [${String(task.status ?? "")}] owner=${clipped(owner, 120)} ` +
        `revision=${String(task.revision)} ready=${task.ready === true}`,
      `  subject: ${clipped(task.subject)}`,
      `  blockedBy: ${clipped(blockers, 160)}`,
      `  writeScopes: ${clipped(scopes, 160)}`,
    );
  }
  if (tasks.length > shown.length) {
    lines.push("", `- ${tasks.length - shown.length} more active task(s) omitted.`);
  }
  return lines.join("\n");
}

/**
 * Append Team state to one summarization input. The caller keeps the original
 * input object; only the messages array is copied.
 */
export function withTeamContext<T extends SummarizeInput>(
  ctx: Pick<KagariContext, "get">,
  input: T,
  agent: unknown,
): T {
  const tasks = activeTasks(ctx, agent);
  if (tasks.length === 0) return input;
  return {
    ...input,
    messages: [
      ...input.messages,
      {
        role: "user",
        source: { kind: "user" },
        content: [{ type: "text", text: teamContextText(tasks) }],
      },
    ],
  };
}

/**
 * Wrap the engine's summarize hook for this isolation group.
 */
export function apply(ctx: TeamCompactionContext): void {
  const rawEngine = unwrapService(ctx.compaction) as CompactionEngineLike | undefined;
  if (rawEngine === undefined || typeof rawEngine.summarize !== "function") {
    throw new Error(
      "kagari-team-compaction: the compaction engine does not expose summarize(); " +
        "mount it after the KAGARI compaction engine",
    );
  }
  const hadOwnSummarize = Object.prototype.hasOwnProperty.call(rawEngine, "summarize");
  const originalDescriptor = hadOwnSummarize
    ? Object.getOwnPropertyDescriptor(rawEngine, "summarize")
    : undefined;
  // oxlint-disable-next-line typescript/unbound-method -- preserved for explicit .call(this, ...)
  const original = rawEngine.summarize;
  const wrapped = async function summarizeWithTeamState(
    this: unknown,
    input: SummarizeInput,
    agent: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return await original.call(this, withTeamContext(ctx, input, agent), agent, signal);
  };
  ctx.effect(() => {
    rawEngine.summarize = wrapped;
    return () => {
      if (rawEngine.summarize === wrapped) {
        if (hadOwnSummarize && originalDescriptor !== undefined) {
          Object.defineProperty(rawEngine, "summarize", originalDescriptor);
        } else if (hadOwnSummarize) {
          rawEngine.summarize = original;
        } else {
          delete (rawEngine as { summarize?: unknown }).summarize;
        }
      }
    };
  }, "kagari-team-compaction.summarize()");
}
