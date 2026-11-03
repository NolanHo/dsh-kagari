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

export const name = 'kagari-plan'

export const inject = ['tools', 'planMode']

/** The shipped model-facing exit tool; kept refused for the mode's lifetime. */
const EXIT_TOOL = 'exit_plan_mode'

const EXIT_REFUSED = [
  'KAGARI_PLAN_OWNER_ONLY: exit_plan_mode is refused — in this session the owner ends plan mode, not the model.',
  '- Present the plan as a reply (or keep it in the spec file) and name what is still open and what you need the owner to decide; do not call this tool again.',
  '- The owner ends plan mode with /go once they have read and approved the plan. That command is the authorization to execute.',
  '- After /go, create the goal with create_goal before the first executing step.',
].join('\n')

function goalNotice() {
  return {
    role: 'user',
    id: `kagari-plan:go:${crypto.randomUUID()}`,
    content: [{
      type: 'text',
      text: [
        'kagari plan: the owner ran /go — plan mode is over and execution is authorized.',
        "- Create the goal now: call create_goal with an objective taken from the plan's motivation — what the work is for and what not doing it costs — not a restatement of the task line.",
        '- Then execute the plan. The goal carries the work forward without the owner prompting each round; return to them on completion or a real blocker.',
        '- Record as you go. Keep a worklog.md beside the spec: one entry per decision, datum, piece of knowledge, insight or artifact, each opening with a minute-precision timestamp and a one-line title, append-only. Figures stay inline, tables under ten rows stay inline, anything longer becomes a referenced file. The owner reads it months later to answer "why did we decide this" — write for that reader, not for a progress bar.',
      ].join('\n'),
    }],
    // The owner ran /go: this instruction carries their authority, and the goal
    // tool only accepts `create_goal` from a turn holding a human-authored
    // message. Attributing it to the owner is what makes that turn human, the
    // same way DSH marks the text that `/plan on <message>` carries.
    source: { kind: 'user' },
  }
}

/** Whether the session is in plan mode now, or has a selection awaiting the next accepted pre-step. */
function inPlanMode(ctx, agent) {
  const state = ctx.planMode.get(agent)
  return state.active || state.pending === true
}

export function apply(ctx) {
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== EXIT_TOOL || exec.agent === undefined) return next()
    if (!inPlanMode(ctx, exec.agent)) return next()
    return {
      kind: 'deny',
      reason: EXIT_REFUSED,
      info: { name: 'KagariPlanError', code: 'KAGARI_PLAN_OWNER_ONLY' },
    }
  }), 'kagari-plan.exit-refusal')

  ctx.inject(['commands'], commandCtx => {
    commandCtx.commands.register({
      name: 'go',
      description: 'Owner: end plan mode and authorize execution',
      handler: ({ agent, rawInput }) => {
        if (rawInput.trim() !== '') {
          return { kind: 'error', text: 'Usage: /go (no arguments).' }
        }
        if (!inPlanMode(ctx, agent)) {
          return {
            kind: 'error',
            text: 'Not in plan mode: /go ends a plan-mode session and authorizes execution. Nothing changed.',
          }
        }
        // The notice below is the only account of this transition the model needs.
        const outcome = ctx.planMode.set(agent, false, { narrate: false })
        agent.steer(goalNotice())
        return {
          kind: 'success',
          text: outcome === 'queued'
            ? 'Leaving plan mode from the next step. Execution authorized — the model creates the goal from the plan.'
            : 'Plan mode off. Execution authorized — the model creates the goal from the plan.',
        }
      },
    })
  })
}
