import assert from 'node:assert/strict'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WakeLedger, __setSharedLedger, wakeMessageId } from '../presets/kagari/plugins/lib/wake-ledger.js'
import { apply, wakeTick } from '../presets/kagari/plugins/wake/index.js'

function harness() {
  const handlers = new Map()
  const delivered = []
  const parent = {
    id: 'parent-1',
    status: 'idle',
    followup(message) { delivered.push(message) },
  }
  const child = { id: 'child-1', session: { header: { parentSession: 'parent-1' } } }
  const ctx = {
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) },
    effect(run) { run(); return () => {} },
    agents: { get: id => id === 'parent-1' ? parent : id === 'child-1' ? child : undefined },
    sessionPersistence: { open: async () => ({ header: { parentSession: 'parent-1' }, close: async () => {} }) },
  }
  apply(ctx, { tickMs: 1e9, graceMs: 0 })
  return { ctx, handlers, delivered, parent, fire: (name, info) => handlers.get(name)?.(info) }
}

test('records pending on end and wakes with a deterministic id', async () => {
  const ledger = new WakeLedger(join(tmpdir(), `wake-${process.pid}-1.json`))
  __setSharedLedger(ledger)
  const h = harness()
  h.fire('subagent/start', { id: 'child-1' })
  h.fire('subagent/end', { id: 'child-1', stopReason: 'completed' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ledger.pendingCount('parent-1'), 1)
  const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.deepEqual(delivered, ['child-1'])
  assert.equal(h.delivered.length, 1)
  assert.equal(h.delivered[0].id, wakeMessageId(ledger.all()[0]))
  assert.equal(h.delivered[0].source.kind, 'plugin:kagari-wake')
})

test('backoff prevents immediate duplicate wakes and escalates after max attempts', async () => {
  const ledger = new WakeLedger(join(tmpdir(), `wake-${process.pid}-2.json`))
  __setSharedLedger(ledger)
  const h = harness()
  h.fire('subagent/start', { id: 'child-1' })
  h.fire('subagent/end', { id: 'child-1', stopReason: 'completed' })
  await new Promise(resolve => setImmediate(resolve))

  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.equal(h.delivered.length, 1)
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.equal(h.delivered.length, 1, 'backoff blocks the immediate retry')

  const entry = ledger.all()[0]
  entry.nextAttemptAt = 0
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.equal(h.delivered.length, 2)
  entry.nextAttemptAt = 0
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.equal(h.delivered.length, 3)
  assert.equal(entry.status, 'escalated')
  entry.nextAttemptAt = 0
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.equal(h.delivered.length, 3, 'escalated entries stop waking')
})

test('collected settlements stop waking', async () => {
  const ledger = new WakeLedger(join(tmpdir(), `wake-${process.pid}-3.json`))
  __setSharedLedger(ledger)
  const h = harness()
  h.fire('subagent/start', { id: 'child-1' })
  h.fire('subagent/end', { id: 'child-1', stopReason: 'completed' })
  await new Promise(resolve => setImmediate(resolve))
  ledger.markCollected('parent-1', 'child-1')
  const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.deepEqual(delivered, [])
  assert.equal(h.delivered.length, 0)
})
