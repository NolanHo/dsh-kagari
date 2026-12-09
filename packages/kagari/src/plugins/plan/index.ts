/**
 * `kagari-plan` — plan mode whose exit belongs to the owner.
 *
 * The shipped plan-mode lets the model end the mode by calling
 * `exit_plan_mode`, which presents the plan for a review the model itself
 * decided to start. kagari moves that decision to the owner (PLAN-MODE-SPEC
 * §2.4): the model's call is refused, and `/go` — a command only the owner
 * issues — ends plan mode and authorizes execution. Goal creation stays the
 * model's own step (§4): the plugin never builds a goal, it states in the
 * plan-mode section (in `agent.cordis.yml`) and in the `/go` notice that the
 * model creates one, so the objective carries the plan's motivation rather
 * than a mechanical restatement.
 *
 * The plugin must be mounted inside the same `planMode` isolation group as
 * `@deepseek-ai/dsh-plan-mode`: cordis keys an isolated service per scope, so a
 * consumer outside that group resolves a different (absent) instance.
 *
 * Exiting through the service — `ctx.planMode.set(agent, false)` — rather than
 * appending `plan/mode` directly keeps the controller's pending-intent
 * bookkeeping and mode narration intact; the selection applies from the next
 * accepted in-turn pre-step when a turn is open.
 */

import { randomUUID } from "node:crypto";
import type { AgentLike, Disposer, KagariContext, ToolExecLike } from "../../types/dsh.ts";

export interface PlanModeState {
  readonly active: boolean;
  readonly pending?: boolean;
}

export interface PlanModeServiceLike {
  get(agent: AgentLike): PlanModeState;
  set(agent: AgentLike, active: boolean): string;
}

export interface SteerableAgentLike extends AgentLike {
  steer(message: unknown): unknown;
}

export interface PlanCommandResult {
  readonly kind: "success" | "error";
  readonly text: string;
}

export interface PlanCommandInvocation {
  readonly agent: SteerableAgentLike;
  readonly rawInput: string;
}

export interface PlanCommandsServiceLike {
  register(definition: {
    readonly name: string;
    readonly description: string;
    readonly handler: (invocation: PlanCommandInvocation) => PlanCommandResult;
  }): unknown;
}

export interface PlanCommandContext extends KagariContext {
  readonly commands: PlanCommandsServiceLike;
}

export interface PlanPluginConfig {
  /** Optional external model alias recommended by `/goplus` (codex-primary mode). */
  readonly codexPrimaryModel?: string;
}

export interface PlanContext extends KagariContext {
  readonly planMode: PlanModeServiceLike;
  on(event: string, listener: (...args: never[]) => unknown): Disposer;
  effect(run: () => Disposer | void, label?: string): Disposer;
  inject(deps: readonly string[], callback: (ctx: PlanCommandContext) => unknown): Disposer | void;
}

export const name = "kagari-plan";

export const inject = ["tools", "planMode"];

/** The shipped model-facing exit tool; kept refused for the mode's lifetime. */
const EXIT_TOOL = "exit_plan_mode";

const EXIT_REFUSED = [
  "KAGARI_PLAN_OWNER_ONLY: exit_plan_mode is refused — in this session the owner ends plan mode, not the model.",
  "- Present the plan as a reply (or keep it in the spec file) and name what is still open and what you need the owner to decide; do not call this tool again.",
  "- The owner ends plan mode with /go (or /goplus to run this session codex-primary) once they have read and approved the plan." +
    " That command is the authorization to execute.",
  '- After it, create the goal with `goal(action: "set")` before the first executing step.',
].join("\n");

interface PlanGoalNotice {
  readonly role: "user";
  readonly id: string;
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
  readonly source: { readonly kind: "user" };
}

