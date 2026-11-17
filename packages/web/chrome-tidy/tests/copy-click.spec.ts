// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TidyLabels } from "../src/client/labels.ts";
import { ATTR } from "../src/client/tidy.ts";
import {
  BUILD,
  EN_LABELS,
  ZH_LABELS,
  installTracked,
  resetDocument,
  settleMicrotasks,
  sidebarMarkup,
  versionNode,
  waitPastFeedback,
} from "./fixtures.ts";

const FEEDBACK_MS = 20;

const LABEL_SETS: Array<[string, TidyLabels]> = [
  ["English", EN_LABELS],
  ["Chinese", ZH_LABELS],
];

afterEach(resetDocument);

function clickNode(node: Element): MouseEvent {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  node.dispatchEvent(event);
  return event;
}

describe("installTidy: click to copy", () => {
  it.each(LABEL_SETS)(
    "writes the full build string and confirms with the %s labels",
    async (_name, labels) => {
      document.body.innerHTML = sidebarMarkup();
      const writeClipboard = vi.fn(() => Promise.resolve());
      installTracked({ labels, writeClipboard, feedbackMs: FEEDBACK_MS });
      const node = versionNode()!;

      clickNode(node);
      await settleMicrotasks();

      expect(writeClipboard).toHaveBeenCalledTimes(1);
      expect(writeClipboard).toHaveBeenCalledWith(BUILD);
      expect(node.getAttribute(ATTR.versionState)).toBe("copied");
      expect(node.textContent).toBe(labels.copied);

      await waitPastFeedback(FEEDBACK_MS);

      expect(node.textContent).toBe(BUILD);
      expect(node.getAttribute(ATTR.versionState)).toBe("idle");
    },
  );

  it("reports a rejected copy and then restores the build string", async () => {
    document.body.innerHTML = sidebarMarkup();
    const writeClipboard = vi.fn(() => Promise.reject(new Error("clipboard denied")));
    installTracked({ labels: EN_LABELS, writeClipboard, feedbackMs: FEEDBACK_MS });
    const node = versionNode()!;

    clickNode(node);
    await settleMicrotasks();

    expect(node.getAttribute(ATTR.versionState)).toBe("failed");
    expect(node.textContent).toBe("Copy failed");

    await waitPastFeedback(FEEDBACK_MS);

    expect(node.textContent).toBe(BUILD);
    expect(node.getAttribute(ATTR.versionState)).toBe("idle");
  });

  it("keeps the click away from the brand button and prevents its default", async () => {
    document.body.innerHTML = sidebarMarkup();
    const writeClipboard = vi.fn(() => Promise.resolve());
    installTracked({ labels: EN_LABELS, writeClipboard, feedbackMs: FEEDBACK_MS });

    const brandButton = document.querySelector<HTMLButtonElement>('button[aria-label="新建会话"]')!;
    const brandClicks = vi.fn();
    brandButton.addEventListener("click", brandClicks);
    const node = versionNode()!;

    const event = clickNode(node);
    await settleMicrotasks();

    // The copy handler really ran on the version node...
    expect(writeClipboard).toHaveBeenCalledWith(BUILD);
    expect(event.defaultPrevented).toBe(true);
    // ...and the brand button's own click never fired for it.
    expect(brandClicks).not.toHaveBeenCalled();

    // The button still works for its own clicks.
    clickNode(brandButton);
    expect(brandClicks).toHaveBeenCalledTimes(1);
  });
});
