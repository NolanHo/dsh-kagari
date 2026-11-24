import { describe, expect, it } from "vitest";
import { en, NS, zh } from "../src/client/locales.ts";

describe("recall locale dictionaries", () => {
  it("owns the recall namespace and the two tab labels", () => {
    expect(NS).toBe("recall");
    expect(zh["viewRecall"]).toBe("分析");
    expect(en["viewRecall"]).toBe("Analysis");
    // The human speaker's label, not a second-person address.
    expect(zh["recordYou"]).toBe("用户");
    expect(en["recordYou"]).toBe("You");
  });

  it("carries identical, non-empty key sets in both languages", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
    for (const dictionary of [zh, en]) {
      for (const value of Object.values(dictionary)) {
        expect(typeof value).toBe("string");
        expect(value.length).toBeGreaterThan(0);
      }
    }
  });
});
