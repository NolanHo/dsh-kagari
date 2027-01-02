/**
 * `dsh-handoff` — Unbounded 7-Section Structured Agent Handoff Engine
 * extending official `@deepseek-ai/dsh-compaction-basic` (`BasicCompactionEngine`).
 *
 * Mountable inside ANY DSH preset's `compaction` isolate realm
 * (`isolate: { compaction: true, toolResultPruner: true }`) — including
 * `standard`, `ptc`, `kagari`, `kagari-ptc`, `kagari-worker-ptc`, or custom
 * presets — as well as non-isolated Host profiles (`sdk-minimal`):
 * - Uses `BasicCompactionEngine`'s official `compactRegion()` / `summarize()`
 *   seams so durable compaction brackets, token metering, overflow recovery,
 *   and model-switch pricing stay 100% native to DSH 0.4.0.
 * - Enforces a real `600K` trigger ceiling (`targetCeilingTokens`) on large-window
 *   models while scaling gracefully via `thresholdRatio: 0.80` on smaller windows.
 * - Retains a token-budgeted verbatim recent working tail (`retainRecentTokens`,
 *   default `160K`, safely clamped to `<= min(threshold/2, messageBudget*0.25)`)
 *   with strict `tool-call`/`tool/result` pairing balance — matching Wave 16
 *   TB4.1-50 evidence (`52.0%` vs `48.0%` without tail, `5/5` 600K flips).
 * - Preserves ~99% KV-cache prefix reuse by replaying `input.messages` + active
 *   tools (`cachePriority: true`) and appending the tail-aware 7-section handoff
 *   directive as the final user turn, with seamless automatic fallback to
 *   `tools: undefined` if a model emits tool calls or empty text.
 * - Defaults to **unbounded output** (`maxTokens` omitted when `unboundedOutput: true`)
 *   — eliminating thinking-model `MAX_TOKENS` truncation (`0/260` fallback).
 * - Preserves active `dsh-better-goal` objectives verbatim inside the handoff.
 * @module dsh-handoff
 */

import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import type { BasicCompactionConfig } from "@deepseek-ai/dsh-compaction-basic";
import type { Agent } from "@deepseek-ai/dsh-agent";
import {
  BlockAssembler,
  LlmError,
  contentHasImage,
  type ContentBlock,
  type FinishReason,
  type GenerateOptions,
  type RequestMessage,
} from "@deepseek-ai/dsh-llm";

export const name = "dsh-handoff";

/** Default target ceiling in tokens for large-window models (e.g. 1M context). */
export const DEFAULT_TARGET_CEILING_TOKENS = 600_000;

/** Default threshold ratio for models whose window is below the 600K ceiling. */
export const DEFAULT_THRESHOLD_RATIO = 0.8;

/**
 * Default verbatim recent-tail token budget retained across each handoff
 * (`160K`, matching Wave 16 TB4.1-50 `52.0%` and `dsh/ptc-v0.3`'s 16% on 1M).
 */
export const DEFAULT_RETAIN_RECENT_TOKENS = 160_000;

/** Default fractional recent-tail budget forwarded to native `BasicCompactionEngine` (safe on all windows). */
export const DEFAULT_RETAIN_RATIO = 0.16;

export interface HandoffConfig extends BasicCompactionConfig {
  /**
   * Target ceiling in tokens for large-window models (default: `600000`).
   * Models with smaller windows naturally use `thresholdRatio` (default `0.80`).
   */
  readonly targetCeilingTokens?: number;
  /**
   * Token budget of verbatim recent conversation tail retained across each handoff
   * (default: `160000`; `0` disables tail retention). Automatically clamped to
   * `<= min(effectiveThreshold / 2, messageBudget * 0.25)` so smaller-window
   * models never fail budget checks and every handoff frees at least 50% context.
   */
  readonly retainRecentTokens?: number;
  /**
   * Replay the verbatim older prefix + active tool schemas during the handoff
   * LLM call for warm KV-cache prefix reuse (default: `true`), with automatic
   * fallback to `tools: undefined` if the warm call emits tool calls or fails.
   */
  readonly cachePriority?: boolean;
  /**
   * Omit explicit `maxTokens` on handoff summary LLM calls so reasoning models
   * never hit artificial truncation (default: `true`, proven `0/260` fallbacks).
   */
  readonly unboundedOutput?: boolean;
}

