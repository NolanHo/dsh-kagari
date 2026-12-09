/**
 * Offline Harness telemetry analyzer & eval baseline comparator for DSH sessions.
 *
 * Reads DSH JSONL / multi-frame `.jsonl.zstd` session logs read-only and computes
 * strictly aggregated, zero-PII metrics covering:
 * - KV-Cache hit ratios (overall and warm-step excluding step 1)
 * - Context compaction (`compaction/prune` vs `compaction/summary`) and output spill rates
 * - Tool surface adoption (`tool_search` hit/zero-hit rates, `code_structure` vs `grep`/`bash`)
 * - Harness guard activity (`kagari-thrash-guard`, `kagari-admission`, `kagari-turn-guard`, `kagari-watchdog`)
 * - Verification-first hygiene (turns ending with code edits and no subsequent verification command)
 * - Subagent delegation & role distribution
 *
 * No file paths, session ids, workspace names, or prompt excerpts ever enter the report.
 * @module telemetry/analyzer
 */

import { collectSessionFiles, readSessionEvents } from "./discovery.ts";
import { finalizeReport } from "./report.ts";
import { accumulateSession, createAccumulator } from "./session-fold.ts";
import type { SessionEventRecord, TelemetryOptions, TelemetryReport } from "./types.ts";

export { CODE_FILE_EXTENSIONS, hasCodeFilePath } from "dsh-shell-policy";
export { parseSessionJsonl } from "./discovery.ts";
export { diffTelemetryReports, formatTelemetryReport } from "./report.ts";
export type { MetricDelta, TelemetryOptions, TelemetryReport, ToolCallStats } from "./types.ts";

/**
 * Analyze an in-memory sequence of parsed sessions (primarily for unit tests and evals).
 * @param sessions - array of session event arrays.
 * @param options - optional filter flags.
 * @returns aggregated zero-PII telemetry report.
 */
export function analyzeSessionList(
  sessions: readonly (readonly SessionEventRecord[])[],
  options: TelemetryOptions = {},
): TelemetryReport {
  const days = options.days ?? 0;
  const limit = options.limit ?? 0;
  const kagariOnly = options.kagariOnly === true;
  const acc = createAccumulator();
  const sliced = limit > 0 ? sessions.slice(0, limit) : sessions;
  for (const events of sliced) {
    accumulateSession(acc, events, kagariOnly);
  }
  return finalizeReport(acc, sessions.length, { days, limit, kagariOnly });
}

/**
 * Scan a DSH `sessions-jsonl` directory read-only and compute a zero-PII telemetry report.
 * @param rootDir - path to a DSH `sessions-jsonl` directory (or any directory of `.jsonl`/`.jsonl.zstd` logs).
 * @param options - time window, limit, and Kagari-only filters.
 * @returns aggregated telemetry report.
 */
export function analyzeSessionsDir(
  rootDir: string,
  options: TelemetryOptions = {},
): TelemetryReport {
  const days = typeof options.days === "number" && options.days > 0 ? options.days : 0;
  const limit = typeof options.limit === "number" && options.limit > 0 ? options.limit : 0;
  const kagariOnly = options.kagariOnly === true;
  const nowMs = options.nowMs ?? Date.now();
  const minMtimeMs = days > 0 ? nowMs - days * 86_400_000 : 0;

  const files = collectSessionFiles(rootDir, minMtimeMs);
  const selected = limit > 0 ? files.slice(0, limit) : files;
  const acc = createAccumulator();

  for (const file of selected) {
    try {
      const { events } = readSessionEvents(file.filePath);
      if (events.length === 0) continue;
      accumulateSession(acc, events, kagariOnly);
    } catch {
      acc.parseErrors += 1;
    }
  }

  return finalizeReport(acc, files.length, { days, limit, kagariOnly });
}
