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
    this.watermarks = new Map()
    // childId -> last time the host pushed a settlement notice for it. A log
    // observation at or before that instant was already delivered.
    this.hostNotices = new Map()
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
      for (const [childId, at] of Object.entries(parsed?.watermarks ?? {})) {
        if (typeof at === 'number') this.watermarks.set(childId, at)
      }
      for (const [childId, at] of Object.entries(parsed?.hostNotices ?? {})) {
        if (typeof at === 'number') this.hostNotices.set(childId, at)
      }
      if (typeof parsed?.scanFloor === 'number') this.floor = parsed.scanFloor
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
    const tmp = `${this.path}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(tmp, JSON.stringify({
        version: 1,
        entries: [...this.entries.values()],
        watermarks: Object.fromEntries(this.watermarks),
        hostNotices: Object.fromEntries(this.hostNotices),
        ...(typeof this.floor === 'number' ? { scanFloor: this.floor } : {}),
      }))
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

  /**
   * Lower bound for settlements the reconcile scan may seed.
   *
   * The scan exists to cover the window this process was blind (a restart, a
   * torn-down listener), never to backfill history: every settlement recorded
   * before that window was either collected by its parent already or is
   * unrecoverable data. Backfilling instead wakes parents for settlements they
   * collected days ago (dsh-kagari#4 review B1).
   * @param now - the current time, used when no floor was persisted yet.
   * @returns the timestamp the next scan starts from.
   */
  scanFloor(now = this.now()) {
    return typeof this.floor === 'number' ? this.floor : now
  }

  /** Whether a scan floor has ever been persisted for this ledger. */
  hasScanFloor() {
    return typeof this.floor === 'number'
  }

  /** Advance the scan floor after a scan that covered its whole budget. */
  setScanFloor(at = this.now()) {
    this.floor = at
    this.save()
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
    // Dedupe by identity, not by proximity. A turn names its settlement
    // exactly, so it matches at any status. A lifecycle edge carries no turn:
    // it folds only into a turn-keyed entry recorded moments earlier by the log
    // observer. It never claims a settlement of its own, because a turn-less
    // record cannot prove which turn it describes.
    for (const entry of this.entries.values()) {
      if (entry.parentId !== parentId || entry.childId !== childId) continue
      if (turn === undefined) {
        if (entry.turn === undefined || entry.status === 'collected') continue
        if (Math.abs(entry.settledAt - settledAt) <= 60_000) return entry
        continue
      }
      if (entry.turn === turn) return entry
    }
    if (turn === undefined) {
      // Ordering race: read() may confirm collection before a turn-less end
      // event is indexed. The watermark keeps already-read settlements from
      // reopening; a genuine later settlement (beyond the grace) still lands.
      const watermark = this.watermarks.get(childId)
      if (typeof watermark === 'number' && settledAt <= watermark + 5_000) {
        return { parentId, childId, settledAt, status: 'collected', watermarkSkipped: true }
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
    const now = this.now()
    let changed = false
    const collect = (entry) => {
      if (entry.status !== 'collected') {
        entry.status = 'collected'
        entry.collectedAt = now
        changed = true
      }
    }
    if (turn !== undefined) {
      const key = `${parentId}/${childId}/${turn}`
      const existing = this.entries.get(key)
      if (existing === undefined) {
        this.entries.set(key, {
          parentId, childId, turn,
          settledAt: now,
          outcome: 'unknown', stopReason: 'unknown',
          status: 'collected', collectedAt: now,
          attempts: 0, lastAttemptAt: null, nextAttemptAt: Number.POSITIVE_INFINITY, escalatedAt: null,
        })
        changed = true
      } else {
        collect(existing)
      }
      // A turn-less end event may already have indexed the same settlement
      // under a timestamp key; the read's turn confirms it. Every earlier turn
      // of this child is collected too: the parent has seen at least as far.
      for (const entry of this.entries.values()) {
        if (entry.parentId !== parentId || entry.childId !== childId) continue
        if (entry.turn === undefined) {
          if (entry.settledAt <= now) collect(entry)
          continue
        }
        if (entry.turn <= turn) collect(entry)
      }
    } else {
      // No turn in the fallback fact: collect only the newest uncollected
      // settlement; older pending epochs must stay pending.
      let newest
      for (const entry of this.entries.values()) {
        if (entry.parentId === parentId && entry.childId === childId && entry.status !== 'collected') {
          if (newest === undefined || entry.settledAt > newest.settledAt) newest = entry
        }
      }
      if (newest !== undefined) collect(newest)
    }
    const previous = this.watermarks.get(childId) ?? 0
    if (now > previous) {
      this.watermarks.set(childId, now)
      changed = true
    }
    if (changed) this.save()
    return changed
  }

  /**
   * Record that the host pushed a settlement notice for this child.
   *
   * The host notice is the primary delivery channel; the ledger is only the
   * fallback for a miss. Everything this child settled at or before the notice
   * was delivered, so pending entries up to that instant are collected and a
   * later log observation cannot reopen them. A later turn settles after the
   * notice and is still recorded normally.
   * @param parentId - parent that received the notice.
   * @param childId - child whose settlement the parent was told about.
   * @param at - notice insertion time; newer notices win.
   */
  recordHostNotice(parentId, childId, at = this.now()) {
    const previous = this.hostNotices.get(childId) ?? 0
    const effective = Math.max(at, previous)
    let changed = at > previous
    if (changed) this.hostNotices.set(childId, effective)
    for (const entry of this.entries.values()) {
      if (entry.parentId !== parentId || entry.childId !== childId) continue
      if (entry.status === 'collected' || entry.settledAt > effective) continue
      entry.status = 'collected'
      entry.collectedAt = effective
      changed = true
    }
    const watermark = this.watermarks.get(childId) ?? 0
    if (effective > watermark) {
      this.watermarks.set(childId, effective)
      changed = true
    }
    if (changed) this.save()
    return changed
  }

  /** Latest host-notice time for one child, or undefined when none arrived. */
  hostNotifiedAt(childId) {
    return this.hostNotices.get(childId)
  }

  /** Whether a log settlement was already delivered by the host. */
  wasHostNotified(childId, settledAt) {
    const at = this.hostNotices.get(childId)
    return typeof at === 'number' && settledAt <= at
  }

  /** Whether this settlement key is already known (for the startup scan). */
  hasSettlement(childId, turn, settledAt) {
    if (turn !== undefined) {
      // A new turn is a new settlement; the watermark only covers turn-less
      // end events that cannot identify their epoch.
      for (const entry of this.entries.values()) {
        if (entry.childId === childId && entry.turn === turn) return true
      }
      return false
    }
    const watermark = this.watermarks.get(childId)
    if (typeof watermark === 'number' && settledAt <= watermark + 5_000) return true
    for (const entry of this.entries.values()) {
      if (entry.childId === childId && entry.turn === undefined && entry.settledAt === settledAt) return true
    }
    return false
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
    for (const [childId, at] of this.hostNotices) {
      if (now - at > ESCALATED_RETENTION_MS) {
        this.hostNotices.delete(childId)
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
    'This is a durable pending settlement, not a new task. Its closing output was never delivered and stays in the child session log; treat this notice as the settlement fact.',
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