/** Backwards-compatible config alias. */
export type KagariHandoffConfig = HandoffConfig;

interface GoalViewLike {
  readonly id?: string;
  readonly objective?: string;
  readonly phase?: string;
  readonly roundsStarted?: number;
  readonly maxGoalRounds?: number;
}

export interface HandoffInstructionOptions {
  /** Approximate verbatim recent tail tokens retained immediately after this brief (`0` if none). */
  readonly retainedTailTokens?: number;
}

/**
 * Build the ablation-proven 7-Section Structured Agent Handoff Brief directive.
 * Kept as a trailing user message to preserve ~99% prefix-cache reuse.
 */
export function buildHandoffInstruction(
  activeGoal?: GoalViewLike,
  options?: HandoffInstructionOptions,
): string {
  // 中文：若存在活跃 Goal，将其目标与轮次原样嵌入交接指令，要求第 1 节逐字保留。
  const goalBlock =
    activeGoal !== undefined &&
    typeof activeGoal.objective === "string" &&
    activeGoal.objective.trim() !== ""
      ? [
          "",
          "<ACTIVE_GOAL_TO_PRESERVE>",
          `Objective: ${activeGoal.objective.trim()}`,
          ...(typeof activeGoal.phase === "string" ? [`Phase: ${activeGoal.phase}`] : []),
          ...(typeof activeGoal.roundsStarted === "number" &&
          typeof activeGoal.maxGoalRounds === "number"
            ? [`Rounds: ${activeGoal.roundsStarted}/${activeGoal.maxGoalRounds}`]
            : []),
          "</ACTIVE_GOAL_TO_PRESERVE>",
          "You MUST preserve this active goal verbatim in Section 1.",
        ].join("\n")
      : "";

  const retainedTailTokens =
    typeof options?.retainedTailTokens === "number" &&
    Number.isFinite(options.retainedTailTokens) &&
    options.retainedTailTokens > 0
      ? Math.floor(options.retainedTailTokens)
      : 0;
  // 中文：尾巴保活规则——告知模型摘要仅覆盖较早对话，近期工作集已原样保留在下方，避免重复抄写。
  const tailRule =
    retainedTailTokens > 0
      ? `- This brief covers ONLY the condensed earlier turns ABOVE; the next agent will ALSO see the most recent ~${Math.max(1, Math.round(retainedTailTokens / 1000))}K tokens of conversation verbatim immediately below your brief. Do NOT re-copy recent tail messages — prioritize earlier constraints, root causes, exact file anchors, verified facts, and ruled-out dead ends.`
      : "- Preserve all reusable technical state from the turns above without omitting exact paths, commands, or error strings.";

  // 中文：7 段式结构化工程交接指令（任务目标 / 真实工作区状态 / 已验证事实 / 已排除死胡同 / 未解问题 / 下一步动作 / 约束与 obs_recall ID），
  // 追加在尾部用户消息以最大化 KV-Cache 前缀命中率。
  return [
    "You are performing a STRUCTURED AGENT HANDOFF. Write a complete, unbounded engineering handoff brief covering the earlier conversation ABOVE so the next agent can resume immediately with zero duplicated work and zero repeated mistakes.",
    goalBlock,
    "",
    "Structure your handoff into these exact 7 sections:",
    "1. **Task & User Goal** — Original request, active goal (verbatim if present), explicit constraints, and acceptance criteria.",
    "2. **Ground-Truth Workspace State** — Exact files created/modified/deleted, key paths, symbol names, git branch/commit state, and any running services or artifacts on disk.",
    "3. **Verified Facts & Evidence** — Commands, builds, tests, or probes already executed with their exact observed outputs/exit codes (separate verified facts from hypotheses).",
    "4. **Dead Ends & Ruled-Out Hypotheses** — Failed approaches, misleading leads, and exact root causes already ruled out so the next agent NEVER repeats them.",
    "5. **Open Issues & Risks** — Remaining bugs, failing tests, edge cases, or unverified assumptions.",
    "6. **Exact Next Step** — The single concrete next action to execute immediately upon resuming.",
    "7. **Active Constraints & Preferences** — User preferences, safety gates, environment quirks (proxies, env vars, tool flags), and any preserved ObservationPack IDs (`obs_recall`).",
    "",
    "Rules:",
    tailRule,
    "- Output ONLY the structured handoff text; do NOT call any tool.",
    "- Preserve exact file paths, line numbers, error codes, command invocations, and metric values verbatim.",
    "- Never mark incomplete work complete or unverified work verified.",
    "- If an earlier `<compacted-summary>` block appears in the conversation, treat it as a prior checkpoint: keep still-true facts, drop stale or superseded ones, and merge newer discoveries into one consolidated 7-section brief.",
  ].join("\n");
}

