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

import { DEFAULT_PRUNE_CONFIG, measureContent, pruneContentByTool } from "../lib/semantic-prune.js";

export const name = "kagari-micro-compact";

export const inject = ["tokenMeter"];

const DEFAULT_KEEP_RECENT_TURNS = 3;
const DEFAULT_KEEP_RECENT_ERROR_TURNS = 5;
const DEFAULT_MIN_TOKENS_IDLE = 30_000;

/**
 * Safely parse a raw JSON object string (as stored on DSH `tool-call` blocks) or return an object as-is.
 * @param {unknown} raw
 * @returns {Record<string, unknown> | undefined}
 */
function parseToolArgs(raw) {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return /** @type {Record<string, unknown>} */ (raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Freeze a shallow replacement message object matching DSH's immutable surface convention.
 * @param {Record<string, any>} message
 */
function freezeReplacement(message) {
  return Object.freeze({
    ...message,
    content: Object.freeze(message.content.map((block) => Object.freeze({ ...block }))),
  });
}

/**
 * Resolve the newest durable request/turn timestamp in a session surface/log.
 * @param {any} session
 * @returns {number | undefined}
 */
function lastDurableActivityTime(session) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || typeof session.eventAt !== "function") return undefined;
  let newest;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const ev = session.eventAt(nodes[i]);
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

/**
 * @param {Record<string, any>} ctx
 * @param {Record<string, any>} [config]
 */
export function apply(ctx, config = {}) {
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

  const pruneConfig = {
    thresholdChars:
      typeof config.thresholdChars === "number" && config.thresholdChars >= 256
        ? Math.floor(config.thresholdChars)
        : DEFAULT_PRUNE_CONFIG.thresholdChars,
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
   * @param {any} session
   */
  function pruneSession(session) {
    const surfaceNodes = [...(session?.surface?.nodes ?? [])];
    /** @type {Map<string, { name?: string, args?: Record<string, unknown>, turn?: number }>} */
    const callMeta = new Map();
    /** @type {Array<{ seq: number, event: any }>} */
    const candidates = [];
    let latestTurn = 0;

    for (const seq of surfaceNodes) {
      const event = session.eventAt(seq);
      if (event === undefined) continue;
      if (typeof event.data?.turn === "number" && event.data.turn > latestTurn) {
        latestTurn = event.data.turn;
      }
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
          });
        }
      } else if (event.type === "tool/result") {
        candidates.push({ seq, event });
      }
    }

    const pruned = [];
    let charsRemoved = 0;

    for (const { seq, event } of candidates) {
      const original = session.deriveEventMessage(event);
      const callId =
        event.data?.message?.source?.callId ??
        original?.toolCallId ??
        original?.source?.callId ??
        event.data?.callId;
      const meta = typeof callId === "string" ? callMeta.get(callId) : undefined;
      const turn = typeof event.data?.turn === "number" ? event.data.turn : meta?.turn;
      const isError = original?.isError === true || event.data?.isError === true;

      // Protect recent working set and recent error diagnostics from premature folding.
      if (turn !== undefined && latestTurn > 0) {
        const age = latestTurn - turn;
        if (age < keepRecentTurns) continue;
        if (isError && age < keepRecentErrorTurns) continue;
      }

      const content = pruneContentByTool(
        original.content,
        {
          toolName: meta?.name ?? original?.source?.toolName ?? event.data?.name,
          args: meta?.args,
          isError,
        },
        pruneConfig,
      );
      if (content === null) continue;

      const charsBefore = measureContent(original.content);
      const charsAfter = measureContent(content);
      const message = freezeReplacement({ ...original, content });

      session.append("compaction/prune", {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount: ctx.tokenMeter.estimateMessage(original),
      });
      const replacement = session.append(
        "tool/result",
        {
          ...event.data,
          message,
        },
        {
          surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
          sourceEventSeqs: [seq],
        },
      );
      pruned.push({
        originalSeq: seq,
        replacementSeq: replacement.seq,
        callId,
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
      keepRecentTurns,
      keepRecentErrorTurns,
      idleMicroCompactMs,
      minTokensToMicroCompact,
    }),
    measureContent,
    pruneContent(blocks, meta) {
      return pruneContentByTool(blocks, meta, pruneConfig);
    },
    pruneSession,
  });

  ctx.provide("toolResultPruner", service);

  // Opt-in cache-cold opportunistic trigger (disabled by default: idleMicroCompactMs = 0).
  if (idleMicroCompactMs > 0 && typeof ctx.on === "function") {
    const registerPreStep = () =>
      ctx.on("agent/pre-step", async (event, next) => {
        const decision = await next();
        if (decision?.kind !== "enter") return decision;
        const session = event?.agent?.session;
        if (session === undefined) return decision;
        const lastAt = lastDurableActivityTime(session);
        if (lastAt === undefined || Date.now() - lastAt < idleMicroCompactMs) return decision;

        let estimated = 0;
        if (typeof ctx.tokenMeter?.estimateSession === "function") {
          estimated = ctx.tokenMeter.estimateSession(session);
        } else if (Array.isArray(session.surface?.nodes) && typeof session.eventAt === "function") {
          for (const seq of session.surface.nodes) {
            const ev = session.eventAt(seq);
            if (ev?.type === "tool/result" && typeof session.deriveEventMessage === "function") {
              estimated += ctx.tokenMeter.estimateMessage(session.deriveEventMessage(ev));
            }
          }
        }
        if (estimated < minTokensToMicroCompact) return decision;

        const { pruned } = pruneSession(session);
        if (pruned.length === 0) return decision;
        return { ...decision, startsRequestSeries: true };
      });
    if (typeof ctx.effect === "function") {
      ctx.effect(registerPreStep, "kagari-micro-compact.pre-step");
    } else {
      registerPreStep();
    }
  }
}
