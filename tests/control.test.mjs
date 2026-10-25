import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../presets/kagari/plugins/control/index.js'
import { WakeLedger, __setSharedLedger } from '../presets/kagari/plugins/lib/wake-ledger.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const parent = { id: 'parent-1' }
const exec = () => ({ agent: parent, signal: new AbortController().signal })

function harness(options = {}) {
  const tools = new Map()
  let sent
  const children = options.children ?? [
    { id: 'child-1', mode: 'continuable', label: 'worker' },
    { id: 'one-shot-1', mode: 'one-shot' },
  ]
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition) } },
    subagents: {
      async sendMessage(sender, id, content, options) {
        sent = { sender, id, content, options }
        return 'message-1'
      },
      async listChildren() { return children },
      async listDescendants() {
        return [
          { id: 'child-1', mode: 'continuable', label: 'worker', parentId: 'parent-1', depth: 1 },
          { id: 'grand-1', mode: 'continuable', label: 'grand', parentId: 'child-1', depth: 2 },
        ]
      },
    },
    agents: { get: id => id === 'child-1' ? { status: 'running' } : undefined },
    sessionPersistence: {
      async open(id) {
        const name = options.names?.[id]
        return {
          read: async () => ({
            events: name === undefined ? [] : [{ type: 'session/title', data: { title: name } }],
          }),
          close: async () => {},
        }
      },
    },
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
    { kind: 'child', id: 'child-1', label: 'worker', status: 'running', settled: false, pendingSettlements: 0 },
  ])
  assert.match(h.tools.get('list').output.render({}, out)[0].text, /child-1 \[running\]/)
})

test('list carries a durable name beside the label', async () => {
  const h = harness({ names: { 'child-1': 'worker-a' } })
  const out = await h.tools.get('list').execute({}, exec())
  assert.deepEqual(out, [
    { kind: 'child', id: 'child-1', label: 'worker', name: 'worker-a', status: 'running', settled: false, pendingSettlements: 0 },
  ])
  assert.match(h.tools.get('list').output.render({}, out)[0].text, /worker-a \(worker\)/)
  const card = h.tools.get('list').presentResult({}, out)
  assert.equal(card.card, 'generic')
  assert.equal(card.title, 'Sessions')
  assert.match(card.content[0].text, /worker-a \(worker\)/)
})

test('list includes external AgentPort rows with their label', async () => {
  const h = harness({
    children: [{ id: 'ext-1', mode: 'external', source: 'external', label: 'ext-name' }],
  })
  const out = await h.tools.get('list').execute({}, exec())
  assert.deepEqual(out, [
    { kind: 'child', id: 'ext-1', label: 'ext-name', name: 'ext-name', status: 'inactive', settled: true, pendingSettlements: 0 },
  ])
  assert.match(h.tools.get('list').output.render({}, out)[0].text, /ext-name/)
})

test('list descendants carries parent and depth', async () => {
  const h = harness()
  const out = await h.tools.get('list').execute({ scope: 'descendants' }, exec())
  assert.deepEqual(out, [
    { kind: 'child', id: 'child-1', label: 'worker', status: 'running', settled: false, pendingSettlements: 0, parent: 'parent-1', depth: 1 },
    { kind: 'child', id: 'grand-1', label: 'grand', status: 'inactive', settled: true, pendingSettlements: 0, parent: 'child-1', depth: 2 },
  ])
})

test('list filters by status and carries the brief audit', async () => {
  const h = harness({
    children: [
      { id: 'child-1', mode: 'continuable', label: 'worker' },
      { id: 'child-2', mode: 'continuable', label: 'idle-worker' },
    ],
  })
  const list = h.tools.get('list')
  const sleeping = await list.execute({ status: 'inactive' }, exec())
  assert.deepEqual(sleeping.map(entry => entry.id), ['child-2'])
  const dormant = await list.execute({ status: 'dormant' }, exec())
  assert.deepEqual(dormant.map(entry => entry.id), ['child-2'])
  assert.equal(dormant[0].settled, true)
  const running = await list.execute({ status: 'running' }, exec())
  assert.deepEqual(running.map(entry => entry.id), ['child-1'])
})

test('list include=pending returns uncollected settlements', async () => {
  const ledger = new WakeLedger(join(tmpdir(), `control-wake-${process.pid}.json`))
  __setSharedLedger(ledger)
  ledger.recordPending({ parentId: 'parent-1', childId: 'child-9', settledAt: 123, outcome: 'success', stopReason: 'completed' })
  const h = harness()
  const out = await h.tools.get('list').execute({ include: 'pending' }, exec())
  assert.deepEqual(out, [{
    kind: 'pending', id: 'child-9', childId: 'child-9', settledAt: 123, status: 'pending', attempts: 0,
  }])
})

test('pending render shows status and attempts', () => {
  const h = harness()
  const list = h.tools.get('list')
  const text = list.output.render({}, [{
    kind: 'pending', childId: 'child-9', status: 'escalated', settledAt: 0, attempts: 3,
  }])[0].text
  assert.match(text, /child-9 \[escalated\]/)
  assert.match(text, /attempts=3/)
})