function finishToError(finish: FinishReason): Error | undefined {
  if (finish.kind === "error" || finish.kind === "aborted") {
    return LlmError.fromFailure(finish.failure);
  }
  if (finish.kind === "max-tokens") {
    const err = new Error("dsh-handoff: handoff brief truncated at token cap") as Error & {
      code?: string;
    };
    err.code = "MAX_TOKENS";
    return err;
  }
  return undefined;
}

function extractSafeTextBlocks(
  blocks: readonly ContentBlock[],
): Array<Extract<ContentBlock, { type: "text" }>> {
  if (contentHasImage(blocks)) {
    throw new LlmError("dsh-handoff: summary cannot contain image output", "UNSUPPORTED_CONTENT");
  }
  return blocks.filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text");
}

function unwrapVolatileValue<T>(value: unknown): T | undefined {
  if (
    value !== null &&
    typeof value === "object" &&
    "get" in value &&
    typeof (value as { readonly get?: unknown }).get === "function"
  ) {
    return (value as { get(): T }).get();
  }
  return value as T | undefined;
}

function stripCustomKeys(config: HandoffConfig): BasicCompactionConfig {
  const {
    targetCeilingTokens: _t,
    retainRecentTokens: _rt,
    cachePriority: _cp,
    unboundedOutput: _u,
    ...base
  } = config;
  const rawRetainRecent = unwrapVolatileValue<number>(config.retainRecentTokens);
  const retainEnabled =
    config.retainTail ?? (typeof rawRetainRecent === "number" ? rawRetainRecent > 0 : true);
  // Forward `retainTail` + safe fractional `retainRatio` (0.16) to `BasicCompactionEngine`
  // unless the caller explicitly provided `retainTokens` or `retainRatio`, so manual
  // `/compact` and model-switch compactions also preserve the recent working tail safely
  // across both 128K/200K and 1M context-window models.
  const hasExplicitRetention = base.retainTokens !== undefined || base.retainRatio !== undefined;
  return {
    thresholdRatio: DEFAULT_THRESHOLD_RATIO,
    retainTail: retainEnabled,
    ...(retainEnabled && !hasExplicitRetention ? { retainRatio: DEFAULT_RETAIN_RATIO } : {}),
    ...base,
  };
}

interface SurfaceEventLike {
  readonly type: string;
  readonly data?: {
    readonly message?: { readonly content?: readonly { readonly type?: string }[] };
    readonly source?: { readonly kind?: string };
  };
}

interface SessionSurfaceLike {
  readonly surface?: { readonly nodes?: readonly number[] };
  eventAt?(seq: number): SurfaceEventLike | undefined;
  deriveEventMessage?(event: SurfaceEventLike): unknown;
}

interface PricedNodeLike {
  readonly seq: number;
  readonly tokens: number;
}

interface TokenMeterLike {
  measure(
    session: Agent["session"],
    header?: ReturnType<Agent["session"]["requestHeader"]>,
  ): { readonly totalTokens: number; readonly nodes?: readonly PricedNodeLike[] };
}

