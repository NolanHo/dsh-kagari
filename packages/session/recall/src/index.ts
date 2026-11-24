/**
 * dsh-session-recall node half.
 *
 * The product is split in two: the browser half owns the Analysis view, and
 * this half owns the recall tool that lets an agent read the same projection
 * without opening a page. The row still exists for a second reason — the web
 * shell's client-modules scan composes this package's `dsh.client` declaration
 * from the cordis plugin tree, so a client-only package would never be served.
 */
import type { Context } from "@deepseek-ai/cordis";
import type {} from "./host/contract.ts";
import type { RecallQueryEngine } from "./host/session-query.ts";
import { createRecallTool } from "./host/tool.ts";

/** Plugin identity for cordis rows. */
export const name = "dsh-session-recall";

/**
 * Required host services. `sessionQuery` stays out of this list on purpose: a
 * deployment without the index still gets the Analysis view, and the tool
 * answers `RECALL_UNAVAILABLE` instead of disappearing.
 */
export const inject = ["tools"] as const;

/**
 * Host plugin body: register the recall tool.
 * @param ctx - the host cordis context.
 */
export function apply(ctx: Context): void {
  ctx.tools.register(
    createRecallTool(() => ctx.get("sessionQuery") as RecallQueryEngine | undefined),
  );
}
