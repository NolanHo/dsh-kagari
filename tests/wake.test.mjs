import assert from 'node:assert/strict'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WakeLedger, __setSharedLedger, wakeMessageId } from '../presets/kagari/plugins/lib/wake-ledger.js'
import { apply, wakeTick } from '../presets/kagari/plugins/wake/index.js'

function ledgerFor(name) {
  const ledger = new WakeLedger(join(tmpdir(), `wake-${process.pid}-${name}.json`))
  __setSharedLedger(ledger)
  return ledger
}

function harness({ failDelivery = false } = {}) {
  const handlers = new Map()
  const delivered = []
  let enqueueCalls = 0
  const parent = {
    id: 'parent-1',
    status: 'idle',
    followup(message) {
      enqueueCalls += 1
      if (failDelivery) throw new Error('inbox rejected')
      delivered.push(message)
    },
  }
  const child = { id: 'child-1', session: { header: { parentSession: 'parent-1' } } }
  const ctx = {
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) },
    effect(run) { run(); return () => {} },
    agents: { get: id => id === 'parent-1' ? parent : id === 'child-1' ? child : undefined },
    sessionPersistence: {
      open: async () => ({ header: { parentSession: 'parent-1' }, read: async () => ({ events: [] }), close: async () => {} }),
      list: async () => [],
    },
  }
  const api = apply(ctx, { tickMs: 1e9, graceMs: 0 })
  return { ctx, api, handlers, delivered, parent, enqueueCalls: () => enqueueCalls, fire: (name, info) => handlers.get(name)?.(info) }
}

async function settle(h, ledger) {
  h.fire('subagent/start', { id: 'child-1' })
  h.fire('subagent/end', { id: 'child-1', stopReason: 'completed' })
  await new Promise(resolve => setImmediate(resolve))
  return ledger.all()[0]
}

test('records pending and delivers one deterministic wake', async () => {
  const ledger = ledgerFor('deliver')
  const h = harness()
  const entry = await settle(h, ledger)
  assert.equal(ledger.pendingCount('parent-1'), 1)
  const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0 })
  assert.deepEqual(delivered, ['child-1'])
  assert.equal(h.delivered.length, 1)
  assert.equal(h.delivered[0].id, wakeMessageId(entry))
  assert.equal(entry.status, 'delivered')
  await wakeTick(h.ctx, ledger, { graceMs: 0 })
  assert.equal(h.delivered.length, 1, 'a delivered settlement never wakes twice')
})

test('failed deliveries back off and escalate after max attempts', async () => {
  const ledger = ledgerFor('fail')
  const h = harness({ failDelivery: true })
  const entry = await settle(h, ledger)
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.equal(entry.attempts, 1)
  assert.ok(entry.nextAttemptAt > Date.now(), 'failure schedules backoff')
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.equal(entry.attempts, 1, 'immediate retry is blocked by backoff')
  entry.nextAttemptAt = 0
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.equal(entry.attempts, 2)
  entry.nextAttemptAt = 0
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.equal(entry.status, 'escalated')
  assert.equal(ledger.pendingCount('parent-1'), 1, 'escalated stays visible')
  entry.nextAttemptAt = 0
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 })
  assert.equal(entry.attempts, 3, 'escalated entries stop waking')
})

test('collected settlements stop waking', async () => {
  const ledger = ledgerFor('collected')
  const h = harness()
  await settle(h, ledger)
  ledger.markCollected('parent-1', 'child-1')
  const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0 })
  assert.deepEqual(delivered, [])
  assert.equal(h.delivered.length, 0)
})

test('stale pending entries escalate when the parent never returns', async () => {
  const ledger = ledgerFor('stale')
  await settle(harness(), ledger)
  ledger.escalateStale(Date.now() + 25 * 60 * 60 * 1000, 24 * 60 * 60 * 1000)
  const entry = ledger.all()[0]
  assert.equal(entry.status, 'escalated')
  assert.equal(ledger.pendingCount('parent-1'), 1)
})

