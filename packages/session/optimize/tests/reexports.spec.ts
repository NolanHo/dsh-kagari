import { describe, expect, it } from "vitest";
import * as history from "../src/history.ts";
import * as persistence from "../src/persistence.ts";
import * as projcache from "../src/projcache.ts";
import * as query from "../src/query.ts";

describe("dsh-session-optimize compatibility shims", () => {
  it("re-exports all four Cordis plugin entrypoints from dsh-rust-optimize", () => {
    expect(typeof persistence.default).toBe("function");
    expect(persistence.Config).toBeDefined();
    expect(typeof query.default).toBe("function");
    expect(query.Config).toBeDefined();
    expect(typeof history.apply).toBe("function");
    expect(Array.isArray(history.DEFAULT_LIST_PROJECTION_KEYS)).toBe(true);
    expect(typeof projcache.default).toBe("function");
    expect(projcache.Config).toBeDefined();
  });
});
