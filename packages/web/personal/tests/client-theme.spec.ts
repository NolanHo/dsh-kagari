/**
 * Client skin lifecycle: token overrides and dark theme preference are applied
 * through `ctx.effect` and reverted on disposal.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { apply, type DeploymentSkinContext } from "../src/client/index.ts";
import { MemoryStorage } from "./helpers.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function createThemeHarness(initialPreference = "light") {
  let preference = initialPreference;
  const overrides = new Map<string, unknown>();
  const cleanups: Array<() => void> = [];

  const ctx: DeploymentSkinContext = {
    theme: {
      overrideTokens(source, tokens) {
        overrides.set(source, tokens);
        return () => {
          overrides.delete(source);
        };
      },
      getTheme() {
        return { preference };
      },
      setTheme(id) {
        preference = id;
      },
    },
    effect(install) {
      const dispose = install();
      if (typeof dispose === "function") cleanups.push(dispose);
    },
  };

  return {
    ctx,
    overrides,
    getPreference: () => preference,
    setPreference: (next: string) => {
      preference = next;
    },
    dispose() {
      for (const fn of cleanups.splice(0).reverse()) fn();
    },
  };
}

describe("dsh-web-personal client theme effect", () => {
  it("applies token overrides and dark theme, and restores previous theme on disposal", () => {
    vi.stubGlobal("location", { search: "" });
    vi.stubGlobal("localStorage", new MemoryStorage());
    const harness = createThemeHarness("system");
    apply(harness.ctx);

    expect(harness.overrides.has("web-personal")).toBe(true);
    expect(harness.getPreference()).toBe("dark");

    harness.dispose();

    expect(harness.overrides.has("web-personal")).toBe(false);
    expect(harness.getPreference()).toBe("system");
  });

  it("does not clobber a theme the user manually chose before disposal", () => {
    vi.stubGlobal("location", { search: "" });
    vi.stubGlobal("localStorage", new MemoryStorage());
    const harness = createThemeHarness("light");
    apply(harness.ctx);
    expect(harness.getPreference()).toBe("dark");

    harness.setPreference("sepia");
    harness.dispose();

    expect(harness.getPreference()).toBe("sepia");
  });

  it("skips overrides and theme writes when opted out with ?theme=default", () => {
    vi.stubGlobal("location", { search: "?theme=default" });
    vi.stubGlobal("localStorage", new MemoryStorage());
    const harness = createThemeHarness("light");
    apply(harness.ctx);

    expect(harness.overrides.size).toBe(0);
    expect(harness.getPreference()).toBe("light");
  });
});
