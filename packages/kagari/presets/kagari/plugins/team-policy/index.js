/**
 * `kagari-team-policy` — scheduler-aware replacement for the generic Team
 * prompt when Agent Teams is enabled on a KAGARI session.
 *
 * The base Team plugin describes coordination through the standard subagent
 * tools. KAGARI owns the same tree through `spawn`, `list`, `subagent_read`,
 * `interrupt`, and `wait_for`; this scoped section shadows the global
 * `team:policy` so the model is not told to call tools it does not have.
 */

export const name = "kagari-team-policy";

export const inject = ["systemPrompt"];

const POLICY = [
  "# kagari team coordination",
  "",
  "Agent Teams is enabled for this session. The shared task board owns",
  "ownership, dependencies, and progress; KAGARI owns session lifecycle, result",
  "delivery, and waits.",
  "",
  "Use KAGARI's scheduler tools: `spawn` creates a child; `send_message` reaches",
  "it; `subagent_read` waits for a terminal result; `interrupt` stops the",
  "current turn; `list` shows children. Use `wait_for` only for external state",
  "and `job_output` for jobs. Do not substitute the standard `subagent`,",
  "`subagent_fork`, `list_agents`, `interrupt_agent`, or `wait_agent`",
  "instructions for these KAGARI tools.",
  "",
  "## Team task workflow",
  "",
  "1. Create tasks with `team_task_create`, recording dependencies and advisory",
  "   `write_scopes` before starting work.",
  "2. The Team Lead binds a ready, unowned task with `spawn({ task_id })`.",
  "   KAGARI validates readiness, creates the child, and reassigns the task to",
  "   that child before `spawn` returns. Only the Lead may bind a task; a child",
  "   cannot use `task_id` to reassign its own spawn to another member.",
  "3. The child performs the task. Task readiness never starts a child; KAGARI",
  "   spawn is still the only thing that creates the child.",
  "4. Completion is explicit. Read the latest task with `team_task_get`, then",
  "   use `team_task_update` with its current revision: `complete` on success,",
  "   or `release`/`reopen` when the work must return to the board. The Lead",
  "   should complete after collecting; a native child with Team tools may",
  "   complete its own task. Do not assume an external AgentPort child has the",
  "   DSH Team tools.",
  "5. Collect the child's verbatim result with `subagent_read`. A Team task",
  "   change does not wake the owner, end a read/wait, or add an inbox message;",
  "   use `send_message` when a member must act.",
  "",
  "Owners are KAGARI child ids or names from `spawn`/`list`. If `spawn` reports",
  "that the child started but task assignment failed, do not silently spawn",
  "again: inspect the child and the task, then repair the assignment or collect",
  "the child.",
  "",
  "KAGARI children may run in a different `cwd`, including AgentPort remote",
  "sessions. Team's shared-workspace assumption and `write_scopes` are advisory,",
  "not filesystem locks. Keep the append-only `worklog.md` as the durable audit",
  "trail; the task board is the live coordination view.",
].join("\n");

/**
 * Whether Agent Teams is enabled for the exact caller.
 * @param {object} ctx
 * @param {unknown} agent
 * @returns {boolean}
 */
function enabled(ctx, agent) {
  const teams = typeof ctx.get === "function" ? ctx.get("agentTeams") : undefined;
  if (teams === undefined || agent === undefined) return false;
  try {
    return teams.isEnabled(agent) === true;
  } catch {
    return false;
  }
}

/** The scoped policy text, exported for tests. */
export function teamPolicyText() {
  return POLICY;
}

/**
 * Register the scoped Team policy. A scoped section with the same name shadows
 * the global base-Team section; disabling Team leaves both sections empty.
 * @param {object} ctx
 */
export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: "team:policy",
        order: ctx.systemPrompt.getSectionOrder("TEAM_POLICY"),
        text: ({ agent }) => (enabled(ctx, agent) ? POLICY : ""),
      }),
    "kagari-team-policy.section()",
  );
}
