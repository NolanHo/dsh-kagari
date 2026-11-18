import { describe, expect, it } from "vitest";
import { AgentPortError, isAgentPortError } from "../src/index.ts";
import { AgentPortError as InternalAgentPortError } from "../src/error.ts";

describe("AgentPort package exports", () => {
  it("exports the stable error contract from the package root", () => {
    expect(AgentPortError).toBe(InternalAgentPortError);
    expect(isAgentPortError(new AgentPortError("AGENTPORT_CAPACITY", "full"))).toBe(true);
    expect(isAgentPortError(new Error("plain"))).toBe(false);
  });
});
