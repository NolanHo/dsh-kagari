/**
 * `kagari-wake` — durable wake guarantee for pending settlements.
 *
 * The host notification path is memory-only: a restart, a torn-down listener,
 * or a settled child whose notice never reached the parent can leave a
 * settlement uncollected with nothing to wake the parent. Spawn uses parent
 * delivery, so the manager normally pushes the notice itself; this plugin
 * keeps a durable ledger for the miss and a data-only tick that wakes the
 * parent with a deterministic message id. The host supervisor records every
 * delivered host notice in the same ledger, so the fallback never repeats it
 * even when the parent's preset was switched away from kagari; when the parent
 * is blocked in `subagent_read` for that child, the read result is the harvest
 * and the duplicate notice is removed from the inbox before the next step.
 *
 * The tally cannot rely on `subagent/end` alone: a continuable child's later
 * turns publish no manager lifecycle edge. Each tick also reads the unread
 * suffix of every watched child's own session log (see `lib/watch.js`);
 * `turn/end` there is the durable settlement statement.
 */

import { sharedLedger, wakeMessageId, wakeText } from "../lib/wake-ledger.js";
import { lastSettlement, readSuffix, settleTail } from "../lib/child-log.js";
import { sharedScanIndex } from "../lib/scan-index.js";
import { advanceEpoch, sharedWatches } from "../lib/watch.js";
import { isReviewChild } from "../lib/review-children.js";

export const name = "kagari-wake";

export const inject = ["agents", "sessionPersistence"];

const DEFAULTS = {
  tickMs: 30_000,
  graceMs: 10_000,
  maxAttempts: 3,
  /** Poll idle watches too; a new turn normally reopens the watch first. */
  observeIdle: false,
};

/**
 * Whether the Session log acknowledged an enqueued wake.
 *
 * The host's inbox splice is visible to the model as soon as the loop claims
 * it; only the persistence flush proves it survives a crash. A composition
 * without the `sessions` service cannot acknowledge, so it proceeds.
 */
async function acknowledge(ctx, parent) {
  const sessions = typeof ctx.get === "function" ? ctx.get("sessions") : undefined;
  if (typeof sessions?.flush !== "function") return true;
  try {
    return (await sessions.flush(parent.session)) !== false;
  } catch {
    return false;
  }
}

/**
 * Serialize delivery across the ticks one process runs: the preset mounts this
 * plugin per Agent and the host supervisor runs a second tick, so two loops
 * must never both enqueue the same settlement.
 */
let delivering = false;

/** One data-only wake pass; exported for tests and for a caller-owned tick. */
export async function wakeTick(ctx, ledger, settings = DEFAULTS) {
  if (delivering) return [];
  delivering = true;
  try {
    return await deliverDue(ctx, ledger, settings);
  } finally {
    delivering = false;
  }
}

async function deliverDue(ctx, ledger, settings) {
  try {
    ledger.flush();
  } catch {
    // Disk still unavailable: do not enqueue wakes we cannot record.
    return [];
  }
  try {
    ledger.prune();
    ledger.escalateStale(Date.now(), settings.escalateAfterMs ?? 24 * 60 * 60 * 1000);
  } catch {
    return [];
  }
  const now = Date.now();
  const delivered = [];
  for (const entry of ledger.due(now)) {
    if (entry.settledAt + (settings.graceMs ?? 10_000) > now) continue;
    const parent = ctx.agents.get(entry.parentId);
    if (parent === undefined) continue;
    if (parent.status === "running") continue;
    const notice = {
      role: "user",
      id: wakeMessageId(entry),
      content: [{ type: "text", text: wakeText(entry) }],
      source: {
        kind: "plugin:kagari-wake",
        form: "notice",
        summary: `kagari wake: ${entry.childId} settled uncollected`,
      },
    };
    try {
      parent.followup(notice);
    } catch {
      // A failed enqueue is retried under backoff and eventually escalated.
      ledger.markDirty();
      try {
        ledger.recordAttempt(entry, { maxAttempts: settings.maxAttempts ?? 3 });
      } catch {
        /* retried by flush */
      }
      // A failed enqueue ends this tick: do not enqueue more wakes behind a
      // delivery error, even if the backoff write itself succeeded.
      break;
    }
    // The ledger records `delivered` only once the Session log acknowledges
    // the message. A crash in between re-delivers the settlement on the next
    // boot (at-least-once); recording it earlier would lose the wake instead.
    if (!(await acknowledge(ctx, parent))) {
      try {
        ledger.recordAttempt(entry, { maxAttempts: settings.maxAttempts ?? 3 });
      } catch {
        ledger.markDirty();
      }
      // The message is already in the inbox; stop before its retry could race
      // the next delivery pass.
      break;
    }
    try {
      ledger.markDelivered(entry);
    } catch {
      ledger.markDirty();
    }
    delivered.push(entry.childId);
    if (ledger.dirty) break;
  }
  return delivered;
}

