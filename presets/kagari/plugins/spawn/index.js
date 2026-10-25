/**
 * `kagari-spawn` — the scheduler's spawn and interrupt operations.
 *
 * Spawn uses the native spawn provider with `delivery: 'caller'`: the child
 * runs as a managed activation, but the manager does not push a settlement
 * notice to the parent. `subagent_read` is the collection point for internal
 * and external children; external AgentPort children appear in the native
 * catalog with their catalog terminal fact and label.
 *
 * A caller selects a role or a model alias; it never selects a backend. The
 * alias/role configuration resolves the backend, the product model id, and the
 * reasoning effort, and every spawn result reports that resolved tuple so a
 * misreported model is auditable after the fact.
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
import { sharedWatches } from '../lib/watch.js'
import {
  INTERNAL_BACKEND,
  externalModelOptions,
  internalModelOptions,
  loadModelCatalog,
  resolveModel,
} from './models.js'
import { describeRoles, loadRoles, renderRolePrompt } from './roles.js'

export const name = 'kagari-spawn'

export const inject = ['tools', 'subagents', 'agents', 'sessionTitle']

const DEFAULT_MAX_DEPTH = 3

/**
 * Build AgentPort's per-call options for an external dispatch.
 *
 * AgentPort reads `agentOptions.agentport`; the prompt channels, adapter model,
 * reasoning effort, and per-call skill list ride there. The provider's
 * adapter/harness validates every field before the external process starts.
 * The top-level `agentOptions.reasoningEffort` is native-only, so effort must
 * travel inside the AgentPort envelope.
 */
function externalAgentOptions(entry, reasoningEffort, rendered, skillFilter, label) {
  const agentport = {
    ...(rendered.systemPrompt === undefined ? {} : { systemPrompt: rendered.systemPrompt }),
    ...(rendered.appendSystemPrompt === undefined
      ? {}
      : { appendSystemPrompt: rendered.appendSystemPrompt }),
    ...(entry.harness === undefined ? {} : { harness: entry.harness }),
    ...(label === undefined ? {} : { label }),
    ...externalModelOptions(entry, reasoningEffort),
    ...(Array.isArray(skillFilter?.allow) && skillFilter.allow.length > 0
      ? { skills: [...skillFilter.allow] }
      : {}),
  }
  return Object.keys(agentport).length === 0 ? undefined : { agentport }
}

/**
 * Resolve one spawn request into the backend and the alias entry it dispatches
 * through.
 *
 * A role pins its backend at load time. A caller alias must resolve to that
 * same backend; with no role, the alias itself decides the provider, and an
 * internal alias without an explicit model falls back to `defaultModel`.
 * @returns {{entry?: Readonly<object>, backend: string, external: boolean, reasoningEffort?: string}}
 */
