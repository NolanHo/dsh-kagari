// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { shortVersion } from "../src/client/tidy.ts";

describe("shortVersion", () => {
  it("strips both the commit and the dirty suffix from the live build string", () => {
    expect(shortVersion("0.1.5-rc.2-4a443df-dirty")).toBe("0.1.5-rc.2");
  });

  it("strips a commit suffix on its own", () => {
    expect(shortVersion("1.2.3-deadbeef")).toBe("1.2.3");
  });

  it("strips a dirty suffix on its own", () => {
    expect(shortVersion("1.2.3-dirty")).toBe("1.2.3");
  });

  it("returns a plain version unchanged", () => {
    expect(shortVersion("1.2.3")).toBe("1.2.3");
  });

  it("trims surrounding whitespace", () => {
    expect(shortVersion("  0.1.5-rc.2-4a443df-dirty  ")).toBe("0.1.5-rc.2");
    expect(shortVersion("  1.2.3  ")).toBe("1.2.3");
  });

  it("keeps a pre-release segment that carries neither suffix", () => {
    expect(shortVersion("0.1.5-rc.2")).toBe("0.1.5-rc.2");
  });
});
