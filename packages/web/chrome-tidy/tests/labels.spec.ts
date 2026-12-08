// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { labelsFor, titleFor } from "../src/client/labels.ts";
import type { TidyLabels } from "../src/client/labels.ts";

const ZH: TidyLabels = {
  title: "构建版本 {version} · 点击复制",
  copied: "已复制",
  failed: "复制失败",
};

const EN: TidyLabels = {
  title: "Build {version} · click to copy",
  copied: "Copied",
  failed: "Copy failed",
};

describe("labelsFor", () => {
  it.each(["zh-CN", "zh"])("picks the Chinese set for the browser language %s", (language) => {
    expect(labelsFor(language)).toEqual(ZH);
  });

  it.each(["en-US", "de"])("picks the English set for the browser language %s", (language) => {
    expect(labelsFor(language)).toEqual(EN);
  });
});

describe("titleFor", () => {
  it("fills the English template with the exact build string", () => {
    expect(titleFor(EN, "0.1.5-rc.2-4a443df-dirty")).toBe(
      "Build 0.1.5-rc.2-4a443df-dirty · click to copy",
    );
  });

  it("fills the Chinese template with the exact build string", () => {
    expect(titleFor(ZH, "0.1.5-rc.2-4a443df-dirty")).toBe(
      "构建版本 0.1.5-rc.2-4a443df-dirty · 点击复制",
    );
  });

  it("leaves a template without the placeholder unchanged", () => {
    expect(titleFor({ ...EN, title: "Build info" }, "1.2.3")).toBe("Build info");
  });
});
