/**
 * `kagari-goal-prompt` — keep the goal round budget out of the model-visible prompt.
 *
 * The host goal-round driver renders `Round: N/M` into every automatic
 * continuation. Kagari treats that budget as scheduler state: a model that can
 * see the cap is pushed to finish early or claim completion instead of doing
 * the work. This listener rewrites the message that enters the step after the
 * driver's own reservation checks, so the driver still validates the original
 * prompt. The rewritten message is what the Session logs and the model reads.
 */
export const name = "kagari-goal-prompt";

// The driver renders `Round: N/M`, or `Round: N/unlimited` when the cap is the
// unlimited sentinel, so both forms must match: switching `roundLimitMode` to
// `unlimited` must not silently leak the counter back into the prompt. Only the
// first match is dropped, which is the rendered line — an objective is
// JSON-encoded on a single line, so it cannot introduce a line start.
const ROUND_LINE = /^Round: \d+\/(?:\d+|unlimited)\r?\n(?:\r?\n)?/m;

/** Drop the round line from one goal-round prompt; anything else is untouched. */
function withoutRoundLine(text) {
  return text.replace(ROUND_LINE, "");
}

export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.on("agent/pre-step", async (_payload, next) => {
        const decision = await next();
        if (decision.kind !== "enter") return decision;
        let changed = false;
        const messages = decision.messages.map((message) => {
          if (message.source?.kind !== "goal") return message;
          const [block] = message.content;
          if (message.content.length !== 1 || block?.type !== "text") return message;
          const text = withoutRoundLine(block.text);
          if (text === block.text) return message;
          changed = true;
          return { ...message, content: [{ ...block, text }] };
        });
        return changed ? { ...decision, messages } : decision;
      }),
    "kagari-goal-prompt.round-line",
  );
}
