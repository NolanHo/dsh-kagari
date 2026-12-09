/**
 * The host half's injected body script and the browser half's activation.
 *
 * The script is a classic inline script built around the browser half's own
 * `resolveDeploymentChoices` (serialized with `toString()`); these specs pin
 * the round trip and the opt-out seam the theme service sees.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { REDUCE_MOTION_STORAGE_KEY, THEME_MARKER, THEME_STORAGE_KEY } from "../src/choices.ts";
import { deploymentBootScript } from "../src/boot.ts";
import { apply } from "../src/client/index.ts";
import { DEPLOYMENT_TOKENS } from "../src/palette.ts";
import { MemoryStorage, bootDocument } from "./helpers.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A plain document-root stand-in: these specs run in the node environment. */
function fakeRoot(): { dataset: Record<string, string | undefined> } {
  return { dataset: {} };
}

describe("injected boot script", () => {
  it("parses as a classic script and is safe to embed in a script element", () => {
    const script = deploymentBootScript();
    expect(script).not.toContain("</script");
    // oxlint-disable-next-line typescript/no-implied-eval -- test verifies generated inline classic boot script parses cleanly
    expect(() => new Function("document", "globalThis", script)).not.toThrow();
    expect(script).toContain("dataset.dshTheme");
    expect(script).toContain("dataset.reduceMotion");
  });

  it("marks both deployment defaults before any bundle loads", () => {
    const root = fakeRoot();
    bootDocument("", undefined, root as unknown as HTMLElement);
    expect(root.dataset.dshTheme).toBe(THEME_MARKER);
    expect(root.dataset.reduceMotion).toBe("true");
  });

  it("leaves both markers off for the query opt-outs", () => {
    const root = fakeRoot();
    bootDocument("?theme=default&reduce-motion=0", undefined, root as unknown as HTMLElement);
    expect(root.dataset.dshTheme).toBeUndefined();
    expect(root.dataset.reduceMotion).toBeUndefined();
  });

  it("persists the query choice through the script", () => {
    const storage = new MemoryStorage();
    bootDocument("?theme=default&reduce-motion=0", storage, fakeRoot() as unknown as HTMLElement);
    expect(storage.getItem(THEME_STORAGE_KEY)).toBe("default");
    expect(storage.getItem(REDUCE_MOTION_STORAGE_KEY)).toBe("0");
  });
});

describe("client activation", () => {
  /** Fake context recording theme service calls and effect installs. */
  function bench() {
    const overrideTokens = vi.fn(() => () => {});
    const setTheme = vi.fn();
    const labels: string[] = [];
    const ctx = {
      theme: { overrideTokens, setTheme },
      effect: (install: () => (() => void) | void, label: string) => {
        labels.push(label);
        install();
      },
    };
    return { ctx, overrideTokens, setTheme, labels };
  }

  it("stacks the palette and selects the dark base when the reader has not opted out", () => {
    vi.stubGlobal("location", { search: "?theme=harbor" });
    vi.stubGlobal("localStorage", new MemoryStorage());
    const { ctx, overrideTokens, setTheme, labels } = bench();
    apply(ctx);
    expect(overrideTokens).toHaveBeenCalledWith("web-personal", DEPLOYMENT_TOKENS);
    expect(setTheme).toHaveBeenCalledWith("dark");
    expect(labels).toEqual([
      "dsh-web-personal: palette tokens",
      "dsh-web-personal: dark base theme",
    ]);
  });

  it("leaves the theme untouched when the reader opted out", () => {
    vi.stubGlobal("location", { search: "?theme=default" });
    vi.stubGlobal("localStorage", new MemoryStorage());
    const { ctx, overrideTokens, setTheme, labels } = bench();
    apply(ctx);
    expect(overrideTokens).not.toHaveBeenCalled();
    expect(setTheme).not.toHaveBeenCalled();
    expect(labels).toEqual([]);
  });

  it("honors a stored opt-out on a later load", () => {
    const storage = new MemoryStorage();
    storage.setItem(THEME_STORAGE_KEY, "default");
    vi.stubGlobal("location", { search: "" });
    vi.stubGlobal("localStorage", storage);
    const { ctx, overrideTokens, setTheme } = bench();
    apply(ctx);
    expect(overrideTokens).not.toHaveBeenCalled();
    expect(setTheme).not.toHaveBeenCalled();
  });
});
