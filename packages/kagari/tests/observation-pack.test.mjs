/**
 * Unit tests for `kagari-observation-pack` (24 KiB / 6 delayed content-addressed
 * archiver + O_NOFOLLOW `obs_recall` tool).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  apply,
  inject,
  name,
  ObservationPackStore,
} from "../lib/plugins/observation-pack/index.js";

test("ObservationPackStore archives content-addressed, recalls UTF-8 safely, and rejects symlinks via O_NOFOLLOW", () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-obspack-"));
  try {
    const store = new ObservationPackStore(dir);
    const payload = `${"你好世界-alpha-".repeat(200)}END`;
    const { id, totalBytes } = store.archive(payload);
    assert.equal(id.length, 24);
    assert.equal(totalBytes, Buffer.byteLength(payload, "utf8"));

    // Paged recall reconstructs exact UTF-8 string without splitting multi-byte chars.
    let offset = 0;
    let reconstructed = "";
    while (offset !== null) {
      const page = store.recall(id, offset, 512);
      reconstructed += page.text;
      offset = page.nextOffset;
    }
    assert.equal(reconstructed, payload);

    // Invalid ID fails loud.
    assert.throws(() => store.recall("../etc/passwd"), /invalid observation pack id/);

    // Symlink at valid hex ID is rejected via O_NOFOLLOW.
    const secretFile = join(dir, "secret.txt");
    writeFileSync(secretFile, "SECRET");
    const symlinkId = "a".repeat(24);
    symlinkSync(secretFile, join(dir, `${symlinkId}.txt`));
    assert.throws(() => store.recall(symlinkId));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("kagari-observation-pack registers obs_recall and toolResultPruner with delayed fullSends folding", async () => {
  assert.equal(name, "kagari-observation-pack");
  assert.deepEqual(inject, ["tools", "tokenMeter"]);

  const dir = mkdtempSync(join(tmpdir(), "kagari-obspack-plug-"));
  try {
    let registeredTool;
    let providedPruner;
    const ctx = {
      tools: {
        register(def) {
          registeredTool = def;
          return () => {};
        },
      },
      tokenMeter: {
        estimateMessage() {
          return 1000;
        },
      },
      provide(svc, val) {
        if (svc === "toolResultPruner") providedPruner = val;
        return () => {};
      },
      on() {
        return () => {};
      },
      effect(run) {
        const dispose = run();
        return () => dispose?.();
      },
    };

    apply(ctx, { archiveDir: dir, thresholdBytes: 1024, fullSends: 2 });
    assert.equal(registeredTool.name, "obs_recall");
    assert.equal(typeof providedPruner.pruneSession, "function");

    const bigText = "X".repeat(3000);
    const appended = [];
    const events = new Map([
      [1, { type: "assistant/message", seq: 1 }],
      [
        2,
        {
          type: "tool/result",
          seq: 2,
          data: { message: { content: [{ type: "text", text: bigText }] } },
        },
      ],
      [3, { type: "assistant/message", seq: 3 }],
      [4, { type: "assistant/message", seq: 4 }],
    ]);
    const session = {
      surface: { nodes: [1, 2, 3, 4] },
      eventAt: (seq) => events.get(seq),
      append(type, data, opts) {
        appended.push({ type, data, opts });
        return { seq: 10 + appended.length };
      },
    };

    // Step 1 output at latestStep=3 has age=2 >= fullSends=2 -> folded with obs_recall pointer.
    const res = providedPruner.pruneSession(session);
    assert.equal(res.pruned.length, 1);
    assert.equal(appended[0].type, "compaction/prune");
    assert.equal(appended[1].type, "tool/result");
    const foldedText = appended[1].data.message.content[0].text;
    assert.match(foldedText, /\[observation_pack id=([a-f0-9]{24})/);

    // Recall through registered `obs_recall` tool returns exact original text.
    const id = foldedText.match(/\[observation_pack id=([a-f0-9]{24})/)?.[1];
    const recalled = await registeredTool.execute({ id, offset: 0, limit: 16384 });
    assert.equal(recalled.text, bigText);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