function getService<T>(ctx: Context, serviceName: string): T | undefined {
  const host = ctx as unknown as { get?(service: string): unknown };
  return typeof host.get === "function" ? (host.get(serviceName) as T | undefined) : undefined;
}

function eventToolCallDelta(event: SurfaceEventLike): number {
  if (event.type === "assistant/message") {
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) return 0;
    let calls = 0;
    for (const block of content) {
      if (block?.type === "tool-call") calls += 1;
    }
    return calls;
  }
  if (event.type === "tool/result") return -1;
  return 0;
}

function isAssistantReplyEvent(session: SessionSurfaceLike, event: SurfaceEventLike): boolean {
  if (event.type !== "assistant/message") return false;
  if (typeof session.deriveEventMessage === "function") {
    return session.deriveEventMessage(event) !== null;
  }
  return true;
}

/**
 * Select the oldest tool-pairing-balanced surface span that leaves at least
 * `retainTokens` of recent verbatim conversation (plus any unread tool results)
 * immediately after the handoff checkpoint.
 */
export function selectBalancedTailCut(
  session: SessionSurfaceLike,
  pricedNodes: readonly PricedNodeLike[],
  retainTokens: number,
): { readonly start: number; readonly end: number; readonly retainedTokens: number } | null {
  const surfaceNodes = session.surface?.nodes;
  if (
    !Array.isArray(surfaceNodes) ||
    typeof session.eventAt !== "function" ||
    pricedNodes.length === 0 ||
    surfaceNodes.length !== pricedNodes.length
  ) {
    return null;
  }

  const events: SurfaceEventLike[] = [];
  const balancedAfter: boolean[] = [];
  let inFlightCalls = 0;
  for (let i = 0; i < surfaceNodes.length; i += 1) {
    const seq = surfaceNodes[i];
    const priced = pricedNodes[i];
    if (seq === undefined || priced === undefined || priced.seq !== seq) return null;
    const ev = session.eventAt(seq);
    if (ev === undefined) return null;
    events.push(ev);
    inFlightCalls += eventToolCallDelta(ev);
    if (inFlightCalls < 0) return null;
    balancedAfter.push(inFlightCalls === 0);
  }

  const firstIdx = events[0]?.type === "system/message" ? 1 : 0;

  // Preserve an unread trailing assistant(tool-calls) + tool/result step if present.
  let unreadIdx: number | undefined;
  let lastAssistantIdx = -1;
  let lastResultIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev === undefined) continue;
    if (lastResultIdx < 0 && ev.type === "tool/result") lastResultIdx = i;
    if (lastAssistantIdx < 0 && isAssistantReplyEvent(session, ev)) lastAssistantIdx = i;
    if (lastAssistantIdx >= 0 && lastResultIdx >= 0) break;
  }
  if (
    lastAssistantIdx >= 0 &&
    lastResultIdx > lastAssistantIdx &&
    balancedAfter[lastResultIdx] === true
  ) {
    unreadIdx = lastAssistantIdx;
  }

  let keepFromIdx = surfaceNodes.length;
  let retained = 0;
  const tailTarget = Math.max(0, Math.floor(retainTokens));
  while (
    keepFromIdx > firstIdx &&
    (keepFromIdx > (unreadIdx ?? surfaceNodes.length) || retained < tailTarget)
  ) {
    keepFromIdx -= 1;
    retained += pricedNodes[keepFromIdx]?.tokens ?? 0;
  }

  while (keepFromIdx > firstIdx) {
    const prevIdx = keepFromIdx - 1;
    const ev = events[prevIdx];
    if (ev !== undefined) {
      const isCheckpoint =
        ev.type === "user/message" && ev.data?.source?.kind === "compaction-checkpoint";
      const answered =
        isAssistantReplyEvent(session, ev) ||
        ev.type === "tool/result" ||
        (keepFromIdx === unreadIdx && !isCheckpoint);
      if (answered && balancedAfter[prevIdx] === true) break;
    }
    keepFromIdx -= 1;
    retained += pricedNodes[keepFromIdx]?.tokens ?? 0;
  }

  if (keepFromIdx <= firstIdx) return null;
  const start = surfaceNodes[firstIdx];
  const end = surfaceNodes[keepFromIdx - 1];
  if (start === undefined || end === undefined) return null;
  return { start, end, retainedTokens: retained };
}

