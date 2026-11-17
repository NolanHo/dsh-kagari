// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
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
});
