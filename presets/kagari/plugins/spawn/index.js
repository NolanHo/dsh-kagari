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
 *
 * A configured role supplies prompt text and spawn defaults. The role prompt
 * renders into the user prompt, or into the child's system prompt when the
 * spawn provider advertises `systemPrompt` / `appendSystemPrompt`.
 */

import { describeRoles, loadRoles, renderRolePrompt } from './roles.js'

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

/**
 * Build AgentPort's per-call options for an external role.
 *
 * AgentPort reads `agentOptions.agentport`; the prompt channels, adapter model,
 * and per-call skill list ride there. The provider's adapter/harness validates
 * every field before the external process starts.
 */
function externalAgentOptions(model, rendered, skillFilter) {
  const agentport = {
    ...(rendered.systemPrompt === undefined ? {} : { systemPrompt: rendered.systemPrompt }),
    ...(rendered.appendSystemPrompt === undefined
      ? {}
      : { appendSystemPrompt: rendered.appendSystemPrompt }),
    ...(typeof model === 'string' && model !== '' ? { model } : {}),
    ...(Array.isArray(skillFilter?.allow) && skillFilter.allow.length > 0
      ? { skills: [...skillFilter.allow] }
      : {}),
  }
  return Object.keys(agentport).length === 0 ? undefined : { agentport }
}

export function apply(ctx, config = {}) {
  const models = Array.isArray(config.models) ? config.models : []
  const maxDepth = Number.isSafeInteger(config.maxDepth) && config.maxDepth >= 0
    ? config.maxDepth
    : DEFAULT_MAX_DEPTH
  const defaultModel = typeof config.defaultModel === 'string' && config.defaultModel.trim() !== ''
    ? config.defaultModel.trim()
    : undefined
  if (defaultModel !== undefined && !models.some(entry => entry.alias === defaultModel)) {
    throw new Error(`kagari-spawn: defaultModel "${defaultModel}" is not in the models table`)
  }
  const roles = loadRoles(config.roles)

  ctx.tools.register({
    name: 'spawn',
    description:
      'Create a child session and deliver its first message. The child runs as a managed native activation; no settlement notice is pushed to you. Collect it with subagent_read. Optional: role, preset, model alias, cwd, and a human-readable name. '
      + describeRoles(roles),
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'First user message / task for the child.' },
        role: { type: 'string', description: 'Configured role id; supplies the role prompt, channel, and spawn defaults. The tool description lists configured role ids.' },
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
      const role = args.role === undefined ? undefined : roles.get(args.role)
      if (args.role !== undefined && role === undefined) {
        const available = [...roles.keys()].join(', ')
        throw new Error(`spawn: unknown role "${args.role}" (configured: ${available === '' ? '(none)' : available})`)
      }
      const external = role !== undefined && role.backend !== 'internal'
      const providerName = external ? role.backend : 'spawn'
      const provider = typeof ctx.subagents.getProvider === 'function'
        ? ctx.subagents.getProvider(providerName)
        : undefined
      if (external && provider === undefined) {
        throw new Error(`spawn: role "${role.id}" targets "${role.backend}", but that provider is not registered`)
      }
      const rendered = role === undefined
        ? { prompt: args.prompt }
        : renderRolePrompt(
          role,
          args.prompt,
          // The AgentPort provider carries both channels through agentOptions.agentport;
          // its adapter/harness validates support before the external process starts.
          external ? { systemPrompt: true, appendSystemPrompt: true } : provider?.capabilities ?? {},
        )
      const requestedLabel = args.description ?? args.name ?? role?.description ?? role?.name ?? role?.id
      const label = typeof requestedLabel === 'string' && requestedLabel.trim() !== ''
        ? requestedLabel.trim()
        : 'kagari child'
      const selectedPreset = external ? undefined : args.preset ?? role?.preset
      const selectedCwd = args.cwd ?? role?.cwd
      // A role may tighten the deployment depth cap, never raise it.
      const selectedMaxDepth = role?.maxDepth === undefined
        ? maxDepth
        : Math.min(role.maxDepth, maxDepth)
      const agentOptions = external
        ? externalAgentOptions(args.model ?? role?.model, rendered, role?.skillFilter)
        : modelOptions(models, args.model ?? role?.model ?? defaultModel)
      const request = {
        prompt: [{ type: 'text', text: rendered.prompt }],
        parent,
        ...(selectedPreset === undefined ? {} : { agentPreset: selectedPreset }),
        ...(agentOptions === undefined ? {} : { agentOptions }),
        ...(selectedCwd === undefined ? {} : { cwd: selectedCwd }),
        ...(external || rendered.systemPrompt === undefined
          ? {}
          : { systemPrompt: rendered.systemPrompt }),
        ...(external || rendered.appendSystemPrompt === undefined
          ? {}
          : { appendSystemPrompt: rendered.appendSystemPrompt }),
        ...(external || role?.skillFilter === undefined ? {} : { skillFilter: role.skillFilter }),
        ...(external ? {} : { maxDepth: selectedMaxDepth }),
      }
      const started = await ctx.subagents.startActivation({
        provider: providerName,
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
