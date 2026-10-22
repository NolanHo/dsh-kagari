/**
 * `kagari-spawn` — the scheduler's spawn and interrupt operations.
 *
 * Spawn uses the native spawn provider with `delivery: 'caller'`: the child
 * runs as a managed activation, but the manager does not push a settlement
 * notice to the parent. `subagent_read` is the collection point for internal
 * and external children; external AgentPort children appear in the native
 * catalog with their catalog terminal fact and label. The request carries the optional preset, model alias, cwd, and depth; the
 * child label doubles as the human-readable name.
 *
 * Interrupt cancels the child's active turn with `keepInbox: true`, so queued
 * messages survive for a later turn.
 *
 * A configured role supplies prompt text and spawn defaults. The role prompt
 * renders into the user prompt, or into the child's system prompt when the
 * spawn provider advertises `systemPrompt` / `appendSystemPrompt`.
 */

import { briefAudit, setBrief } from '../lib/brief.js'
import { appendChildName } from '../lib/name.js'
import { describeRoles, loadRoles, renderRolePrompt } from './roles.js'

export const name = 'kagari-spawn'

export const inject = ['tools', 'subagents', 'agents', 'sessionTitle']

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
function externalAgentOptions(model, rendered, skillFilter, harness, label) {
  const agentport = {
    ...(rendered.systemPrompt === undefined ? {} : { systemPrompt: rendered.systemPrompt }),
    ...(rendered.appendSystemPrompt === undefined
      ? {}
      : { appendSystemPrompt: rendered.appendSystemPrompt }),
    ...(harness === undefined ? {} : { harness }),
    ...(label === undefined ? {} : { label }),
    ...(typeof model === 'string' && model !== '' ? { model } : {}),
    ...(Array.isArray(skillFilter?.allow) && skillFilter.allow.length > 0
      ? { skills: [...skillFilter.allow] }
      : {}),
  }
  return Object.keys(agentport).length === 0 ? undefined : { agentport }
}

/** Split `agentport:<adapter>[:<harness>]` into the base provider and harness. */
function parseExternalBackend(backend) {
  const [kind, adapter, ...rest] = backend.split(':')
  if (kind !== 'agentport' || adapter === undefined || adapter === '') {
    throw new Error(`spawn: invalid external backend "${backend}"`)
  }
  const harness = rest.length === 0 ? undefined : rest.join(':')
  if (harness === '') throw new Error(`spawn: invalid external backend "${backend}"`)
  return { provider: `agentport:${adapter}`, harness }
}

