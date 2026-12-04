/**
 * KAGARI browser presentation: elapsed timers for the blocking wait tools,
 * composer keyboard/mobile adjustments, and external child Session chrome.
 *
 * `wait_agent` owns the keyed Tool view, assembled from the Host's own
 * `DisclosureRow` primitive: row height, type tier, hover colour, the
 * icon-to-chevron swap and the running shimmer all come from that shared
 * chrome instead of a hand-drawn look-alike. `job_output` keeps the Host's card
 * and receives a timer from a DOM decorator, because its keyed cell is already
 * occupied and no public row component exists to wrap. The decorator falls back
 * to the untouched Host card with a console warning when the row, the call
 * event, or the insertion point is unavailable.
 * @module client
 */

import { installComposerKeys } from "./composer.ts";
import { installExternalChildLinks, installExternalChildStates } from "./external-children.ts";
import { NS, en, zh } from "./i18n.ts";
import { installJobTimers } from "./job-timers.ts";
import { installComposerStyles, installStyles } from "./styles.ts";
import type { ClientContext } from "./types.ts";
import { WAIT_AGENT_SLOT_SPEC, createWaitRow, resolveHostPrimitives } from "./wait-row.tsx";

export const name = "dsh-kagari";

export const inject = ["slots", "locale", "sessions"];

const primitives = resolveHostPrimitives();

export function apply(ctx: ClientContext): void {
  installStyles();
  ctx.effect(() => {
    const disposeStyles = installComposerStyles();
    const disposeKeys = installComposerKeys();
    return () => {
      disposeKeys();
      disposeStyles();
    };
  }, "kagari: composer keyboard and mobile layout");
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), "kagari: wait-timer locale");
  /**
   * The Host's Tool package claims `wait_agent` once its build carries the
   * details row for it; two entries at the same priority make the second
   * registration throw, which used to abort this block and leave the row
   * to the Host. A negative priority shadows that entry instead ("lowest
   * renders"), so the timer this preset exists for survives either Host.
   */
  if (primitives !== undefined) {
    const WaitRow = createWaitRow(primitives);
    try {
      ctx.slots.inject("tool.call.toolview", () =>
        ctx.slots.register(WAIT_AGENT_SLOT_SPEC, WaitRow),
      );
    } catch (error) {
      // 中文：注册失败只在本地降级，别让后面的 job_output 计时器等 effect 跟着不装。
      console.warn(
        `kagari wait row: registration failed (${String(error)}); leaving wait_agent to the Host`,
      );
    }
  }
  ctx.effect(() => installJobTimers(ctx, ctx.locale.bind(NS)), "kagari: job_output wait timer");
  // 中文：外部（AgentPort）子会话在宿主列表里是 mode: external，宿主拒绝对它
  // 的点击；但它的 Session 是真实落盘的，所以这里补一个入口把它打开。
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    ctx.effect(
      () => installExternalChildLinks(document, ctx),
      "kagari: external child session link",
    );
  }
  // 中文：外部子会话在宿主列表里没有状态（宿主把 activity 对 external 丢掉），
  // 这里按「本地 running 标志 → 父会话日志里的 start/end 事件」两级取值补一个徽标。
  if (
    typeof document !== "undefined" &&
    typeof document.querySelectorAll === "function" &&
    typeof MutationObserver === "function"
  ) {
    ctx.effect(() => {
      const t = ctx.locale.bind(NS);
      return installExternalChildStates(document, ctx, t);
    }, "kagari: external child state badge");
  }
}
