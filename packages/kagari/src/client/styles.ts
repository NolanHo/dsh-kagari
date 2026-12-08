/**
 * Style-tag installers for the wait row / timer chrome and the compact mobile
 * goal strip above the composer.
 * @module client/styles
 */

import type { ClientDisposer } from "./types.ts";

export const STYLE_ID = "kagari-wait-timer-styles";
export const COMPOSER_STYLE_ID = "kagari-composer-styles";

export function installStyles(): ClientDisposer {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID) !== null) {
    return () => {};
  }
  try {
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = [
      // 中文：时钟是这一行的摘要，照 Host `.summary` 的收缩规则来：窄行先省略时钟，而不是硬裁标题。
      ".kagari-wait-timer{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));font-variant-numeric:tabular-nums;white-space:nowrap;color:inherit}",
      // 中文：右侧 TurnNavigator 预览卡片顶部的时间栏（发送 / 回复时间），并适当增高卡片上限避免裁掉回复预览。
      '[role="tooltip"][data-kagari-turn-preview]{--turn-preview-height:124px}',
      ".kagari-turn-preview-time{margin-bottom:4px;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-caption);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      // 中文：每轮 final assistant message 底栏的时间戳保持常驻可见，避免历史轮次被 hover 隐藏。
      "@media (hover: hover){",
      '[data-turn-tail][data-actions-reveal="hover"] [data-clock="end"]{opacity:1}',
      '[data-turn-tail][data-actions-reveal="hover"] [data-clock="end"]>:not(:last-child){opacity:.4;transition:opacity 80ms ease}',
      '[data-turn-tail][data-actions-reveal="hover"]:hover [data-clock="end"]>:not(:last-child),[data-turn-tail][data-actions-reveal="hover"]:focus-within [data-clock="end"]>:not(:last-child){opacity:1}',
      "}",
    ].join("");
    document.head.append(style);
    return () => {
      if (typeof style.remove === "function") style.remove();
      else document.getElementById(STYLE_ID)?.remove?.();
    };
  } catch (error) {
    console.warn(`kagari wait timer: style injection failed: ${String(error)}`);
    return () => {};
  }
}

/**
 * Compact the better-goal strip on phones: the collapsed strip keeps the
 * phase, round chip and actions, while the objective text moves behind the
 * existing chevron. The selector outranks the plugin's own container rules,
 * which otherwise stack the objective and actions into two rows.
 */
export function installComposerStyles(): ClientDisposer {
  if (typeof document === "undefined" || document.getElementById(COMPOSER_STYLE_ID) !== null) {
    return () => {};
  }
  try {
    const style = document.createElement("style");
    style.id = COMPOSER_STYLE_ID;
    style.textContent = [
      "@media (max-width: 640px), (pointer: coarse) {",
      '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-bar{flex-wrap:nowrap;gap:6px;min-height:34px;padding:3px 4px 3px 8px}',
      '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-goalMain{flex:1 1 auto;flex-basis:auto;flex-direction:row;align-items:center;gap:6px;min-width:0}',
      '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-goalStatus{flex:0 1 auto;flex-wrap:nowrap;gap:6px;min-width:0}',
      '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-objective{flex:none;width:24px;min-height:24px;padding:0;justify-content:center}',
      '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-bar[data-expanded="false"] .dbg-objectiveText{display:none}',
      '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-actions{margin-left:0;gap:0}',
      '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-iconBtn{width:30px;height:30px;min-height:30px}',
      "}",
    ].join("");
    document.head.append(style);
    return () => style.remove();
  } catch (error) {
    console.warn(`kagari composer: style injection failed: ${String(error)}`);
    return () => {};
  }
}