test('startup scan seeds settlements persisted while the listener was absent', async () => {
  const ledger = ledgerFor('scan')
  const settledAt = Date.now() - 1_000
  const snapshots = [{ header: { id: 'orphan-1', parentSession: 'parent-1', createdAt: Date.now() } }]
  const h = harness()
  h.ctx.sessionPersistence.list = async () => snapshots
  h.ctx.sessionPersistence.open = async (id) => {
    if (id !== 'orphan-1') return { header: {}, read: async () => ({ events: [] }), close: async () => {} }
    return {
      header: { parentSession: 'parent-1' },
      read: async () => ({ events: [{ type: 'turn/start' }, { type: 'turn/end', time: settledAt }] }),
      close: async () => {},
    }
  }
  const seeded = await h.api.scan(24 * 60 * 60 * 1000)
  assert.equal(seeded, 1)
  const entry = ledger.all().find(candidate => candidate.childId === 'orphan-1')
  assert.equal(entry.settledAt, settledAt)
  assert.equal(entry.status, 'pending')
})

test('a late listener cannot reopen a settlement already collected by turn', async () => {
  const ledger = ledgerFor('tombstone')
  const h = harness()
  ledger.markCollected('parent-1', 'child-1', 7)
  await settle(h, ledger)
  const entry = ledger.all().find(candidate => candidate.childId === 'child-1')
  assert.equal(entry.status, 'collected')
  const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0 })
  assert.deepEqual(delivered, [])
})

test('a delivered-but-unsaved wake is not counted as an enqueue failure', async () => {
  const ledger = ledgerFor('delivered-unsaved')
  const h = harness()
  const entry = await settle(h, ledger)
  const realSave = ledger.save.bind(ledger)
  ledger.save = () => { throw new Error('disk full') }
  await wakeTick(h.ctx, ledger, { graceMs: 0 })
  assert.equal(h.delivered.length, 1)
  assert.equal(entry.attempts, 0, 'persistence failure is not an enqueue failure')
  assert.equal(entry.status, 'delivered')
  assert.equal(ledger.dirty, true)
  ledger.save = realSave
  ledger.flush()
  assert.equal(ledger.dirty, false)
})

test('startup scan ignores inherited turn/end history', async () => {
  const ledger = ledgerFor('scan-inherited')
  const h = harness()
  h.ctx.sessionPersistence.list = async () => [{ header: { id: 'orphan-2', parentSession: 'parent-1', createdAt: Date.now() } }]
  h.ctx.sessionPersistence.open = async () => ({
    header: { parentSession: 'parent-1' },
    inheritedEventCount: 2,
    read: async () => ({ events: [
      { type: 'turn/end', time: Date.now() - 1000, data: { turn: 0 } },
      { type: 'turn/start', data: { turn: 1 } },
    ] }),
    close: async () => {},
  })
  const seeded = await h.api.scan(24 * 60 * 60 * 1000)
  assert.equal(seeded, 0)
})

test('turn-less end after a read is suppressed by the collection watermark', async () => {
  const ledger = ledgerFor('watermark')
  const h = harness()
  ledger.markCollected('parent-1', 'child-1', 5)
  await settle(h, ledger)  // end event without turn, right after the read
  const entry = ledger.all().find(candidate => candidate.childId === 'child-1' && candidate.turn === undefined)
  assert.ok(entry === undefined || entry.status === 'collected')
  const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0 })
  assert.deepEqual(delivered, [])
})

test('a read with a turn also collects an existing turn-less entry', async () => {
  const ledger = ledgerFor('merge-turnless')
  ledger.recordPending({ parentId: 'parent-1', childId: 'child-1', settledAt: 10 })
  ledger.markCollected('parent-1', 'child-1', 9)
  assert.equal(ledger.pendingCount('parent-1'), 0)
})

test('turn-less collection removes only the newest pending settlement', () => {
  const ledger = ledgerFor('newest')
  ledger.recordPending({ parentId: 'parent-1', childId: 'child-1', settledAt: 10 })
  ledger.recordPending({ parentId: 'parent-1', childId: 'child-1', settledAt: 20 })
  ledger.markCollected('parent-1', 'child-1')
  const remaining = ledger.all().filter(entry => entry.status !== 'collected')
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].settledAt, 10)
})

test('a dirty ledger stops further wakes in the same tick', async () => {
  const ledger = ledgerFor('barrier')
  const h = harness()
  const first = await settle(h, ledger)
  ledger.recordPending({ parentId: 'parent-1', childId: 'child-2', settledAt: Date.now() })
  void first
  const realSave = ledger.save.bind(ledger)
  ledger.save = () => { throw new Error('disk full') }
  await wakeTick(h.ctx, ledger, { graceMs: 0 })
  assert.equal(h.delivered.length, 1, 'only the first delivery happens before the barrier')
  ledger.save = realSave
})

