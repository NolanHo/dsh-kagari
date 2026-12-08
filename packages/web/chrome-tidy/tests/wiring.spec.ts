// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { apply, inject } from "../src/client/index.ts";
import { ATTR } from "../src/client/tidy.ts";
import {
  SHORT,
  UPSTREAM_BADGE,
  badgeNode,
  heroMarkup,
  resetDocument,
  sidebarMarkup,
  styleTags,
  tidyMarkers,
  track,
} from "./fixtures.ts";

afterEach(resetDocument);

/** The slice of the cordis context `apply` uses: `effect` returning a disposer. */
interface FakeContext {
  disposers: Array<() => void>;
  effect: (execute: () => () => void, name?: string) => () => void;
}

function fakeContext(): FakeContext {
  return {
    disposers: [],
    effect(execute) {
      this.disposers.push(execute());
      return () => {};
    },
  };
}

describe("client index wiring", () => {
  it("requires no injected service", () => {
    expect(inject).toEqual([]);
  });

  it("registers the installer as a context effect whose disposer cleans the document", () => {
    document.body.innerHTML = heroMarkup() + sidebarMarkup();
    const ctx = fakeContext();

    apply(ctx as unknown as Parameters<typeof apply>[0]);

    expect(ctx.disposers).toHaveLength(1);
    expect(document.body.hasAttribute(ATTR.body)).toBe(true);
    expect(styleTags()).toHaveLength(1);
    expect(badgeNode()?.textContent).toBe(`v${SHORT}`);

    const dispose = track(ctx.disposers[0]!);
    dispose();

    expect(document.body.hasAttribute(ATTR.body)).toBe(false);
    expect(styleTags()).toHaveLength(0);
    expect(tidyMarkers()).toEqual([]);
    expect(badgeNode()?.textContent).toBe(UPSTREAM_BADGE);
  });
});
