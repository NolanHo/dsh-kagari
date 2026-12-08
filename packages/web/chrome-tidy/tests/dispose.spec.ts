// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ATTR } from "../src/client/tidy.ts";
import {
  BUILD,
  EN_LABELS,
  OTHER_SIDEBAR_PREFIX,
  SHORT,
  UPSTREAM_BADGE,
  badgeNode,
  heroMarkup,
  installTracked,
  resetDocument,
  settleDom,
  settleMicrotasks,
  sidebarMarkup,
  styleTags,
  tidyMarkers,
  versionNode,
  waitPastFeedback,
} from "./fixtures.ts";

const FEEDBACK_MS = 20;

afterEach(resetDocument);

function clickNode(node: Element): void {
  node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

describe("installTidy: disposer", () => {
  it("restores the badge and the version node and removes every marker and the style tag", () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    const dispose = installTracked({ labels: EN_LABELS });

    // Preconditions: the decoration is present before the disposer runs.
    expect(badgeNode()?.textContent).toBe(`v${SHORT}`);
    expect(versionNode()?.getAttribute(ATTR.build)).toBe(BUILD);
    expect(styleTags()).toHaveLength(1);

    dispose();

    expect(document.body.hasAttribute(ATTR.body)).toBe(false);
    expect(styleTags()).toHaveLength(0);
    expect(tidyMarkers()).toEqual([]);
    expect(versionNode()?.textContent).toBe(BUILD);
    expect(versionNode()?.hasAttribute("title")).toBe(false);
    expect(badgeNode()?.textContent).toBe(UPSTREAM_BADGE);
  });

  it("stops decorating a DOM insertion that happens after disposal", async () => {
    document.body.innerHTML = "";
    const dispose = installTracked({ labels: EN_LABELS });

    // The observer is live for the first insertion.
    document.body.insertAdjacentHTML("beforeend", heroMarkup() + sidebarMarkup());
    await settleDom();
    expect(badgeNode()?.textContent).toBe(`v${SHORT}`);

    dispose();

    const laterBuild = "3.1.4-feed1234-dirty";
    document.body.insertAdjacentHTML("beforeend", sidebarMarkup(OTHER_SIDEBAR_PREFIX, laterBuild));
    await settleDom();

    const nodes = document.querySelectorAll<HTMLElement>('[class*="buildVersion"]');
    expect(nodes).toHaveLength(2);
    expect(nodes[0]?.textContent).toBe(BUILD);
    expect(nodes[0]?.hasAttribute("title")).toBe(false);
    expect(nodes[1]?.textContent).toBe(laterBuild);
    expect(nodes[1]?.hasAttribute("title")).toBe(false);
    expect(tidyMarkers()).toEqual([]);
    expect(document.body.hasAttribute(ATTR.body)).toBe(false);
    expect(badgeNode()?.textContent).toBe(UPSTREAM_BADGE);
  });

  it("does not let a pending copy confirmation write after disposal", async () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    const writeClipboard = vi.fn(() => Promise.resolve());
    const dispose = installTracked({
      labels: EN_LABELS,
      writeClipboard,
      feedbackMs: FEEDBACK_MS,
    });
    const node = versionNode()!;

    clickNode(node);
    await settleMicrotasks();
    expect(node.getAttribute(ATTR.versionState)).toBe("copied");

    dispose();
    expect(node.textContent).toBe(BUILD);

    await waitPastFeedback(FEEDBACK_MS);

    expect(node.textContent).toBe(BUILD);
    expect(node.getAttribute(ATTR.versionState)).toBeNull();
    expect(tidyMarkers()).toEqual([]);
    expect(badgeNode()?.textContent).toBe(UPSTREAM_BADGE);
  });
});
