/**
 * `kagari-spawn` — the scheduler's spawn and interrupt operations.
 *
 * Spawn uses the native spawn provider with `delivery: 'caller'`: the child
 * runs as a managed activation, but the manager does not push a settlement
 * notice to the parent. `subagent_read` becomes the only collection point.
 * The request carries the optional preset, model alias, cwd, and depth; the
 * child label doubles as the human-readable name.
 *
 * Interrupt cancels the child's active turn with `keepInbox: true`, so queued
 * messages survive for a later turn.
 */

export const name = 'kagari-spawn'

export const inject = ['tools', 'subagents', 'agents']

const DEFAULT_MAX_DEPTH = 3

function modelOptions(models, alias) {
  if (typeof alias !== 'string' || alias === '') return undefined
  const entry = models.find(candidate => candidate.alias === alias)
  if (entry === undefined) {
    const allowed = models.map(candidate => candidate.alias).join(', ')
    throw new Error(`unknown model alias "${alias}" (allowed: ${allowed === '' ? '(none configured)' : allowed})`)
  }
  return {
    provider: entry.provider,
    model: entry.model,
    ...(entry.reasoningEffort === undefined ? {} : { reasoningEffort: entry.reasoningEffort }),
    ...(entry.maxTokens === undefined ? {} : { maxTokens: entry.maxTokens }),
  }
}

export function apply(ctx, config = {}) {
  const models = Array.isArray(config.models) ? config.models : []
  const maxDepth = Number.isSafeInteger(config.maxDepth) && config.maxDepth >= 0
    ? config.maxDepth
    : DEFAULT_MAX_DEPTH

  ctx.tools.register({
    name: 'spawn',
    description:
      'Create a child session and deliver its first message. The child runs as a managed native activation; no settlement notice is pushed to you. Collect it with subagent_read. Optional: preset, model alias, cwd, and a human-readable name.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'First user message / task for the child.' },
        description: { type: 'string', description: 'Short display label for the child.' },
        name: { type: 'string', description: 'Human-readable name; used as the label when description is omitted.' },
        preset: { type: 'string', description: 'Preset id for the child composition; omission joins the parent preset.' },
        model: { type: 'string', description: 'Model alias from the deployment allowlist.' },
        cwd: { type: 'string', description: 'Absolute working directory for the child.' },
      },
      required: ['prompt'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['childId'],
        properties: {
          childId: { type: 'string' },
          messageId: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `spawned ${value.childId}; collect with subagent_read`,
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('spawn requires a calling agent')
      if (typeof args.prompt !== 'string' || args.prompt.trim() === '') {
        throw new Error('spawn requires a non-empty prompt')
      }
      const label = (args.description ?? args.name ?? 'kagari child').trim() || 'kagari child'
      const agentOptions = modelOptions(models, args.model)
      const request = {
        prompt: [{ type: 'text', text: args.prompt }],
        parent,
        ...(args.preset === undefined ? {} : { agentPreset: args.preset }),
        ...(agentOptions === undefined ? {} : { agentOptions }),
        ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
        maxDepth,
      }
      const started = await ctx.subagents.startActivation({
        provider: 'spawn',
        label,
        request,
        signal: exec.signal,
        delivery: 'caller',
      })
      // The caller owns collection; the activation result must not surface as
      // an unhandled rejection when the child settles.
      started.result.then(() => {}, () => {})
      return {
        childId: started.childId,
        ...(started.messageId === undefined ? {} : { messageId: started.messageId }),
      }
    },
  })

  ctx.tools.register({
    name: 'interrupt',
    description:
      'Interrupt a direct child\'s active turn. Queued messages survive (keepInbox); the session remains usable for a corrective message.',
    parameters: {
      type: 'object',
      properties: {
        subagent_id: { type: 'string', description: 'Direct child session id.' },
      },
      required: ['subagent_id'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['interrupted', 'childId'],
        properties: {
          interrupted: { type: 'boolean' },
          childId: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.interrupted ? `interrupted ${value.childId}` : `cannot interrupt ${value.childId}` }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('interrupt requires a calling agent')
      const children = await ctx.subagents.listChildren(parent.id, exec.signal)
      if (!children.some(child => child.id === args.subagent_id)) {
        throw new Error(`interrupt: "${args.subagent_id}" is not a direct child of this agent`)
      }
      const child = ctx.agents.get(args.subagent_id)
      if (child === undefined) {
        return { interrupted: false, childId: args.subagent_id }
      }
      child.cancel({ kind: 'user' }, { keepInbox: true })
      return { interrupted: true, childId: args.subagent_id }
    },
  })
}
