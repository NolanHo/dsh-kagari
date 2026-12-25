/**
 * Fail-open append-only JSONL telemetry ledger for SoL-Pi efficiency plugins.
 *
 * Records structured metrics for action fusion, observation packing, evidence
 * reduction, and economic compaction decisions, while maintaining live
 * in-memory summary counters for diagnostics and tests.
 * @module plugins/sol-pi/ledger
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Configuration for {@link EfficiencyLedger}. */
export interface EfficiencyLedgerConfig {
  /** Whether recording is active. Defaults to `true`. */
  readonly enabled?: boolean;
  /** Optional path to the append-only JSONL file (`0o600`). Omit for in-memory only. */
  readonly path?: string;
  /** Maximum UTF-8 byte length per JSONL line. Defaults to `16_384`. */
  readonly maxLineBytes?: number;
}

/** Action fusion telemetry record. */
export interface ActionFusionLedgerEntry {
  readonly kind: "action_fusion";
  readonly operation: "edit" | "write" | "apply_patch";
  readonly filePath: string;
  readonly command: string;
  readonly outcome: "succeeded" | "failed" | "skipped";
  readonly durationMs: number;
  readonly savedTurns: number;
  readonly reason?: string;
  readonly timestamp?: string;
}

/** Observation pack telemetry record. */
export interface ObservationPackLedgerEntry {
  readonly kind: "observation_pack";
  readonly action: "archive" | "dedup" | "pack" | "recall";
  readonly obsId: string;
  readonly toolName: string;
  readonly originalBytes: number;
  readonly packedBytes: number;
  readonly savedBytes: number;
  readonly timestamp?: string;
}

/** Evidence-preserving reducer telemetry record. */
export interface EvidenceReducerLedgerEntry {
  readonly kind: "evidence_reducer";
  readonly status: "accepted" | "skipped" | "fallback";
  readonly reason?: string;
  readonly command: string;
  readonly originalBytes: number;
  readonly receiptBytes: number;
  readonly savedBytes: number;
  readonly quoteCount: number;
  readonly timestamp?: string;
}

/** Economic compaction gate telemetry record. */
export interface EconomicCompactLedgerEntry {
  readonly kind: "economic_compact";
  readonly decision: "compact" | "defer" | "window_override";
  readonly contextTokens: number;
  readonly savingTokens: number;
  readonly breakeven: number | null;
  readonly horizon: number | null;
  readonly carriedDebt: number;
  readonly reason?: string;
  readonly timestamp?: string;
}

/** Hybrid PTC (`run_code`) telemetry record. */
export interface HybridPtcLedgerEntry {
  readonly kind: "hybrid_ptc";
  readonly description?: string;
  readonly subCalls: number;
  readonly parallelPeak: number;
  readonly durationMs: number;
  readonly outcome: "succeeded" | "failed" | "timeout";
  readonly reason?: string;
  readonly timestamp?: string;
}

/** Discriminated union of all SoL-Pi efficiency telemetry records. */
export type EfficiencyLedgerEntry =
  | ActionFusionLedgerEntry
  | ObservationPackLedgerEntry
  | EvidenceReducerLedgerEntry
  | EconomicCompactLedgerEntry
  | HybridPtcLedgerEntry;

/** Stored ledger entry guaranteed to carry an ISO-8601 `timestamp`. */
export type EfficiencyLedgerRecord = EfficiencyLedgerEntry & {
  readonly timestamp: string;
};

/** Aggregated in-memory counters returned by {@link EfficiencyLedger.summary}. */
export interface EfficiencyLedgerSummary {
  readonly totalEntries: number;
  readonly byKind: {
    readonly action_fusion: number;
    readonly observation_pack: number;
    readonly evidence_reducer: number;
    readonly economic_compact: number;
    readonly hybrid_ptc: number;
  };
  readonly actionFusion: {
    readonly total: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly skipped: number;
    readonly savedTurns: number;
    readonly totalDurationMs: number;
  };
  readonly observationPack: {
    readonly archived: number;
    readonly deduped: number;
    readonly packed: number;
    readonly recalled: number;
    readonly savedBytes: number;
  };
  readonly evidenceReducer: {
    readonly accepted: number;
    readonly skipped: number;
    readonly fallback: number;
    readonly savedBytes: number;
    readonly totalQuotes: number;
  };
  readonly economicCompact: {
    readonly compact: number;
    readonly defer: number;
    readonly windowOverride: number;
    readonly totalSavingTokens: number;
  };
  readonly hybridPtc: {
    readonly total: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly timeout: number;
    readonly totalSubCalls: number;
    readonly maxParallelPeak: number;
    readonly totalDurationMs: number;
  };
}

