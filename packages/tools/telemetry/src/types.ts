/**
 * Shared public and internal types for offline Harness telemetry analysis.
 * @module telemetry/types
 */

export interface TelemetryOptions {
  /** Only include session files modified within the last `days` days (0 = all). */
  readonly days?: number;
  /** Maximum number of newest session files to scan (0 = unlimited). */
  readonly limit?: number;
  /** Keep only sessions that exhibit at least one Kagari preset signal. */
  readonly kagariOnly?: boolean;
  /** Reference timestamp in ms (defaults to `Date.now()`). */
  readonly nowMs?: number;
}

export type TelemetryFilter = Required<Pick<TelemetryOptions, "days" | "limit" | "kagariOnly">>;

export interface ToolCallStats {
  calls: number;
  errors: number;
  spills: number;
}

export interface TelemetryReport {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly filter: {
    readonly days: number;
    readonly limit: number;
    readonly kagariOnly: boolean;
  };
  readonly corpus: {
    readonly filesDiscovered: number;
    readonly sessionsAnalyzed: number;
    readonly sessionsSkippedNonKagari: number;
    readonly parseErrors: number;
    readonly rootSessions: number;
    readonly subagentSessions: number;
    readonly totalTurns: number;
    readonly totalSteps: number;
    readonly llmRetries: number;
    readonly turnEndReasons: Record<string, number>;
  };
  readonly kvCache: {
    readonly stepsWithUsage: number;
    readonly warmStepsWithUsage: number;
    readonly totalInputTokens: number;
    readonly totalCacheReadTokens: number;
    readonly totalOutputTokens: number;
    readonly overallHitRate: number | null;
    readonly warmInputTokens: number;
    readonly warmCacheReadTokens: number;
    readonly warmHitRate: number | null;
  };
  readonly context: {
    readonly microCompactCount: number;
    readonly microCompactShadowedTokens: number;
    readonly fullCompactCount: number;
    readonly fullCompactShadowedTokens: number;
    readonly spillCount: number;
    readonly spillRate: number | null;
    readonly totalSpilledBytes: number;
  };
  readonly tools: {
    readonly totalCalls: number;
    readonly totalErrors: number;
    readonly errorRate: number | null;
    readonly byTool: Record<string, ToolCallStats>;
    readonly toolSearch: {
      readonly totalCalls: number;
      readonly listOnlyCalls: number;
      readonly hitCalls: number;
      readonly alreadyActiveCalls: number;
      readonly zeroHitCalls: number;
      readonly hitRate: number | null;
      readonly activatedTools: Record<string, number>;
    };
    readonly exploration: {
      readonly codeStructureOutline: number;
      readonly codeStructureSearch: number;
      readonly codeStructureZeroHit: number;
      readonly codeStructureErrors: number;
      readonly grepCalls: number;
      readonly readCalls: number;
      readonly lspCalls: number;
      readonly bashExploreCalls: number;
      readonly bashTotalCalls: number;
    };
  };
  readonly guards: {
    readonly thrash: {
      readonly total: number;
      readonly toolError: number;
      readonly cmdFail: number;
      readonly editFail: number;
      readonly busyPoll: number;
      readonly escalationHint: number;
    };
    readonly admission: {
      readonly forbidden: number;
      readonly held: number;
      readonly forbiddenByRule: Record<string, number>;
      readonly heldByRule: Record<string, number>;
      readonly bypassCalls: number;
      readonly bypassAccepted: number;
      readonly bypassRejected: number;
    };
    readonly turnGuard: {
      readonly activeWorkNudges: number;
      readonly unverifiedEditNudges: number;
    };
    readonly watchdog: {
      readonly streamStallCancels: number;
      readonly cancelIneffective: number;
      readonly monitorReminders: number;
      readonly jobAlerts: number;
    };
  };
  readonly verification: {
    readonly turnsWithCodeEdits: number;
    readonly turnsVerifiedAfterEdit: number;
    readonly turnsEndedUnverified: number;
    readonly unverifiedFinishRate: number | null;
  };
  readonly delegation: {
    readonly spawnCalls: number;
    readonly byRole: Record<string, number>;
    readonly childDescriptorsByProvider: Record<string, number>;
  };
}

export interface MetricDelta {
  readonly metric: string;
  readonly baseline: number | null;
  readonly current: number | null;
  readonly delta: number | null;
}

export interface SessionEventRecord {
  readonly type?: string;
  readonly data?: Record<string, unknown>;
}

export interface DiscoveredSessionFile {
  readonly filePath: string;
  readonly mtimeMs: number;
}

export interface MutableAccumulator {
  sessionsAnalyzed: number;
  sessionsSkippedNonKagari: number;
  parseErrors: number;
  rootSessions: number;
  subagentSessions: number;
  totalTurns: number;
  totalSteps: number;
  llmRetries: number;
  turnEndReasons: Map<string, number>;

  stepsWithUsage: number;
  warmStepsWithUsage: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalPromptTokens: number;
  totalOutputTokens: number;
  warmInputTokens: number;
  warmCacheReadTokens: number;
  warmCacheWriteTokens: number;
  warmPromptTokens: number;

  microCompactCount: number;
  microCompactShadowedTokens: number;
  fullCompactCount: number;
  fullCompactShadowedTokens: number;
  spillCount: number;
  totalSpilledBytes: number;

  totalToolCalls: number;
  totalToolErrors: number;
  byTool: Map<string, ToolCallStats>;

  toolSearchTotal: number;
  toolSearchListOnly: number;
  toolSearchHit: number;
  toolSearchAlreadyActive: number;
  toolSearchZeroHit: number;
  toolSearchActivatedTools: Map<string, number>;

  codeStructureOutline: number;
  codeStructureSearch: number;
  codeStructureZeroHit: number;
  codeStructureErrors: number;
  grepCalls: number;
  readCalls: number;
  lspCalls: number;
  bashExploreCalls: number;
  bashTotalCalls: number;

  thrashTotal: number;
  thrashToolError: number;
  thrashCmdFail: number;
  thrashEditFail: number;
  thrashBusyPoll: number;
  thrashEscalationHint: number;

  admissionForbidden: number;
  admissionHeld: number;
  admissionForbiddenByRule: Map<string, number>;
  admissionHeldByRule: Map<string, number>;
  bypassCalls: number;
  bypassAccepted: number;
  bypassRejected: number;

  turnGuardActiveWork: number;
  turnGuardUnverifiedEdit: number;

  watchdogStreamCancels: number;
  watchdogCancelIneffective: number;
  watchdogMonitorReminders: number;
  watchdogJobAlerts: number;

  turnsWithCodeEdits: number;
  turnsVerifiedAfterEdit: number;
  turnsEndedUnverified: number;

  spawnCalls: number;
  byRole: Map<string, number>;
  childDescriptorsByProvider: Map<string, number>;
}
