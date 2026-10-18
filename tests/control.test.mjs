import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../presets/kagari/plugins/control/index.js'

const parent = { id: 'parent-1' }
const exec = () => ({ agent: parent, signal: new AbortController().signal })

function harness() {
  const tools = new Map()
  let sent
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition) } },
    subagents: {
      async sendMessage(sender, id, content, options) {
        sent = { sender, id, content, options }
        return 'message-1'
      },
      async listChildren() {
        return [
          { id: 'child-1', mode: 'continuable', label: 'worker' },
          { id: 'one-shot-1', mode: 'one-shot' },
        ]
      },
      async listDescendants() {
        return [
          { id: 'child-1', mode: 'continuable', label: 'worker', parentId: 'parent-1', depth: 1 },
          { id: 'grand-1', mode: 'continuable', label: 'grand', parentId: 'child-1', depth: 2 },
        ]
      },
    },
    agents: { get: id => id === 'child-1' ? { status: 'running' } : undefined },
  }
  apply(ctx)
  return { tools, getSent: () => sent }
}

test('send_message delegates to the continuation manager', async () => {
  const h = harness()
  const out = await h.tools.get('send_message').execute({ agent_id: 'child-1', message: 'continue' }, exec())
  assert.deepEqual(out, { messageId: 'message-1' })
  assert.deepEqual(h.getSent().content, [{ type: 'text', text: 'continue' }])
  assert.equal(h.getSent().id, 'child-1')
})

test('list hides one-shot children and reports running status', async () => {
  const h = harness()
  const out = await h.tools.get('list').execute({}, exec())
  assert.deepEqual(out, [
    { kind: 'child', id: 'child-1', label: 'worker', status: 'running' },
  ])
  assert.match(h.tools.get('list').output.render({}, out)[0].text, /child-1 \[running\]/)
})

test('list descendants carries parent and depth', async () => {
  const h = harness()
  const out = await h.tools.get('list').execute({ scope: 'descendants' }, exec())
  assert.deepEqual(out, [
    { kind: 'child', id: 'child-1', label: 'worker', status: 'running', parent: 'parent-1', depth: 1 },
    { kind: 'child', id: 'grand-1', label: 'grand', status: 'inactive', parent: 'child-1', depth: 2 },
  ])
})
