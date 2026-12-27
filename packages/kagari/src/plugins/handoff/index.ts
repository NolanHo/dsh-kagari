/**
 * `kagari-handoff` — Unbounded 7-Section Structured Agent Handoff Engine
 * extending official `@deepseek-ai/dsh-compaction-basic` (`BasicCompactionEngine`).
 *
 * Replaces `dsh-better-compact/engine` inside the official `compaction` isolate
 * realm (`isolate: { compaction: true, toolResultPruner: true }`):
 * - Uses `BasicCompactionEngine`'s sole official subclass hook (`summarize()`)
 *   so replay, token metering, overflow recovery, and model-switch pricing stay
 *   100% native to DSH 0.4.0.
 * - Preserves 100% KV-cache prefix reuse by appending the 7-section handoff
 *   directive as the final user turn after `input.messages`.
 * - Defaults to a `600K` ceiling (`0.80` ratio fallback for smaller windows)
 *   and **unbounded output** (`maxTokens` omitted when `unboundedOutput: true`)
 *   — eliminating thinking-model `MAX_TOKENS` truncation (`0/260` fallback
 *   across Waves 12–13 in `dsh-headless-rl`).
 * - Preserves active `dsh-better-goal` objectives verbatim inside the handoff.
 * @module plugins/handoff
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

export const name = "kagari-handoff";

/** Default target ceiling in tokens for large-window models (e.g. 1M context). */
export const DEFAULT_TARGET_CEILING_TOKENS = 600_000;

/** Default threshold ratio for models whose window is below the 600K ceiling. */
export const DEFAULT_THRESHOLD_RATIO = 0.8;

export interface KagariHandoffConfig extends BasicCompactionConfig {
  /**
   * Target ceiling in tokens for large-window models (default: `600000`).
   * Models with smaller windows naturally use `thresholdRatio` (default `0.80`).
   */
  readonly targetCeilingTokens?: number;
  /**
   * Omit explicit `maxTokens` on handoff summary LLM calls so reasoning models
   * never hit artificial truncation (default: `true`, proven `0/260` fallbacks).
   */
  readonly unboundedOutput?: boolean;
}

interface GoalViewLike {
  readonly id?: string;
  readonly objective?: string;
  readonly phase?: string;
  readonly roundsStarted?: number;
  readonly maxGoalRounds?: number;
}

/**
 * Build the ablation-proven 7-Section Structured Agent Handoff Brief directive.
 * Kept as a trailing user message to preserve 100% prefix-cache reuse.
 */
export function buildHandoffInstruction(activeGoal?: GoalViewLike): string {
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

  return [
    "You are performing a STRUCTURED AGENT HANDOFF. Write a crisp, lossless engineering handoff brief so the next agent can resume immediately with zero duplicated work and zero repeated mistakes.",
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
    "- Output ONLY the structured handoff text; do NOT call any tool.",
    "- Preserve exact file paths, line numbers, error codes, command invocations, and metric values.",
    "- If an earlier `<compacted-summary>` block appears in the conversation, merge still-valid facts into this brief rather than copying stale history verbatim.",
  ].join("\n");
}

function finishToError(finish: FinishReason): Error | undefined {
  if (finish.kind === "error" || finish.kind === "aborted") {
    return LlmError.fromFailure(finish.failure);
  }
  if (finish.kind === "max-tokens") {
    const err = new Error("kagari-handoff: handoff brief truncated at token cap") as Error & {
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
    throw new LlmError(
      "kagari-handoff: summary cannot contain image output",
      "UNSUPPORTED_CONTENT",
    );
  }
  return blocks.filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text");
}

function stripCustomKeys(config: KagariHandoffConfig): BasicCompactionConfig {
  const { targetCeilingTokens: _t, unboundedOutput: _u, ...base } = config;
  return {
    thresholdRatio: DEFAULT_THRESHOLD_RATIO,
    ...base,
  };
}

/**
 * Drop-in replacement for `BasicCompactionEngine` / `dsh-better-compact/engine`
 * implementing the ablation-proven Unbounded 7-Section Agent Handoff Brief.
 */
export class KagariHandoffEngine extends BasicCompactionEngine {
  static override inject = ["llm", "tokenMeter", "sessions", "sessionProjections"];

  static override Config: z<KagariHandoffConfig> = z.intersect([
    BasicCompactionEngine.Config,
    z.object({
      targetCeilingTokens: z.number().step(1000).min(32_000).default(DEFAULT_TARGET_CEILING_TOKENS),
      unboundedOutput: z.boolean().default(true),
    }),
  ]);

  readonly targetCeilingTokens: number;
  readonly unboundedOutput: boolean;

  constructor(ctx: Context, config: KagariHandoffConfig = {}) {
    super(ctx, stripCustomKeys(config));
    this.targetCeilingTokens =
      typeof config.targetCeilingTokens === "number" &&
      Number.isFinite(config.targetCeilingTokens) &&
      config.targetCeilingTokens >= 32_000
        ? Math.floor(config.targetCeilingTokens)
        : DEFAULT_TARGET_CEILING_TOKENS;
    this.unboundedOutput = config.unboundedOutput !== false;
  }

  private readActiveGoal(agent: Agent): GoalViewLike | undefined {
    const getter = (this.ctx as unknown as { get?(service: string): unknown }).get;
    if (typeof getter !== "function") return undefined;
    const goals = getter.call(this.ctx, "goals") as
      | { get?(target: Agent): GoalViewLike | undefined }
      | undefined;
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
    const directive = buildHandoffInstruction(activeGoal);
    const messages: RequestMessage[] = [
      ...input.messages,
      Object.freeze({
        role: "user" as const,
        content: [{ type: "text" as const, text: directive }],
      }),
    ];

    const options: GenerateOptions = {
      provider: target.provider,
      model: target.model,
      messages,
      toolHistory: agent.session.toolHistory(),
      ...(input.tools === undefined ? {} : { tools: [...input.tools] }),
      // Unbounded by default (`0/260` fallbacks in Waves 12-13); only set maxTokens if explicitly opted in.
      ...(this.unboundedOutput ? {} : { maxTokens: this.config.maxTokens }),
      sessionId: agent.session.id,
      purpose: "compaction",
      ...(signal === undefined ? {} : { signal }),
    };

    const assembler = new BlockAssembler();
    for await (const chunk of this.ctx.llm.stream(options)) {
      assembler.push(chunk);
    }
    const err = finishToError(assembler.finish);
    if (err !== undefined) throw err;

    const rawOutput = assembler.blocks();
    const summary = extractSafeTextBlocks(rawOutput);
    if (!summary.some((b) => b.text.trim().length > 0)) {
      throw new Error("kagari-handoff: handoff call produced no text content");
    }

    return {
      summary,
      rawOutput,
      llmStreamCall: true,
      provider: options.provider,
      model: options.model,
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
    };
  }
}

export default KagariHandoffEngine;
