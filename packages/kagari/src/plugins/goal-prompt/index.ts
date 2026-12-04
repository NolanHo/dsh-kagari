/**
 * `kagari-goal-prompt` — keep the goal round budget out of the model-visible prompt.
 *
 * The host goal-round driver renders `Round: N/M` into every automatic
 * continuation. Kagari treats that budget as scheduler state: a model that can
 * see the cap is pushed to finish early or claim completion instead of doing
 * the work. This listener rewrites the message that enters the step after the
 * driver's own reservation checks, so the driver still validates the original
 * prompt. The rewritten message is what the Session logs and the model reads.
 * @module plugins/goal-prompt
 */

import type { ContentBlockLike, Disposer, KagariContext } from "../../types/dsh.ts";

export const name = "kagari-goal-prompt";

interface PreStepMessage {
  readonly source?: { readonly kind?: string; readonly [key: string]: unknown };
  readonly content: readonly ContentBlockLike[];
  readonly [key: string]: unknown;
}

interface PreStepDecision {
  readonly kind: string;
  readonly messages: readonly PreStepMessage[];
  readonly [key: string]: unknown;
}

// The driver renders `Round: N/M`, or `Round: N/unlimited` when the cap is the
// unlimited sentinel, so both forms must match: switching `roundLimitMode` to
// `unlimited` must not silently leak the counter back into the prompt. Only the
// first match is dropped, which is the rendered line — an objective is
// JSON-encoded on a single line, so it cannot introduce a line start.
const ROUND_LINE = /^Round: \d+\/(?:\d+|unlimited)\r?\n(?:\r?\n)?/m;

// 中文：在剥离 `Round: N/M` 的位置放入一行近因锚点，防止长程 goal 多轮迭代或压缩后
// 模型因连续失败/负面反馈退而求其次；同时把上游 driver 中的 `wait_subagent` 纠偏为
// kagari 真实工具名 `wait_agent`。
const PERSISTENCE_ANCHOR =
  "Budget: open-ended time and free tokens, no deadline — failure and negative feedback are expected data in exploratory work; never trade the objective for an easier substitute, and stop to ask your superior only on a clear divergence or external blocker.\n\n";

/** Rewrite one goal-round prompt: swap the round budget line for the persistence anchor and align tool naming. */
function rewriteGoalPrompt(text: string): string {
  const replaced = text.replace(ROUND_LINE, PERSISTENCE_ANCHOR);
  return replaced.replaceAll(/\bwait_subagent\b/gu, "wait_agent");
}

export function apply(ctx: KagariContext): void {
  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on(
      "agent/pre-step",
      async (_payload: unknown, next: () => Promise<PreStepDecision>) => {
        const decision = await next();
        if (decision.kind !== "enter") return decision;
        let changed = false;
        const messages = decision.messages.map((message) => {
          if (message.source?.kind !== "goal") return message;
          const [block] = message.content;
          if (
            message.content.length !== 1 ||
            block?.type !== "text" ||
            typeof block.text !== "string"
          ) {
            return message;
          }
          const text = rewriteGoalPrompt(block.text);
          if (text === block.text) return message;
          changed = true;
          return { ...message, content: [{ ...block, text }] };
        });
        return changed ? { ...decision, messages } : decision;
      },
    );
  }, "kagari-goal-prompt.round-line");
}
