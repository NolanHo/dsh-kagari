/**
 * `kagari-micro-compact` — semantic `toolResultPruner` with opt-in cache-cold trigger.
 *
 * 中文说明：在 `compaction` 隔离域内替换默认机械切头的 `dsh-compaction-tool-result-pruner`，
 * 严格遵循 DSH `compaction/prune` + `sourceEventSeqs` shadow-price 重放协议：
 * 1. 保护最近 `keepRecentTurns`（默认 3）轮工作集与最近 `keepRecentErrorTurns`（默认 5）轮报错；
 * 2. 对更早的超阈工具结果按工具语义折叠，并强制保留 `spill-policy` 的落盘恢复路径；
 * 3. 空闲微压缩（`idleMicroCompactMs`）默认关闭（`0`），避免击穿 DeepSeek 长周期服务端前缀缓存；
 *    显式配置为正数时，仅在空闲超阈且上下文超过 `minTokensToMicroCompact` 时于 `agent/pre-step`
 *    触发并标记 `startsRequestSeries: true`。
 */

import {
  DEFAULT_PRUNE_CONFIG,
  formatObservationRecallPointer,
  isEvidenceReceipt,
  measureContent,
  pruneContentByTool,
  type ContentBlockLike,
  type SemanticPruneConfig,
  type ToolMetaLike,
} from "./semantic-prune.ts";

export {
  DEFAULT_PRUNE_CONFIG,
  formatObservationRecallPointer,
  isEvidenceReceipt,
  measureContent,
  pruneContentByTool,
  type ContentBlockLike,
  type SemanticPruneConfig,
  type ToolMetaLike,
};

type Disposer = () => void;

interface ToolMessageSourceLike {
  readonly callId?: string;
  readonly toolName?: string;
  readonly observationPackId?: string;
  readonly [key: string]: unknown;
}

interface EventMetaLike {
  readonly observationPackId?: string;
  readonly [key: string]: unknown;
}

interface SurfaceMessageLike {
  readonly content: readonly ContentBlockLike[];
  readonly toolCallId?: string;
  readonly isError?: boolean;
  readonly meta?: EventMetaLike;
  readonly source?: ToolMessageSourceLike;
  readonly [key: string]: unknown;
}

interface SurfaceEventLike {
  readonly type?: string;
  readonly seq?: number;
  readonly time?: number;
  readonly data?: {
    readonly turn?: number;
    readonly step?: number;
    readonly callId?: string;
    readonly id?: string;
    readonly name?: string;
    readonly arguments?: unknown;
    readonly isError?: boolean;
    readonly meta?: EventMetaLike;
    readonly message?: SurfaceMessageLike;
    readonly [key: string]: unknown;
  };
}

export interface MicroCompactSessionLike {
  readonly surface?: { readonly nodes?: readonly number[] };
  eventAt(seq: number): SurfaceEventLike | undefined;
  deriveEventMessage?(event: SurfaceEventLike): SurfaceMessageLike;
  append(
    type: string,
    data: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): { readonly seq?: number };
}

export interface TokenMeterLike {
  estimateMessage(message: SurfaceMessageLike): number;
  measure?(session: MicroCompactSessionLike): { readonly totalTokens?: number } | undefined;
  estimateSession?(session: MicroCompactSessionLike): number;
}

export interface MicroCompactConfig extends Partial<SemanticPruneConfig> {
  readonly keepRecentSteps?: number;
  readonly keepRecentErrorSteps?: number;
  readonly keepRecentTurns?: number;
  readonly keepRecentErrorTurns?: number;
  readonly idleMicroCompactMs?: number;
  readonly minTokensToMicroCompact?: number;
}

export interface PrunedToolResultEntry {
  readonly originalSeq: number;
  readonly replacementSeq: number | undefined;
  readonly callId: string | undefined;
  readonly charsBefore: number;
  readonly charsAfter: number;
}

export interface PruneSessionResult {
  readonly pruned: PrunedToolResultEntry[];
  readonly charsRemoved: number;
}

