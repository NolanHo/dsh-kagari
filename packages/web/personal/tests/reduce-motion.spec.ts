// @vitest-environment jsdom
/**
 * Deployment reduced-motion default: stored choice, URL override, root marker.
 * Adapted from the fork's `packages/client/web/tests/reduce-motion.client.spec.ts`;
 * the pre-plugin script (not a boot-kernel constructor) owns the root write
 * here.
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

describe("deployment reduced-motion choice", () => {
  it("defaults to motion off without a stored choice", () => {
    expect(resolve("").reduceMotion).toBe(true);
    bootDocument("");
    expect(document.documentElement.dataset.reduceMotion).toBe("true");
  });

  it("keeps a clean default page motionless across reloads", () => {
    const storage = new MemoryStorage();
    expect(resolve("", storage).reduceMotion).toBe(true);
    expect(storage.getItem(REDUCE_MOTION_STORAGE_KEY)).toBeNull();
    expect(resolve("?token=abc", storage).reduceMotion).toBe(true);
  });

  it("stores an explicit opt-out and reapplies it later", () => {
    const storage = new MemoryStorage();
    expect(resolve("?reduce-motion=0", storage).reduceMotion).toBe(false);
    expect(storage.getItem(REDUCE_MOTION_STORAGE_KEY)).toBe("0");
    expect(resolve("", storage).reduceMotion).toBe(false);
    expect(resolve("?reduce-motion=false", storage).reduceMotion).toBe(false);
    bootDocument("", storage);
    expect(document.documentElement.dataset.reduceMotion).toBeUndefined();
  });

  it("clears the opt-out on an enabling parameter", () => {
    const storage = new MemoryStorage();
    storage.setItem(REDUCE_MOTION_STORAGE_KEY, "0");
    expect(resolve("?reduce-motion=1", storage).reduceMotion).toBe(true);
    expect(storage.getItem(REDUCE_MOTION_STORAGE_KEY)).toBeNull();
    expect(resolve("?reduce-motion", storage).reduceMotion).toBe(true);
  });

  it("survives a blocked storage with the deployment default", () => {
    expect(resolve("", blockedStorage()).reduceMotion).toBe(true);
    expect(resolve("?reduce-motion=0", blockedStorage()).reduceMotion).toBe(false);
    expect(resolve("?reduce-motion=1", blockedStorage()).reduceMotion).toBe(true);
    bootDocument("", blockedStorage());
    expect(document.documentElement.dataset.reduceMotion).toBe("true");
  });

  it("marks the root element only while the choice is on", () => {
    bootDocument("?reduce-motion=1");
    expect(document.documentElement.dataset.reduceMotion).toBe("true");
    bootDocument("?reduce-motion=0");
    expect(document.documentElement.dataset.reduceMotion).toBeUndefined();
  });
});
