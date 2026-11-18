import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  collectScratch,
  fingerprint,
  recordScratch,
  settleScratch,
} from "../presets/kagari/plugins/runner/scratch-ledger.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "kagari-ledger-"));
  const file = join(root, "run.py");
  writeFileSync(file, "print(1)\n");
  const facts = fingerprint("print(1)\n");
  recordScratch(root, {
    executionId: "call-1",
    ownerSession: "session-1",
    language: "python",
    path: file,
    bytes: facts.bytes,
    digest: facts.digest,
    now: Date.now(),
  });
  return { root, file };
}

test("records, settles, and expires an inactive scratch file", () => {
  const { root, file } = fixture();
  settleScratch(root, "call-1");
  const db = new DatabaseSync(join(root, "ledger.sqlite"));
  db.prepare("UPDATE scratch SET last_used_at = ? WHERE execution_id = ?").run(
    Date.now() - 8 * 24 * 60 * 60 * 1000,
    "call-1",
  );
  db.close();
  collectScratch(root);
  assert.equal(existsSync(file), false);
  const check = new DatabaseSync(join(root, "ledger.sqlite"));
  assert.equal(check.prepare("SELECT COUNT(*) AS n FROM scratch").get().n, 0);
  check.close();
});

test("never reclaims an active execution", () => {
  const { root, file } = fixture();
  collectScratch(root);
  assert.equal(existsSync(file), true);
});

test("keeps separate roots in separate ledgers", () => {
  const left = fixture();
  const right = fixture();
  settleScratch(left.root, "call-1");
  settleScratch(right.root, "call-1");
  const db = new DatabaseSync(join(left.root, "ledger.sqlite"));
  db.prepare("UPDATE scratch SET last_used_at = ? WHERE execution_id = ?").run(
    Date.now() - 8 * 24 * 60 * 60 * 1000,
    "call-1",
  );
  db.close();
  collectScratch(left.root);
  assert.equal(existsSync(left.file), false);
  assert.equal(existsSync(right.file), true);
});

test("fingerprint is stable and content-addressed", () => {
  assert.deepEqual(fingerprint("a\n"), fingerprint("a\n"));
  assert.notEqual(fingerprint("a\n").digest, fingerprint("b\n").digest);
});
