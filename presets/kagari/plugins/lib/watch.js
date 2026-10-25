/**
 * Durable registry of children kagari is still observing.
 *
 * kagari's spawn is caller-delivered, so the framework pushes no settlement to
 * the parent, and an AgentPort (external) child emits no per-turn lifecycle
 * edge at all. Both the heartbeat and the wake tick therefore read the child's
 * own session log; this registry remembers which children are open, how far
 * each observer has read, and what the heartbeat has already reported.
 *
 * Records are keyed by child session id and carry no owner: opening is
 * idempotent, closing is idempotent, and each observer advances only its own
 * offset. That keeps a process-wide singleton safe for the sibling plugins
 * (dsh-kagari#4).
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** Default registry path: <dsh home>/kagari/watches.json. */
export function defaultWatchPath(env = process.env) {
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'kagari', 'watches.json')
}

/** One open child and the two observers' read positions. */
function blankRecord({ parentId, childId, startedAt, provider, since }) {
  return {
    parentId,
    childId,
    startedAt,
    // Edges at or before `since` belong to an earlier epoch of the same child
    // (a previous turn of a resumed child); only newer edges settle this one.
    since: typeof since === 'number' ? since : 0,
    ...(provider === undefined ? {} : { provider }),
    wakeOffset: 0,
    beatOffset: 0,
    lastBeatAt: 0,
    beats: 0,
  }
}

/** In-memory watch registry with atomic file persistence. */
export class ChildWatchStore {
  constructor(path = defaultWatchPath(), now = Date.now) {
    this.path = path
    this.now = now
    this.records = new Map()
    this.dirty = false
  }

  /** Load the persisted registry; a missing file is an empty registry. */
  load() {
    let raw
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch {
      return this
    }
    try {
      const parsed = JSON.parse(raw)
      for (const record of Array.isArray(parsed?.watches) ? parsed.watches : []) {
        if (typeof record?.parentId !== 'string' || typeof record?.childId !== 'string') continue
        this.records.set(record.childId, {
          ...blankRecord({
            parentId: record.parentId,
            childId: record.childId,
            startedAt: typeof record.startedAt === 'number' ? record.startedAt : this.now(),
            provider: record.provider,
          }),
          ...record,
        })
      }
    } catch {
      // A corrupt registry only costs observation coverage: the wake scan and
      // the ordinary read path still see the child logs. Starting empty is
      // safer than refusing to mount the preset.
      this.records.clear()
    }
    return this
  }

  /** Persist atomically: a torn write must never lose the whole registry. */
  save() {
    const tmp = `${this.path}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(tmp, JSON.stringify({ version: 1, watches: [...this.records.values()] }))
      renameSync(tmp, this.path)
      this.dirty = false
    } catch (error) {
      this.dirty = true
      throw error
    }
  }

  /** Retry a failed write; no-op when the last save succeeded. */
  flush() {
    if (this.dirty) this.save()
  }

  /**
   * Start watching a child.
   *
   * Idempotent for one observation epoch: a lifecycle hint must not reset the
   * offsets, beat state, or settlement an observer already holds. `restart`
   * is the opposite request — a new delivery to the same continuable child
   * opens a fresh epoch, because the settlement it will report is a new one.
   * @returns the record now in the registry.
   */
  open({ parentId, childId, startedAt, provider, since, restart = false } = {}) {
    if (typeof parentId !== 'string' || typeof childId !== 'string') {
      throw new Error('watch: open requires string parentId and childId')
    }
    const existing = this.records.get(childId)
    if (existing !== undefined && !restart) return existing
    const record = blankRecord({
      parentId,
      childId,
      startedAt: typeof startedAt === 'number' ? startedAt : this.now(),
      provider: provider ?? existing?.provider,
      since: since ?? existing?.since,
    })
    this.records.set(childId, record)
    this.save()
    return record
  }

  /** The record for one child, if it is still watched. */
  get(childId) {
    return this.records.get(childId)
  }

  /** Stop watching a child; idempotent. */
  close(childId) {
    if (!this.records.delete(childId)) return false
    this.save()
    return true
  }

  /** Every watched child. */
  all() {
    return [...this.records.values()]
  }

  /**
   * Drop records for children nobody ever settled; a running child keeps its
   * record past the bound, so a long task is never forgotten.
   */
  pruneUnsettled(now = this.now(), maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
    let changed = false
    for (const [childId, record] of this.records) {
      if (record.settledAt !== undefined) continue
      // Activity, not age: a child that keeps writing is still running.
      const lastSeen = typeof record.lastSeenAt === 'number' ? record.lastSeenAt : record.startedAt
      if (now - lastSeen <= maxAgeMs) continue
      this.records.delete(childId)
      changed = true
    }
    if (changed) this.save()
  }
}

/**
 * Advance a record to the next epoch after its settlement was recorded.
 *
 * The record is never retired on settlement: a continuable child can be
 * messaged again, and dropping the record would leave the next turn unobserved.
 * Only the epoch moves — `since` claims the settlement just recorded, the beat
 * budget resets, and accumulated facts are dropped so a heartbeat never reports
 * the previous turn's activity as the current one.
 * @param record - the watched child.
 * @param settledAt - the settlement time now recorded for this record.
 */
export function advanceEpoch(record, settledAt) {
  record.since = typeof settledAt === 'number' ? settledAt : record.since ?? 0
  record.settledAt = undefined
  record.settledTurn = undefined
  record.settledStopReason = undefined
  record.lastBeatAt = 0
  record.beats = 0
  record.facts = undefined
  // Nothing is running until the child opens another turn.
  record.phase = 'idle'
  return record
}

/**
 * The child's current phase from its last turn edge in a window.
 * @param events - the observed window, oldest first.
 * @returns 'running' after a `turn/start`, 'idle' after a `turn/end`, or undefined.
 */
export function turnPhase(events) {
  let phase
  for (const event of events) {
    if (event?.type === 'turn/start') phase = 'running'
    else if (event?.type === 'turn/end') phase = 'idle'
  }
  return phase
}

let shared

/** Process-wide registry shared by spawn, heartbeat, and the wake tick. */
export function sharedWatches() {
  if (shared === undefined) {
    const path = typeof process.env.KAGARI_WATCHES === 'string' && process.env.KAGARI_WATCHES !== ''
      ? process.env.KAGARI_WATCHES
      : defaultWatchPath()
    shared = new ChildWatchStore(path).load()
  }
  return shared
}

/** Test seam: replace the shared registry (pass undefined to clear). */
export function __setSharedWatches(store) {
  shared = store
}
