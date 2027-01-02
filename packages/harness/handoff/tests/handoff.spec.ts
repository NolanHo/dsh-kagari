import { describe, expect, it } from "vitest";
import HandoffEngine, {
  KagariHandoffEngine,
  buildHandoffInstruction,
  name,
  resolveHandoffBudgets,
} from "../src/index.ts";

describe("dsh-handoff", () => {
  it("exports standalone engine and compatibility alias", () => {
    expect(name).toBe("dsh-handoff");
    expect(HandoffEngine).toBe(KagariHandoffEngine);
  });

  it("computes 600K ceiling + 160K tail on 1M window and clamps safely on 128K", () => {
    const big = resolveHandoffBudgets({
      contextWindow: 1_000_000,
      reservedCompletionTokens: 64_000,
      headroomTokens: 0,
      thresholdRatio: 0.8,
      targetCeilingTokens: 600_000,
      retainRecentTokens: 160_000,
    });
    expect(big).toEqual({ thresholdTokens: 600_000, retainTokens: 160_000 });

    const small = resolveHandoffBudgets({
      contextWindow: 128_000,
      reservedCompletionTokens: 16_000,
      headroomTokens: 0,
      thresholdRatio: 0.8,
      targetCeilingTokens: 600_000,
      retainRecentTokens: 160_000,
    });
    expect(small).toEqual({ thresholdTokens: 102_400, retainTokens: 28_000 });
  });

  it("embeds active goal verbatim and tail retention rule in 7-section directive", () => {
    const prompt = buildHandoffInstruction(
      {
        objective: "Ship modular harness packages",
        phase: "active",
        roundsStarted: 2,
        maxGoalRounds: 1024,
      },
      { retainedTailTokens: 160_000 },
    );
    expect(prompt).toContain("Ship modular harness packages");
    expect(prompt).toContain("~160K tokens");
    expect(prompt).toContain("7. **Active Constraints & Preferences**");
  });
});
