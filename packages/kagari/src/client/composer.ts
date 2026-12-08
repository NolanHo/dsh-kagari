/**
 * Composer keyboard policy: Enter inserts a line break, while Cmd/Ctrl+Enter
 * sends through the primary action button.
 * @module client/composer
 */

import type { ClientDisposer } from "./types.ts";

/** Insert a line break without letting the composer submit its draft. */
function insertComposerLineBreak(input: Element): void {
  try {
    if (document.execCommand("insertLineBreak")) return;
  } catch {
    // Fall through to a range insertion when execCommand is unavailable.
  }
  const selection = document.getSelection?.();
  if (selection === null || selection === undefined || selection.rangeCount === 0) return;
  const range = selection.getRangeAt(0);
  if (!input.contains(range.commonAncestorContainer)) return;
  range.deleteContents();
  const lineBreak = document.createElement("br");
  range.insertNode(lineBreak);
  range.setStartAfter(lineBreak);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  try {
    input.dispatchEvent(new Event("input", { bubbles: true }));
  } catch {
    // A synthetic input event is only a reconciliation hint.
  }
}

/** Click the composer's primary action unless it is the Stop button. */
function clickComposerSend(input: Element): void {
  const card = input.closest("[data-composer-card]");
  if (card === null) return;
  const buttons = card.querySelectorAll("button");
  for (let i = buttons.length - 1; i >= 0; i--) {
    const button = buttons[i];
    if (button === undefined) continue;
    if (button.hidden || button.hasAttribute("aria-haspopup")) continue;
    // The Stop control is drawn with a square `<rect>` glyph — never trigger it via Cmd/Ctrl+Enter.
    if (button.querySelector("svg rect") !== null) return;
    if (button.disabled) return;
    button.click();
    return;
  }
}

/** Whether a visible command/mention/menu surface currently owns Enter. */
function hasOpenComposerMenu(): boolean {
  if (typeof document.querySelectorAll !== "function") return false;
  for (const menu of document.querySelectorAll('[role="listbox"],[role="menu"]')) {
    const rect = menu.getBoundingClientRect?.();
    if (rect !== undefined && rect.width > 0 && rect.height > 0) return true;
  }
  return false;
}

/**
 * Composer keyboard policy: Enter inserts a line break, while Cmd/Ctrl+Enter
 * sends. The capture listener runs before Lexical's composer keymap, so the
 * Host's Enter submit and accelerated-steer gesture never fire. Mobile
 * keyboards use the same path; the Send button stays the tap target.
 */
export function installComposerKeys(): ClientDisposer {
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
    return () => {};
  }
  let composingUntil = 0;
  const compositionTarget = (event: Event): Element | null | undefined => {
    const target = event.target as { closest?: (selector: string) => Element | null } | null;
    return target?.closest?.("[data-composer-input]");
  };
  const onCompositionStart = (event: Event): void => {
    const matched = compositionTarget(event);
    if (matched !== null && matched !== undefined) {
      composingUntil = Number.POSITIVE_INFINITY;
    }
  };
  const onCompositionEnd = (event: Event): void => {
    const matched = compositionTarget(event);
    if (matched !== null && matched !== undefined) {
      composingUntil = Date.now() + 10;
    }
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" || event.defaultPrevented) return;
    const target = event.target as Element | null | undefined;
    if (target === null || target === undefined || typeof target.closest !== "function") return;
    const input = target.closest("[data-composer-input]");
    if (input === null || input.isConnected === false) return;
    if (input.getAttribute("contenteditable") !== "true") return;
    if (
      event.isComposing ||
      event.keyCode === 229 ||
      input.hasAttribute("data-composer-composing") ||
      Date.now() < composingUntil
    ) {
      return;
    }
    if (event.altKey || event.getModifierState?.("AltGraph")) return;
    // Shift+Enter remains the Host's native line break.
    if (event.shiftKey) return;
    // An open command/mention/menu surface owns Enter's selection step.
    if (hasOpenComposerMenu()) return;
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) clickComposerSend(input);
      return;
    }
    // Let the Host's keymap see Shift+Enter: its Enter handler then leaves
    // the native line break alone instead of submitting the draft.
    try {
      Object.defineProperty(event, "shiftKey", { configurable: true, value: true });
      // Lexical's keymap inserts the break for Shift+Enter; suppressing the
      // browser default keeps that one break from being duplicated.
      event.preventDefault();
    } catch {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) insertComposerLineBreak(input);
    }
  };
  document.addEventListener("compositionstart", onCompositionStart, true);
  document.addEventListener("compositionend", onCompositionEnd, true);
  document.addEventListener("keydown", onKeyDown, true);
  return () => {
    document.removeEventListener("compositionstart", onCompositionStart, true);
    document.removeEventListener("compositionend", onCompositionEnd, true);
    document.removeEventListener("keydown", onKeyDown, true);
  };
}
