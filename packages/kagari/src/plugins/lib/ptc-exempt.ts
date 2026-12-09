/**
 * Reactive PTC wall-clock deadline exemption helper for blocking wait tools.
 *
 * Registers a tool name with the optional `dsh-better-ptc` singleton service
 * (`ctx.betterPtc`) so `kagari-ptc` pauses `run_code`'s elapsed deadline while
 * the wait tool is in flight. Uses `ctx.inject(["betterPtc"], ...)` when
 * available so mount order between the tool plugin and `dsh-better-ptc` never
 * matters, and falls back to `ctx.get?.("betterPtc")` for lightweight test
 * contexts. Always no-ops cleanly when `dsh-better-ptc` is absent.
 * @module plugins/lib/ptc-exempt
 */

import type { BetterPtcServiceLike, Disposer, KagariContext } from "../../types/dsh.ts";

export type { BetterPtcServiceLike };

/** Extract a usable `betterPtc` service from a Cordis context or scope. */
function resolveBetterPtc(scope: KagariContext): BetterPtcServiceLike | undefined {
  const candidate: unknown =
    typeof scope.get === "function" ? scope.get("betterPtc") : scope.betterPtc;
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    "register" in candidate &&
    typeof (candidate as { readonly register?: unknown }).register === "function"
  ) {
    return candidate as BetterPtcServiceLike;
  }
  return undefined;
}

/**
 * Register `toolName` with `ctx.betterPtc` (if mounted now or later) and tie
 * unregistration to the plugin's Cordis effect lifecycle.
 * @param ctx - plugin context.
 * @param toolName - exact model-facing tool name to exempt from PTC deadlines.
 */
export function registerPtcDeadlineExemption(ctx: KagariContext, toolName: string): void {
  const attach = (target: KagariContext, ptc: BetterPtcServiceLike): void => {
    const register = (): Disposer => ptc.register(toolName);
    if (typeof target.effect === "function") {
      target.effect(register, `ptc-exempt:${toolName}`);
    } else if (typeof ctx.effect === "function") {
      ctx.effect(register, `ptc-exempt:${toolName}`);
    } else {
      register();
    }
  };

  if (typeof ctx.inject === "function") {
    ctx.inject(["betterPtc"], (scope) => {
      const ptc = resolveBetterPtc(scope);
      if (ptc === undefined) return;
      attach(scope, ptc);
    });
    return;
  }

  const ptc = resolveBetterPtc(ctx);
  if (ptc !== undefined) attach(ctx, ptc);
}
