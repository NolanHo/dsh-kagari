/**
 * dsh-chrome-tidy browser half: quiets two pieces of DSH's own chrome — the
 * sidebar brand row's build pill (dot + tooltip + click to copy) and the
 * empty hero's preview badge (the running build's short version).
 *
 * The plugin consumes no service and no platform module: it decorates the
 * rendered DOM and ships its own stylesheet. The card lives in tidy.ts.
 */
import type { Context } from "@deepseek-ai/cordis";
import { liveLabels } from "./labels.ts";
import { installTidy } from "./tidy.ts";

/** No service is required: the decoration is pure DOM work. */
export const inject = [];

/**
 * Activate the decoration for this document.
 *
 * The tooltip and clipboard labels resolve the document's own language per
 * read ({@link liveLabels}), so they follow the GUI even though this plugin
 * activates before the locale feature writes `<html lang>`.
 * @param ctx - the client cordis context; its `effect` owns the disposer.
 */
export function apply(ctx: Context): void {
  ctx.effect(
    () => installTidy(document, { labels: liveLabels() }),
    "dsh-chrome-tidy: chrome decorations",
  );
}
