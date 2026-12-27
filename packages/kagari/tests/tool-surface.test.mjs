/**
 * The model-facing tool surface is a contract: names, parameters, and result
 * schemas. This test asserts the naming half — the preset speaks the host
 * vocabulary so the model never has to translate between two sets of nouns —
 * and leaves the schema half to `tools/check-tool-surface.mjs`, which diffs the
 * whole surface against the committed baseline.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { captureToolSurface } from "../../../tools/tool-surface.mjs";

/** Non-official tools registered by workspace plugins (delegation is owned by official DSH). */
const EXPECTED_TOOL_OWNERS = [
  ["obs_recall", "kagari-observation-pack"],
  ["web_search", "kagari-web-search"],
  ["code_structure", "kagari-code-structure"],
  ["kanon_search", "dsh-kagari-memory"],
  ["session_recall", "dsh-session-recall"],
  ["shell", "dsh-shellout"],
];

test("registers expected workspace tools without duplicating official DSH delegation tools", async () => {
  const surface = await captureToolSurface();
  const names = surface.map((entry) => entry.name);
  for (const official of [
    "subagent",
    "interrupt_agent",
    "send_message",
    "list_agents",
    "wait_agent",
  ]) {
    assert.equal(names.includes(official), false, `${official} belongs to official DSH primitives`);
  }
  assert.ok(names.includes("obs_recall"), "kagari-observation-pack registers obs_recall");
});

test("one plugin owns each tool", async () => {
  const surface = await captureToolSurface();
  const owners = new Map(surface.map((entry) => [entry.name, entry.plugin]));
  for (const [toolName, owner] of EXPECTED_TOOL_OWNERS) {
    assert.equal(owners.get(toolName), owner);
  }
});

test("every tool describes itself", async () => {
  const surface = await captureToolSurface();
  for (const entry of surface) {
    assert.ok(entry.description.length > 0, `${entry.name} has no description`);
  }
});
