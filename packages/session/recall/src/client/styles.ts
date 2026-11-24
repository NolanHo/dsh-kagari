/**
 * Style injection for the Analysis view. The client bundle has no CSS
 * pipeline (Cordis plugins are plain scripts), so the view ships its rules as
 * one tagged `<style>` element and colors, typography, and radii ride the
 * shell's `--dsw-*` design tokens. Injection is idempotent: a second
 * activation (HMR, remount) reuses the element already in the document.
 */

/** Stable style element id, also used by the module system's HMR bookkeeping. */
export const STYLE_ID = "dsh-session-recall-style";

/** Package id the module system uses to claim and remove plugin-owned styles. */
export const OWNER_ID = "dsh-session-recall";

/**
 * Minimal document surface the injector touches. Declared structurally so the
 * browser `document` passes unchanged and a test double needs no DOM library.
 */
export interface RecallStyleTarget {
  /** @param id - element id to look up. @returns the element, or null. */
  getElementById(id: string): object | null;
  /**
   * @param tag - element name to create.
   * @returns a fresh element accepting the id and text content.
   */
  createElement(tag: "style"): {
    id: string;
    textContent: string;
    setAttribute(name: string, value: string): void;
  };
  /** Container receiving the style element. */
  readonly head: { append(node: unknown): void };
}

