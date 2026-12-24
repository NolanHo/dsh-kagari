/**
 * `kagari-economic-compact` — cache-aware economic compaction gate.
 *
 * Faithful TypeScript port of NVIDIA SoL-Pi `online-context-compact/economics.ts`
 * for DSH Cordis: models prefix-cache rewrite debt against expected remaining
 * horizon, enforces post-compaction cooldown and subsequent-compaction margin +
 * carried-debt repayment checks, while keeping window-protection override
 * absolute near `contextWindow - reserveTokens`.
 * @module plugins/sol-pi/economic-compact
 */

import type { KagariContext } from "../../types/dsh.ts";
import { EfficiencyLedger } from "./ledger.ts";

export const name = "kagari-economic-compact";

export const DEFAULT_CACHE_WRITE_READ_RATIO = 12.5;
export const DEFAULT_RESERVE_TOKENS = 16_384;
export const DEFAULT_MEMO_TOKENS = 1_000;
export const DEFAULT_MIN_REQUESTS_SINCE_COMPACTION = 3;
export const DEFAULT_SUBSEQUENT_COMPACTION_MARGIN = 1.5;
export const DEFAULT_FIRST_COMPACTION_REQUEST_SCALE = 2.0;

/** Configuration for `kagari-economic-compact` and {@link EconomicCompactionController}. */
export interface EconomicCompactConfig {
  /** Whether the controller plugin is active. Defaults to `true`. */
  readonly enabled?: boolean;
  /** Prompt-cache write/read cost multiplier. Defaults to `12.5`. */
  readonly cacheWriteReadRatio?: number;
  /** Context window safety reserve in tokens. Defaults to `16_384`. */
  readonly reserveTokens?: number;
  /** Replacement memo token overhead subtracted from `archiveTokens`. Defaults to `1_000`. */
  readonly memoTokens?: number;
  /** Minimum requests after a compaction before economic compaction may trigger again. Defaults to `3`. */
  readonly minRequestsSinceCompaction?: number;
  /** Extra safety multiplier required for subsequent compactions. Defaults to `1.5`. */
  readonly subsequentCompactionMargin?: number;
  /** Horizon generosity multiplier for the first compaction. Defaults to `2.0`. */
  readonly firstCompactionRequestScale?: number;
  /** Optional path to the JSONL efficiency ledger. */
  readonly ledgerPath?: string;
  /** Optional shared {@link EfficiencyLedger} instance. */
  readonly ledger?: EfficiencyLedger;
}

/** Resolved non-optional economic parameters. */
export interface ResolvedEconomicCompactConfig {
  readonly cacheWriteReadRatio: number;
  readonly reserveTokens: number;
  readonly memoTokens: number;
  readonly minRequestsSinceCompaction: number;
  readonly subsequentCompactionMargin: number;
  readonly firstCompactionRequestScale: number;
}

/** Per-session economic tracking state. */
export interface EconomicSessionState {
  readonly priorCompactionCount: number;
  /** Requests completed since the last compaction, or `null` before any compaction. */
  readonly requestsSinceLastCompaction: number | null;
  /** Remaining unamortized cache rewrite debt in read-equivalent tokens. */
  readonly carriedDebtTokens: number;
  /** Per-request token savings actively amortizing `carriedDebtTokens`. */
  readonly cacheDebtRepaymentTokens: number;
  /** Most recent observed context token count, or `null` right after compaction/start. */
  readonly lastContextTokens: number | null;
  readonly positiveContextDeltaSum: number;
  readonly positiveContextDeltaCount: number;
}

/** Inputs to {@link evaluateCompaction}. */
export interface EconomicCompactionInput {
  /** Current total prompt/context size in tokens. */
  readonly contextTokens: number;
  /** Model context window limit in tokens. */
  readonly contextWindow: number;
  /** Tokens eligible to be compacted/archived. */
  readonly archiveTokens: number;
  /** Tokens written after prefix invalidation (defaults to `contextTokens`). */
  readonly writeTokens?: number;
  /** Optional override for replacement memo overhead in tokens. */
  readonly memoTokens?: number;
  /** Estimated remaining provider steps (`E[R]`), or `null` when unknown. */
  readonly remainingStepsEstimate: number | null;
  /** Optional override for cache write/read ratio (`null` signals unknown). */
  readonly cacheWriteReadRatio?: number | null;
  /** Optional explicit average positive context growth per request. */
  readonly avgPositiveContextDelta?: number | null;
}

export type EconomicCompactionDecisionKind = "compact" | "defer" | "window_override";

export type EconomicCompactionReason =
  | "economic"
  | "window_protection"
  | "cooldown"
  | "non_positive_saving"
  | "horizon_unavailable"
  | "cache_ratio_unavailable"
  | "deferred_economic"
  | "deferred_subsequent_margin"
  | "deferred_carried_debt";

