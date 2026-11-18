/**
 * Durable "already looked at this child log" index for the reconcile scan.
 *
 * The deployment keeps thousands of child sessions; re-reading them on every
 * scan (and again after every restart) costs more than the wake guarantee is
 * worth. This index stores one change token per child, so a scan reads only the
 * logs that changed since it last looked. It is an optimization only, but a
 * lossy one: a fresh index is rebuilt as a baseline (tokens without reads), so
 * the settlements of that one pass are not re-examined — the same trade as a
 * fresh deployment.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** Upper bound on tracked children; the oldest entries fall off first. */
const MAX_ENTRIES = 50_000

/** Default index path: <dsh home>/kagari/wake-scan-index.json. */
export function defaultIndexPath(env = process.env) {
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'kagari', 'wake-scan-index.json')
}

/** childId -> opaque change token, persisted atomically. */
export class ScanIndex {
  constructor(path = defaultIndexPath()) {
    this.path = path
    this.entries = new Map()
    this.dirty = false
  }

  /** Load the persisted index; a missing or corrupt file starts empty. */
  load() {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8'))
      for (const [childId, revision] of Object.entries(parsed?.entries ?? {})) {
        if (typeof revision === 'string') this.entries.set(childId, revision)
      }
      if (Number.isSafeInteger(parsed?.cursor)) this.position = parsed.cursor
    } catch {
      // No usable index: the next scan treats every child as changed once.
    }
    return this
  }

  /** The token recorded for one child, if any. */
  get(childId) {
    return this.entries.get(childId)
  }

  /** Record (or refresh) one child's change token. */
  set(childId, revision) {
    if (typeof childId !== 'string' || typeof revision !== 'string') return
    if (this.entries.get(childId) === revision) return
    this.entries.delete(childId)
    this.entries.set(childId, revision)
    this.dirty = true
  }

  /** Drop tokens for children that no longer appear in the listing. */
  retain(childIds) {
    const live = new Set(childIds)
    for (const childId of [...this.entries.keys()]) {
      if (!live.has(childId)) {
        this.entries.delete(childId)
        this.dirty = true
      }
    }
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
      this.dirty = true
    }
  }

  /** Where the next scan starts, so a failing child cannot starve the rest. */
  cursor(size) {
    if (!Number.isSafeInteger(this.position) || size <= 0) return 0
    return this.position % size
  }

  /** Record where the next scan starts. */
  setCursor(position) {
    if (!Number.isSafeInteger(position) || position < 0) return
    if (this.position === position) return
    this.position = position
    this.dirty = true
  }

  /** Persist when anything changed; failures leave the index dirty for a retry. */
  save() {
    if (!this.dirty) return
    const tmp = `${this.path}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(tmp, JSON.stringify({
        version: 1,
        entries: Object.fromEntries(this.entries),
        ...(Number.isSafeInteger(this.position) ? { cursor: this.position } : {}),
      }))
      renameSync(tmp, this.path)
      this.dirty = false
    } catch (error) {
      this.dirty = true
      throw error
    }
  }
}

let shared

/** Process-wide scan index shared by preset revisions. */
export function sharedScanIndex() {
  if (shared === undefined) {
    const path = typeof process.env.KAGARI_SCAN_INDEX === 'string' && process.env.KAGARI_SCAN_INDEX !== ''
      ? process.env.KAGARI_SCAN_INDEX
      : defaultIndexPath()
    shared = new ScanIndex(path).load()
  }
  return shared
}

/** Test seam: replace the shared index (pass undefined to clear). */
export function __setSharedScanIndex(index) {
  shared = index
}
