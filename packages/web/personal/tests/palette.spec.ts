/**
 * The injected deployment stylesheet: palette coverage, marker gating,
 * reduced-motion rules, and the transcript contrast surface guarantee.
 *
 * The last group adapts the fork's
 * `packages/client/web/tests/deployment-palette.client.spec.ts`: element-level
 * contrast must reach every surface that renders the transcript's markdown
 * vocabulary. The chat flow marks itself `data-chat-flow`; a plugin-drawn
 * markdown surface outside that flow marks its container
 * `data-dsh-md-surface`. A rule naming only one marker splits the two
 * renderings, visible as a differently coloured inline-code chip, heading, or
 * table header.
 */
import { describe, expect, it } from "vitest";
import { THEME_MARKER } from "../src/choices.ts";
import { DEPLOYMENT_PALETTE, DEPLOYMENT_TOKENS, deploymentStyle } from "../src/palette.ts";

/** Selector text of every rule in the generated stylesheet. */
function selectorsOf(style: string): string[] {
  return [...style.matchAll(/([^{}]*)\{[^{}]*\}/g)].map(([, selector = ""]) => selector);
}

describe("deployment palette tokens", () => {
  it("maps every palette token to the same value in both base modes", () => {
    expect(Object.keys(DEPLOYMENT_TOKENS)).toEqual(Object.keys(DEPLOYMENT_PALETTE));
    for (const [name, value] of Object.entries(DEPLOYMENT_PALETTE)) {
      expect(DEPLOYMENT_TOKENS[name]).toEqual({ light: value, dark: value });
    }
  });

  it("keeps the lifted static 450 step", () => {
    expect(DEPLOYMENT_PALETTE["--dsw-static-deepseek-450"]).toBe("#8fbaff");
  });

  it("covers the surfaces, states, markdown, and syntax groups", () => {
    const names = Object.keys(DEPLOYMENT_PALETTE);
    expect(names).toContain("--dsw-alias-bg-base");
    expect(names).toContain("--dsw-specific-sidebar-fill");
    expect(names).toContain("--dsw-alias-state-error-primary");
    expect(names).toContain("--dsw-alias-markdown-code-block");
    expect(names).toContain("--shiki-token-keyword");
    expect(names).toContain("--dsw-alias-label-primary");
  });
});

describe("injected stylesheet", () => {
  it("gates every palette rule on the deployment marker", () => {
    const style = deploymentStyle();
    expect(style).toContain(`:root[data-dsh-theme="${THEME_MARKER}"]`);
    expect(style).toContain(`:root[data-dsh-theme="${THEME_MARKER}"] body`);
    for (const name of Object.keys(DEPLOYMENT_PALETTE)) {
      expect(style.split(`${name}:`).length - 1).toBe(1);
    }
    expect(selectorsOf(style).some((selector) => selector.includes(`${THEME_MARKER}`))).toBe(true);
  });

  it("completes animations in one step when the motion marker is present", () => {
    const style = deploymentStyle();
    expect(style).toContain(":root[data-reduce-motion] *");
    expect(style).toContain("animation-duration: 1ms !important");
    expect(style).toContain("animation-iteration-count: 1 !important");
    expect(style).not.toContain("transition-duration");
  });

  it("is safe to embed in a style element", () => {
    expect(deploymentStyle()).not.toContain("</style");
  });
});

describe("deployment palette transcript contrast", () => {
  const style = deploymentStyle();
  const transcriptSelectors = selectorsOf(style).filter(
    (selector) => selector.includes("data-chat-flow") || selector.includes("data-dsh-md-surface"),
  );

  it("overrides the palette on the marked root", () => {
    expect(style).toContain(`:root[data-dsh-theme="${THEME_MARKER}"]`);
  });

  it("applies every transcript contrast rule to both marked surfaces", () => {
    expect(transcriptSelectors.length).toBeGreaterThanOrEqual(4);
    for (const selector of transcriptSelectors) {
      expect(selector).toContain("[data-chat-flow]");
      expect(selector).toContain("[data-dsh-md-surface]");
    }
  });
});
