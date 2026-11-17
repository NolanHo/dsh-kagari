/**
 * Host half of dsh-deployment-skin.
 *
 * Each index render receives two rows, in this order:
 * 1. a `style` row with the dusk-blue palette (gated on
 *    `<html data-dsh-theme="harbor">`) and the reduced-motion rules (gated on
 *    `<html data-reduce-motion>`);
 * 2. a `body` `script` row that resolves `?theme=` / `?reduce-motion=` and
 *    localStorage and marks the root before any bundle loads, so the first
 *    painted frame already carries the deployment look.
 *
 * The host half reads no request data and no user content: the script is a
 * constant, and the browser resolves the reader's own stored choice.
 */
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-host-webserver";
import { deploymentBootScript } from "./boot.ts";
import { deploymentStyle } from "./palette.ts";

/** Plugin name; the bundle patch mounts this row. */
export const name = "dsh-deployment-skin";

/**
 * Contribute the deployment stylesheet and the pre-plugin boot script to
 * every served index page.
 * @param ctx - host context serving browser pages.
 */
export function apply(ctx: Context): void {
  ctx.on("webserver/index-inject", (table) => {
    table.push(
      { kind: "style", text: deploymentStyle() },
      { kind: "script", placement: "body", text: deploymentBootScript() },
    );
  });
}