/**
 * Compute effective pressure trigger threshold and recent-tail retention budget
 * for a routed model window, clamping `retainRecentTokens` safely so smaller
 * models (128K/200K) never hit budget conflicts while 1M models trigger at 600K
 * and retain 160K verbatim tail.
 */
export function resolveHandoffBudgets(params: {
  readonly contextWindow: number;
  readonly reservedCompletionTokens: number;
  readonly headroomTokens: number;
  readonly thresholdRatio: number;
  readonly targetCeilingTokens: number;
  readonly retainRecentTokens: number;
}): { readonly thresholdTokens: number; readonly retainTokens: number } | null {
  const messageBudget = params.contextWindow - params.reservedCompletionTokens;
  const pressureBudget = messageBudget - params.headroomTokens;
  if (messageBudget <= 0 || pressureBudget <= 0) return null;

  const nativeThreshold = Math.floor(
    Math.min(params.contextWindow * params.thresholdRatio, pressureBudget),
  );
  const thresholdTokens = Math.max(
    1,
    Math.min(Math.floor(params.targetCeilingTokens), nativeThreshold),
  );
  const retainTokens =
    params.retainRecentTokens > 0
      ? Math.min(
          Math.floor(params.retainRecentTokens),
          Math.floor(thresholdTokens * 0.5),
          Math.floor(messageBudget * 0.25),
        )
      : 0;
  return { thresholdTokens, retainTokens };
}

/**
 * Drop-in replacement for `BasicCompactionEngine` / `dsh-better-compact/engine`
 * implementing the Wave 16 ablation-proven Unbounded 7-Section Agent Handoff
 * with 160K token-budgeted recent-tail retention and warm KV-cache prefix replay.
 */
export class HandoffEngine extends BasicCompactionEngine {
  static override inject = ["llm", "tokenMeter", "sessions", "sessionProjections"];

  static override Config: z<HandoffConfig> = z.intersect([
    BasicCompactionEngine.Config,
    z.object({
      targetCeilingTokens: z
        .number()
        .step(1000)
        .min(32_000)
        .default(DEFAULT_TARGET_CEILING_TOKENS)
        .volatile(),
      retainRecentTokens: z
        .number()
        .step(1000)
        .min(0)
        .max(300_000)
        .default(DEFAULT_RETAIN_RECENT_TOKENS)
        .volatile(),
      cachePriority: z.boolean().default(true).volatile(),
      unboundedOutput: z.boolean().default(true).volatile(),
    }),
  ]) as unknown as z<HandoffConfig>;

  private readonly rawHandoffConfig: HandoffConfig;
  private readonly pendingRetainedTailBySession = new Map<string, number>();

  constructor(ctx: Context, config: HandoffConfig = {}) {
    super(ctx, stripCustomKeys(config));
    this.rawHandoffConfig = config;
  }

  get targetCeilingTokens(): number {
    const val = unwrapVolatileValue<number>(this.rawHandoffConfig.targetCeilingTokens);
    return typeof val === "number" && Number.isFinite(val) && val >= 32_000
      ? Math.floor(val)
      : DEFAULT_TARGET_CEILING_TOKENS;
  }

  get retainRecentTokens(): number {
    const val = unwrapVolatileValue<number>(this.rawHandoffConfig.retainRecentTokens);
    return typeof val === "number" && Number.isFinite(val) && val >= 0
      ? Math.floor(val)
      : DEFAULT_RETAIN_RECENT_TOKENS;
  }

  get cachePriority(): boolean {
    return unwrapVolatileValue<boolean>(this.rawHandoffConfig.cachePriority) !== false;
  }

  get unboundedOutput(): boolean {
    return unwrapVolatileValue<boolean>(this.rawHandoffConfig.unboundedOutput) !== false;
  }

