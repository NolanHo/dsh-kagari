/**
 * Telemetry report finalization, baseline comparison math, and Markdown rendering.
 * @module telemetry/report
 */

import type {
  MetricDelta,
  MutableAccumulator,
  TelemetryFilter,
  TelemetryReport,
  ToolCallStats,
} from "./types.ts";

function mapToSortedRecord(map: Map<string, number>, topN = 0): Record<string, number> {
  const entries = [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const sliced = topN > 0 ? entries.slice(0, topN) : entries;
  const out: Record<string, number> = {};
  for (const [key, value] of sliced) out[key] = value;
  return out;
}

function ratio(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

/**
 * Compute KV-Cache hit rate bounded in `[0, 1]` using disjoint DSH `TokenUsage`
 * accounting (`billedPrompt = inputTokens + cacheReadTokens + cacheWriteTokens`).
 */
function cacheHitRate(
  cacheReadTokens: number,
  inputTokens: number,
  cacheWriteTokens: number,
  promptTokens: number,
): number | null {
  const denominator =
    promptTokens > 0 ? promptTokens : inputTokens + cacheReadTokens + cacheWriteTokens;
  if (denominator <= 0) return null;
  const clamped = Math.min(1, Math.max(0, cacheReadTokens / denominator));
  return Math.round(clamped * 10_000) / 10_000;
}

/**
 * Finalize a mutable telemetry accumulator into an immutable zero-PII report.
 * @param acc - populated corpus accumulator.
 * @param filesDiscovered - total session files discovered before applying `limit`.
 * @param options - normalized filter metadata recorded on the report.
 * @returns finalized telemetry report.
 */
export function finalizeReport(
  acc: MutableAccumulator,
  filesDiscovered: number,
  options: TelemetryFilter,
): TelemetryReport {
  const byToolEntries = [...acc.byTool.entries()].sort(
    (a, b) => b[1].calls - a[1].calls || a[0].localeCompare(b[0]),
  );
  const byTool: Record<string, ToolCallStats> = {};
  for (const [name, stats] of byToolEntries) {
    byTool[name] = { ...stats };
  }

  const nonListToolSearch = acc.toolSearchTotal - acc.toolSearchListOnly;

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    filter: {
      days: options.days,
      limit: options.limit,
      kagariOnly: options.kagariOnly,
    },
    corpus: {
      filesDiscovered,
      sessionsAnalyzed: acc.sessionsAnalyzed,
      sessionsSkippedNonKagari: acc.sessionsSkippedNonKagari,
      parseErrors: acc.parseErrors,
      rootSessions: acc.rootSessions,
      subagentSessions: acc.subagentSessions,
      totalTurns: acc.totalTurns,
      totalSteps: acc.totalSteps,
      llmRetries: acc.llmRetries,
      turnEndReasons: mapToSortedRecord(acc.turnEndReasons),
    },
    kvCache: {
      stepsWithUsage: acc.stepsWithUsage,
      warmStepsWithUsage: acc.warmStepsWithUsage,
      totalInputTokens: acc.totalInputTokens,
      totalCacheReadTokens: acc.totalCacheReadTokens,
      totalOutputTokens: acc.totalOutputTokens,
      overallHitRate: cacheHitRate(
        acc.totalCacheReadTokens,
        acc.totalInputTokens,
        acc.totalCacheWriteTokens,
        acc.totalPromptTokens,
      ),
      warmInputTokens: acc.warmInputTokens,
      warmCacheReadTokens: acc.warmCacheReadTokens,
      warmHitRate: cacheHitRate(
        acc.warmCacheReadTokens,
        acc.warmInputTokens,
        acc.warmCacheWriteTokens,
        acc.warmPromptTokens,
      ),
    },
    context: {
      microCompactCount: acc.microCompactCount,
      microCompactShadowedTokens: acc.microCompactShadowedTokens,
      fullCompactCount: acc.fullCompactCount,
      fullCompactShadowedTokens: acc.fullCompactShadowedTokens,
      spillCount: acc.spillCount,
      spillRate: ratio(acc.spillCount, acc.totalToolCalls),
      totalSpilledBytes: acc.totalSpilledBytes,
    },
    tools: {
      totalCalls: acc.totalToolCalls,
      totalErrors: acc.totalToolErrors,
      errorRate: ratio(acc.totalToolErrors, acc.totalToolCalls),
      byTool,
      toolSearch: {
        totalCalls: acc.toolSearchTotal,
        listOnlyCalls: acc.toolSearchListOnly,
        hitCalls: acc.toolSearchHit,
        alreadyActiveCalls: acc.toolSearchAlreadyActive,
        zeroHitCalls: acc.toolSearchZeroHit,
        hitRate: ratio(acc.toolSearchHit + acc.toolSearchAlreadyActive, nonListToolSearch),
        activatedTools: mapToSortedRecord(acc.toolSearchActivatedTools),
      },
      exploration: {
        codeStructureOutline: acc.codeStructureOutline,
        codeStructureSearch: acc.codeStructureSearch,
        codeStructureZeroHit: acc.codeStructureZeroHit,
        codeStructureErrors: acc.codeStructureErrors,
        grepCalls: acc.grepCalls,
        readCalls: acc.readCalls,
        lspCalls: acc.lspCalls,
        bashExploreCalls: acc.bashExploreCalls,
        bashTotalCalls: acc.bashTotalCalls,
      },
    },
    guards: {
      thrash: {
        total: acc.thrashTotal,
        toolError: acc.thrashToolError,
        cmdFail: acc.thrashCmdFail,
        editFail: acc.thrashEditFail,
        busyPoll: acc.thrashBusyPoll,
        escalationHint: acc.thrashEscalationHint,
      },
      admission: {
        forbidden: acc.admissionForbidden,
        held: acc.admissionHeld,
        forbiddenByRule: mapToSortedRecord(acc.admissionForbiddenByRule),
        heldByRule: mapToSortedRecord(acc.admissionHeldByRule),
        bypassCalls: acc.bypassCalls,
        bypassAccepted: acc.bypassAccepted,
        bypassRejected: acc.bypassRejected,
      },
      turnGuard: {
        activeWorkNudges: acc.turnGuardActiveWork,
        unverifiedEditNudges: acc.turnGuardUnverifiedEdit,
      },
      watchdog: {
        streamStallCancels: acc.watchdogStreamCancels,
        cancelIneffective: acc.watchdogCancelIneffective,
        monitorReminders: acc.watchdogMonitorReminders,
        jobAlerts: acc.watchdogJobAlerts,
      },
    },
    verification: {
      turnsWithCodeEdits: acc.turnsWithCodeEdits,
      turnsVerifiedAfterEdit: acc.turnsVerifiedAfterEdit,
      turnsEndedUnverified: acc.turnsEndedUnverified,
      unverifiedFinishRate: ratio(acc.turnsEndedUnverified, acc.turnsWithCodeEdits),
    },
    delegation: {
      spawnCalls: acc.spawnCalls,
      byRole: mapToSortedRecord(acc.byRole),
      childDescriptorsByProvider: mapToSortedRecord(acc.childDescriptorsByProvider),
    },
  };
}

/**
 * Compare a current telemetry report against a saved baseline report.
 * @param baseline - previous report snapshot.
 * @param current - new report snapshot.
 * @returns key metric deltas for regression tracking.
 */
export function diffTelemetryReports(
  baseline: TelemetryReport,
  current: TelemetryReport,
): readonly MetricDelta[] {
  const pair = (metric: string, b: number | null, c: number | null): MetricDelta => ({
    metric,
    baseline: b,
    current: c,
    delta: b !== null && c !== null ? Math.round((c - b) * 10_000) / 10_000 : null,
  });

  const codeStructRate = (r: TelemetryReport): number | null => {
    const cs = r.tools.exploration.codeStructureOutline + r.tools.exploration.codeStructureSearch;
    const denom = cs + r.tools.exploration.grepCalls + r.tools.exploration.bashExploreCalls;
    return ratio(cs, denom);
  };

  return [
    pair("kvCache.warmHitRate", baseline.kvCache.warmHitRate, current.kvCache.warmHitRate),
    pair("kvCache.overallHitRate", baseline.kvCache.overallHitRate, current.kvCache.overallHitRate),
    pair("context.spillRate", baseline.context.spillRate, current.context.spillRate),
    pair("tools.errorRate", baseline.tools.errorRate, current.tools.errorRate),
    pair(
      "tools.toolSearch.hitRate",
      baseline.tools.toolSearch.hitRate,
      current.tools.toolSearch.hitRate,
    ),
    pair("tools.exploration.codeStructureShare", codeStructRate(baseline), codeStructRate(current)),
    pair(
      "verification.unverifiedFinishRate",
      baseline.verification.unverifiedFinishRate,
      current.verification.unverifiedFinishRate,
    ),
    pair("guards.thrash.total", baseline.guards.thrash.total, current.guards.thrash.total),
    pair(
      "guards.turnGuard.activeWorkNudges",
      baseline.guards.turnGuard.activeWorkNudges,
      current.guards.turnGuard.activeWorkNudges,
    ),
  ];
}

function fmtPct(value: number | null): string {
  if (value === null) return "n/a";
  return `${(value * 100).toFixed(1)}%`;
}

function fmtNum(value: number): string {
  return value.toLocaleString("en-US");
}

function fmtTopMap(record: Record<string, number>, max = 8): string {
  const entries = Object.entries(record).slice(0, max);
  if (entries.length === 0) return "(none)";
  return entries.map(([k, v]) => `${k}=${v}`).join(", ");
}

/**
 * Render a human-readable Markdown/terminal summary of a telemetry report.
 * @param report - computed telemetry report.
 * @param baseline - optional baseline report to append a regression diff table.
 * @returns formatted summary text.
 */
export function formatTelemetryReport(report: TelemetryReport, baseline?: TelemetryReport): string {
  const lines: string[] = [];
  const { corpus, kvCache, context, tools, guards, verification, delegation } = report;

  lines.push("# Kagari Harness Telemetry Report");
  lines.push(
    `Window: ${report.filter.days > 0 ? `last ${report.filter.days}d` : "all time"} | ` +
      `Sessions: ${fmtNum(corpus.sessionsAnalyzed)} (${fmtNum(corpus.rootSessions)} root, ${fmtNum(corpus.subagentSessions)} subagent; discovered ${fmtNum(corpus.filesDiscovered)}) | ` +
      `Turns: ${fmtNum(corpus.totalTurns)} | Steps: ${fmtNum(corpus.totalSteps)} | LLM retries: ${fmtNum(corpus.llmRetries)}`,
  );
  lines.push("");

  lines.push("## 1. KV-Cache & Context Health");
  lines.push(
    `- Cache hit rate: **${fmtPct(kvCache.warmHitRate)}** warm (steps>1, ${fmtNum(kvCache.warmStepsWithUsage)} steps) / **${fmtPct(kvCache.overallHitRate)}** overall (${fmtNum(kvCache.stepsWithUsage)} steps)`,
  );
  lines.push(
    `- Tokens: input=${fmtNum(kvCache.totalInputTokens)}, cache_read=${fmtNum(kvCache.totalCacheReadTokens)}, output=${fmtNum(kvCache.totalOutputTokens)}`,
  );
  lines.push(
    `- Compaction: micro-compact=${fmtNum(context.microCompactCount)} (${fmtNum(context.microCompactShadowedTokens)} tok), full-compact=${fmtNum(context.fullCompactCount)} (${fmtNum(context.fullCompactShadowedTokens)} tok)`,
  );
  lines.push(
    `- Spill: ${fmtNum(context.spillCount)} (${fmtPct(context.spillRate)} of tool calls, ${fmtNum(context.totalSpilledBytes)} omitted bytes)`,
  );
  lines.push("");

  lines.push("## 2. Tool Surface & Code Exploration");
  lines.push(
    `- Tool calls: ${fmtNum(tools.totalCalls)} total, ${fmtNum(tools.totalErrors)} errors (${fmtPct(tools.errorRate)})`,
  );
  const topTools = Object.entries(tools.byTool)
    .slice(0, 12)
    .map(
      ([name, s]) =>
        `${name}=${s.calls}(err:${s.errors}${s.spills > 0 ? `,spill:${s.spills}` : ""})`,
    )
    .join(", ");
  lines.push(`- Top tools: ${topTools || "(none)"}`);
  lines.push(
    `- tool_search: ${tools.toolSearch.totalCalls} calls (listOnly=${tools.toolSearch.listOnlyCalls}, hit=${tools.toolSearch.hitCalls}, alreadyActive=${tools.toolSearch.alreadyActiveCalls}, zeroHit=${tools.toolSearch.zeroHitCalls}, hitRate=${fmtPct(tools.toolSearch.hitRate)})`,
  );
  lines.push(`  - Activated tools: ${fmtTopMap(tools.toolSearch.activatedTools, 12)}`);
  const csTotal = tools.exploration.codeStructureOutline + tools.exploration.codeStructureSearch;
  lines.push(
    `- Exploration mix: code_structure=${csTotal} (outline=${tools.exploration.codeStructureOutline}, search=${tools.exploration.codeStructureSearch}, zeroHit=${tools.exploration.codeStructureZeroHit}, err=${tools.exploration.codeStructureErrors}), lsp=${tools.exploration.lspCalls}, grep=${tools.exploration.grepCalls}, read=${tools.exploration.readCalls}, bash_explore=${tools.exploration.bashExploreCalls}/${tools.exploration.bashTotalCalls}`,
  );
  lines.push("");

  lines.push("## 3. Harness Guards");
  lines.push(
    `- thrash-guard: ${guards.thrash.total} fires (toolError=${guards.thrash.toolError}, cmdFail=${guards.thrash.cmdFail}, editFail=${guards.thrash.editFail}, busyPoll=${guards.thrash.busyPoll}, escalationHint=${guards.thrash.escalationHint})`,
  );
  lines.push(
    `- admission: forbidden=${guards.admission.forbidden} [${fmtTopMap(guards.admission.forbiddenByRule)}], held=${guards.admission.held} [${fmtTopMap(guards.admission.heldByRule)}], bypass=${guards.admission.bypassCalls} (accepted=${guards.admission.bypassAccepted}, rejected=${guards.admission.bypassRejected})`,
  );
  lines.push(
    `- turn-guard: activeWork=${guards.turnGuard.activeWorkNudges}, unverifiedEdit=${guards.turnGuard.unverifiedEditNudges}`,
  );
  lines.push(
    `- watchdog: streamStallCancels=${guards.watchdog.streamStallCancels}, cancelIneffective=${guards.watchdog.cancelIneffective}, monitorReminders=${guards.watchdog.monitorReminders}, jobAlerts=${guards.watchdog.jobAlerts}`,
  );
  lines.push("");

  lines.push("## 4. Verification-First Hygiene & Delegation");
  lines.push(
    `- Code-edit turns: ${fmtNum(verification.turnsWithCodeEdits)} total, ${fmtNum(verification.turnsVerifiedAfterEdit)} verified, ${fmtNum(verification.turnsEndedUnverified)} ended unverified (**${fmtPct(verification.unverifiedFinishRate)}**)`,
  );
  lines.push(
    `- Delegation: ${fmtNum(delegation.spawnCalls)} spawns [${fmtTopMap(delegation.byRole)}] | Child providers: ${fmtTopMap(delegation.childDescriptorsByProvider)}`,
  );

  if (baseline !== undefined) {
    lines.push("");
    lines.push("## 5. Baseline Diff");
    for (const row of diffTelemetryReports(baseline, report)) {
      const bStr = row.baseline === null ? "n/a" : String(row.baseline);
      const cStr = row.current === null ? "n/a" : String(row.current);
      const dStr = row.delta === null ? "n/a" : `${row.delta >= 0 ? "+" : ""}${row.delta}`;
      lines.push(`- ${row.metric}: ${bStr} -> ${cStr} (${dStr})`);
    }
  }

  return lines.join("\n");
}
