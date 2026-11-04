/**
 * `kagari-wake-supervisor` — resume a dormant parent so a pending settlement
 * still starts its next turn.
 *
 * The preset-local wake plugin ticks only while a kagari Agent is
 * materialized, and it can deliver only to a parent that already is. This host
 * row closes that gap without owning a second activation path: for every due
 * ledger entry whose parent has no live Agent, it asks the Session controller
 * to resolve the Session — the entry point the schedule package uses — and
 * then runs the ordinary wake tick, which enqueues the deterministic notice
 * and starts the turn.
 *
 * The wake stays a `plugin:kagari-wake` message: resuming composes the Session
 * under its own preset, and every tool call still passes the host's admission
 * and approval paths. Waking grants no privilege.
 *
 * Without a Session controller (a headless composition without the Web API) a
 * dormant parent is left in the ledger, so the owner still collects it through
 * `list(include='pending')` on the next materialization.
 */
import { sharedLedger } from '../presets/kagari/plugins/lib/wake-ledger.js'
import { wakeTick } from '../presets/kagari/plugins/wake/index.js'

export const name = 'kagari-wake-supervisor'

export const inject = ['agents', 'sessionPersistence']

const DEFAULTS = {
  tickMs: 30_000,
  graceMs: 10_000,
  resumeBackoffMs: [30_000, 120_000, 600_000],
}

/** Parents whose Session holds a due, uncollected settlement and has no live Agent. */
function dormantParents(ctx, ledger, now, graceMs) {
  const parents = new Set()
  for (const entry of ledger.due(now)) {
    if (entry.settledAt + graceMs > now) continue
    if (ctx.agents.get(entry.parentId) !== undefined) continue
    parents.add(entry.parentId)
  }
  return parents
}

/**
 * Resume dormant parents, then run the ordinary delivery pass.
 *
 * @param ctx - host context carrying `agents`, `sessionPersistence`, and
 *   optionally `sessionController`.
 * @param config - tick cadence, wake grace, and resume backoff overrides.
 * @returns the tick handle and its disposal through the plugin fiber.
 */
export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config }
  const ledger = sharedLedger()
  /** One in-flight resume per parent; concurrent ticks join it. */
  const resuming = new Map()
  /** parentId -> earliest retry time after a failed resume. */
  const retryAt = new Map()
  const failures = new Map()

  const resume = parentId => {
    const inflight = resuming.get(parentId)
    if (inflight !== undefined) return inflight
    const attempt = (async () => {
      const controller = ctx.get('sessionController')
      if (controller === undefined || typeof controller.resolveAgent !== 'function') return false
      const resolved = await controller.resolveAgent(parentId)
      if (resolved !== null && typeof resolved === 'object' && 'error' in resolved) throw resolved.error
      return true
    })().finally(() => { resuming.delete(parentId) })
    resuming.set(parentId, attempt)
    return attempt
  }

  const tick = async () => {
    const now = Date.now()
    for (const parentId of dormantParents(ctx, ledger, now, settings.graceMs)) {
      if ((retryAt.get(parentId) ?? 0) > now) continue
      try {
        if (await resume(parentId)) {
          retryAt.delete(parentId)
          failures.delete(parentId)
        }
      } catch (error) {
        const attempts = (failures.get(parentId) ?? 0) + 1
        failures.set(parentId, attempts)
        const backoff = settings.resumeBackoffMs
        retryAt.set(parentId, Date.now() + backoff[Math.min(attempts - 1, backoff.length - 1)])
        ctx.logger?.warn?.(
          `kagari-wake-supervisor: could not resume "${parentId}" (attempt ${attempts}): ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    // Deliver to every parent that is live now, including one just resumed.
    // The ledger remains the single delivery record for both ticks.
    return await wakeTick(ctx, ledger, settings)
  }

  const timer = setInterval(() => { tick().catch(() => {}) }, settings.tickMs)
  timer.unref?.()
  ctx.effect(() => () => clearInterval(timer), 'kagari-wake-supervisor.timer')
  return { tick }
}
