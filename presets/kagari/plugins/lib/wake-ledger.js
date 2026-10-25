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
  return `${entry.parentId}/${entry.childId}/${entry.settledAt}`
}

/** In-memory ledger with atomic file persistence. */
export class WakeLedger {
  constructor(path = defaultLedgerPath(), now = Date.now) {
    this.path = path
    this.now = now
    this.entries = new Map()
  }

  load() {
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8'))
      for (const entry of Array.isArray(raw?.entries) ? raw.entries : []) {
        if (typeof entry?.parentId === 'string' && typeof entry?.childId === 'string') {
          this.entries.set(keyOf(entry), entry)
        }
      }
    } catch {
      // Missing or unreadable ledger: start empty. The child logs still hold
      // the terminal facts; read() remains the collection point.
    }
    return this
  }

  save() {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 1, entries: [...this.entries.values()] }))
    renameSync(tmp, this.path)
  }

  all() {
    return [...this.entries.values()]
  }

  pendingCount(parentId) {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.parentId === parentId && entry.status === 'pending') count += 1
    }
    return count
  }

  /** Record a settlement the parent has not collected yet. */
  recordPending({ parentId, childId, settledAt, outcome, stopReason }) {
    const key = `${parentId}/${childId}/${settledAt}`
    const existing = this.entries.get(key)
    if (existing !== undefined) return existing
    const entry = {
      parentId, childId, settledAt,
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

  /** Mark collected (idempotent); keeps the entry for audit. */
  markCollected(parentId, childId) {
    let changed = false
    for (const entry of this.entries.values()) {
      if (entry.parentId === parentId && entry.childId === childId && entry.status !== 'collected') {
        entry.status = 'collected'
        entry.collectedAt = this.now()
        changed = true
      }
    }
    if (changed) this.save()
    return changed
  }

  /** Entries due for a wake attempt at `now`. */
  due(now = this.now()) {
    return this.all().filter(entry => entry.status === 'pending' && entry.nextAttemptAt <= now)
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