/** One observation and one reconcile per process: revisions share both stores. */
let observing = false;
let scanning = false;

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config };
  const ledger = sharedLedger();
  const watches = sharedWatches();
  /** childId -> parentId learned from live start events. */
  const parents = new Map();
  /**
   * In-flight `subagent_read` calls. A settlement notice inserted during the
   * call is redundant once that call returns the child's fact: the read result
   * is the harvest. The notice is removed at post-execute only for the ids the
   * call actually returned, so a timeout still leaves it in the inbox.
   * callId -> { parentId, childIds, notices: childId -> messageIds }
   */
  const reads = new Map();

  ctx.effect(
    () =>
      ctx.on("subagent/start", (info) => {
        const id = info?.id;
        if (typeof id !== "string" || isReviewChild(id)) return;
        const parentId = ctx.agents.get(id)?.session?.header?.parentSession;
        if (typeof parentId !== "string") return;
        parents.set(id, parentId);
        try {
          watches.open({ parentId, childId: id, startedAt: Date.now(), provider: info?.provider });
        } catch {
          // The spawn tool registers the authoritative watch; this edge is a hint.
        }
      }),
    "kagari-wake.start",
  );

  /**
   * A settlement notice inserted while a `subagent_read` is in flight is
   * redundant once that call returns the child: remember its ids so the
   * post-execute step can harvest them. Recording the delivery itself belongs
   * to the host supervisor, which also sees notices for a Session whose preset
   * was switched away from kagari.
   */
  ctx.effect(
    () =>
      ctx.on("agent/inbox/inserted", ({ agent, message }) => {
        const source = message?.source;
        if (source?.kind !== "subagent-settled") return;
        const childId = source.senderSessionId;
        const parentId = agent?.id;
        if (typeof childId !== "string" || typeof parentId !== "string") return;
        for (const call of reads.values()) {
          if (call.parentId !== parentId || !call.childIds.has(childId)) continue;
          const queued = call.notices.get(childId) ?? [];
          queued.push(message.id);
          call.notices.set(childId, queued);
        }
      }),
    "kagari-wake.host-notice",
  );

  ctx.effect(
    () =>
      ctx.on("tools/pre-execute", async (exec, next) => {
        const decision = await next();
        if (decision.kind !== "allow") return decision;
        if (exec.name !== "subagent_read" || exec.agent === undefined) return decision;
        const ids = Array.isArray(exec.arguments?.subagent_ids) ? exec.arguments.subagent_ids : [];
        const now = Date.now();
        for (const [callId, call] of reads) {
          // A call whose post-execute never arrived must not capture a later
          // notice; the read ceiling is 600s.
          if (now - call.startedAt > 11 * 60_000) reads.delete(callId);
        }
        reads.set(exec.callId, {
          parentId: exec.agent.id,
          childIds: new Set(ids.filter((id) => typeof id === "string")),
          notices: new Map(),
          startedAt: now,
        });
        return decision;
      }),
    "kagari-wake.read-start",
  );

  ctx.effect(
    () =>
      ctx.on("tools/post-execute", async (exec, result, next) => {
        const decision = await next();
        if (exec.name !== "subagent_read") return decision;
        const call = reads.get(exec.callId);
        reads.delete(exec.callId);
        if (call === undefined || decision.kind !== "accept") return decision;
        if (result?.isError === true) return decision;
        const parent = ctx.agents.get(call.parentId);
        if (parent === undefined) return decision;
        const value = decision.value ?? result?.value;
        const returned = Array.isArray(value?.results)
          ? new Set(
              value.results.flatMap((item) =>
                typeof item?.sessionId === "string" ? [item.sessionId] : [],
              ),
            )
          : new Set();
        for (const childId of returned) {
          for (const messageId of call.notices.get(childId) ?? []) {
            try {
              // The read returned this child's fact; the notice says the same
              // thing. Removing it is the awaited mutual exclusion the host lacks.
              parent.inbox?.remove?.(messageId);
            } catch {
              // A claimed notice stays; the read result is still the harvest.
            }
          }
        }
        return decision;
      }),
    "kagari-wake.read-harvest",
  );

  /**
   * Record the settlements the watched children carry.
   *
   * A continuable child's later turns publish no manager lifecycle edge, so the
   * only durable statement that such a turn finished is the `turn/end` in the
   * child's own log. This pass reads each watch's unread suffix and records
   * what it finds, then advances the record to its next epoch — a continuable
   * child keeps being observed instead of losing its watch at the first
   * settlement.
   * The `subagent/end` edge remains the fallback for a child nobody watched.
   */
  const observeWatches = async () => {
    if (observing) return;
    observing = true;
    let recorded = false;
    let touched = false;
    try {
      for (const record of watches.all()) {
        let settledAt = record.settledAt;
        let settledTurn = record.settledTurn;
        // An idle child has no unread turn. `spawn` / `send_message` opens a
        // fresh watch epoch before a later turn starts, so polling every idle
        // child here only forces one full zstd decode per idle watch.
        if (!settings.observeIdle && settledAt === undefined && record.phase === "idle") continue;
        if (settledAt === undefined) {
          let read;
          try {
            read = await readSuffix(ctx, record.childId, record.wakeOffset ?? 0);
          } catch {
            // The child log may not be readable yet; the next tick retries.
            continue;
          }
          if (read.events.length === 0) continue;
          record.wakeOffset = read.next;
          record.lastSeenAt = Date.now();
          touched = true;
          const tail = settleTail(read.events, record.since ?? 0);
          if (tail === undefined) continue;
          settledAt = tail.settledAt;
          settledTurn = tail.turn;
          record.settledStopReason = tail.stopReason;
          // The heartbeat may observe the same settlement; publish it here so
          // the ledger stays the single record either way.
          record.settledAt = settledAt;
          if (settledTurn !== undefined) record.settledTurn = settledTurn;
        }
        const stopReason =
          typeof record.settledStopReason === "string" ? record.settledStopReason : "unknown";
        if (ledger.wasHostNotified(record.childId, settledAt)) {
          // The manager already pushed this settlement to the parent. Advance
          // the epoch so the same turn is not re-read on every tick, but keep
          // the child watched for a later turn.
          if (watches.get(record.childId) === record) {
            advanceEpoch(record, settledAt);
            touched = true;
          }
          continue;
        }
        try {
          ledger.recordPending({
            parentId: record.parentId,
            childId: record.childId,
            settledAt,
            ...(settledTurn === undefined ? {} : { turn: settledTurn }),
            outcome: stopReason === "completed" ? "success" : "failure",
            stopReason,
          });
          // A previous tick may have left the entry memory-only; retry the
          // write here so a settlement is never dropped ahead of the record.
          ledger.flush();
          recorded = true;
        } catch {
          // Persistence failure: keep the record settled so the next tick retries.
          continue;
        }
        // The record survives its settlement: a continuable child may be
        // messaged again, and a running next turn must keep its observation.
        if (watches.get(record.childId) === record) {
          advanceEpoch(record, settledAt);
          touched = true;
        }
      }
      if (recorded) {
        try {
          ledger.save();
        } catch {
          ledger.markDirty();
        }
      }
      if (touched) {
        try {
          watches.save();
        } catch {
          // The next tick retries; the offsets only cost a re-read.
        }
      }
    } finally {
      observing = false;
    }
  };

  const parentOf = async (childId) => {
    const known = parents.get(childId);
    if (known !== undefined) return known;
    try {
      const handle = await ctx.sessionPersistence.open(childId, "read");
      try {
        const parentId = handle.header?.parentSession;
        if (typeof parentId === "string") {
          parents.set(childId, parentId);
          return parentId;
        }
      } finally {
        await handle.close();
      }
    } catch {
      // Unreadable child log: the settlement stays out of the ledger and the
      // ordinary read path still applies when the parent collects it.
    }
    return undefined;
  };

  ctx.effect(
    () =>
      ctx.on("subagent/end", (info) => {
        const childId = info?.id;
        if (typeof childId !== "string" || isReviewChild(childId)) return;
        Promise.resolve(parentOf(childId))
          .then(async (parentId) => {
            if (typeof parentId !== "string") return;
            // The edge says "a settlement exists"; the log says which turn it is.
            // Recording the log's identity keeps one key per settlement whichever
            // source reports it first.
            const fact = await lastSettlement(ctx, childId);
            const settledAt = fact?.settledAt ?? Date.now();
            const stopReason = fact?.stopReason ?? info?.stopReason;
            const hostNotice = ledger.hostNotifiedAt(childId);
            // Without a readable fact, only a recent notice can be this edge's pair;
            // an older marker belongs to an earlier activation and must not hide a
            // missed settlement.
            const pairedNotice =
              hostNotice !== undefined &&
              (fact === undefined
                ? Date.now() - hostNotice < 30_000
                : fact.settledAt <= hostNotice);
            if (pairedNotice) {
              // The manager inserts its notice immediately before publishing this
              // edge, so the paired delivery already happened. The watch observer
              // also skips that settlement; creating an entry here would duplicate.
              return;
            }
            let recorded = true;
            try {
              ledger.recordPending({
                parentId,
                childId,
                settledAt,
                ...(fact?.turn === undefined
                  ? typeof info?.turn === "number"
                    ? { turn: info.turn }
                    : {}
                  : { turn: fact.turn }),
                outcome: stopReason === "completed" ? "success" : "failure",
                stopReason,
              });
              ledger.flush();
            } catch (error) {
              // Keep the in-memory entry; flush retries on the next tick.
              recorded = false;
              ctx.logger?.warn?.("kagari-wake: pending settlement not persisted yet", error);
            }
            if (!recorded) return;
            try {
              const current = watches.get(childId);
              // Only a log-derived settlement newer than the epoch advances it; the
              // Date.now() fallback has no identity and must not move `since`.
              if (current !== undefined && fact !== undefined && settledAt > (current.since ?? 0)) {
                advanceEpoch(current, settledAt);
              }
            } catch {
              // A stale watch only costs one more unread log pass on the next tick.
            }
          })
          .catch(() => {});
      }),
    "kagari-wake.end",
  );

  const tick = async () => {
    // Observe before delivering: a child that settled without a lifecycle edge
    // must enter the ledger on the same tick that could wake its parent.
    try {
      watches.flush();
    } catch {
      // Disk still unavailable: deliver existing entries, retry the write next tick.
    }
    try {
      await observeWatches();
    } catch {
      // Observation is best effort; delivery of existing entries still runs.
    }
    try {
      // Records survive their settlement (a continuable child may run again),
      // so retirement is by age since the last epoch, never by settlement.
      watches.pruneUnsettled(Date.now());
    } catch {
      // Pruning is housekeeping; the next tick retries.
    }
    return await wakeTick(ctx, ledger, settings);
  };

  /**
   * Seed settlements the live observers could not see (a restart, a torn-down
   * listener, a child that was never watched).
   *
   * The pass is bounded twice: by a read budget per run and by a per-child
   * revision check, so an unchanged session costs one metadata comparison
   * instead of a log read. Only the newest events are read for a snapshot that
   * reports its event count; older settlements stay out of reach by design.
   */
  const index = sharedScanIndex();
  /**
   * Candidate children for the steady-state scan.
   *
   * The full `list()` path is a recovery tool: it walks the entire corpus and
   * each `open()` scans every project directory for the id. A deployment with
   * thousands of historical child sessions therefore spends minutes decoding
   * logs that no live parent can collect. The durable watch registry and the
   * pending ledger already name every child the wake guarantee can act on.
   * @returns the watch records and pending ledger children to inspect.
   */
  const watchedCandidates = () => {
    const candidates = new Map();
    for (const record of watches.all()) {
      if (record.settledAt !== undefined) continue;
      if (!settings.observeIdle && record.phase === "idle") continue;
      candidates.set(record.childId, {
        id: record.childId,
        parentId: record.parentId,
        record,
        from: record.wakeOffset ?? 0,
        since: record.since ?? 0,
      });
    }
    for (const entry of ledger.all()) {
      if (entry.status !== "pending" || candidates.has(entry.childId)) continue;
      candidates.set(entry.childId, {
        id: entry.childId,
        parentId: entry.parentId,
        from: 0,
      });
    }
    return [...candidates.values()];
  };
  /**
   * Seed settlements from the full corpus (startup recovery) or from an
   * explicit candidate set (steady-state watchers).
   */
  const scan = async (
    windowMs = 24 * 60 * 60 * 1000,
    budget = settings.scanReadBudget ?? 50,
    candidates,
  ) => {
    const full = candidates === undefined;
    if (typeof ctx.sessionPersistence?.list !== "function" && full) return 0;
    if (scanning) return 0;
    scanning = true;
    // The floor covers the window before this pass started, not after the
    // listing: a settlement that lands mid-scan is the next pass's business.
    const startedAt = Date.now();
    const floor = Math.max(ledger.scanFloor(startedAt), startedAt - windowMs);
    let seeded = 0;
    let reads = 0;
    let complete = true;
    let watchedTouched = false;
    try {
      let children;
      if (full) {
        const snapshots = await ctx.sessionPersistence.list({ scope: "all" });
        children = [];
        for (const snapshot of snapshots) {
          const id = snapshot?.header?.id ?? snapshot?.id;
          const parentId = snapshot?.header?.parentSession;
          if (typeof id !== "string" || typeof parentId !== "string") continue;
          children.push({ id, parentId, snapshot });
        }
        index.retain(children.map((child) => child.id));
      } else {
        children = candidates;
      }
      // A first full pass (fresh install, lost index) records change tokens
      // without reading a single log: history before the floor is not
      // replayed, and the next pass sees only what changed after it.
      const baseline = full && index.entries.size === 0 && !ledger.hasScanFloor();
      // A lost full index (not a fresh install) must rebuild its coverage
      // quickly; give that pass the startup budget instead of the steady-state
      // one. Candidate scans always use their explicit budget.
      const readBudget =
        full && !baseline && index.entries.size === 0 ? (settings.scanLimit ?? 200) : budget;
      const start = full ? index.cursor(children.length) : 0;
      let processed = 0;
      for (let offset = 0; offset < children.length; offset += 1) {
        const child = children[(start + offset) % children.length];
        const revision =
          child.snapshot?.revision === undefined ? undefined : String(child.snapshot.revision);
        if (baseline) {
          if (revision !== undefined) index.set(child.id, revision);
          processed += 1;
          continue;
        }
        if (full && revision !== undefined && index.get(child.id) === revision) {
          processed += 1;
          continue;
        }
        if (reads >= readBudget) {
          complete = false;
          break;
        }
        reads += 1;
        processed += 1;
        const handle = await ctx.sessionPersistence.open(child.id, "read").catch(() => undefined);
        if (handle === undefined) {
          // The log could not be opened: this window is not covered. Keep the
          // stale token and the floor so the next pass retries.
          complete = false;
          continue;
        }
        try {
          const inherited =
            typeof handle.inheritedEventCount === "number" ? handle.inheritedEventCount : 0;
          const tail = settings.scanTailEvents ?? 400;
          // A watch carries the last observed offset, so a steady-state pass
          // reads only its unread suffix. A full listing uses the snapshot's
          // cheap event count, and a ledger-only candidate falls back to the
          // whole log.
          const from =
            child.from !== undefined
              ? Math.max(inherited, child.from)
              : typeof child.snapshot?.eventCount === "number"
                ? Math.max(inherited, child.snapshot.eventCount - tail)
                : 0;
          const read = await handle.read(from).then(
            (result) => result.events,
            () => undefined,
          );
          if (read === undefined) {
            // A failed read is not an empty log: retry this child next pass.
            complete = false;
            continue;
          }
          const next = from + read.length;
          const observe = () => {
            if (child.record === undefined) return;
            child.record.wakeOffset = next;
            child.record.lastSeenAt = Date.now();
            watchedTouched = true;
          };
          // A fork inherits its parent's history; only the child's own suffix
          // can carry its settlement.
          const owned = from === 0 && inherited > 0 ? read.slice(inherited) : read;
          const since =
            child.record === undefined ? floor : Math.max(floor, child.record.since ?? 0);
          const tailFact = settleTail(owned, since);
          if (tailFact === undefined) {
            observe();
            if (revision !== undefined) index.set(child.id, revision);
            continue;
          }
          const advance = () => {
            if (child.record !== undefined && watches.get(child.id) === child.record) {
              observe();
              advanceEpoch(child.record, tailFact.settledAt);
              watchedTouched = true;
            }
          };
          if (ledger.wasHostNotified(child.id, tailFact.settledAt)) {
            // The host notice already delivered this settlement; only record
            // the change token, without creating a fallback wake.
            advance();
            if (revision !== undefined) index.set(child.id, revision);
            continue;
          }
          if (ledger.hasSettlement(child.id, tailFact.turn, tailFact.settledAt)) {
            // A settlement may be memory-only after a failed write; commit the
            // token only once it is durable, or the next pass would skip it.
            try {
              ledger.flush();
            } catch {
              complete = false;
              continue;
            }
            advance();
            if (revision !== undefined) index.set(child.id, revision);
            continue;
          }
          try {
            const before = ledger.all().length;
            ledger.recordPending({
              parentId: child.parentId,
              childId: child.id,
              settledAt: tailFact.settledAt,
              ...(tailFact.turn === undefined ? {} : { turn: tailFact.turn }),
              outcome:
                tailFact.stopReason === "completed"
                  ? "success"
                  : tailFact.stopReason === "unknown"
                    ? "unknown"
                    : "failure",
              stopReason: tailFact.stopReason,
            });
            if (ledger.all().length > before) seeded += 1;
            advance();
            // The token is committed only once the settlement is recorded:
            // an unpersisted settlement must stay visible to the next pass.
            if (revision !== undefined) index.set(child.id, revision);
          } catch {
            complete = false;
          }
        } catch {
          // Unreadable session: leave its token stale so the next pass retries.
          complete = false;
        } finally {
          await handle.close().catch(() => {});
        }
      }
      if (full) {
        index.setCursor(children.length === 0 ? 0 : (start + processed) % children.length);
        if (complete) {
          ledger.setScanFloor(startedAt);
        }
      }
    } catch {
      complete = false;
    } finally {
      if (full) {
        try {
          index.save();
        } catch {
          // A failed write costs one extra full pass, never a settlement.
        }
      } else if (watchedTouched) {
        try {
          watches.save();
        } catch {
          // Offsets only cost a re-read; the next tick retries the write.
        }
      }
      scanning = false;
    }
    return seeded;
  };
  /** Steady-state scan: only children a watch or pending ledger names. */
  const scanWatched = (windowMs = 24 * 60 * 60 * 1000, budget = settings.scanReadBudget ?? 50) =>
    scan(windowMs, budget, watchedCandidates());
  const ready = Promise.resolve(
    scanWatched(settings.scanWindowMs, settings.scanLimit ?? 200),
  ).catch(() => {});
  // The startup scan is not enough on its own: a child whose watch was lost
  // (restart, eviction) settles afterwards. Reconcile periodically, bounded by
  // the same window and deduplicated by settlement key.
  const reconcile = setInterval(
    () => {
      void scanWatched(settings.scanWindowMs).catch(() => {});
    },
    settings.reconcileMs ?? 10 * 60 * 1000,
  );
  reconcile.unref?.();
  ctx.effect(() => () => clearInterval(reconcile), "kagari-wake.reconcile");

  const timer = setInterval(() => {
    tick().catch(() => {});
  }, settings.tickMs);
  timer.unref?.();
  ctx.effect(() => () => clearInterval(timer), "kagari-wake.timer");
  ctx.effect(() => () => ledger.prune(), "kagari-wake.prune");
  return { scan, scanWatched, tick, observeWatches, ready };
}

export const __test = { tickOnce: undefined };