function resolveDispatch(catalog, role, requestedAlias, defaultModel) {
  const callerEntry = requestedAlias === undefined ? undefined : resolveModel(catalog, requestedAlias)
  if (role !== undefined && callerEntry !== undefined && callerEntry.backend !== role.backend) {
    throw new Error(
      `spawn: model alias "${callerEntry.alias}" resolves to backend "${callerEntry.backend}", `
      + `but role "${role.id}" is "${role.backend}"`,
    )
  }
  if (role?.allowedModels !== undefined && callerEntry !== undefined
    && !role.allowedModels.includes(callerEntry.alias)) {
    throw new Error(
      `spawn: model alias "${callerEntry.alias}" is not allowed for role "${role.id}" `
      + `(allowed: ${role.allowedModels.join(', ')})`,
    )
  }
  const entry = callerEntry
    ?? role?.modelEntry
    ?? (role === undefined && defaultModel !== undefined ? resolveModel(catalog, defaultModel) : undefined)
  const backend = role === undefined ? entry?.backend ?? INTERNAL_BACKEND : role.backend
  const reasoningEffort = callerEntry !== undefined
    ? callerEntry.reasoningEffort
    : role !== undefined ? role.reasoningEffort : entry?.reasoningEffort
  return {
    ...(entry === undefined ? {} : { entry }),
    backend,
    external: backend !== INTERNAL_BACKEND,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

export function apply(ctx, config = {}) {
  const catalog = loadModelCatalog(config.models)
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
  if (defaultModel !== undefined) {
    const entry = catalog.get(defaultModel)
    if (entry === undefined) {
      throw new Error(`kagari-spawn: defaultModel "${defaultModel}" is not in the models table`)
    }
    if (entry.external) {
      throw new Error(`kagari-spawn: defaultModel "${defaultModel}" is external; defaultModel applies only to internal roles`)
    }
  }
  const roles = loadRoles(config.roles, {
    root: config.rolesRoot,
    models: catalog,
    ...(defaultModel === undefined ? {} : { defaultModel }),
  })

  ctx.tools.register({
    name: 'spawn',
    description:
      'Create a child session and deliver its first message. The child runs as a managed native activation; no settlement notice is pushed to you. Collect an internal or external child with subagent_read; external AgentPort children appear in the native catalog with their label and terminal fact. '
      + 'Select a role (the normal selection) or a model alias override; both resolve the backend, product model, and reasoning effort from configuration, and the result reports that resolved tuple. '
      + 'For a complex or high-stakes change, dispatch two independent reviews in parallel with both models — reviewer + consult, or reviewer twice with different `model` — collect both with subagent_read, and merge their blocking/should-fix findings as a union under the strictest verdict. '
      + describeRoles(roles),
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'First user message / task for the child.' },
        role: { type: 'string', description: 'Configured role id. A role is the normal selection: it supplies the role prompt, channel, and spawn defaults, and pins the backend/model/effort. The tool description lists every role with its backend, model, and effort.' },
        description: { type: 'string', description: 'Short display label for the child.' },
        name: { type: 'string', description: 'Durable independent name; internal children store it in the title log, external AgentPort children use it as the label.' },
        preset: { type: 'string', description: 'Preset id for an internal child composition; omission joins the parent preset. External roles reject it.' },
        model: { type: 'string', description: 'Configured model alias override. It must resolve to the same backend as the role and, when the role declares allowedModels, be one of its listed aliases; with no role, an external alias routes to its AgentPort provider. There is no backend parameter: configuration owns the backend.' },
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
          backend: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string' },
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
          ...(value.backend === undefined ? {} : { backend: value.backend }),
          ...(typeof args?.role === 'string' ? { role: args.role } : {}),
          ...(value.model === undefined ? {} : { model: value.model }),
          ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
          ...(typeof args?.description === 'string' ? { label: args.description } : {}),
        }
      },
      render: (_args, value) => {
        const facts = [
          value.backend === undefined ? undefined : `backend ${value.backend}`,
          value.model === undefined ? undefined : `model ${value.model}`,
          value.reasoningEffort === undefined ? undefined : `effort ${value.reasoningEffort}`,
        ].filter(fact => fact !== undefined)
        return [{
          type: 'text',
          text: `spawned ${value.childId} (${facts.join(', ')}); collect with subagent_read`,
        }]
      },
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
      if (typeof meta.backend === 'string') lines.push(`backend: ${meta.backend}`)
      if (typeof meta.model === 'string') lines.push(`model: ${meta.model}`)
      if (typeof meta.reasoningEffort === 'string') lines.push(`effort: ${meta.reasoningEffort}`)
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
      const requestedAlias = typeof args.model === 'string' && args.model.trim() !== ''
        ? args.model.trim()
        : undefined
      const dispatch = resolveDispatch(catalog, role, requestedAlias, defaultModel)
      const external = dispatch.external
      if (external && args.preset !== undefined) {
        const owner = role === undefined ? 'an external model alias' : `role "${role.id}"`
        throw new Error(`spawn: ${owner} is external; "preset" is not supported`)
      }
      const externalEntry = external ? dispatch.entry : undefined
      if (external && externalEntry === undefined) {
        // Load-time validation guarantees an external backend always has an alias;
        // falling back to the native provider here would silently misroute the child.
        throw new Error(`spawn: external backend "${dispatch.backend}" resolved no model alias`)
      }
      const providerName = externalEntry === undefined ? 'spawn' : `agentport:${externalEntry.adapter}`
      const provider = typeof ctx.subagents.getProvider === 'function'
        ? ctx.subagents.getProvider(providerName)
        : undefined
      if (external && provider === undefined) {
        throw new Error(`spawn: ${role === undefined ? `model alias "${requestedAlias}"` : `role "${role.id}"`} targets "${providerName}", but that provider is not registered`)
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
      const agentOptions = externalEntry !== undefined
        ? externalAgentOptions(externalEntry, dispatch.reasoningEffort, rendered, role?.skillFilter, childName)
        : dispatch.entry === undefined
          ? undefined
          : internalModelOptions(dispatch.entry, dispatch.reasoningEffort)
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
      // Heartbeat and the wake tick observe the child through its own session
      // log. A caller-delivered spawn gets no settlement push, and an AgentPort
      // child emits no per-turn lifecycle edge at all, so this registration is
      // the only reliable statement that the child is open (dsh-kagari#4).
      try {
        sharedWatches().open({
          parentId: parent.id,
          childId: started.childId,
          startedAt: Date.now(),
          provider: providerName,
        })
      } catch (error) {
        ctx.logger?.warn?.('kagari-spawn: child watch not persisted', error)
      }
      const audit = briefAudit(args.prompt)
      setBrief(started.childId, audit)
      const persistedName = childName === undefined || external
        ? undefined
        : appendChildName(ctx, ctx.agents.get(started.childId), childName)
      const reportedName = external ? childName : persistedName
      return {
        childId: started.childId,
        external,
        ...(reportedName === undefined ? {} : { name: reportedName }),
        ...(started.messageId === undefined ? {} : { messageId: started.messageId }),
        backend: dispatch.backend,
        ...(dispatch.entry === undefined ? {} : { model: dispatch.entry.model }),
        ...(dispatch.reasoningEffort === undefined ? {} : { reasoningEffort: dispatch.reasoningEffort }),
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
