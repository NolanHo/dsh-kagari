// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { STYLESHEET } from "../src/client/stylesheet.ts";
import { ATTR } from "../src/client/tidy.ts";
import {
  BUILD,
  EN_LABELS,
  LIVE_HERO_PREFIX,
  OTHER_HERO_PREFIX,
  OTHER_SIDEBAR_PREFIX,
  SHORT,
  UPSTREAM_BADGE,
  badgeNode,
  heroMarkup,
  installTracked,
  resetDocument,
  sidebarMarkup,
  styleTags,
  versionNode,
} from "./fixtures.ts";

afterEach(resetDocument);

describe("installTidy: body marker and stylesheet", () => {
  it("marks the body and injects the plugin stylesheet exactly once", () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();

    installTracked({ labels: EN_LABELS });

    expect(document.body.hasAttribute(ATTR.body)).toBe(true);
    const tags = styleTags();
    expect(tags).toHaveLength(1);
    expect(tags[0]?.textContent).toBe(STYLESHEET);
  });

  it("does not duplicate the style tag when install runs twice", () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();

    installTracked({ labels: EN_LABELS });
    installTracked({ labels: EN_LABELS });

    expect(styleTags()).toHaveLength(1);
    expect(document.body.hasAttribute(ATTR.body)).toBe(true);
  });
});

describe("installTidy: sidebar version node", () => {
  it("keeps the build string as the node text and records it with an idle state", () => {
    document.body.innerHTML = sidebarMarkup();

    installTracked({ labels: EN_LABELS });

    const node = versionNode();
    expect(node?.textContent).toBe(BUILD);
    expect(node?.getAttribute(ATTR.build)).toBe(BUILD);
    expect(node?.getAttribute(ATTR.versionState)).toBe("idle");
    expect(node?.getAttribute("title")).toBe("Build 0.1.5-rc.2-4a443df-dirty · click to copy");
  });

  it("decorates the same markup under another checkout CSS-module prefix", () => {
    document.body.innerHTML = heroMarkup(OTHER_HERO_PREFIX) + sidebarMarkup(OTHER_SIDEBAR_PREFIX);

    installTracked({ labels: EN_LABELS });

    expect(versionNode()?.getAttribute(ATTR.build)).toBe(BUILD);
    expect(versionNode()?.getAttribute(ATTR.versionState)).toBe("idle");
    expect(badgeNode()?.textContent).toBe(`v${SHORT}`);
  });
});

describe("installTidy: hero preview badge", () => {
  it("shows the short version once a build string is known", () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();

    installTracked({ labels: EN_LABELS });

    const badge = badgeNode();
    expect(badge?.textContent).toBe("v0.1.5-rc.2");
    expect(badge?.getAttribute(ATTR.badgeState)).toBe("version");
  });

  it("marks the badge pending and keeps the upstream text when no build string exists", () => {
    document.body.innerHTML = heroMarkup();

    installTracked({ labels: EN_LABELS });

    const badge = badgeNode();
    expect(badge?.getAttribute(ATTR.badgeState)).toBe("pending");
    expect(badge?.textContent).toBe(UPSTREAM_BADGE);
  });

  it("leaves a preview badge outside the hero phase alone", () => {
    document.body.innerHTML =
      `
<div class="${LIVE_HERO_PREFIX}_elsewhere">
  <span class="${LIVE_HERO_PREFIX}_previewBadge">${UPSTREAM_BADGE}</span>
</div>` +
      heroMarkup() +
      sidebarMarkup();

    installTracked({ labels: EN_LABELS });

    // The plugin is active: the hero's own badge is decorated...
    const heroBadge = document.querySelector<HTMLElement>(
      `[data-phase="hero"] [class*="previewBadge"]`,
    );
    expect(heroBadge?.textContent).toBe(`v${SHORT}`);
    // ...while the badge outside the hero phase is not scanned for.
    const stray = document.querySelector<HTMLElement>(
      `[class*="${LIVE_HERO_PREFIX}_elsewhere"] [class*="previewBadge"]`,
    );
    expect(stray?.getAttribute(ATTR.badgeState)).toBeNull();
    expect(stray?.textContent).toBe(UPSTREAM_BADGE);
  });
});
