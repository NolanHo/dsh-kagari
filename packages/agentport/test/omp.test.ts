import { describe, expect, it } from "vitest";
import { ompErrorMessage, ompHarnessArgs } from "../src/adapters/omp.ts";

describe("OMP launch arguments", () => {
  it("passes the configured model and harness channels", () => {
    const args = ompHarnessArgs({
      command: "omp",
      args: ["--mode", "rpc"],
      env: {},
      model: "gpt-6.1-sol",
      reasoningEffort: "high",
      appendSystemPrompt: "append",
    });
    expect(args).toEqual([
      "--append-system-prompt=append",
      "--model=gpt-6.1-sol",
      "--thinking=high",
    ]);
  });

  it("extracts structured error messages from failed prompt_result frames", () => {
    expect(ompErrorMessage({ status: "completed" })).toBeUndefined();
    expect(ompErrorMessage({ status: "error", error: "upstream 503" })).toBe("upstream 503");
    expect(ompErrorMessage({ status: "failed", error: { message: "quota exceeded" } })).toBe(
      "quota exceeded",
    );
    expect(ompErrorMessage({ status: "failed" })).toBe("OMP turn failed");
  });
});