  override async compactIfNeeded(
    agent: Agent,
    trigger: Parameters<BasicCompactionEngine["compactIfNeeded"]>[1],
    signal: AbortSignal,
  ): ReturnType<BasicCompactionEngine["compactIfNeeded"]> {
    if (trigger !== "pressure") {
      return super.compactIfNeeded(agent, trigger, signal);
    }
    const header = agent.session.requestHeader();
    const cfg = header?.config;
    if (
      header === undefined ||
      cfg === undefined ||
      typeof cfg.provider !== "string" ||
      cfg.provider.length === 0 ||
      typeof cfg.model !== "string" ||
      cfg.model.length === 0
    ) {
      return null;
    }

    const info = await this.ctx.llm.resolveModelInfo(cfg.provider, cfg.model, signal);
    const contextWindow = info?.context?.contextWindow;
    if (
      typeof contextWindow !== "number" ||
      !Number.isInteger(contextWindow) ||
      contextWindow <= 0
    ) {
      return super.compactIfNeeded(agent, trigger, signal);
    }

    const reserved = cfg.maxTokens ?? info.defaultMaxTokens ?? 0;
    const budgets = resolveHandoffBudgets({
      contextWindow,
      reservedCompletionTokens: reserved,
      headroomTokens: this.config.headroomTokens,
      thresholdRatio: this.config.thresholdRatio,
      targetCeilingTokens: this.targetCeilingTokens,
      retainRecentTokens: this.retainRecentTokens,
    });
    if (budgets === null) {
      return super.compactIfNeeded(agent, trigger, signal);
    }

    const tokenMeter = getService<TokenMeterLike>(this.ctx, "tokenMeter");
    if (tokenMeter === undefined || typeof tokenMeter.measure !== "function") {
      return super.compactIfNeeded(agent, trigger, signal);
    }

    let measurement = tokenMeter.measure(agent.session, header);
    if (measurement.totalTokens < budgets.thresholdTokens) return null;

    const pruner = getService<{ pruneSession?(session: Agent["session"]): void }>(
      this.ctx,
      "toolResultPruner",
    );
    if (pruner !== undefined && typeof pruner.pruneSession === "function") {
      pruner.pruneSession(agent.session);
      measurement = tokenMeter.measure(agent.session, header);
      if (measurement.totalTokens < budgets.thresholdTokens) return null;
    }

    const pricedNodes = measurement.nodes;
    const cut = Array.isArray(pricedNodes)
      ? selectBalancedTailCut(
          agent.session as unknown as SessionSurfaceLike,
          pricedNodes,
          budgets.retainTokens,
        )
      : null;
    if (cut === null) return null;

    this.pendingRetainedTailBySession.set(agent.session.id, cut.retainedTokens);
    try {
      return await this.compactRegion(
        cut.start as Parameters<BasicCompactionEngine["compactRegion"]>[0],
        cut.end as Parameters<BasicCompactionEngine["compactRegion"]>[1],
        agent,
        signal,
      );
    } finally {
      this.pendingRetainedTailBySession.delete(agent.session.id);
    }
  }

  private readActiveGoal(agent: Agent): GoalViewLike | undefined {
    const goals = getService<{ get?(target: Agent): GoalViewLike | undefined }>(this.ctx, "goals");
    if (goals === undefined || typeof goals.get !== "function") return undefined;
    try {
      const view = goals.get(agent);
      return view !== undefined && view.phase !== "complete" ? view : undefined;
    } catch {
      return undefined;
    }
  }

  private resolveTargetRoute(agent: Agent): { provider: string; model: string } | undefined {
    if (this.config.summarizationProvider.length > 0 && this.config.summarizationModel.length > 0) {
      return {
        provider: this.config.summarizationProvider,
        model: this.config.summarizationModel,
      };
    }
    const headerCfg = agent.session.requestHeader()?.config;
    if (
      typeof headerCfg?.provider === "string" &&
      headerCfg.provider.length > 0 &&
      typeof headerCfg?.model === "string" &&
      headerCfg.model.length > 0
    ) {
      return { provider: headerCfg.provider, model: headerCfg.model };
    }
    const opts = agent.options;
    if (
      typeof opts?.provider === "string" &&
      opts.provider.length > 0 &&
      typeof opts?.model === "string" &&
      opts.model.length > 0
    ) {
      return { provider: opts.provider, model: opts.model };
    }
    return undefined;
  }

