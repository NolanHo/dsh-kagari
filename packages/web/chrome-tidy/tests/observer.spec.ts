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
  sidebarMarkup,
  tidyMarkers,
  versionNode,
} from "./fixtures.ts";

afterEach(resetDocument);

describe("installTidy: mutation observation", () => {
  it("decorates the hero and sidebar inserted after install", async () => {
    document.body.innerHTML = "";
    installTracked({ labels: EN_LABELS });
    expect(tidyMarkers()).toEqual([]);

    document.body.insertAdjacentHTML("beforeend", heroMarkup() + sidebarMarkup());
    await settleDom();

    expect(badgeNode()?.textContent).toBe(`v${SHORT}`);
    expect(badgeNode()?.getAttribute(ATTR.badgeState)).toBe("version");
    expect(versionNode()?.getAttribute(ATTR.build)).toBe(BUILD);
    expect(versionNode()?.getAttribute(ATTR.versionState)).toBe("idle");
  });

  it("re-decorates a re-rendered sidebar and updates the badge to the new version", async () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    installTracked({ labels: EN_LABELS });
    expect(versionNode()?.getAttribute(ATTR.build)).toBe(BUILD);

    const newBuild = "2.0.0-abc1234-dirty";
    document.querySelector('[class*="logoRow"]')?.remove();
    document.body.insertAdjacentHTML("beforeend", sidebarMarkup(OTHER_SIDEBAR_PREFIX, newBuild));
    await settleDom();

    expect(versionNode()?.getAttribute(ATTR.build)).toBe(newBuild);
    expect(versionNode()?.getAttribute(ATTR.versionState)).toBe("idle");
    expect(badgeNode()?.textContent).toBe("v2.0.0");
    expect(badgeNode()?.getAttribute(ATTR.badgeState)).toBe("version");
  });

  it("decorates a replacement badge node", async () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    installTracked({ labels: EN_LABELS });

    const oldBadge = badgeNode()!;
    expect(oldBadge.textContent).toBe(`v${SHORT}`);
    const fresh = document.createElement("span");
    fresh.className = "PuZrRW_previewBadge";
    fresh.textContent = UPSTREAM_BADGE;
    oldBadge.before(fresh);
    oldBadge.remove();
    await settleDom();

    expect(badgeNode()).toBe(fresh);
    expect(fresh.textContent).toBe(`v${SHORT}`);
    expect(fresh.getAttribute(ATTR.badgeState)).toBe("version");
  });

  it("avoids full-document hero scans on unrelated message transcript inserts and skips body characterData", async () => {
    document.body.innerHTML =
      sidebarMarkup() +
      '<div data-conversation-session="s-1" data-phase="active"><div id="transcript"></div></div>';
    installTracked({ labels: EN_LABELS });

    const querySpy = vi.spyOn(document, "querySelector");
    const transcript = document.getElementById("transcript")!;

    // Streaming text mutations and element inserts inside the active transcript
    // must NOT scan the full document for `[data-phase="hero"]`.
    const msg = document.createElement("div");
    msg.innerHTML = "<p>hello <span>world</span></p>";
    transcript.append(msg);
    msg.firstChild!.firstChild!.textContent = "streaming chunk";
    await settleDom();

    const heroQueries = querySpy.mock.calls.filter(([sel]) => sel === '[data-phase="hero"]');
    expect(heroQueries).toEqual([]);
    querySpy.mockRestore();
  });

  it("coalesces burst mutations into one animation frame and cancels pending rAF on dispose", async () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    const cancelled: number[] = [];
    let nextId = 1;
    const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    });
    const cafSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
      cancelled.push(id);
      callbacks.delete(id);
    });

    try {
      document.body.innerHTML = "";
      const dispose = installTracked({ labels: EN_LABELS });

      document.body.insertAdjacentHTML("beforeend", sidebarMarkup());
      document.body.insertAdjacentHTML("beforeend", heroMarkup());
      // Let MutationObserver deliver microtask.
      await Promise.resolve();
      await Promise.resolve();

      // Multiple mutations coalesced into a single scheduled rAF.
      expect(rafSpy).toHaveBeenCalledTimes(1);
      expect(callbacks.size).toBe(1);

      // Disposing before the rAF runs cancels it so nothing writes post-dispose.
      dispose();
      expect(cancelled).toEqual([1]);
      expect(callbacks.size).toBe(0);
      expect(tidyMarkers()).toEqual([]);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });
});
