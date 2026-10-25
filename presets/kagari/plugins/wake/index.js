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
  ledger.prune()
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
      ledger.recordAttempt(entry, { maxAttempts: settings.maxAttempts ?? 3 })
      delivered.push(entry.childId)
    } catch {
      // Failed delivery stays pending; the next tick retries under backoff.
    }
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
      ledger.recordPending({
        parentId,
        childId,
        settledAt: Date.now(),
        outcome: info?.stopReason === 'completed' ? 'success' : 'failure',
        stopReason: info?.stopReason,
      })
    }).catch(() => {})
  }), 'kagari-wake.end')

  const tick = async () => {
    return await wakeTick(ctx, ledger, settings)
  }

  const timer = setInterval(() => { tick().catch(() => {}) }, settings.tickMs)
  timer.unref?.()
  ctx.effect(() => () => clearInterval(timer), 'kagari-wake.timer')
  ctx.effect(() => () => ledger.prune(), 'kagari-wake.prune')
}

export const __test = { tickOnce: undefined }
