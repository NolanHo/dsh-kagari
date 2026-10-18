import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../presets/kagari/plugins/spawn/index.js'

const parent = { id: 'parent-1' }
const exec = () => ({ agent: parent, signal: new AbortController().signal })

function harness() {
  const tools = new Map()
  let activation
  let cancelled
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition) } },
    subagents: {
      async startActivation(spec) {
        activation = spec
        return {
          childId: 'child-1',
          messageId: 'message-1',
          result: Promise.resolve({ stopReason: 'completed', output: [] }),
          dispose: async () => {},
        }
      },
      async listChildren() { return [{ id: 'child-1' }] },
    },
    agents: {
      get(id) {
        if (id !== 'child-1') return undefined
        return {
          cancel(cause, options) { cancelled = { cause, options } },
        }
      },
    },
  }
  apply(ctx, {
    maxDepth: 3,
    models: [{ alias: 'fast', provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }],
  })
  return { tools, getActivation: () => activation, getCancelled: () => cancelled }
}

test('spawns a caller-delivered native activation', async () => {
  const h = harness()
  const out = await h.tools.get('spawn').execute({ prompt: 'do work', description: 'worker' }, exec())
  assert.deepEqual(out, { childId: 'child-1', messageId: 'message-1' })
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
