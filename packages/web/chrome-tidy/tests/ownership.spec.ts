// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { liveLabels } from "../src/client/labels.ts";
import { ATTR, installTidy } from "../src/client/tidy.ts";
import {
  BUILD,
  EN_LABELS,
  SHORT,
  UPSTREAM_BADGE,
  ZH_LABELS,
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

/** Confirmation window the specs use; short, but observed with real timers. */
const FEEDBACK_MS = 20;

afterEach(() => {
  document.documentElement.lang = "";
  resetDocument();
});

describe("installTidy: shared resources and node ownership", () => {
  it("keeps the shared stylesheet and decoration while another install is live", () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    const first = installTracked({ labels: EN_LABELS });
    const second = installTracked({ labels: EN_LABELS });

    first();

    expect(styleTags()).toHaveLength(1);
    expect(document.body.hasAttribute(ATTR.body)).toBe(true);
    expect(versionNode()!.getAttribute(ATTR.build)).toBe(BUILD);
    expect(badgeNode()!.textContent).toBe(`v${SHORT}`);
    expect(tidyMarkers().length).toBeGreaterThan(0);

    second();

    expect(styleTags()).toHaveLength(0);
    expect(document.body.hasAttribute(ATTR.body)).toBe(false);
    expect(tidyMarkers()).toEqual([]);
    expect(badgeNode()!.textContent).toBe(UPSTREAM_BADGE);
  });

  it("moves the decoration to a replacement pill whose class changed", async () => {
    const freshBuild = "9.9.9-abc1234-dirty";
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    installTracked({ labels: EN_LABELS });
    const stale = versionNode()!;
    expect(stale.getAttribute(ATTR.build)).toBe(BUILD);

    // The pill React once rendered is no longer what the selector matches.
    stale.className = "zz_retired";
    const fresh = document.createElement("span");
    fresh.className = "other_buildVersion";
    fresh.textContent = freshBuild;
    stale.parentElement!.append(fresh);
    await settleDom();

    expect(stale.getAttribute(ATTR.build)).toBeNull();
    expect(stale.hasAttribute("title")).toBe(false);
    expect(fresh.getAttribute(ATTR.build)).toBe(freshBuild);
    expect(fresh.getAttribute("title")).toContain(freshBuild);
    expect(badgeNode()!.textContent).toBe("v9.9.9");
  });
});

describe("installTidy: odd documents and convergence", () => {
  it("disposes idempotently when the disposer runs twice", () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    const dispose = installTidy(document, { labels: EN_LABELS });

    dispose();

    expect(() => {
      dispose();
    }).not.toThrow();
    expect(styleTags()).toHaveLength(0);
    expect(tidyMarkers()).toEqual([]);
    expect(document.body.hasAttribute(ATTR.body)).toBe(false);
  });

  it("decorates a document with neither hook without throwing", () => {
    document.body.innerHTML = '<div id="bare"></div>';

    expect(() => installTracked({ labels: EN_LABELS })).not.toThrow();

    expect(styleTags()).toHaveLength(1);
    expect(document.body.hasAttribute(ATTR.body)).toBe(true);
  });

  it("copies from a pill that sits outside the brand button", async () => {
    document.body.innerHTML = `<div><span class="other_buildVersion">${BUILD}</span></div>`;
    const writeClipboard = vi.fn(() => Promise.resolve());
    installTracked({ labels: EN_LABELS, writeClipboard });

    versionNode()!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await settleMicrotasks();

    expect(writeClipboard).toHaveBeenCalledWith(BUILD);
  });

  it("fills a badge that rendered without text", () => {
    document.body.innerHTML = `
<div data-phase="hero">
  <div class="other_titleGroup"><span>探索未至之境</span><span class="other_previewBadge"></span></div>
</div>
${sidebarMarkup()}`;

    installTracked({ labels: EN_LABELS });

    expect(badgeNode()!.textContent).toBe(`v${SHORT}`);
  });

  it("converges: an install pass queues no further batch of its own writes", async () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    installTracked({ labels: EN_LABELS });
    await settleDom();

    const records: MutationRecord[] = [];
    const spy = new MutationObserver((batch) => {
      records.push(...batch);
    });
    spy.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
    await settleDom();
    spy.disconnect();

    expect(records).toEqual([]);
  });

  it("moves the decoration to a replacement badge whose class changed", async () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    installTracked({ labels: EN_LABELS });
    const stale = badgeNode()!;
    expect(stale.textContent).toBe(`v${SHORT}`);

    stale.className = "zz_retired";
    const fresh = document.createElement("span");
    fresh.className = "other_previewBadge";
    fresh.textContent = UPSTREAM_BADGE;
    stale.parentElement!.append(fresh);
    await settleDom();

    expect(stale.textContent).toBe(UPSTREAM_BADGE);
    expect(stale.hasAttribute(ATTR.badgeState)).toBe(false);
    expect(fresh.textContent).toBe(`v${SHORT}`);
    expect(fresh.getAttribute(ATTR.badgeState)).toBe("version");
  });
});

describe("installTidy: live labels under a confirmation", () => {
  it("keeps the build string when the language changes mid-confirmation", async () => {
    document.documentElement.lang = "en";
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    const writeClipboard = vi.fn(() => Promise.resolve());
    installTracked({ labels: liveLabels(), writeClipboard, feedbackMs: FEEDBACK_MS });
    const node = versionNode()!;

    node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await settleMicrotasks();
    expect(node.textContent).toBe(EN_LABELS.copied);

    // The confirmation on screen was written in the previous language; it is
    // still this install's own text, not a fresh render of the build string.
    document.documentElement.lang = "zh-CN";
    document.body.append(document.createElement("i"));
    await settleDom();

    expect(node.getAttribute(ATTR.build)).toBe(BUILD);
    expect(node.getAttribute("title")).toBe(ZH_LABELS.title.replace("{version}", BUILD));
    expect(badgeNode()!.textContent).toBe(`v${SHORT}`);

    await waitPastFeedback(FEEDBACK_MS);

    expect(node.textContent).toBe(BUILD);
    expect(node.getAttribute(ATTR.versionState)).toBe("idle");
  });
});

describe("liveLabels: the language is resolved per read", () => {
  it("follows <html lang> written after the set was created", () => {
    document.documentElement.lang = "en";
    const labels = liveLabels();
    expect(labels.copied).toBe(EN_LABELS.copied);

    document.documentElement.lang = "zh-CN";

    expect(labels.copied).toBe(ZH_LABELS.copied);
    expect(labels.title).toBe(ZH_LABELS.title);
    expect(labels.failed).toBe(ZH_LABELS.failed);

    document.documentElement.lang = "";

    expect(labels.copied).toBe(EN_LABELS.copied);
  });

  it("re-writes the tooltip from the live set on the next pass", async () => {
    document.documentElement.lang = "en";
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    installTracked({ labels: liveLabels() });
    const node = versionNode()!;
    expect(node.getAttribute("title")).toBe(EN_LABELS.title.replace("{version}", BUILD));

    document.documentElement.lang = "zh-CN";
    document.body.append(document.createElement("i"));
    await settleDom();

    expect(node.getAttribute("title")).toBe(ZH_LABELS.title.replace("{version}", BUILD));
  });
});