/** Complete evaluation output from {@link evaluateCompaction}. */
export interface EconomicCompactionEvaluation {
  readonly decision: EconomicCompactionDecisionKind;
  readonly shouldCompact: boolean;
  readonly reason: EconomicCompactionReason;
  readonly contextTokens: number;
  readonly contextWindow: number;
  readonly archiveTokens: number;
  readonly memoTokens: number;
  readonly savingTokens: number;
  readonly postCompactionTokens: number;
  readonly newDebtTokens: number;
  readonly carriedDebtTokens: number;
  readonly cacheDebtRepaymentTokens: number;
  readonly incrementalCacheCostRatio: number | null;
  readonly breakeven: number | null;
  readonly combinedBreakeven: number | null;
  readonly windowRequestUpperBound: number | null;
  readonly horizon: number | null;
  readonly effectiveHorizon: number | null;
  readonly priorCompactionCount: number;
  readonly requestsSinceLastCompaction: number | null;
}

/** Create a clean initial {@link EconomicSessionState}. */
export function createInitialEconomicState(): EconomicSessionState {
  return {
    priorCompactionCount: 0,
    requestsSinceLastCompaction: null,
    carriedDebtTokens: 0,
    cacheDebtRepaymentTokens: 0,
    lastContextTokens: null,
    positiveContextDeltaSum: 0,
    positiveContextDeltaCount: 0,
  };
}

/** Resolve partial config with SoL-Pi economic defaults. */
export function resolveEconomicConfig(
  config: Partial<EconomicCompactConfig> = {},
): ResolvedEconomicCompactConfig {
  return {
    cacheWriteReadRatio: config.cacheWriteReadRatio ?? DEFAULT_CACHE_WRITE_READ_RATIO,
    reserveTokens: Math.max(0, config.reserveTokens ?? DEFAULT_RESERVE_TOKENS),
    memoTokens: Math.max(0, config.memoTokens ?? DEFAULT_MEMO_TOKENS),
    minRequestsSinceCompaction: Math.max(
      0,
      Math.floor(config.minRequestsSinceCompaction ?? DEFAULT_MIN_REQUESTS_SINCE_COMPACTION),
    ),
    subsequentCompactionMargin: Math.max(
      1,
      config.subsequentCompactionMargin ?? DEFAULT_SUBSEQUENT_COMPACTION_MARGIN,
    ),
    firstCompactionRequestScale: Math.max(
      1,
      config.firstCompactionRequestScale ?? DEFAULT_FIRST_COMPACTION_REQUEST_SCALE,
    ),
  };
}

/**
 * Pure cache-aware economic compaction evaluator.
 *
 * Balances immediate prefix-cache rewrite debt against expected remaining
 * horizon while keeping window-protection override absolute when
 * `contextTokens >= contextWindow - reserveTokens`.
 * @param state - current per-session compaction state.
 * @param input - current context, window, savings, and horizon measurements.
 * @param config - economic thresholds and ratios.
 * @returns structured {@link EconomicCompactionEvaluation}.
 */
