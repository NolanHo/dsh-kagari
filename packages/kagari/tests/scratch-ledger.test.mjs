import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  closeScratchLedgers,
  collectScratch,
  fingerprint,
  recordScratch,
  settleScratch,
} from "../lib/plugins/bash/scratch-ledger.js";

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

test("preserves active rows owned by a live PID across open() while reclaiming dead PIDs and legacy rows", () => {
  const root = mkdtempSync(join(tmpdir(), "kagari-ledger-pids-"));
  try {
    const liveFile = join(root, "live.py");
    const deadFile = join(root, "dead.py");
    const legacyFile = join(root, "legacy.py");
    writeFileSync(liveFile, "print('live')\n");
    writeFileSync(deadFile, "print('dead')\n");
    writeFileSync(legacyFile, "print('legacy')\n");

    const oldTimestamp = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const liveFacts = fingerprint("print('live')\n");
    recordScratch(root, {
      executionId: "live-call",
      ownerSession: "session-live",
      language: "python",
      path: liveFile,
      bytes: liveFacts.bytes,
      digest: liveFacts.digest,
      now: oldTimestamp,
    });

    // Spawn a short-lived process and wait for exit to obtain a guaranteed dead PID.
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    assert.equal(exited.status, 0);
    const deadPid = exited.pid;
    assert.ok(typeof deadPid === "number" && deadPid > 0);

    // Close cached handles so we can inject dead-PID and owner_pid=0 rows directly, then force fresh open().
    closeScratchLedgers();

    const db = new DatabaseSync(join(root, "ledger.sqlite"));
    const deadFacts = fingerprint("print('dead')\n");
    const legacyFacts = fingerprint("print('legacy')\n");
    db.prepare(`
      INSERT INTO scratch (execution_id, owner_session, language, path, bytes, digest, created_at, last_used_at, active, owner_pid)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `).run(
      "dead-call",
      "session-dead",
      "python",
      deadFile,
      deadFacts.bytes,
      deadFacts.digest,
      oldTimestamp,
      oldTimestamp,
      deadPid,
    );
    db.prepare(`
      INSERT INTO scratch (execution_id, owner_session, language, path, bytes, digest, created_at, last_used_at, active, owner_pid)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0)
    `).run(
      "legacy-call",
      "session-legacy",
      "python",
      legacyFile,
      legacyFacts.bytes,
      legacyFacts.digest,
      oldTimestamp,
      oldTimestamp,
    );
    db.close();

    // Fresh open() via collectScratch must keep live-call active and reclaim dead-call + legacy-call.
    collectScratch(root);
    assert.equal(existsSync(liveFile), true, "live owner_pid row must survive another open()");
    assert.equal(existsSync(deadFile), false, "dead owner_pid row must be reclaimed");
    assert.equal(existsSync(legacyFile), false, "owner_pid=0 row must be reclaimed");

    closeScratchLedgers();
    const check = new DatabaseSync(join(root, "ledger.sqlite"));
    const remaining = check.prepare("SELECT execution_id, active, owner_pid FROM scratch").all();
    check.close();
    assert.deepEqual(
      remaining.map((row) => ({ ...row })),
      [{ execution_id: "live-call", active: 1, owner_pid: process.pid }],
    );
  } finally {
    closeScratchLedgers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("migrates pre-existing scratch tables lacking owner_pid and closes handles cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "kagari-ledger-migrate-"));
  try {
    const staleFile = join(root, "stale.py");
    writeFileSync(staleFile, "print('stale')\n");
    const oldTimestamp = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const facts = fingerprint("print('stale')\n");

    const db = new DatabaseSync(join(root, "ledger.sqlite"));
    db.exec(`
      CREATE TABLE scratch (
        execution_id TEXT PRIMARY KEY,
        owner_session TEXT NOT NULL,
        language TEXT NOT NULL,
        path TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        digest TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 0
      )
    `);
    db.prepare(`
      INSERT INTO scratch (execution_id, owner_session, language, path, bytes, digest, created_at, last_used_at, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      "stale-call",
      "session-old",
      "python",
      staleFile,
      facts.bytes,
      facts.digest,
      oldTimestamp,
      oldTimestamp,
    );
    db.close();

    collectScratch(root);
    assert.equal(existsSync(staleFile), false);

    // Calling closeScratchLedgers repeatedly is idempotent and allows clean re-open.
    closeScratchLedgers();
    closeScratchLedgers();
    const verify = new DatabaseSync(join(root, "ledger.sqlite"));
    const columns = verify.prepare("PRAGMA table_info(scratch)").all();
    verify.close();
    assert.ok(columns.some((col) => col.name === "owner_pid"));
  } finally {
    closeScratchLedgers();
    rmSync(root, { recursive: true, force: true });
  }
});
