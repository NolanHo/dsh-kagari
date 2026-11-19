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

/** Delegation-surface tools, in the host vocabulary. */
const DELEGATION_TOOLS = [
  "interrupt_agent",
  "list_agents",
  "send_message",
  "subagent",
  "subagent_read",
];

test("registers the delegation surface under the host vocabulary", async () => {
  const surface = await captureToolSurface();
  const names = surface.map((entry) => entry.name);
  assert.deepEqual(
    names.filter((name) => DELEGATION_TOOLS.includes(name)),
    DELEGATION_TOOLS,
  );
});

test("one plugin owns each tool", async () => {
  const surface = await captureToolSurface();
  const owners = new Map(surface.map((entry) => [entry.name, entry.plugin]));
  assert.equal(owners.get("subagent"), "kagari-spawn");
  assert.equal(owners.get("interrupt_agent"), "kagari-spawn");
  assert.equal(owners.get("send_message"), "kagari-control");
  assert.equal(owners.get("list_agents"), "kagari-control");
  assert.equal(owners.get("subagent_read"), "kagari-read");
  assert.equal(owners.get("wait_for"), "kagari-wait");
});

test("every tool describes itself", async () => {
  const surface = await captureToolSurface();
  for (const entry of surface) {
    assert.ok(entry.description.length > 0, `${entry.name} has no description`);
  }
});
