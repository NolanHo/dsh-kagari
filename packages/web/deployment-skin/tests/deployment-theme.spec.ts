// @vitest-environment jsdom
/**
 * Deployment theme: stored choice, URL override, root marker. Adapted from the
 * fork's `packages/client/web/tests/deployment-theme.client.spec.ts`; the
 * pre-plugin script (not a boot-kernel constructor) owns the root write here.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  REDUCE_MOTION_STORAGE_KEY,
  THEME_MARKER,
  THEME_STORAGE_KEY,
  resolveDeploymentChoices,
  type DeploymentStorage,
} from "../src/choices.ts";
import { MemoryStorage, blockedStorage, bootDocument, clearRoot } from "./helpers.ts";

afterEach(() => {
  clearRoot();
});

/** Resolve with the package's own keys. */
function resolve(search: string, storage?: DeploymentStorage) {
  return resolveDeploymentChoices({
    search,
    themeKey: THEME_STORAGE_KEY,
    themeMarker: THEME_MARKER,
    motionKey: REDUCE_MOTION_STORAGE_KEY,
    storage,
  });
}

describe("deployment theme choice", () => {
  it("defaults to the deployment palette without a stored choice", () => {
    expect(resolve("").theme).toBe(THEME_MARKER);
    bootDocument("");
    expect(document.documentElement.dataset.dshTheme).toBe(THEME_MARKER);
  });

  it("keeps a clean default page on the palette across reloads", () => {
    const storage = new MemoryStorage();
    expect(resolve("", storage).theme).toBe(THEME_MARKER);
    expect(storage.getItem(THEME_STORAGE_KEY)).toBeNull();
    expect(resolve("?token=abc", storage).theme).toBe(THEME_MARKER);
    bootDocument("?token=abc", storage);
    expect(document.documentElement.dataset.dshTheme).toBe(THEME_MARKER);
  });

  it("stores an explicit opt-out and reapplies it later", () => {
    const storage = new MemoryStorage();
    expect(resolve("?theme=default", storage).theme).toBe("default");
    expect(storage.getItem(THEME_STORAGE_KEY)).toBe("default");
    expect(resolve("", storage).theme).toBe("default");
    expect(resolve("?theme=false", storage).theme).toBe("default");
    bootDocument("", storage);
    expect(document.documentElement.dataset.dshTheme).toBeUndefined();
  });

  it("clears the opt-out on a palette parameter", () => {
    const storage = new MemoryStorage();
    storage.setItem(THEME_STORAGE_KEY, "default");
    expect(resolve("?theme=harbor", storage).theme).toBe(THEME_MARKER);
    expect(storage.getItem(THEME_STORAGE_KEY)).toBeNull();
    expect(resolve("?theme", storage).theme).toBe(THEME_MARKER);
  });

  it("survives a blocked storage with the deployment default", () => {
    expect(resolve("", blockedStorage()).theme).toBe(THEME_MARKER);
    expect(resolve("?theme=default", blockedStorage()).theme).toBe("default");
    expect(resolve("?theme=harbor", blockedStorage()).theme).toBe(THEME_MARKER);
    bootDocument("", blockedStorage());
    expect(document.documentElement.dataset.dshTheme).toBe(THEME_MARKER);
  });

  it("marks the root element only while the palette is on", () => {
    bootDocument("?theme=harbor");
    expect(document.documentElement.dataset.dshTheme).toBe(THEME_MARKER);
    bootDocument("?theme=default");
    expect(document.documentElement.dataset.dshTheme).toBeUndefined();
  });
});