test('mkdir failure marks the ledger dirty instead of silently succeeding', () => {
  const path = join(tmpdir(), `wake-blocked-${process.pid}`)
  writeFileSync(path, 'not a directory')
  const ledger = new WakeLedger(join(path, 'ledger.json'))
  assert.throws(() => ledger.recordPending({ parentId: 'p', childId: 'c', settledAt: 1 }))
  assert.equal(ledger.dirty, true)
})

test('startup scan seeds a new turn even when an older entry exists', async () => {
  const ledger = ledgerFor('scan-newturn')
  ledger.recordPending({ parentId: 'parent-1', childId: 'orphan-3', settledAt: 1, turn: 1 })
  ledger.markCollected('parent-1', 'orphan-3', 1)
  const h = harness()
  h.ctx.sessionPersistence.list = async () => [{ header: { id: 'orphan-3', parentSession: 'parent-1', createdAt: Date.now() } }]
  h.ctx.sessionPersistence.open = async () => ({
    header: { parentSession: 'parent-1' },
    read: async () => ({ events: [{ type: 'turn/end', time: Date.now() - 1000, data: { turn: 2 } }] }),
    close: async () => {},
  })
  const seeded = await h.api.scan(24 * 60 * 60 * 1000)
  assert.equal(seeded, 1)
})

test('a turn-keyed settlement is not suppressed by the watermark', () => {
  const ledger = ledgerFor('turn-watermark')
  ledger.markCollected('parent-1', 'child-1', 1)
  const entry = ledger.recordPending({ parentId: 'parent-1', childId: 'child-1', settledAt: Date.now(), turn: 2 })
  assert.equal(entry.status, 'pending')
  assert.ok(ledger.all().some(candidate => candidate.turn === 2 && candidate.status === 'pending'))
})

test('scan seeds a new turn and does not over-report skipped entries', async () => {
  const ledger = ledgerFor('scan-count')
  ledger.recordPending({ parentId: 'parent-1', childId: 'orphan-4', settledAt: 1, turn: 1 })
  ledger.markCollected('parent-1', 'orphan-4', 1)
  const h = harness()
  h.ctx.sessionPersistence.list = async () => [{ header: { id: 'orphan-4', parentSession: 'parent-1', createdAt: Date.now() } }]
  h.ctx.sessionPersistence.open = async () => ({
    header: { parentSession: 'parent-1' },
    read: async () => ({ events: [{ type: 'turn/end', time: Date.now() - 1000, data: { turn: 2 } }] }),
    close: async () => {},
  })
  const first = await h.api.scan(24 * 60 * 60 * 1000)
  assert.equal(first, 1)
  assert.equal(ledger.all().filter(entry => entry.turn === 2 && entry.status === 'pending').length, 1)
  const second = await h.api.scan(24 * 60 * 60 * 1000)
  assert.equal(second, 0)
})

test('a failed enqueue stops the rest of the tick even when backoff saves', async () => {
  const ledger = ledgerFor('fail-barrier-ok')
  const h = harness({ failDelivery: true })
  await settle(h, ledger)
  ledger.recordPending({ parentId: 'parent-1', childId: 'child-2', settledAt: Date.now() })
  await wakeTick(h.ctx, ledger, { graceMs: 0 })
  assert.equal(h.enqueueCalls(), 1, 'only one enqueue attempt per tick after a failure')
  assert.equal(ledger.all().filter(entry => entry.status === 'pending').length, 2)
})

test('an enqueue failure whose save also fails stops and stays dirty', async () => {
  const ledger = ledgerFor('fail-barrier')
  const h = harness({ failDelivery: true })
  await settle(h, ledger)
  ledger.recordPending({ parentId: 'parent-1', childId: 'child-2', settledAt: Date.now() })
  const realSave = ledger.save.bind(ledger)
  ledger.save = () => { throw new Error('disk full') }
  await wakeTick(h.ctx, ledger, { graceMs: 0 })
  assert.equal(ledger.dirty, true)
  ledger.save = realSave
})