/** Stylesheet text: only `--dsw-*` custom properties, no hardcoded colors. */
export const STYLE_TEXT = `
.dsh-session-recall{display:flex;flex:1 1 auto;flex-direction:column;min-height:0;width:100%;overflow:visible;color:var(--dsw-alias-label-primary);font:var(--dsw-font-markdown-base);}
.dsh-session-recall-column{box-sizing:border-box;display:flex;width:100%;max-width:var(--dsh-chat-content-width,860px);flex-direction:column;gap:24px;margin:0 auto;padding:24px 0 48px;}
.dsh-session-recall-history{display:flex;justify-content:center;}
.dsh-session-recall-load-older{padding:6px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xs-13);cursor:pointer;}
.dsh-session-recall-load-older:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}
.dsh-session-recall-load-older:disabled{cursor:default;opacity:.6;}
.dsh-session-recall-rail{position:sticky;top:0;display:flex;align-self:flex-end;width:0;height:0;z-index:5;pointer-events:none;}
.dsh-session-recall-rail-list{position:absolute;right:12px;top:calc((var(--dsh-conversation-viewport-height,100dvh) - var(--dsh-composer-height,152px))/2);display:flex;max-height:min(max(0px,calc(var(--dsh-conversation-viewport-height,100dvh) - var(--dsh-composer-height,152px) - 64px)),420px);flex-direction:column;gap:4px;margin:0;padding:4px 0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:none;list-style:none;transform:translateY(-50%);pointer-events:auto;}
.dsh-session-recall-rail-item{display:flex;justify-content:flex-end;}
.dsh-session-recall-rail-mark{position:relative;width:20px;height:10px;padding:0;border:0;border-radius:8px;background:transparent;cursor:pointer;}
.dsh-session-recall-rail-mark::before{position:absolute;top:50%;right:0;width:20px;height:2px;border-radius:2px;background:var(--dsw-alias-border-l4);content:'';transform:translateY(-50%) scaleX(.6);transform-origin:right center;transition:transform 140ms ease,background-color 140ms ease;}
.dsh-session-recall-rail-mark:hover::before{transform:translateY(-50%) scaleX(1);}
.dsh-session-recall-rail-mark[aria-current=true]::before{transform:translateY(-50%) scaleX(1);background:var(--dsw-alias-label-primary);}
.dsh-session-recall-rail-mark:focus-visible{outline:none;}
.dsh-session-recall-rail-mark:focus-visible::before{transform:translateY(-50%) scaleX(1);background:var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));}
.dsh-session-recall-empty{margin:48px 0;text-align:center;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-markdown-base);}
.dsh-session-recall-turn{display:flex;flex-direction:column;gap:12px;padding-top:22px;border-top:1px solid var(--dsw-alias-border-l1);}
.dsh-session-recall-turn:first-of-type{padding-top:0;border-top:0;}
.dsh-session-recall-turn-title{margin:0;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xs-13);font-weight:500;letter-spacing:.01em;}
.dsh-session-recall-record{display:flex;flex-direction:column;gap:6px;min-width:0;}
.dsh-session-recall-record-head{display:flex;align-items:baseline;gap:8px;}
.dsh-session-recall-tag{color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-base-strong-16);}
.dsh-session-recall-user{align-items:flex-end;}
.dsh-session-recall-bubble{display:flex;max-width:min(calc(var(--dsh-chat-content-width,748px) * .702),82%);flex-direction:column;gap:8px;padding:10px 16px;border-radius:var(--dsw-radius-xl);background:var(--dsw-specific-bubble);color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;}
.dsh-session-recall-user-text{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px));font-family:var(--dsw-font-family);}
.dsh-session-recall-user-attachments{margin:0;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xs-13);}
.dsh-session-recall-qa{display:flex;flex-direction:column;gap:12px;}
.dsh-session-recall-qa-item{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary);font:var(--dsw-font-markdown-base);}
.dsh-session-recall-assistant{min-width:0;}
.dsh-session-recall-presented{padding:12px 14px;border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);}
.dsh-session-recall-files{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none;}
.dsh-session-recall-file{display:flex;flex-direction:column;gap:2px;min-width:0;}
.dsh-session-recall-file-path{overflow-wrap:anywhere;color:var(--dsw-alias-link);font:var(--dsw-font-markdown-code);}
.dsh-session-recall-file-desc{overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-markdown-base);}
.dsh-session-recall-search{position:sticky;top:0;z-index:6;display:flex;box-sizing:border-box;width:100%;max-width:var(--dsh-chat-content-width,860px);flex-direction:column;gap:8px;margin:0 auto;padding:12px 0 8px;background:var(--dsw-alias-bg-layer-1,transparent);}
.dsh-session-recall-search-row{display:flex;align-items:center;gap:8px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);}
.dsh-session-recall-search:focus-within .dsh-session-recall-search-row{border-color:var(--dsw-alias-state-business-primary);}
.dsh-session-recall-search-input{flex:1 1 auto;min-width:0;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:var(--dsw-font-markdown-base);outline:none;}
.dsh-session-recall-search-input::placeholder{color:var(--dsw-alias-label-tertiary);}
.dsh-session-recall-search-clear{flex:0 0 auto;padding:2px 6px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xs-13);cursor:pointer;}
.dsh-session-recall-search-clear:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}
.dsh-session-recall-results{display:flex;max-height:40vh;flex-direction:column;gap:2px;margin:0;padding:4px 0;overflow-y:auto;overscroll-behavior:contain;list-style:none;}
.dsh-session-recall-results-count{margin:0;padding:2px 2px 6px;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xs-13);}
.dsh-session-recall-result-row{display:flex;align-items:stretch;gap:4px;}
.dsh-session-recall-result-open{flex:0 0 auto;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xs-13);cursor:pointer;}
.dsh-session-recall-result-open:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}
.dsh-session-recall-result{display:flex;flex:1 1 auto;flex-direction:column;gap:2px;width:100%;box-sizing:border-box;padding:6px 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;text-align:left;cursor:pointer;font:inherit;}
.dsh-session-recall-result:hover{background:var(--dsw-alias-interactive-bg-hover);}
.dsh-session-recall-result-head{display:flex;gap:8px;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xs-13);}
.dsh-session-recall-result-text{margin:0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-markdown-base);overflow-wrap:anywhere;}
.dsh-session-recall-result-empty{padding:8px 2px;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xs-13);}
`;

/**
 * Install the view stylesheet once per document.
 * @param target - document that will own the style element.
 */
export function ensureRecallStyles(target: RecallStyleTarget): void {
  if (target.getElementById(STYLE_ID) !== null) return;
  const style = target.createElement("style");
  style.id = STYLE_ID;
  style.setAttribute("data-plugin", OWNER_ID);
  style.textContent = STYLE_TEXT;
  target.head.append(style);
}
