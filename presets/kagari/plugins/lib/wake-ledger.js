/**
 * Durable pending-settlement ledger for kagari wake-guarantee.
 *
 * The ledger is an index, not the source of truth: child terminal facts stay in
 * their session logs. It records which settlements the parent has not collected
 * yet so a data-only tick can wake the parent after a missed notification,
 * a restart, or a torn-down listener.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

const RETENTION_MS = 24 * 60 * 60 * 1000
const ESCALATED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** Default ledger path: <dsh home>/kagari/wake-ledger.json. */
export function defaultLedgerPath(env = process.env) {
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'kagari', 'wake-ledger.json')
}

function keyOf(entry) {
  return `${entry.parentId}/${entry.childId}/${entry.turn ?? entry.settledAt}`
}

/** In-memory ledger with atomic file persistence. */
export class WakeLedger {
  constructor(path = defaultLedgerPath(), now = Date.now) {
    this.path = path
    this.now = now
    this.entries = new Map()
    this.dirty = false
  }

  load() {
    let raw
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch {
      // Missing ledger: start empty. The child logs still hold the facts and
      // the startup scan seeds settlements that happened while we were down.
      return this
    }
    try {
      const parsed = JSON.parse(raw)
      for (const entry of Array.isArray(parsed?.entries) ? parsed.entries : []) {
        if (typeof entry?.parentId === 'string' && typeof entry?.childId === 'string') {
          this.entries.set(keyOf(entry), entry)
        }
      }
    } catch (error) {
      // A corrupt ledger must not be overwritten silently: keep a copy for
      // forensics and start from the logs-derived state.
      try {
        const backup = `${this.path}.corrupt-${Date.now()}`
        writeFileSync(backup, raw)
        this.loadError = `corrupt ledger backed up to ${backup}`
      } catch {
        this.loadError = `corrupt ledger and backup failed: ${error.message}`
      }
    }
    return this
  }