export function apply(ctx, config = {}) {
  const models = Array.isArray(config.models) ? config.models : []
  const aliases = new Set()
  for (const entry of models) {
    if (entry === null || typeof entry !== 'object'
      || typeof entry.alias !== 'string' || entry.alias.trim() === ''
      || typeof entry.provider !== 'string' || entry.provider.trim() === ''
      || typeof entry.model !== 'string' || entry.model.trim() === '') {
      throw new Error('kagari-spawn: each "models" entry must define non-empty "alias", "provider", and "model"')
    }
    if (aliases.has(entry.alias)) {
      throw new Error(`kagari-spawn: duplicate model alias "${entry.alias}"`)
    }
    aliases.add(entry.alias)
  }
  if (config.maxDepth !== undefined
    && (!Number.isSafeInteger(config.maxDepth) || config.maxDepth < 0)) {
    throw new Error('kagari-spawn: "maxDepth" must be a non-negative safe integer')
  }
  const maxDepth = Number.isSafeInteger(config.maxDepth) && config.maxDepth >= 0
    ? config.maxDepth
    : DEFAULT_MAX_DEPTH
  const defaultModel = typeof config.defaultModel === 'string' && config.defaultModel.trim() !== ''
    ? config.defaultModel.trim()
    : undefined
  if (defaultModel !== undefined && !models.some(entry => entry.alias === defaultModel)) {
    throw new Error(`kagari-spawn: defaultModel "${defaultModel}" is not in the models table`)
  }
  const roles = loadRoles(config.roles, { root: config.rolesRoot })

  ctx.tools.register({
    name: 'spawn',
    description:
      'Create a child session and deliver its first message. The child runs as a managed native activation; no settlement notice is pushed to you. Collect an internal or external child with subagent_read; external AgentPort children appear in the native catalog with their label and terminal fact. Optional: role, preset, model alias, cwd, and a human-readable name. '
      + describeRoles(roles),
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'First user message / task for the child.' },
        role: { type: 'string', description: 'Configured role id; supplies the role prompt, channel, and spawn defaults. The tool description lists configured role ids.' },
        description: { type: 'string', description: 'Short display label for the child.' },
        name: { type: 'string', description: 'Durable independent name; internal children store it in the title log, external AgentPort children use it as the label.' },
        preset: { type: 'string', description: 'Preset id for an internal child composition; omission joins the parent preset. External roles reject it.' },
        model: { type: 'string', description: 'Model alias for internal roles, or adapter model id for external roles.' },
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
          external: { type: 'boolean' },
          name: { type: 'string' },
          messageId: { type: 'string' },
          briefComplete: {
            type: 'object',
            additionalProperties: false,
            properties: {
              goal: { type: 'boolean' },
              acceptance: { type: 'boolean' },
              constraints: { type: 'boolean' },
              scope: { type: 'boolean' },
              interaction: { type: 'boolean' },
            },
          },
        },
      },
      presentationMeta(args, value) {
        return {
          childId: value.childId,
          ...(value.name === undefined ? {} : { name: value.name }),
          ...(typeof args?.role === 'string' ? { role: args.role } : {}),
          ...(typeof args?.model === 'string' ? { model: args.model } : {}),
          ...(typeof args?.description === 'string' ? { label: args.description } : {}),
        }
      },
      render: (_args, value) => [{
        type: 'text',
        text: `spawned ${value.childId}; collect with subagent_read`,
      }],
    },
    presentCall(args) {
      const name = typeof args?.name === 'string' && args.name.trim() !== ''
        ? args.name.trim()
        : typeof args?.role === 'string' ? args.role : undefined
      const prompt = typeof args?.prompt === 'string' && args.prompt !== ''
        ? [{ type: 'text', text: args.prompt.length > 600 ? `${args.prompt.slice(0, 600)}…` : args.prompt }]
        : undefined
      return {
        card: 'generic',
        title: name === undefined ? 'Spawn subagent' : `Spawn ${name}`,
        ...(prompt === undefined ? {} : { content: prompt }),
      }
    },
    presentResult(_args, result) {
      if (result.isError) return undefined
      const meta = result.meta ?? {}
      const childId = typeof meta.childId === 'string' ? meta.childId : 'unknown'
      const lines = [`child: ${childId}`]
      if (typeof meta.name === 'string') lines.push(`name: ${meta.name}`)
      if (typeof meta.label === 'string') lines.push(`label: ${meta.label}`)
      if (typeof meta.role === 'string') lines.push(`role: ${meta.role}`)
      if (typeof meta.model === 'string') lines.push(`model: ${meta.model}`)
      return {
        card: 'generic',
        title: typeof meta.name === 'string' ? `Spawned ${meta.name}` : `Spawned ${childId}`,
        content: [{ type: 'text', text: lines.join('\n') }],
      }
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
      const childName = typeof args.name === 'string' && args.name.trim() !== ''
        ? args.name.trim()
        : undefined
      const external = role !== undefined && role.backend !== 'internal'
      if (external && args.preset !== undefined) {
        throw new Error(`spawn: role "${role.id}" is external; "preset" is not supported`)
      }
      const externalTarget = external ? parseExternalBackend(role.backend) : undefined
      const providerName = externalTarget === undefined ? 'spawn' : externalTarget.provider
      const provider = typeof ctx.subagents.getProvider === 'function'
        ? ctx.subagents.getProvider(providerName)
        : undefined
      if (external && provider === undefined) {
        throw new Error(`spawn: role "${role.id}" targets "${role.backend}", but that provider is not registered`)
      }
      if (!external && role?.channel === 'appendSystem'
        && provider?.capabilities?.appendSystemPrompt !== true) {
        throw new Error(`spawn: role "${role.id}" uses appendSystem, but provider "spawn" exposes no append slot`)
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
      const requestedLabel = args.description ?? role?.description ?? role?.name ?? childName ?? role?.id
      const label = external && childName !== undefined
        ? childName
        : (typeof requestedLabel === 'string' && requestedLabel.trim() !== ''
          ? requestedLabel.trim()
          : 'kagari child')
      const selectedPreset = external ? undefined : args.preset ?? role?.preset
      const selectedCwd = args.cwd ?? role?.cwd
      // A role may tighten the deployment depth cap, never raise it.
      const selectedMaxDepth = role?.maxDepth === undefined
        ? maxDepth
        : Math.min(role.maxDepth, maxDepth)
      const agentOptions = external
        ? externalAgentOptions(args.model ?? role?.model, rendered, role?.skillFilter, externalTarget?.harness, childName)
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
      const audit = briefAudit(args.prompt)
      setBrief(started.childId, audit)
      const persistedName = childName === undefined || external
        ? undefined
        : appendChildName(ctx, ctx.agents.get(started.childId), childName)
      const reportedName = external ? childName : persistedName
      return {
        childId: started.childId,
        external: external === true,
        ...(reportedName === undefined ? {} : { name: reportedName }),
        ...(started.messageId === undefined ? {} : { messageId: started.messageId }),
        briefComplete: audit,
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
      if (child === undefined || child.status !== 'running') {
        return { interrupted: false, childId: args.subagent_id }
      }
      try {
        child.cancel({ kind: 'user' }, { keepInbox: true })
      } catch (error) {
        // The child may stop between the status check and the cancel; that is
        // not an interrupted turn.
        return { interrupted: false, childId: args.subagent_id }
      }
      return { interrupted: child.status !== 'idle', childId: args.subagent_id }
    },
  })
}
