import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../presets/kagari/plugins/spawn/index.js'
import { appendChildName } from '../presets/kagari/plugins/lib/name.js'

const parent = { id: 'parent-1' }
const exec = () => ({ agent: parent, signal: new AbortController().signal })

function harness(options = {}) {
  const tools = new Map()
  const appends = []
  const renames = []
  let activation
  let cancelled
  let childStatus = options.childStatus ?? 'running'
  const childId = options.childId ?? 'child-1'
  const capabilities = options.capabilities ?? {}
  const sessionTitle = options.sessionTitle === true
    ? {
        rename(session, title) {
          renames.push({ session, title })
          return { title: title.trim() }
        },
      }
    : undefined
  const ctx = {
    get(name) {
      return name === 'sessionTitle' ? sessionTitle : undefined
    },
    tools: { register(definition) { tools.set(definition.name, definition) } },
    subagents: {
      getProvider(name) {
        if (name === 'spawn') return { capabilities }
        if (name === 'agentport:codex') {
          return {
            capabilities: {
              agentOptions: true,
              agentPreset: false,
              outputSchema: false,
              depthLimit: false,
            },
          }
        }
        return undefined
      },
      async startActivation(spec) {
        activation = spec
        return {
          childId,
          messageId: 'message-1',
          result: Promise.resolve({ stopReason: 'completed', output: [] }),
          dispose: async () => {},
        }
      },
      async listChildren() { return [{ id: childId }] },
    },
    agents: {
      get(id) {
        if (id !== childId) return undefined
        return {
          get status() { return childStatus },
          cancel(cause, cancelOptions) {
            if (options.cancelThrows === true) throw new Error('child is not running')
            if (options.cancelSetsStatus !== undefined) childStatus = options.cancelSetsStatus
            cancelled = { cause, options: cancelOptions }
          },
          session: {
            append(type, data) { appends.push({ type, data }) },
          },
        }
      },
    },
  }
  apply(ctx, {
    maxDepth: 3,
    ...(options.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
    models: [
      { alias: 'fast', provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
      { alias: 'slow', provider: 'provider-b', model: 'model-b' },
    ],
    ...(options.defaultModel === undefined ? {} : { defaultModel: options.defaultModel }),
    ...(options.models === undefined ? {} : { models: options.models }),
    ...(options.roles === undefined ? {} : { roles: options.roles }),
  })
  return { tools, getActivation: () => activation, getCancelled: () => cancelled, getAppends: () => appends, getRenames: () => renames }
}

test('spawns a caller-delivered native activation', async () => {
  const h = harness()
  const out = await h.tools.get('spawn').execute({ prompt: 'do work', description: 'worker' }, exec())
  assert.deepEqual(out, {
    childId: 'child-1',
    external: false,
    messageId: 'message-1',
    briefComplete: { goal: false, acceptance: false, constraints: false, scope: false, interaction: false },
  })
  const activation = h.getActivation()
  assert.equal(activation.provider, 'spawn')
  assert.equal(activation.delivery, 'caller')
  assert.equal(activation.label, 'worker')
  assert.equal(activation.request.parent, parent)
  assert.equal(activation.request.maxDepth, 3)
  assert.deepEqual(activation.request.prompt, [{ type: 'text', text: 'do work' }])
})

test('resolves a model alias and rejects unknown aliases', async () => {
  const h = harness()
  await h.tools.get('spawn').execute({ prompt: 'work', model: 'fast' }, exec())
  assert.deepEqual(h.getActivation().request.agentOptions, {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  })
  await assert.rejects(
    h.tools.get('spawn').execute({ prompt: 'work', model: 'missing' }, exec()),
    /unknown model alias/,
  )
})

test('resolves a role into a user prompt and spawn defaults', async () => {
  const h = harness({
    roles: {
      reviewer: {
        prompt: 'You are the reviewer.',
        channel: 'user',
        model: 'fast',
        cwd: '/review',
        preset: 'review',
        description: 'Reviewer',
        skillFilter: { include: ['code-review'] },
      },
    },
  })
  assert.match(h.tools.get('spawn').description, /reviewer/)
  await h.tools.get('spawn').execute({ role: 'reviewer', prompt: 'review X' }, exec())
  const activation = h.getActivation()
  assert.equal(activation.label, 'Reviewer')
  assert.equal(activation.request.agentPreset, 'review')
  assert.equal(activation.request.cwd, '/review')
  assert.equal(activation.request.maxDepth, 3)
  assert.deepEqual(activation.request.agentOptions, {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  })
  assert.deepEqual(activation.request.skillFilter, { include: ['code-review'] })
  assert.deepEqual(activation.request.prompt, [
    { type: 'text', text: 'You are the reviewer.\n\nreview X' },
  ])
})

test('explicit spawn arguments override role defaults', async () => {
  const h = harness({
    roles: {
      worker: {
        prompt: 'role',
        channel: 'user',
        model: 'fast',
        cwd: '/role',
        preset: 'role-preset',
        description: 'Role label',
        maxDepth: 1,
      },
    },
  })
  await h.tools.get('spawn').execute({
    role: 'worker',
    prompt: 'task',
    model: 'slow',
    cwd: '/explicit',
    preset: 'explicit',
    description: 'Explicit',
  }, exec())
  const activation = h.getActivation()
  assert.equal(activation.label, 'Explicit')
  assert.equal(activation.request.agentPreset, 'explicit')
  assert.equal(activation.request.cwd, '/explicit')
  assert.equal(activation.request.maxDepth, 1)
  assert.deepEqual(activation.request.agentOptions, {
    provider: 'provider-b',
    model: 'model-b',
  })
})

test('defaults internal roles to system and the configured defaultModel', async () => {
  const h = harness({
    defaultModel: 'slow',
    capabilities: { systemPrompt: true },
    roles: { reviewer: { prompt: 'Role rules' } },
  })
  await h.tools.get('spawn').execute({ role: 'reviewer', prompt: 'task' }, exec())
  const activation = h.getActivation()
  assert.equal(activation.request.systemPrompt, 'Role rules')
  assert.deepEqual(activation.request.agentOptions, {
    provider: 'provider-b',
    model: 'model-b',
  })

  const without = harness({ roles: { reviewer: { prompt: 'Role rules' } } })
  await assert.rejects(
    without.tools.get('spawn').execute({ role: 'reviewer', prompt: 'task' }, exec()),
    /systemPrompt/,
  )
})

test('rejects a defaultModel outside the models table', () => {
  assert.throws(
    () => harness({ defaultModel: 'missing' }),
    /defaultModel "missing" is not in the models table/,
  )
})

test('system channels require provider capability and pass the prompt separately', async () => {
  const appendRole = { prompt: 'Role rules', channel: 'appendSystem' }
  const without = harness({ roles: { reviewer: appendRole } })
  await assert.rejects(
    without.tools.get('spawn').execute({ role: 'reviewer', prompt: 'task' }, exec()),
    /exposes no append slot/,
  )

  const append = harness({
    capabilities: { appendSystemPrompt: true },
    roles: { reviewer: appendRole },
  })
  await append.tools.get('spawn').execute({ role: 'reviewer', prompt: 'task' }, exec())
  const appendActivation = append.getActivation()
  assert.equal(appendActivation.request.appendSystemPrompt, 'Role rules')
  assert.deepEqual(appendActivation.request.prompt, [{ type: 'text', text: 'task' }])

  const system = harness({
    capabilities: { systemPrompt: true },
    roles: { reviewer: { prompt: 'Role rules', channel: 'system' } },
  })
  await system.tools.get('spawn').execute({ role: 'reviewer', prompt: 'task' }, exec())
  const systemActivation = system.getActivation()
  assert.equal(systemActivation.request.systemPrompt, 'Role rules')
  assert.deepEqual(systemActivation.request.prompt, [{ type: 'text', text: 'task' }])
})

test('rejects unknown roles and unregistered external backends', async () => {
  const h = harness({ roles: { local: { prompt: 'role', channel: 'user' } } })
  await assert.rejects(
    h.tools.get('spawn').execute({ role: 'missing', prompt: 'task' }, exec()),
    /unknown role "missing"/,
  )

  const external = harness({
    roles: { remote: { prompt: 'role', channel: 'user', backend: 'agentport:missing' } },
  })
  await assert.rejects(
    external.tools.get('spawn').execute({ role: 'remote', prompt: 'task' }, exec()),
    /but that provider is not registered/,
  )
})

test('spawns an external role through AgentPort prompt channels', async () => {
  const h = harness({
    childId: 'ext-child',
    roles: {
      remote: {
        prompt: 'Role rules',
        backend: 'agentport:codex',
        model: 'external-model',
        skillFilter: { allow: ['git-review'] },
      },
    },
  })
  const out = await h.tools.get('spawn').execute({ role: 'remote', prompt: 'task' }, exec())
  const activation = h.getActivation()
  assert.equal(out.external, true)
  assert.equal(activation.provider, 'agentport:codex')
  assert.equal(activation.label, 'remote')
  assert.deepEqual(activation.request.prompt, [{ type: 'text', text: 'task' }])
  assert.deepEqual(activation.request.agentOptions, {
    agentport: {
      appendSystemPrompt: 'Role rules',
      model: 'external-model',
      skills: ['git-review'],
    },
  })
  assert.equal('maxDepth' in activation.request, false)
  assert.equal('agentPreset' in activation.request, false)
  assert.equal('systemPrompt' in activation.request, false)
  assert.equal('appendSystemPrompt' in activation.request, false)
  assert.equal('skillFilter' in activation.request, false)
})

test('external roles support system and user channels', async () => {
  const system = harness({
    childId: 'ext-child',
    roles: {
      remote: {
        prompt: 'Role rules',
        backend: 'agentport:codex',
        channel: 'system',
      },
    },
  })
  await system.tools.get('spawn').execute({ role: 'remote', prompt: 'task' }, exec())
  assert.deepEqual(system.getActivation().request.agentOptions, {
    agentport: { systemPrompt: 'Role rules' },
  })

  const user = harness({
    childId: 'ext-child',
    defaultModel: 'slow',
    roles: {
      remote: {
        prompt: 'Role rules',
        backend: 'agentport:codex',
        channel: 'user',
      },
    },
  })
  await user.tools.get('spawn').execute({ role: 'remote', prompt: 'task' }, exec())
  const activation = user.getActivation()
  assert.deepEqual(activation.request.prompt, [
    { type: 'text', text: 'Role rules\n\ntask' },
  ])
  assert.equal(activation.request.agentOptions, undefined)
})

test('loads role prompts from file and directory sources', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kagari-role-'))
  try {
    const file = join(dir, 'role.md')
    writeFileSync(file, '---\nname: smoke\ndescription: Smoke role\n---\nFrom file\n')
    const fileHarness = harness({ roles: { fileRole: { source: file, channel: 'user' } } })
    await fileHarness.tools.get('spawn').execute({ role: 'fileRole', prompt: 'task' }, exec())
    assert.deepEqual(fileHarness.getActivation().request.prompt, [
      { type: 'text', text: 'From file\n\ntask' },
    ])

    const roleDir = join(dir, 'reviewer')
    mkdirSync(roleDir)
    writeFileSync(join(roleDir, 'PERSONA.md'), 'From persona')
    const dirHarness = harness({ roles: { reviewer: { source: roleDir, channel: 'user' } } })
    await dirHarness.tools.get('spawn').execute({ role: 'reviewer', prompt: 'task' }, exec())
    assert.deepEqual(dirHarness.getActivation().request.prompt, [
      { type: 'text', text: 'From persona\n\ntask' },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rejects invalid role definitions at load', () => {
  assert.throws(
    () => harness({ roles: { bad: { channel: 'user' } } }),
    /define exactly one of "prompt" or "source"/,
  )
  assert.throws(
    () => harness({ roles: { bad: { prompt: 'x', source: 'y' } } }),
    /define exactly one of "prompt" or "source"/,
  )
  assert.throws(
    () => harness({ roles: { bad: { prompt: 'x', channel: 'bogus' } } }),
    /"channel" must be one of/,
  )
  assert.throws(
    () => harness({ roles: { bad: { prompt: 'x', maxDepth: -1 } } }),
    /"maxDepth"/,
  )
  assert.throws(
    () => harness({ roles: { bad: { prompt: 'x', backend: 'agentport:' } } }),
    /must name an AgentPort adapter/,
  )
  assert.throws(() => harness({ roles: [] }), /"roles" must be an object/)
  assert.throws(
    () => harness({ models: [{ alias: 'broken', provider: 'p' }] }),
    /each "models" entry must define non-empty "alias", "provider", and "model"/,
  )
})

test('stores an independent durable child name and reports it in cards', async () => {
  const h = harness()
  const out = await h.tools.get('spawn').execute({ prompt: 'task', name: 'worker-a' }, exec())
  assert.equal(out.name, 'worker-a')
  assert.deepEqual(h.getAppends(), [
    {
      type: 'session/title',
      data: { title: 'worker-a', messageSeqs: [], source: { kind: 'user' } },
    },
  ])

  const call = h.tools.get('spawn').presentCall({ name: 'worker-a', prompt: 'task' })
  assert.equal(call.card, 'generic')
  assert.equal(call.title, 'Spawn worker-a')

  const meta = h.tools.get('spawn').output.presentationMeta(
    { name: 'worker-a', prompt: 'task', role: 'reviewer', model: 'fast' },
    out,
  )
  assert.deepEqual(meta, {
    childId: 'child-1',
    name: 'worker-a',
    role: 'reviewer',
    model: 'fast',
  })
  const result = h.tools.get('spawn').presentResult({}, { content: [], isError: false, meta })
  assert.equal(result.card, 'generic')
  assert.equal(result.title, 'Spawned worker-a')
  assert.match(result.content[0].text, /child: child-1/)
})

test('persists the child name through the title service when available', async () => {
  const h = harness({ sessionTitle: true })
  const out = await h.tools.get('spawn').execute({ prompt: 'task', name: 'worker-b' }, exec())
  assert.equal(out.name, 'worker-b')
  assert.deepEqual(h.getRenames().map(r => r.title), ['worker-b'])
  assert.deepEqual(h.getAppends(), [])
})

test('passes an AgentPort harness suffix and rejects internal-only options', async () => {
  const h = harness({
    childId: 'ext-child',
    roles: {
      remote: {
        prompt: 'Role rules',
        backend: 'agentport:codex:reviewer',
        channel: 'appendSystem',
      },
    },
  })
  await h.tools.get('spawn').execute({ role: 'remote', prompt: 'task' }, exec())
  const activation = h.getActivation()
  assert.equal(activation.provider, 'agentport:codex')
  assert.deepEqual(activation.request.agentOptions, {
    agentport: { appendSystemPrompt: 'Role rules', harness: 'reviewer' },
  })

  assert.throws(
    () => harness({ roles: { remote: { prompt: 'x', backend: 'agentport:codex', preset: 'review' } } }),
    /external roles do not use "preset"/,
  )
  assert.throws(
    () => harness({ roles: { remote: { prompt: 'x', backend: 'agentport:codex', maxDepth: 1 } } }),
    /external roles do not use "maxDepth"/,
  )
  assert.throws(
    () => harness({ roles: { remote: { prompt: 'x', backend: 'agentport:codex', skillFilter: { deny: ['a'] } } } }),
    /only support "skillFilter.allow"/,
  )
})

test('interrupt does not cancel an idle child', async () => {
  const h = harness({ childStatus: 'idle' })
  const out = await h.tools.get('interrupt').execute({ subagent_id: 'child-1' }, exec())
  assert.deepEqual(out, { interrupted: false, childId: 'child-1' })
  assert.equal(h.getCancelled(), undefined)
})

test('rejects malformed model tables and depth config', () => {
  assert.throws(
    () => harness({ maxDepth: -1 }),
    /"maxDepth" must be a non-negative safe integer/,
  )
  assert.throws(
    () => harness({
      models: [
        { alias: 'dup', provider: 'p', model: 'm' },
        { alias: 'dup', provider: 'p', model: 'm' },
      ],
    }),
    /duplicate model alias "dup"/,
  )
})

test('rejects caller preset and empty harness on external roles', async () => {
  const h = harness({
    roles: { remote: { prompt: 'role', backend: 'agentport:codex', channel: 'appendSystem' } },
  })
  await assert.rejects(
    h.tools.get('spawn').execute({ role: 'remote', prompt: 'task', preset: 'x' }, exec()),
    /"preset" is not supported/,
  )

  const trailing = harness({
    roles: { remote: { prompt: 'role', backend: 'agentport:codex:', channel: 'appendSystem' } },
  })
  await assert.rejects(
    trailing.tools.get('spawn').execute({ role: 'remote', prompt: 'task' }, exec()),
    /invalid external backend/,
  )
})

test('interrupt reports false when the cancel races a stop', async () => {
  const h = harness({ cancelThrows: true })
  const out = await h.tools.get('interrupt').execute({ subagent_id: 'child-1' }, exec())
  assert.deepEqual(out, { interrupted: false, childId: 'child-1' })
})

test('rejects internal appendSystem without a provider append slot', async () => {
  const h = harness({ roles: { reviewer: { prompt: 'Role', channel: 'appendSystem' } } })
  await assert.rejects(
    h.tools.get('spawn').execute({ role: 'reviewer', prompt: 'task' }, exec()),
    /exposes no append slot/,
  )
})

test('maps external name to the AgentPort label', async () => {
  const h = harness({
    childId: 'ext-child',
    roles: { remote: { prompt: 'role', backend: 'agentport:codex', channel: 'appendSystem' } },
  })
  const out = await h.tools.get('spawn').execute({ role: 'remote', prompt: 'task', name: 'n1' }, exec())
  const activation = h.getActivation()
  assert.equal(out.name, 'n1')
  assert.equal(activation.label, 'n1')
  assert.equal(activation.request.agentOptions.agentport.label, 'n1')
})

test('interrupt reports false when the child stops during cancel', async () => {
  const h = harness({ cancelSetsStatus: 'idle' })
  const out = await h.tools.get('interrupt').execute({ subagent_id: 'child-1' }, exec())
  assert.deepEqual(out, { interrupted: false, childId: 'child-1' })
})

test('interrupts an external child from the catalog', async () => {
  const h = harness({ childId: 'ext-child' })
  const out = await h.tools.get('interrupt').execute({ subagent_id: 'ext-child' }, exec())
  assert.deepEqual(out, { interrupted: true, childId: 'ext-child' })
  assert.deepEqual(h.getCancelled(), { cause: { kind: 'user' }, options: { keepInbox: true } })
})

test('normalizes the fallback title without the title service', () => {
  const appends = []
  const agent = { session: { append(type, data) { appends.push({ type, data }) } } }
  const ctx = { get() { return undefined } }
  const name = appendChildName(ctx, agent, '  long   name  ')
  assert.equal(name, 'long name')
  assert.deepEqual(appends, [{
    type: 'session/title',
    data: { title: 'long name', messageSeqs: [], source: { kind: 'user' } },
  }])
})

test('interrupt cancels with keepInbox', async () => {
  const h = harness()
  const out = await h.tools.get('interrupt').execute({ subagent_id: 'child-1' }, exec())
  assert.deepEqual(out, { interrupted: true, childId: 'child-1' })
  assert.deepEqual(h.getCancelled(), { cause: { kind: 'user' }, options: { keepInbox: true } })
})

test('interrupt rejects non-children', async () => {
  const h = harness()
  await assert.rejects(
    h.tools.get('interrupt').execute({ subagent_id: 'other' }, exec()),
    /not a direct child/,
  )
})
