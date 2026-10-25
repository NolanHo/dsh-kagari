/**
 * `kagari-wake` — durable wake guarantee for pending settlements.
 *
 * The host notification path is memory-only: a restart, a torn-down listener,
 * or a caller-delivered spawn can leave a settlement uncollected with nothing
 * to wake the parent. This plugin keeps a durable ledger of settled-but-
 * uncollected children and a data-only tick that wakes the parent with a
 * deterministic message id. No model call is made to decide whether to wake.
 */

import {
  sharedLedger,
  wakeMessageId,
  wakeText,
} from '../lib/wake-ledger.js'

export const name = 'kagari-wake'

export const inject = ['agents', 'sessionPersistence']

const DEFAULTS = {
  tickMs: 30_000,
  graceMs: 10_000,
  maxAttempts: 3,
}

/** One data-only wake pass; exported for tests and for a caller-owned tick. */
export async function wakeTick(ctx, ledger, settings = DEFAULTS) {
  try {
    ledger.flush()
  } catch {
    // Disk still unavailable: do not enqueue wakes we cannot record.
    return []
  }
  try {
    ledger.prune()
    ledger.escalateStale(Date.now(), settings.escalateAfterMs ?? 24 * 60 * 60 * 1000)
  } catch {
    return []
  }
  const now = Date.now()
  const delivered = []
  for (const entry of ledger.due(now)) {
    if (entry.settledAt + (settings.graceMs ?? 10_000) > now) continue
    const parent = ctx.agents.get(entry.parentId)
    if (parent === undefined) continue
    if (parent.status === 'running') continue
    const notice = {
      role: 'user',
      id: wakeMessageId(entry),
      content: [{ type: 'text', text: wakeText(entry) }],
      source: {
        kind: 'plugin:kagari-wake',
        form: 'notice',
        summary: `kagari wake: ${entry.childId} settled uncollected`,
      },
    }
    try {
      parent.followup(notice)
    } catch {
      // A failed enqueue is retried under backoff and eventually escalated.
      ledger.markDirty()
      try { ledger.recordAttempt(entry, { maxAttempts: settings.maxAttempts ?? 3 }) } catch { /* retried by flush */ }
      // A failed enqueue ends this tick: do not enqueue more wakes behind a
      // delivery error, even if the backoff write itself succeeded.
      break
    }
    // One successful enqueue is terminal: the message is durable in the
    // parent's inbox and host dedupe only covers still-pending messages.
    // A persistence failure here must NOT be counted as an enqueue failure;
    // keep the in-memory `delivered` state and let flush retry the write.
    try {
      ledger.markDelivered(entry)
    } catch {
      ledger.markDirty()
    }
    delivered.push(entry.childId)
    if (ledger.dirty) break
  }
  return delivered
}

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config }
  const ledger = sharedLedger()
  /** childId -> parentId learned from live start events. */
  const parents = new Map()

  ctx.effect(() => ctx.on('subagent/start', (info) => {
    const id = info?.id
    if (typeof id !== 'string') return
    const parentId = ctx.agents.get(id)?.session?.header?.parentSession
    if (typeof parentId === 'string') parents.set(id, parentId)
  }), 'kagari-wake.start')

  const parentOf = async (childId) => {
    const known = parents.get(childId)
    if (known !== undefined) return known
    try {
      const handle = await ctx.sessionPersistence.open(childId, 'read')
      try {
        const parentId = handle.header?.parentSession
        if (typeof parentId === 'string') {
          parents.set(childId, parentId)
          return parentId
        }
      } finally {
        await handle.close()
      }
    } catch {
      // Unreadable child log: the settlement stays out of the ledger and the
      // ordinary read path still applies when the parent collects it.
    }
    return undefined
  }

  ctx.effect(() => ctx.on('subagent/end', (info) => {
    const childId = info?.id
    if (typeof childId !== 'string') return
    Promise.resolve(parentOf(childId)).then((parentId) => {
      if (typeof parentId !== 'string') return
      try {
        ledger.recordPending({
          parentId,
          childId,
          settledAt: Date.now(),
          ...(typeof info?.turn === 'number' ? { turn: info.turn } : {}),
          outcome: info?.stopReason === 'completed' ? 'success' : 'failure',
          stopReason: info?.stopReason,
        })
      } catch (error) {
        // Keep the in-memory entry; flush retries on the next tick.
        ctx.logger?.warn?.('kagari-wake: pending settlement not persisted yet', error)
      }
    }).catch(() => {})
  }), 'kagari-wake.end')

  const tick = async () => {
    return await wakeTick(ctx, ledger, settings)
  }

  const scan = async (windowMs = 24 * 60 * 60 * 1000) => {
    if (typeof ctx.sessionPersistence?.list !== 'function') return 0
    let seeded = 0
    try {
      const snapshots = await ctx.sessionPersistence.list({ scope: 'all' })
      const recent = snapshots
        .slice()
        .sort((a, b) => (b.header?.createdAt ?? 0) - (a.header?.createdAt ?? 0))
        .slice(0, settings.scanLimit ?? 200)
      const now = Date.now()
      for (const snapshot of recent) {
        const id = snapshot?.header?.id ?? snapshot?.id
        if (typeof id !== 'string') continue
        const handle = await ctx.sessionPersistence.open(id, 'read').catch(() => undefined)
        if (handle === undefined) continue
        try {
          const parentId = handle.header?.parentSession
          if (typeof parentId !== 'string') continue
          const inherited = typeof handle.inheritedEventCount === 'number' ? handle.inheritedEventCount : 0
          const { events } = await handle.read(0, undefined).catch(() => ({ events: [] }))
          let settledAt
          let turn
          for (let index = 0; index < events.length; index += 1) {
            const event = events[index]
            // Forked children inherit the parent's history: only the child's
            // own suffix can carry its settlement.
            if (index < inherited) continue
            if (event.type === 'turn/end' && typeof event.time === 'number') {
              settledAt = event.time
              if (typeof event.data?.turn === 'number') turn = event.data.turn
            }
          }
          if (settledAt === undefined || now - settledAt > windowMs) continue
          if (ledger.hasSettlement(id, turn, settledAt)) continue
          const before = ledger.all().length
          ledger.recordPending({
            parentId, childId: id, settledAt,
            ...(turn === undefined ? {} : { turn }),
            outcome: 'unknown', stopReason: 'unknown',
          })
          if (ledger.all().length > before) seeded += 1
        } catch {
          // Unreadable session: skip; the ordinary read path still applies.
        } finally {
          await handle.close().catch(() => {})
        }
      }
    } catch {
      // Scan is best effort; the live listener and read still cover the rest.
    }
    return seeded
  }
  Promise.resolve(scan(settings.scanWindowMs)).catch(() => {})

  const timer = setInterval(() => { tick().catch(() => {}) }, settings.tickMs)
  timer.unref?.()
  ctx.effect(() => () => clearInterval(timer), 'kagari-wake.timer')
  ctx.effect(() => () => ledger.prune(), 'kagari-wake.prune')
  return { scan, tick }
}

export const __test = { tickOnce: undefined }