const DEFAULT_MAX_LINE_BYTES = 16_384;
const MIN_MAX_LINE_BYTES = 256;

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const buf = Buffer.from(value, "utf8");
  let end = Math.max(0, maxBytes - 3);
  while (end > 0 && end < buf.length && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return `${buf.subarray(0, end).toString("utf8")}...`;
}

function boundRecordForLine(record: EfficiencyLedgerRecord, maxLineBytes: number): string {
  const raw = JSON.stringify(record);
  if (Buffer.byteLength(raw, "utf8") + 1 <= maxLineBytes) {
    return `${raw}\n`;
  }

  // Trim large string fields first to fit within `maxLineBytes`.
  const fieldBudget = Math.max(32, Math.floor((maxLineBytes - 192) / 3));
  let bounded: EfficiencyLedgerRecord;
  switch (record.kind) {
    case "action_fusion":
      bounded = {
        ...record,
        filePath: truncateUtf8(record.filePath, fieldBudget),
        command: truncateUtf8(record.command, fieldBudget),
        ...(record.reason === undefined
          ? {}
          : { reason: truncateUtf8(record.reason, fieldBudget) }),
      };
      break;
    case "observation_pack":
      bounded = {
        ...record,
        obsId: truncateUtf8(record.obsId, fieldBudget),
        toolName: truncateUtf8(record.toolName, fieldBudget),
      };
      break;
    case "evidence_reducer":
      bounded = {
        ...record,
        command: truncateUtf8(record.command, fieldBudget),
        ...(record.reason === undefined
          ? {}
          : { reason: truncateUtf8(record.reason, fieldBudget) }),
      };
      break;
    case "economic_compact":
      bounded = {
        ...record,
        ...(record.reason === undefined
          ? {}
          : { reason: truncateUtf8(record.reason, fieldBudget) }),
      };
      break;
    case "hybrid_ptc":
      bounded = {
        ...record,
        ...(record.description === undefined
          ? {}
          : { description: truncateUtf8(record.description, fieldBudget) }),
        ...(record.reason === undefined
          ? {}
          : { reason: truncateUtf8(record.reason, fieldBudget) }),
      };
      break;
  }

  const trimmed = JSON.stringify(bounded);
  if (Buffer.byteLength(trimmed, "utf8") + 1 <= maxLineBytes) {
    return `${trimmed}\n`;
  }
  const minimal = JSON.stringify({
    kind: record.kind,
    timestamp: record.timestamp,
    truncated: true,
  });
  return `${minimal}\n`;
}

/**
 * Append-only JSONL telemetry writer with in-memory summary counters.
 *
 * Every disk write is strictly fail-open so filesystem errors never interfere
 * with agent tool execution.
 */
export class EfficiencyLedger {
  readonly enabled: boolean;
  readonly path: string | undefined;
  readonly maxLineBytes: number;

  private readonly records: EfficiencyLedgerRecord[] = [];
  private actionFusionTotal = 0;
  private actionFusionSucceeded = 0;
  private actionFusionFailed = 0;
  private actionFusionSkipped = 0;
  private actionFusionSavedTurns = 0;
  private actionFusionDurationMs = 0;

  private obsArchived = 0;
  private obsDeduped = 0;
  private obsPacked = 0;
  private obsRecalled = 0;
  private obsSavedBytes = 0;

  private reducerAccepted = 0;
  private reducerSkipped = 0;
  private reducerFallback = 0;
  private reducerSavedBytes = 0;
  private reducerTotalQuotes = 0;

  private compactCount = 0;
  private deferCount = 0;
  private windowOverrideCount = 0;
  private compactSavingTokens = 0;

  private hybridPtcTotal = 0;
  private hybridPtcSucceeded = 0;
  private hybridPtcFailed = 0;
  private hybridPtcTimeout = 0;
  private hybridPtcTotalSubCalls = 0;
  private hybridPtcMaxParallelPeak = 0;
  private hybridPtcDurationMs = 0;

  constructor(config: EfficiencyLedgerConfig = {}) {
    this.enabled = config.enabled !== false;
    this.path =
      typeof config.path === "string" && config.path.trim() !== "" ? config.path : undefined;
    const requestedMax = config.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxLineBytes = Math.max(
      MIN_MAX_LINE_BYTES,
      Number.isFinite(requestedMax) ? Math.floor(requestedMax) : DEFAULT_MAX_LINE_BYTES,
    );
  }

  /**
   * Record one efficiency event in memory and (when configured) append it to
   * the JSONL ledger file. Fail-open on any I/O error.
   * @param entry - telemetry entry to persist and aggregate.
   */
  record(entry: EfficiencyLedgerEntry): void {
    if (!this.enabled) return;
    const stamped: EfficiencyLedgerRecord = {
      ...entry,
      timestamp: entry.timestamp ?? new Date().toISOString(),
    };