export interface ObservationPackServiceLike {
  archiveText?(
    toolName: string,
    text: string,
  ): string | { readonly id?: string } | undefined;
}

export interface MicroCompactContext {
  readonly tokenMeter: TokenMeterLike;
  provide(name: string, value: unknown): Disposer | void;
  get?(name: string): unknown;
  on?(event: string, listener: (...args: never[]) => unknown): Disposer;
  effect?(run: () => Disposer | void, label?: string): Disposer;
  readonly [key: string]: unknown;
}

interface PreStepEventLike {
  readonly agent?: { readonly session?: MicroCompactSessionLike };
}

interface PreStepDecisionLike {
  readonly kind?: string;
  readonly startsRequestSeries?: boolean;
  readonly [key: string]: unknown;
}

export const name = "kagari-micro-compact";

export const inject = ["tokenMeter"];

const DEFAULT_KEEP_RECENT_STEPS = 6;
const DEFAULT_KEEP_RECENT_ERROR_STEPS = 10;
const DEFAULT_KEEP_RECENT_TURNS = 3;
const DEFAULT_KEEP_RECENT_ERROR_TURNS = 5;
const DEFAULT_MIN_TOKENS_IDLE = 30_000;

/**
 * Safely parse a raw JSON object string (as stored on DSH `tool-call` blocks) or return an object as-is.
 */
function parseToolArgs(raw: unknown): Record<string, unknown> | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Extract a non-empty ObservationPack identifier from a string or `{ id }` handle.
 */
function normalizeObservationPackId(raw: unknown): string | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed !== "" ? trimmed : undefined;
  }
  if (raw !== null && typeof raw === "object" && "id" in raw) {
    const id = (raw as { readonly id?: unknown }).id;
    if (typeof id === "string") {
      const trimmed = id.trim();
      return trimmed !== "" ? trimmed : undefined;
    }
  }
  return undefined;
}

/**
 * Join text blocks from a tool result message for fallback ObservationPack archiving.
 */
function extractRawText(blocks: readonly ContentBlockLike[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

/**
 * Freeze a shallow replacement message object matching DSH's immutable surface convention.
 */
function freezeReplacement(message: SurfaceMessageLike): Readonly<SurfaceMessageLike> {
  return Object.freeze({
    ...message,
    content: Object.freeze(message.content.map((block) => Object.freeze({ ...block }))),
  });
}

/**
 * Resolve the newest durable request/turn timestamp in a session surface/log.
 */
function lastDurableActivityTime(session: MicroCompactSessionLike): number | undefined {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || typeof session.eventAt !== "function") return undefined;
  let newest: number | undefined;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const seq = nodes[i];
    if (seq === undefined) continue;
    const ev = session.eventAt(seq);
    if (
      (ev?.type === "assistant/message" || ev?.type === "turn/end") &&
      typeof ev.time === "number"
    ) {
      newest = ev.time;
      break;
    }
  }
  return newest;
}

