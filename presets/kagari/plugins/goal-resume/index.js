/**
 * `kagari-goal-resume` — let a human turn resume a paused goal through the
 * official `update_goal` tool.
 *
 * Upstream deliberately rejects `update_goal { action: "resume" }` when the
 * model is not the owner. kagari's durable-goal workflow needs the owner to be
 * able to delegate that resume back to the model in an ordinary human turn.
 * The official tool already performs the direct-human and live-driver checks
 * before it throws `GOAL_TOOL_RESUME_PAUSED`; this plugin observes that one
 * normalized failure, performs the goal-service transition, and returns the
 * same compact success value the official tool uses. The core tool package
 * stays untouched.
 */

export const name = 'kagari-goal-resume'

export const inject = ['tools', 'goals', 'agents']

const GOAL_VALUE_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        goal: { type: 'null', required: true },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        goal: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            id: { type: 'string', required: true },
            revision: { type: 'integer', required: true },
            objective: { type: 'string', required: true },
            phase: { type: 'string', required: true, enum: ['active', 'paused', 'blocked', 'complete'] },
            roundsStarted: { type: 'integer', required: true },
            maxGoalRounds: { type: 'integer', required: true },
            blockedReason: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
              },
            },
          },
        },
        activation: { type: 'string', required: true, enum: ['armed', 'disarmed'] },
      },
    },
  ],
}

function goalValue(goal) {
  return {
    goal: {
      id: goal.id,
      revision: goal.revision,
      objective: goal.objective,
      phase: goal.phase,
      roundsStarted: goal.roundsStarted,
      maxGoalRounds: goal.maxGoalRounds,
      ...(goal.blockedReason === undefined ? {} : {
        blockedReason: { code: goal.blockedReason.code, message: goal.blockedReason.message },
      }),
    },
    activation: goal.activation,
  }
}

export function apply(ctx) {
  ctx.effect(() => ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'update_goal') return next()
    const args = exec.arguments
    if (args === null || typeof args !== 'object' || args.action !== 'resume') return next()
    const result = await next()
    // The official tool checked the live root human turn before refusing; only
    // that exact refusal is eligible for the kagari transition.
    if (!result.isError || result.error?.info?.code !== 'GOAL_TOOL_RESUME_PAUSED') return result
    const agent = exec.agent
    if (agent === undefined) return result
    let resumed
    try {
      resumed = ctx.goals.resume(agent, { id: args.goal_id, revision: args.revision })
    } catch {
      return result
    }
    const value = goalValue(resumed)
    return {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(value) }],
      value,
    }
  }), 'kagari-goal-resume.tools-execute')
}