function goalNotice(codexPrimary = false, codexPrimaryModel?: string): PlanGoalNotice {
  const codexDispatchHint =
    typeof codexPrimaryModel === "string" && codexPrimaryModel.trim() !== ""
      ? `\`subagent({ model: "${codexPrimaryModel.trim()}" })\``
      : '`subagent({ provider: "agentport:codex", ... })` (or your configured codex model)';
  return {
    role: "user",
    id: `kagari-plan:go:${randomUUID()}`,
    content: [
      {
        type: "text",
        text: [
          codexPrimary
            ? "kagari plan: the owner ran /goplus — plan mode is over, execution is authorized, and this session runs codex-primary."
            : "kagari plan: the owner ran /go — plan mode is over and execution is authorized.",
          "- Create the goal now: call `goal` with action `set` and an objective that opens with the spec file's path, names the spec as the governing contract to follow and to consult whenever you are unsure rather than trusting your memory of it, and then states the motivation — what the work is for and what not doing it costs. The objective is replayed in every automatic round, so that path is how the contract survives compaction.",
          codexPrimary
            ? `- Implementation goes to codex, not to you: hand each piece over with ${codexDispatchHint} and a self-contained brief — it sees none of this conversation and has no kagari tools.`
            : "- Then execute the plan. The goal carries the work forward without the owner prompting each round; return to them on completion or a real blocker.",
          codexPrimary
            ? "- Your three jobs in this mode: talk with the owner and get the target settled, turn it into one dispatch-ready prompt, and carry codex questions back — answer what you can, escalate real decisions to the owner."
            : null,
          codexPrimary
            ? "- Keep the goal and worklog discipline: the goal carries the work across rounds; record decisions, data and artifacts in worklog.md beside the spec."
            : null,
          '- Record as you go in a worklog.md beside the spec: one entry per decision, datum, piece of knowledge, insight or artifact, each opening with a minute-precision timestamp and a one-line title. It is the retrospective and audit trail the owner reads later, so the file is append-only: never rewrite it, and the harness refuses a write or edit that would drop existing text — a correction is a new entry. Figures stay inline, tables under ten rows stay inline, anything longer becomes a referenced file. The owner reads it months later to answer "why did we decide this" — write for that reader, not for a progress bar.',
        ]
          .filter((line): line is string => line !== null)
          .join("\n"),
      },
    ],
    // The owner ran /go: this notice is the authorization record. The goal tool
    // accepts `goal` from any live turn, so the human-attributed source gates
    // nothing on the tool side; it stays `user` because the owner issued the
    // transition and the transcript should read that way.
    source: { kind: "user" },
  };
}

/** Whether the session's effective selected plan mode is active (pending selection overrides logged state). */
function inPlanMode(ctx: PlanContext, agent: AgentLike): boolean {
  const state = ctx.planMode.get(agent);
  return state.pending !== undefined ? state.pending : state.active;
}

export function apply(ctx: PlanContext, config: PlanPluginConfig = {}): void {
  ctx.effect(
    () =>
      ctx.on(
        "tools/pre-execute",
        async (exec: ToolExecLike, next: () => Promise<unknown> | unknown) => {
          if (exec.name !== EXIT_TOOL || exec.agent === undefined) return next();
          if (!inPlanMode(ctx, exec.agent)) return next();
          return {
            kind: "deny",
            reason: EXIT_REFUSED,
            info: { name: "KagariPlanError", code: "KAGARI_PLAN_OWNER_ONLY" },
          };
        },
      ),
    "kagari-plan.exit-refusal",
  );

  ctx.inject(["commands"], (commandCtx) => {
    const authorize = (
      agent: SteerableAgentLike,
      rawInput: string,
      commandName: string,
      codexPrimary: boolean,
    ): PlanCommandResult => {
      if (rawInput.trim() !== "") {
        return { kind: "error", text: `Usage: /${commandName} (no arguments).` };
      }
      if (!inPlanMode(ctx, agent)) {
        return {
          kind: "error",
          text: `Not in plan mode: /${commandName} ends a plan-mode session and authorizes execution. Nothing changed.`,
        };
      }
      const outcome = ctx.planMode.set(agent, false);
      if (outcome === "noop") {
        return {
          kind: "error",
          text: `Not in plan mode: /${commandName} ends a plan-mode session and authorizes execution. Nothing changed.`,
        };
      }
      agent.steer(goalNotice(codexPrimary, config.codexPrimaryModel));
      const suffix = codexPrimary
        ? " Execution authorized; this session runs codex-primary — codex implements, the model briefs and verifies."
        : " Execution authorized — the model creates the goal from the plan.";
      return {
        kind: "success",
        text:
          outcome === "queued"
            ? `Leaving plan mode from the next step.${suffix}`
            : `Plan mode off.${suffix}`,
      };
    };
    commandCtx.commands.register({
      name: "go",
      description: "Owner: end plan mode and authorize execution",
      handler: ({ agent, rawInput }) => authorize(agent, rawInput, "go", false),
    });
    commandCtx.commands.register({
      name: "goplus",
      description: "Owner: end plan mode and run this session codex-primary",
      handler: ({ agent, rawInput }) => authorize(agent, rawInput, "goplus", true),
    });
  });
}