  save() {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, entries: [...this.entries.values()] }))
      renameSync(tmp, this.path)
      this.dirty = false
    } catch (error) {
      // Keep the in-memory state; the next tick retries the write so a
      // transient disk error cannot silently drop a settlement.
      this.dirty = true
      throw error
    }
  }

  /** Retry a failed write; no-op when the last save succeeded. */
  flush() {
    if (this.dirty) this.save()
  }

  /** Mark the ledger dirty after an external write failure. */
  markDirty() {
    this.dirty = true
  }

  all() {
    return [...this.entries.values()]
  }

  /** Uncollected settlements (pending, delivered, escalated) for a parent. */
  pendingCount(parentId) {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.parentId === parentId && entry.status !== 'collected') count += 1
    }
    return count
  }

  /** Uncollected entries for a parent (for list include=pending). */
  entriesFor(parentId) {
    return this.all().filter(entry => entry.parentId === parentId && entry.status !== 'collected')
  }

  /** Whether any entry exists for a child (used by the startup scan). */
  hasChild(childId) {
    for (const entry of this.entries.values()) {
      if (entry.childId === childId) return true
    }
    return false
  }

  /** Record a settlement the parent has not collected yet. */
  recordPending({ parentId, childId, settledAt, turn, outcome, stopReason }) {
    const key = `${parentId}/${childId}/${turn ?? settledAt}`
    const existing = this.entries.get(key)
    if (existing !== undefined) return existing
    if (turn === undefined) {
      // Ordering race: read() may confirm collection before a turn-less end
      // event is indexed. Treat a just-collected child as already collected.
      const now = this.now()
      for (const candidate of this.entries.values()) {
        if (candidate.parentId === parentId && candidate.childId === childId
          && candidate.status === 'collected' && typeof candidate.collectedAt === 'number'
          && now - candidate.collectedAt <= 60_000) {
          return candidate
        }
      }
    }
    const entry = {
      parentId, childId, settledAt,
      ...(turn === undefined ? {} : { turn }),
      outcome: outcome ?? 'unknown',
      stopReason: stopReason ?? 'unknown',
      status: 'pending',
      attempts: 0,
      lastAttemptAt: null,
      nextAttemptAt: 0,
      escalatedAt: null,
    }
    this.entries.set(key, entry)
    this.save()
    return entry
  }

  /**
   * Mark collected (idempotent). With a turn, writes a tombstone even when the
   * settlement has not been indexed yet, so a late `subagent/end` cannot turn
   * an already-read result back into pending.
   */
  markCollected(parentId, childId, turn) {
    let changed = false
    if (turn !== undefined) {
      const key = `${parentId}/${childId}/${turn}`
      const existing = this.entries.get(key)
      if (existing === undefined) {
        this.entries.set(key, {
          parentId, childId, turn,
          settledAt: this.now(),
          outcome: 'unknown', stopReason: 'unknown',
          status: 'collected', collectedAt: this.now(),
          attempts: 0, lastAttemptAt: null, nextAttemptAt: Number.POSITIVE_INFINITY, escalatedAt: null,
        })
        changed = true
      } else if (existing.status !== 'collected') {
        existing.status = 'collected'
        existing.collectedAt = this.now()
        changed = true
      }
    } else {
      for (const entry of this.entries.values()) {
        if (entry.parentId === parentId && entry.childId === childId && entry.status !== 'collected') {
          entry.status = 'collected'
          entry.collectedAt = this.now()
          changed = true
        }
      }
    }
    if (changed) this.save()
    return changed
  }

  /** Entries due for a wake attempt at `now`. */
  due(now = this.now()) {
    return this.all().filter(entry => entry.status === 'pending' && entry.nextAttemptAt <= now)
  }

  /** One successful enqueue: no further wake for this settlement. */
  markDelivered(entry) {
    entry.status = 'delivered'
    entry.deliveredAt = this.now()
    entry.nextAttemptAt = Number.POSITIVE_INFINITY
    this.save()
    return entry
  }

  /** Escalate pending settlements older than maxAgeMs (parent never came back). */
  escalateStale(now = this.now(), maxAgeMs = 24 * 60 * 60 * 1000) {
    let changed = false
    for (const entry of this.entries.values()) {
      if (entry.status === 'pending' && now - entry.settledAt > maxAgeMs) {
        entry.status = 'escalated'
        entry.escalatedAt = now
        entry.nextAttemptAt = Number.POSITIVE_INFINITY
        changed = true
      }
    }
    if (changed) this.save()
  }

  /** Record one wake attempt; escalate after maxAttempts. */
  recordAttempt(entry, { maxAttempts = 3, backoffMs = [30_000, 120_000, 600_000] } = {}) {
    entry.attempts += 1
    entry.lastAttemptAt = this.now()
    if (entry.attempts >= maxAttempts) {
      entry.status = 'escalated'
      entry.escalatedAt = this.now()
      entry.nextAttemptAt = Number.POSITIVE_INFINITY
    } else {
      const wait = backoffMs[Math.min(entry.attempts - 1, backoffMs.length - 1)]
      entry.nextAttemptAt = this.now() + wait
    }
    this.save()
    return entry
  }

  /** Drop old collected/escalated entries (bounded footprint). */
  prune(now = this.now()) {
    let changed = false
    for (const [key, entry] of this.entries) {
      const age = now - (entry.collectedAt ?? entry.escalatedAt ?? entry.settledAt)
      if (entry.status === 'collected' && age > RETENTION_MS) {
        this.entries.delete(key)
        changed = true
      } else if (entry.status === 'escalated' && age > ESCALATED_RETENTION_MS) {
        this.entries.delete(key)
        changed = true
      }
    }
    if (changed) this.save()
  }
}

/** Wake message id: deterministic so repeated ticks never double-deliver. */
export function wakeMessageId(entry) {
  return `wake:${entry.parentId}:${entry.childId}:${entry.settledAt}`
}

/** Facts-only wake body. */
export function wakeText(entry) {
  return [
    `kagari wake: child ${entry.childId} settled (${entry.outcome}/${entry.stopReason}) at ${new Date(entry.settledAt).toISOString()}.`,
    'This is a durable pending settlement, not a new task. Collect it with subagent_read; the closing output stays in the child session.',
  ].join('\n')
}

let shared

/** Process-wide ledger shared by read, list, and the wake tick. */
export function sharedLedger() {
  if (shared === undefined) {
    const path = typeof process.env.KAGARI_WAKE_LEDGER === 'string' && process.env.KAGARI_WAKE_LEDGER !== ''
      ? process.env.KAGARI_WAKE_LEDGER
      : defaultLedgerPath()
    shared = new WakeLedger(path).load()
  }
  return shared
}

/** Test seam: replace the shared ledger (pass undefined to clear). */
export function __setSharedLedger(ledger) {
  shared = ledger
}