export function evaluateCompaction(
  state: Readonly<EconomicSessionState>,
  input: EconomicCompactionInput,
  config: Partial<EconomicCompactConfig> = {},
): EconomicCompactionEvaluation {
  const resolved = resolveEconomicConfig(config);
  const memoTokens = Math.max(0, input.memoTokens ?? resolved.memoTokens);
  const writeTokens = Math.max(0, input.writeTokens ?? input.contextTokens);
  const savingTokens = Math.max(0, input.archiveTokens - memoTokens);
  const postCompactionTokens = Math.max(0, writeTokens - savingTokens);

  const cacheRatio =
    input.cacheWriteReadRatio === undefined
      ? resolved.cacheWriteReadRatio
      : input.cacheWriteReadRatio;
  const incRatio = cacheRatio === null ? null : Math.max(0, cacheRatio - 1);
  const newDebtTokens = incRatio === null ? 0 : postCompactionTokens * incRatio;
  const breakeven = savingTokens > 0 && incRatio !== null ? newDebtTokens / savingTokens : null;

  const combinedRepayment = state.cacheDebtRepaymentTokens + savingTokens;
  const combinedBreakeven =
    savingTokens > 0 && incRatio !== null && combinedRepayment > 0
      ? (state.carriedDebtTokens + newDebtTokens) / combinedRepayment
      : null;

  const avgPositiveDelta =
    input.avgPositiveContextDelta !== undefined
      ? input.avgPositiveContextDelta
      : state.positiveContextDeltaCount > 0
        ? state.positiveContextDeltaSum / state.positiveContextDeltaCount
        : null;

  const windowRequestUpperBound =
    avgPositiveDelta !== null && avgPositiveDelta > 0
      ? Math.max(
          0,
          Math.floor((input.contextWindow - input.contextTokens) / Math.max(1, avgPositiveDelta)),
        )
      : null;

  const horizon =
    input.remainingStepsEstimate === null
      ? null
      : windowRequestUpperBound === null
        ? Math.max(0, input.remainingStepsEstimate)
        : Math.min(Math.max(0, input.remainingStepsEstimate), windowRequestUpperBound);

  const firstCompaction = state.priorCompactionCount === 0;
  const effectiveHorizon =
    horizon === null
      ? null
      : firstCompaction
        ? Math.min(
            horizon * resolved.firstCompactionRequestScale,
            windowRequestUpperBound ?? Number.POSITIVE_INFINITY,
          )
        : horizon;

  const base = {
    contextTokens: input.contextTokens,
    contextWindow: input.contextWindow,
    archiveTokens: input.archiveTokens,
    memoTokens,
    savingTokens,
    postCompactionTokens,
    newDebtTokens,
    carriedDebtTokens: state.carriedDebtTokens,
    cacheDebtRepaymentTokens: state.cacheDebtRepaymentTokens,
    incrementalCacheCostRatio: incRatio,
    breakeven,
    combinedBreakeven,
    windowRequestUpperBound,
    horizon,
    effectiveHorizon,
    priorCompactionCount: state.priorCompactionCount,
    requestsSinceLastCompaction: state.requestsSinceLastCompaction,
  };

  if (savingTokens <= 0) {
    return { ...base, decision: "defer", shouldCompact: false, reason: "non_positive_saving" };
  }

  // Window protection override stays absolute — bypasses cooldown and cache debt.
  const windowProtection = input.contextTokens >= input.contextWindow - resolved.reserveTokens;
  if (windowProtection) {
    return {
      ...base,
      decision: "window_override",
      shouldCompact: true,
      reason: "window_protection",
    };
  }

  const cooldownActive =
    state.requestsSinceLastCompaction !== null &&
    state.requestsSinceLastCompaction < resolved.minRequestsSinceCompaction;
  if (cooldownActive) {
    return { ...base, decision: "defer", shouldCompact: false, reason: "cooldown" };
  }

  if (horizon === null) {
    return { ...base, decision: "defer", shouldCompact: false, reason: "horizon_unavailable" };
  }

  if (breakeven === null) {
    return { ...base, decision: "defer", shouldCompact: false, reason: "cache_ratio_unavailable" };
  }

  if (firstCompaction) {
    const profitable =
      effectiveHorizon !== null && effectiveHorizon > 0 && breakeven <= effectiveHorizon;
    return profitable
      ? { ...base, decision: "compact", shouldCompact: true, reason: "economic" }
      : { ...base, decision: "defer", shouldCompact: false, reason: "deferred_economic" };
  }

  const baseEconomic = horizon > 0 && breakeven <= horizon;
  const marginOpen = breakeven * resolved.subsequentCompactionMargin <= horizon;
  const carriedDebtOpen = combinedBreakeven !== null && combinedBreakeven <= horizon;

  if (baseEconomic && marginOpen && carriedDebtOpen) {
    return { ...base, decision: "compact", shouldCompact: true, reason: "economic" };
  }
  if (baseEconomic && !marginOpen) {
    return {
      ...base,
      decision: "defer",
      shouldCompact: false,
      reason: "deferred_subsequent_margin",
    };
  }
  if (baseEconomic && !carriedDebtOpen) {
    return {
      ...base,
      decision: "defer",
      shouldCompact: false,
      reason: "deferred_carried_debt",
    };
  }
  return { ...base, decision: "defer", shouldCompact: false, reason: "deferred_economic" };
}

/**
 * Stateful per-session controller for cache-aware economic compaction gating.
 */
export class EconomicCompactionController {
  readonly config: ResolvedEconomicCompactConfig;
  readonly ledger: EfficiencyLedger;

  private readonly sessions = new Map<string, EconomicSessionState>();

  constructor(config: EconomicCompactConfig = {}) {
    this.config = resolveEconomicConfig(config);
    this.ledger = config.ledger ?? new EfficiencyLedger({ path: config.ledgerPath });
  }

  /** Return the current economic tracking state for `sessionId`. */
  getState(sessionId: string): Readonly<EconomicSessionState> {
    return this.sessions.get(sessionId) ?? createInitialEconomicState();
  }

  /** Pure evaluation helper bound to this controller's resolved config. */
  evaluateCompaction(
    state: Readonly<EconomicSessionState>,
    input: EconomicCompactionInput,
  ): EconomicCompactionEvaluation {
    return evaluateCompaction(state, input, this.config);
  }