  private async runSummaryStream(options: GenerateOptions): Promise<{
    readonly rawOutput: readonly ContentBlock[];
    readonly summary: Array<Extract<ContentBlock, { type: "text" }>>;
    readonly hasToolCalls: boolean;
    readonly usage: BlockAssembler["usage"];
  }> {
    const assembler = new BlockAssembler();
    for await (const chunk of this.ctx.llm.stream(options)) {
      assembler.push(chunk);
    }
    const err = finishToError(assembler.finish);
    if (err !== undefined) throw err;

    const rawOutput = assembler.blocks();
    const hasToolCalls = rawOutput.some((b) => b.type === "tool-call");
    const summary = extractSafeTextBlocks(rawOutput);
    return { rawOutput, summary, hasToolCalls, usage: assembler.usage };
  }

  protected override async summarize(
    input: Parameters<BasicCompactionEngine["summarize"]>[0],
    agent: Agent,
    signal?: AbortSignal,
  ): ReturnType<BasicCompactionEngine["summarize"]> {
    const target = this.resolveTargetRoute(agent);
    if (target === undefined) {
      return super.summarize(input, agent, signal);
    }

    const activeGoal = this.readActiveGoal(agent);
    const retainedTailTokens =
      this.pendingRetainedTailBySession.get(agent.session.id) ??
      (this.retainRecentTokens > 0 ? this.retainRecentTokens : 0);
    const directive = buildHandoffInstruction(activeGoal, { retainedTailTokens });
    const messages: RequestMessage[] = [
      ...input.messages,
      Object.freeze({
        role: "user" as const,
        content: [{ type: "text" as const, text: directive }],
      }),
    ];

    const baseOptions: GenerateOptions = {
      provider: target.provider,
      model: target.model,
      messages,
      // Unbounded by default (`0/260` fallbacks in Waves 12-16); only set maxTokens if explicitly opted in.
      ...(this.unboundedOutput ? {} : { maxTokens: this.config.maxTokens }),
      sessionId: agent.session.id,
      purpose: "compaction",
      ...(signal === undefined ? {} : { signal }),
    };

    const hasTools = input.tools !== undefined && input.tools.length > 0;
    const warmOptions: GenerateOptions =
      this.cachePriority && hasTools
        ? {
            ...baseOptions,
            toolHistory: agent.session.toolHistory(),
            tools: [...input.tools],
          }
        : {
            ...baseOptions,
            toolHistory: agent.session.toolHistory(),
          };

    let result: Awaited<ReturnType<HandoffEngine["runSummaryStream"]>> | undefined;
    let usedOptions: GenerateOptions = warmOptions;

    if (this.cachePriority && hasTools) {
      try {
        const warm = await this.runSummaryStream(warmOptions);
        if (!warm.hasToolCalls && warm.summary.some((b) => b.text.trim().length > 0)) {
          result = warm;
        } else {
          this.ctx.logger?.warn?.(
            "dsh-handoff: warm-prefix handoff returned tool calls or empty text; retrying without tools",
          );
        }
      } catch (error) {
        if (signal?.aborted === true) throw error;
        this.ctx.logger?.warn?.(
          `dsh-handoff: warm-prefix handoff failed (${error instanceof Error ? error.message : String(error)}); retrying without tools`,
        );
      }
    }

    if (result === undefined) {
      usedOptions = baseOptions;
      result = await this.runSummaryStream(baseOptions);
    }

    if (!result.summary.some((b) => b.text.trim().length > 0)) {
      throw new Error("dsh-handoff: handoff call produced no text content");
    }

    return {
      summary: result.summary,
      rawOutput: [...result.rawOutput],
      llmStreamCall: true,
      provider: usedOptions.provider,
      model: usedOptions.model,
      ...(usedOptions.maxTokens === undefined ? {} : { maxTokens: usedOptions.maxTokens }),
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  }
}

export { HandoffEngine as KagariHandoffEngine };
export default HandoffEngine;
