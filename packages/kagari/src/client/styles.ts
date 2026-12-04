/**
 * Style-tag installers for the wait row / timer chrome and the compact mobile
 * goal strip above the composer.
 * @module client/styles
 */

import type { ClientDisposer } from "./types.ts";

export const STYLE_ID = "kagari-wait-timer-styles";
export const COMPOSER_STYLE_ID = "kagari-composer-styles";

export function installStyles(): void {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID) !== null) return;
  try {
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = [
      // 中文：行外壳（高度、字号、颜色、hover、chevron、shimmer）全部由 Host 的 DisclosureRow 提供，
      // 这里只补它没有的两样：标题后的摘要点，以及跟随标题的计时器。
      ".kagari-wait-root{display:flex;flex-direction:column;min-width:0}",
      ".kagari-wait-sep{flex:none;width:2px;height:2px;border-radius:1px;margin:0 8px;background:var(--dsw-alias-label-caption)}",
      // 中文：时钟是这一行的摘要，照 Host `.summary` 的收缩规则来：窄行先省略时钟，而不是硬裁标题。
      ".kagari-wait-timer{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));font-variant-numeric:tabular-nums;white-space:nowrap;color:inherit}",
      ".kagari-wait-failed{flex:none;margin-left:8px;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));color:var(--dsw-alias-state-error-primary)}",
      // 中文：运行状态文本只给辅助技术，视觉上不可见。
      ".kagari-wait-state{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}",
      // 中文：展开体沿用 Host 的 IN/OUT 卡片表面（同一组 token），不再自造 pre 块。
      ".kagari-wait-card{display:flex;flex-direction:column;margin:4px 0 4px 4px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-markdown-code-block);font:var(--dsw-font-markdown-code-block-small)}",
      ".kagari-wait-section{display:grid;grid-template-columns:max-content 1fr;column-gap:14px;align-items:baseline;padding:12px 16px;max-height:150px;overflow-y:auto}",
      ".kagari-wait-section::-webkit-scrollbar-thumb{border:2px solid transparent;background-clip:padding-box;border-radius:var(--dsw-radius-sm)}",
      ".kagari-wait-section::-webkit-scrollbar-track{margin:6px 0}",
      ".kagari-wait-label{position:sticky;top:0;align-self:start;color:var(--dsw-alias-label-caption)}",
      ".kagari-wait-text{min-width:0;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary)}",
      ".kagari-wait-text[data-error]{color:var(--dsw-alias-state-error-primary)}",
      ".kagari-wait-divider{flex:none;height:.5px;background:var(--dsw-alias-border-l2)}",
    ].join("");
    document.head.append(style);
  } catch (error) {
    console.warn(`kagari wait timer: style injection failed: ${String(error)}`);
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