    this.records.push(stamped);
    this.accumulate(stamped);

    if (this.path === undefined) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const line = boundRecordForLine(stamped, this.maxLineBytes);
      appendFileSync(this.path, line, { encoding: "utf8", mode: 0o600 });
    } catch {
      // Fail-open: telemetry I/O must never block or fail tool execution.
    }
  }

  /** Return a snapshot of all entries recorded in this ledger instance. */
  entries(): readonly EfficiencyLedgerRecord[] {
    return [...this.records];
  }

  /** Return aggregated live counters across all recorded telemetry entries. */
  summary(): EfficiencyLedgerSummary {
    return {
      totalEntries: this.records.length,
      byKind: {
        action_fusion: this.actionFusionTotal,
        observation_pack: this.obsArchived + this.obsDeduped + this.obsPacked + this.obsRecalled,
        evidence_reducer: this.reducerAccepted + this.reducerSkipped + this.reducerFallback,
        economic_compact: this.compactCount + this.deferCount + this.windowOverrideCount,
        hybrid_ptc: this.hybridPtcTotal,
      },
      actionFusion: {
        total: this.actionFusionTotal,
        succeeded: this.actionFusionSucceeded,
        failed: this.actionFusionFailed,
        skipped: this.actionFusionSkipped,
        savedTurns: this.actionFusionSavedTurns,
        totalDurationMs: this.actionFusionDurationMs,
      },
      observationPack: {
        archived: this.obsArchived,
        deduped: this.obsDeduped,
        packed: this.obsPacked,
        recalled: this.obsRecalled,
        savedBytes: this.obsSavedBytes,
      },
      evidenceReducer: {
        accepted: this.reducerAccepted,
        skipped: this.reducerSkipped,
        fallback: this.reducerFallback,
        savedBytes: this.reducerSavedBytes,
        totalQuotes: this.reducerTotalQuotes,
      },
      economicCompact: {
        compact: this.compactCount,
        defer: this.deferCount,
        windowOverride: this.windowOverrideCount,
        totalSavingTokens: this.compactSavingTokens,
      },
      hybridPtc: {
        total: this.hybridPtcTotal,
        succeeded: this.hybridPtcSucceeded,
        failed: this.hybridPtcFailed,
        timeout: this.hybridPtcTimeout,
        totalSubCalls: this.hybridPtcTotalSubCalls,
        maxParallelPeak: this.hybridPtcMaxParallelPeak,
        totalDurationMs: this.hybridPtcDurationMs,
      },
    };
  }

  private accumulate(record: EfficiencyLedgerRecord): void {
    switch (record.kind) {
      case "action_fusion":
        this.actionFusionTotal += 1;
        this.actionFusionSavedTurns += record.savedTurns;
        this.actionFusionDurationMs += record.durationMs;
        if (record.outcome === "succeeded") this.actionFusionSucceeded += 1;
        else if (record.outcome === "failed") this.actionFusionFailed += 1;
        else this.actionFusionSkipped += 1;
        break;
      case "observation_pack":
        if (record.action === "archive") this.obsArchived += 1;
        else if (record.action === "dedup") this.obsDeduped += 1;
        else if (record.action === "pack") this.obsPacked += 1;
        else this.obsRecalled += 1;
        this.obsSavedBytes += Math.max(0, record.savedBytes);
        break;
      case "evidence_reducer":
        if (record.status === "accepted") this.reducerAccepted += 1;
        else if (record.status === "skipped") this.reducerSkipped += 1;
        else this.reducerFallback += 1;
        this.reducerSavedBytes += Math.max(0, record.savedBytes);
        this.reducerTotalQuotes += Math.max(0, record.quoteCount);
        break;
      case "economic_compact":
        if (record.decision === "compact") this.compactCount += 1;
        else if (record.decision === "window_override") this.windowOverrideCount += 1;
        else this.deferCount += 1;
        if (record.decision === "compact" || record.decision === "window_override") {
          this.compactSavingTokens += Math.max(0, record.savingTokens);
        }
        break;
      case "hybrid_ptc":
        this.hybridPtcTotal += 1;
        this.hybridPtcTotalSubCalls += Math.max(0, record.subCalls);
        this.hybridPtcMaxParallelPeak = Math.max(
          this.hybridPtcMaxParallelPeak,
          Math.max(0, record.parallelPeak),
        );
        this.hybridPtcDurationMs += Math.max(0, record.durationMs);
        if (record.outcome === "succeeded") this.hybridPtcSucceeded += 1;
        else if (record.outcome === "timeout") this.hybridPtcTimeout += 1;
        else this.hybridPtcFailed += 1;
        break;
    }
  }
}
