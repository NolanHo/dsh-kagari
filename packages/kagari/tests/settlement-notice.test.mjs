/**
 * Contract test for the host-owned settlement notice.
 *
 * Parent delivery makes the manager's notice the primary channel for every
 * final state. The message builder lives in the sibling harness checkout, not
 * in this repo, so this test imports it directly and skips when the checkout is
 * absent. It asserts the two facts kagari depends on: the notice names the
 * terminal reason, and it carries the child's own closing text (or the explicit
 * "It left no closing message.").
 *
 * The durable fallback's wording is covered by tests/wake.test.mjs.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { findSibling } from "./paths.mjs";

const noticeModule = join(
  findSibling("deepseek-harness"),
  "packages/subagent/subagent/src/continuation-messages.ts",
);
const skip = !existsSync(noticeModule);

const textOf = (message) =>
  message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

test(
  "the host settlement notice names every final state and carries the closing text",
  { skip },
  async () => {
    const { createSettlementMessage } = await import(noticeModule);
    const cases = [
      ["completed", /finished/],
      ["error", /failed before it finished/],
      ["aborted", /was stopped before it finished/],
      ["evicted", /evicted/],
      ["held-expired", /held-expired/],
    ];
    for (const [stopReason, wording] of cases) {
      const message = createSettlementMessage("child-1", "child", {
        stopReason,
        output: [{ type: "text", text: "closing words" }],
      });
      assert.equal(message.source.kind, "subagent-settled");
      assert.equal(message.source.form, "notice");
      assert.equal(message.source.senderSessionId, "child-1");
      assert.equal(typeof message.source.summary, "string");
      assert.match(textOf(message), wording, `host notice lost the ${stopReason} wording`);
      assert.match(
        textOf(message),
        /Its closing message:\nclosing words/,
        `host notice lost ${stopReason} output`,
      );
    }

    const empty = createSettlementMessage("child-1", "child", {
      stopReason: "held-expired",
      output: [],
    });
    assert.match(textOf(empty), /It left no closing message\./);
  },
);