export function apply(ctx: MicroCompactContext, config: MicroCompactConfig = {}): void {
  const hasStepConfig =
    config.keepRecentSteps !== undefined || config.keepRecentErrorSteps !== undefined;
  const hasLegacyTurnConfig =
    config.keepRecentTurns !== undefined || config.keepRecentErrorTurns !== undefined;
  const useTurnRecencyOnly = !hasStepConfig && hasLegacyTurnConfig;

  const keepRecentSteps =
    typeof config.keepRecentSteps === "number" && config.keepRecentSteps >= 0
      ? Math.floor(config.keepRecentSteps)
      : DEFAULT_KEEP_RECENT_STEPS;
  const keepRecentErrorSteps =
    typeof config.keepRecentErrorSteps === "number" && config.keepRecentErrorSteps >= 0
      ? Math.floor(config.keepRecentErrorSteps)
      : DEFAULT_KEEP_RECENT_ERROR_STEPS;
  const keepRecentTurns =
    typeof config.keepRecentTurns === "number" && config.keepRecentTurns >= 0
      ? Math.floor(config.keepRecentTurns)
      : DEFAULT_KEEP_RECENT_TURNS;
  const keepRecentErrorTurns =
    typeof config.keepRecentErrorTurns === "number" && config.keepRecentErrorTurns >= 0
      ? Math.floor(config.keepRecentErrorTurns)
      : DEFAULT_KEEP_RECENT_ERROR_TURNS;
  const idleMicroCompactMs =
    typeof config.idleMicroCompactMs === "number" && config.idleMicroCompactMs > 0
      ? Math.floor(config.idleMicroCompactMs)
      : 0;
  const minTokensToMicroCompact =
    typeof config.minTokensToMicroCompact === "number" && config.minTokensToMicroCompact > 0
      ? Math.floor(config.minTokensToMicroCompact)
      : DEFAULT_MIN_TOKENS_IDLE;

  const pruneConfig: SemanticPruneConfig = {
    thresholdChars:
      typeof config.thresholdChars === "number" && config.thresholdChars >= 256
        ? Math.floor(config.thresholdChars)
        : DEFAULT_PRUNE_CONFIG.thresholdChars,
    minSavingsChars:
      typeof config.minSavingsChars === "number" && config.minSavingsChars >= 0
        ? Math.floor(config.minSavingsChars)
        : DEFAULT_PRUNE_CONFIG.minSavingsChars,
    searchHeadChars:
      typeof config.searchHeadChars === "number" && config.searchHeadChars >= 128
        ? Math.floor(config.searchHeadChars)
        : DEFAULT_PRUNE_CONFIG.searchHeadChars,
    bashHeadChars:
      typeof config.bashHeadChars === "number" && config.bashHeadChars >= 128
        ? Math.floor(config.bashHeadChars)
        : DEFAULT_PRUNE_CONFIG.bashHeadChars,
    bashTailChars:
      typeof config.bashTailChars === "number" && config.bashTailChars >= 128
        ? Math.floor(config.bashTailChars)
        : DEFAULT_PRUNE_CONFIG.bashTailChars,
    defaultHeadChars:
      typeof config.defaultHeadChars === "number" && config.defaultHeadChars >= 128
        ? Math.floor(config.defaultHeadChars)
        : DEFAULT_PRUNE_CONFIG.defaultHeadChars,
    defaultTailChars:
      typeof config.defaultTailChars === "number" && config.defaultTailChars >= 128
        ? Math.floor(config.defaultTailChars)
        : DEFAULT_PRUNE_CONFIG.defaultTailChars,
  };

  /**
   * Prune eligible older tool results on `session.surface` using DSH's shadow-price protocol.
   */
  function pruneSession(session: MicroCompactSessionLike): PruneSessionResult {
    const surfaceNodes = [...(session?.surface?.nodes ?? [])];
    const callMeta = new Map<
      string,
      { name?: string; args?: Record<string, unknown>; turn?: number; stepOrdinal?: number }
    >();
    const candidates: Array<{ seq: number; event: SurfaceEventLike; stepOrdinal: number }> = [];
    const stepOrdinals = new Map<string, number>();
    let latestTurn = 0;
    let currentStep = 0;
    let lastSyntheticTurn: number | undefined;
    let lastEventType: string | undefined;

    const resolveStepOrdinal = (event: SurfaceEventLike): number => {
      const turn = typeof event.data?.turn === "number" ? event.data.turn : undefined;
      const step = typeof event.data?.step === "number" ? event.data.step : undefined;
      if (turn !== undefined && step !== undefined) {
        const key = `${turn}:${step}`;
        let ordinal = stepOrdinals.get(key);
        if (ordinal === undefined) {
          currentStep += 1;
          ordinal = currentStep;
          stepOrdinals.set(key, ordinal);
        }
        return ordinal;
      }
      if (
        event.type === "assistant/message" ||
        (event.type === "tool/call" &&
          (currentStep === 0 ||
            lastEventType === "tool/result" ||
            (turn !== undefined && turn !== lastSyntheticTurn)))
      ) {
        currentStep += 1;
        lastSyntheticTurn = turn;
      } else if (event.type === "tool/result" && currentStep === 0) {
        currentStep = 1;
        lastSyntheticTurn = turn;
      }
      return currentStep;
    };

    for (const seq of surfaceNodes) {
      const event = session.eventAt(seq);
      if (event === undefined) continue;
      if (typeof event.data?.turn === "number" && event.data.turn > latestTurn) {
        latestTurn = event.data.turn;
      }
      const stepOrdinal = resolveStepOrdinal(event);
      lastEventType = event.type;
      if (event.type === "assistant/message") {
        // DSH surface nodes never include log-only `tool/call` events; tool call names
        // and JSON arguments live in `assistant/message` `tool-call` content blocks.
        const msg =
          typeof session.deriveEventMessage === "function"
            ? session.deriveEventMessage(event)
            : event.data?.message;
        const blocks = Array.isArray(msg?.content) ? msg.content : [];
        for (const block of blocks) {
          if (block?.type !== "tool-call" || typeof block.id !== "string") continue;
          callMeta.set(block.id, {
            name: typeof block.name === "string" ? block.name : undefined,
            args: parseToolArgs(block.arguments),
            turn: typeof event.data?.turn === "number" ? event.data.turn : undefined,
            stepOrdinal,
          });
        }
      } else if (event.type === "tool/call") {
        // Fallback for synthetic logs that carry `tool/call` directly on the surface.
        const callId = event.data?.callId ?? event.data?.id;
        if (typeof callId === "string") {
          callMeta.set(callId, {
            name: typeof event.data?.name === "string" ? event.data.name : undefined,
            args: parseToolArgs(event.data?.arguments),
            turn: typeof event.data?.turn === "number" ? event.data.turn : undefined,
            stepOrdinal,
          });
        }
      } else if (event.type === "tool/result") {
        candidates.push({ seq, event, stepOrdinal });
      }
    }

    const latestStep = currentStep;
    const pruned: PrunedToolResultEntry[] = [];
    let charsRemoved = 0;

    for (const { seq, event, stepOrdinal } of candidates) {
      const original =
        typeof session.deriveEventMessage === "function"
          ? session.deriveEventMessage(event)
          : event.data?.message;
      if (original === undefined) continue;
      const callId =
        event.data?.message?.source?.callId ??
        original.toolCallId ??
        original.source?.callId ??
        event.data?.callId;
      const meta = typeof callId === "string" ? callMeta.get(callId) : undefined;
      const turn = typeof event.data?.turn === "number" ? event.data.turn : meta?.turn;
      const isError = original.isError === true || event.data?.isError === true;

      // Protect recent working set and recent error diagnostics from premature folding.
      if (useTurnRecencyOnly) {
        if (turn !== undefined && latestTurn > 0) {
          const age = latestTurn - turn;
          if (age < keepRecentTurns) continue;
          if (isError && age < keepRecentErrorTurns) continue;
        }
      } else {
        const candidateStep = meta?.stepOrdinal ?? stepOrdinal;
        if (candidateStep > 0 && latestStep > 0) {
          const stepAge = latestStep - candidateStep;
          if (stepAge < keepRecentSteps) continue;
          if (isError && stepAge < keepRecentErrorSteps) continue;
        }
      }

      const toolName = meta?.name ?? original.source?.toolName ?? event.data?.name;
      let observationPackId =
        normalizeObservationPackId(event.data?.meta?.observationPackId) ??
        normalizeObservationPackId(original.meta?.observationPackId) ??
        normalizeObservationPackId(original.source?.observationPackId);

      const initialContent = pruneContentByTool(
        original.content,
        {
          toolName,
          args: meta?.args,
          isError,
          observationPackId,
        },
        pruneConfig,
      );
      if (initialContent === null) continue;
      let content: readonly ContentBlockLike[] = initialContent;

      if (observationPackId === undefined && typeof ctx.get === "function") {
        const packService = ctx.get("kagariObservationPack") as
          | ObservationPackServiceLike
          | undefined;
        if (packService !== undefined && typeof packService.archiveText === "function") {
          let archivedId: string | undefined;
          try {
            const archived = packService.archiveText(
              toolName ?? "tool",
              extractRawText(original.content),
            );
            archivedId = normalizeObservationPackId(archived);
          } catch {
            // Fail open: keep the semantic summary even if optional ObservationPack archiving throws.
          }
          if (archivedId !== undefined) {
            observationPackId = archivedId;
            const recalled = pruneContentByTool(
              original.content,
              {
                toolName,
                args: meta?.args,
                isError,
                observationPackId,
              },
              pruneConfig,
            );
            if (recalled === null) continue;
            content = recalled;
          }
        }
      }

      const charsBefore = measureContent(original.content);
      const charsAfter = measureContent(content);
      if (charsBefore - charsAfter < pruneConfig.minSavingsChars) continue;
      const message = freezeReplacement({ ...original, content });

      session.append("compaction/prune", {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount: ctx.tokenMeter.estimateMessage(original),
      });
      const replacementData =
        observationPackId !== undefined &&
        event.data?.meta?.observationPackId !== observationPackId
          ? {
              ...event.data,
              meta: { ...(event.data?.meta ?? {}), observationPackId },
              message,
            }
          : {
              ...event.data,
              message,
            };
      const replacement = session.append("tool/result", replacementData, {
        surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      });
      pruned.push({
        originalSeq: seq,
        replacementSeq: replacement.seq,
        callId: typeof callId === "string" ? callId : undefined,
        charsBefore,
        charsAfter,
      });
      charsRemoved += charsBefore - charsAfter;
    }

    return { pruned, charsRemoved };
  }

  const service = Object.freeze({
    config: Object.freeze({
      ...pruneConfig,
      keepRecentSteps,
      keepRecentErrorSteps,
      keepRecentTurns,
      keepRecentErrorTurns,
      idleMicroCompactMs,
      minTokensToMicroCompact,
    }),
    measureContent,
    pruneContent(blocks: readonly ContentBlockLike[], meta?: ToolMetaLike) {
      return pruneContentByTool(blocks, meta, pruneConfig);
    },
    pruneSession,
  });

  ctx.provide("toolResultPruner", service);

  // Opt-in cache-cold opportunistic trigger (disabled by default: idleMicroCompactMs = 0).
  if (idleMicroCompactMs > 0 && typeof ctx.on === "function") {
    const on = ctx.on.bind(ctx);
    const registerPreStep = () =>
      on(
        "agent/pre-step",
        async (event: PreStepEventLike | undefined, next: () => Promise<PreStepDecisionLike>) => {
          const decision = await next();
          if (decision?.kind !== "enter") return decision;
          const session = event?.agent?.session;
          if (session === undefined) return decision;
          const lastAt = lastDurableActivityTime(session);
          if (lastAt === undefined || Date.now() - lastAt < idleMicroCompactMs) return decision;

          let estimated: number | undefined;
          if (typeof ctx.tokenMeter?.measure === "function") {
            const measured = ctx.tokenMeter.measure(session)?.totalTokens;
            if (typeof measured === "number" && Number.isFinite(measured)) {
              estimated = measured;
            }
          }
          if (estimated === undefined && typeof ctx.tokenMeter?.estimateSession === "function") {
            estimated = ctx.tokenMeter.estimateSession(session);
          }
          if (estimated === undefined) {
            estimated = 0;
            if (Array.isArray(session.surface?.nodes) && typeof session.eventAt === "function") {
              for (const seq of session.surface.nodes) {
                const ev = session.eventAt(seq);
                if (
                  ev?.type === "tool/result" &&
                  typeof session.deriveEventMessage === "function"
                ) {
                  estimated += ctx.tokenMeter.estimateMessage(session.deriveEventMessage(ev));
                }
              }
            }
          }
          if (estimated < minTokensToMicroCompact) return decision;

          const { pruned } = pruneSession(session);
          if (pruned.length === 0) return decision;
          return { ...decision, startsRequestSeries: true };
        },
      );
    if (typeof ctx.effect === "function") {
      ctx.effect(registerPreStep, "kagari-micro-compact.pre-step");
    } else {
      registerPreStep();
    }
  }
}