  /**
   * Evaluate whether `sessionId` should compact right now and record the
   * decision to the {@link EfficiencyLedger}.
   * @param sessionId - session identifier.
   * @param input - current context, window, savings, and horizon measurements.
   */
  evaluate(sessionId: string, input: EconomicCompactionInput): EconomicCompactionEvaluation {
    const state = this.getState(sessionId);
    const result = evaluateCompaction(state, input, this.config);
    this.ledger.record({
      kind: "economic_compact",
      decision: result.decision,
      contextTokens: result.contextTokens,
      savingTokens: result.savingTokens,
      breakeven: result.breakeven,
      horizon: result.horizon,
      carriedDebt: result.carriedDebtTokens,
      reason: result.reason,
    });
    return result;
  }

  /**
   * Advance per-session request counters, context-growth average, and carried
   * cache-debt repayment for one completed provider request.
   * @param sessionId - session identifier.
   * @param contextTokens - observed prompt context tokens for this request.
   */
  recordRequest(sessionId: string, contextTokens: number): void {
    const current = this.getState(sessionId);
    const delta =
      current.lastContextTokens === null ? 0 : contextTokens - current.lastContextTokens;
    const nextDebt = Math.max(0, current.carriedDebtTokens - current.cacheDebtRepaymentTokens);
    this.sessions.set(sessionId, {
      ...current,
      requestsSinceLastCompaction:
        current.requestsSinceLastCompaction === null
          ? null
          : current.requestsSinceLastCompaction + 1,
      lastContextTokens: contextTokens,
      positiveContextDeltaSum: current.positiveContextDeltaSum + Math.max(0, delta),
      positiveContextDeltaCount: current.positiveContextDeltaCount + (delta > 0 ? 1 : 0),
      carriedDebtTokens: nextDebt,
      cacheDebtRepaymentTokens: nextDebt === 0 ? 0 : current.cacheDebtRepaymentTokens,
    });
  }

  /**
   * Record that a compaction executed for `sessionId`, resetting cooldown and
   * adding its newly incurred cache rewrite debt and per-request repayment.
   * @param sessionId - session identifier.
   * @param savingTokens - net tokens removed per future request.
   * @param newDebt - cache rewrite debt incurred in read-equivalent tokens.
   */
  recordCompaction(sessionId: string, savingTokens: number, newDebt: number): void {
    const current = this.getState(sessionId);
    this.sessions.set(sessionId, {
      ...current,
      priorCompactionCount: current.priorCompactionCount + 1,
      requestsSinceLastCompaction: 0,
      lastContextTokens: null,
      carriedDebtTokens: current.carriedDebtTokens + Math.max(0, newDebt),
      cacheDebtRepaymentTokens: current.cacheDebtRepaymentTokens + Math.max(0, savingTokens),
    });
  }

  /** Clear state for a single disposed session. */
  resetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Clear all per-session state on plugin teardown. */
  clearAll(): void {
    this.sessions.clear();
  }
}

function extractDisposedIds(rawPayload: unknown): readonly string[] {
  if (rawPayload === null || rawPayload === undefined || typeof rawPayload !== "object") {
    return [];
  }
  const rec = rawPayload as {
    readonly agent?: {
      readonly id?: unknown;
      readonly session?: { readonly id?: unknown; readonly header?: { readonly id?: unknown } };
    };
    readonly id?: unknown;
  };
  const ids: string[] = [];
  const candidates = [
    rec.agent?.session?.header?.id,
    rec.agent?.session?.id,
    rec.agent?.id,
    rec.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate !== "" && !ids.includes(candidate)) {
      ids.push(candidate);
    }
  }
  return ids;
}

/**
 * Register the `kagari-economic-compact` plugin: provides `kagariEconomicCompact`
 * and clears per-session state on `agent/disposed`.
 * @param ctx - Cordis host context.
 * @param config - optional economic compaction configuration.
 */
export function apply(ctx: KagariContext, config: EconomicCompactConfig = {}): void {
  if (config.enabled === false) return;

  const controller = new EconomicCompactionController(config);
  const provideDisposer = ctx.provide?.("kagariEconomicCompact", controller);

  const installDisposed = (): (() => void) | undefined => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on("agent/disposed", (rawPayload: unknown) => {
      for (const id of extractDisposedIds(rawPayload)) {
        controller.resetSession(id);
      }
    });
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(() => {
      const offDisposed = installDisposed();
      return () => {
        offDisposed?.();
        provideDisposer?.();
        controller.clearAll();
      };
    }, "kagari-economic-compact.lifecycle");
  } else {
    installDisposed();
  }
}
