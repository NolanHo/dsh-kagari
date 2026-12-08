/**
 * dsh-chrome-tidy node half: a no-op host row. Both decorations are browser
 * DOM work; the host row exists so the profile Loader resolves the entry and
 * the client-bundle scan (dsh.client) serves lib/client.js at
 * /plugins/dsh-chrome-tidy/client.js.
 */
import type { Context } from "@deepseek-ai/cordis";

/** Plugin identity for cordis rows. */
export const name = "dsh-chrome-tidy";

/**
 * Host plugin body: nothing to mount on the node side.
 * @param _ctx - the host cordis context (unused).
 */
export function apply(_ctx: Context): void {
  // Client-only: the browser half owns the DOM decoration.
}
