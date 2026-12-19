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
  const registered = new Map<string, unknown>();
  const cleanups: Array<() => void> = [];

  const ctx: DeploymentSkinContext = {
    theme: {
      register(definition) {
        registered.set(definition.id, definition);
        return () => {
          registered.delete(definition.id);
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
    registered,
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
  it("registers the harbor dark theme without overriding the user's preference and unregisters on disposal", () => {
    vi.stubGlobal("location", { search: "" });
    vi.stubGlobal("localStorage", new MemoryStorage());
    const harness = createThemeHarness("system");
    apply(harness.ctx);

    expect(harness.registered.has("harbor")).toBe(true);
    expect(harness.getPreference()).toBe("system");

    harness.dispose();

    expect(harness.registered.has("harbor")).toBe(false);
    expect(harness.getPreference()).toBe("system");
  });

  it("preserves light theme preference instead of forcing dark", () => {
    vi.stubGlobal("location", { search: "" });
    vi.stubGlobal("localStorage", new MemoryStorage());
    const harness = createThemeHarness("light");
    apply(harness.ctx);
    expect(harness.registered.has("harbor")).toBe(true);
    expect(harness.getPreference()).toBe("light");

    harness.dispose();
    expect(harness.getPreference()).toBe("light");
  });

  it("skips registration when opted out with ?theme=default", () => {
    vi.stubGlobal("location", { search: "?theme=default" });
    vi.stubGlobal("localStorage", new MemoryStorage());
    const harness = createThemeHarness("light");
    apply(harness.ctx);

    expect(harness.registered.size).toBe(0);
    expect(harness.getPreference()).toBe("light");
  });
});
