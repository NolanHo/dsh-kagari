import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadPreset, loadRlPreset } from "../lib/preset.js";
import {
  EfficiencyLedger,
  EconomicCompactionController,
  FileMutationQueue,
  HARD_MAX_RECALL_BYTES,
  HARD_MAX_RECALL_LINES,
  HYBRID_PTC_SECTION_NAME,
  HYBRID_PTC_SECTION_ORDER,
  ObservationPackStore,
  RECEIPT_SCHEMA,
  applyActionFusion,
  applyEconomicCompact,
  applyEvidenceReducer,
  applyHybridPtc,
  applyObservationPack,
  evaluateCompaction,
  extractDeterministicReceipt,
  renderEditAndRunResult,
  renderRunCodeResult,
  sha256File,
  validateReceipt,
} from "../lib/plugins/sol-pi/index.js";

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function createMockContext({ cwd, admissionVerdict, shellRunner } = {}) {
  const tools = new Map();
  const listeners = new Map();
  const provided = new Map();
  const disposers = [];

  const ctx = {
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
      get(toolName) {
        return tools.get(toolName);
      },
    },
    workingDirectory: {
      async ensure() {
        return cwd ?? process.cwd();
      },
    },
    shellEnv: {
      collect() {
        return { KAGARI_TEST: "1" };
      },
    },
    shell: {
      resolve(request) {
        return { ...request, workdir: request.workdir ?? cwd ?? process.cwd() };
      },
      async execute(spec) {
        if (shellRunner) {
          return await shellRunner(spec);
        }
        return {
          exitCode: 0,
          signal: null,
          done: Promise.resolve(),
          observed: {
            stdout: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) },
            stderr: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) },
          },
          kill() {},
          async result() {
            return {
              exitCode: 0,
              signal: null,
              timedOut: false,
              aborted: false,
              timeoutMs: spec.timeoutMs,
              stdout: { text: "ok\n", truncated: false },
              stderr: { text: "", truncated: false },
            };
          },
        };
      },
    },
    kagariAdmission:
      admissionVerdict === undefined
        ? undefined
        : {
            judge(command) {
              return typeof admissionVerdict === "function"
                ? admissionVerdict(command)
                : admissionVerdict;
            },
          },
    get(serviceName) {
      if (serviceName === "kagariAdmission") {
        return admissionVerdict === undefined
          ? undefined
          : {
              judge(command) {
                return typeof admissionVerdict === "function"
                  ? admissionVerdict(command)
                  : admissionVerdict;
              },
            };
      }
      return provided.get(serviceName);
    },
    provide(serviceName, value) {
      provided.set(serviceName, value);
      return () => provided.delete(serviceName);
    },
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    effect(run) {
      const dispose = run();
      if (typeof dispose === "function") disposers.push(dispose);
      return () => {
        if (typeof dispose === "function") dispose();
      };
    },
  };

  return {
    ctx,
    tools,
    listeners,
    provided,
    dispose() {
      for (const fn of disposers.splice(0)) fn();
    },
    async firePostExecute(
      exec,
      result,
      baseDecision = { kind: "accept", content: result.content },
    ) {
      const chain = listeners.get("tools/post-execute") ?? [];
      let index = -1;
      const next = async () => {
        index += 1;
        const handler = chain[index];
        if (!handler) return baseDecision;
        return await handler(exec, result, next);
      };
      return await next();
    },
    fireDisposed(payload) {
      for (const fn of listeners.get("agent/disposed") ?? []) {
        fn(payload);
      }
    },
  };
}

function registerSimpleFsTools(tools, cwd) {
  const editCalls = [];
  tools.set("edit", {
    name: "edit",
    async execute(args) {
      editCalls.push(args);
      const abs = join(cwd, args.file_path);
      const current = await readFile(abs, "utf8");
      if (!current.includes(args.old_string)) {
        throw new Error(`old_string not found in ${args.file_path}`);
      }
      const next = args.replace_all
        ? current.split(args.old_string).join(args.new_string)
        : current.replace(args.old_string, args.new_string);
      await writeFile(abs, next, "utf8");
      return { content: [{ type: "text", text: `Updated ${args.file_path}` }] };
    },
  });
  tools.set("write", {
    name: "write",
    async execute(args) {
      const abs = join(cwd, args.file_path);
      await writeFile(abs, args.content, "utf8");
      return { content: [{ type: "text", text: `Wrote ${args.file_path}` }] };
    },
  });
  return { editCalls };
}

// ============================================================================
// 1. EfficiencyLedger
// ============================================================================

test("EfficiencyLedger persists JSONL entries with 0o600 permissions and aggregates summary", async (t) => {
  const dir = await makeTempDir(t, "kagari-ledger-");
  const ledgerPath = join(dir, "nested", "efficiency.jsonl");
  const ledger = new EfficiencyLedger({ path: ledgerPath, maxLineBytes: 512 });

  ledger.record({
    kind: "action_fusion",
    operation: "edit",
    filePath: "src/app.ts",
    command: "pnpm test",
    outcome: "succeeded",
    durationMs: 120,
    savedTurns: 1,
  });
  ledger.record({
    kind: "observation_pack",
    action: "archive",
    obsId: "obs_0123456789abcdef0123",
    toolName: "read",
    originalBytes: 20_000,
    packedBytes: 20_000,
    savedBytes: 0,
  });
  ledger.record({
    kind: "observation_pack",
    action: "dedup",
    obsId: "obs_0123456789abcdef0123",
    toolName: "read",
    originalBytes: 20_000,
    packedBytes: 0,
    savedBytes: 20_000,
  });
  ledger.record({
    kind: "evidence_reducer",
    status: "accepted",
    command: "pytest -q",
    originalBytes: 12_000,
    receiptBytes: 900,
    savedBytes: 11_100,
    quoteCount: 4,
  });
  ledger.record({
    kind: "economic_compact",
    decision: "compact",
    contextTokens: 80_000,
    savingTokens: 30_000,
    breakeven: 12.5,
    horizon: 20,
    carriedDebt: 0,
  });
  // Oversized command should be bounded to <= maxLineBytes.
  ledger.record({
    kind: "action_fusion",
    operation: "write",
    filePath: "src/long.ts",
    command: `pytest ${"x".repeat(2000)}`,
    outcome: "failed",
    durationMs: 50,
    savedTurns: 1,
  });

  const fileStat = await stat(ledgerPath);
  assert.equal(fileStat.mode & 0o777, 0o600);

  const lines = (await readFile(ledgerPath, "utf8")).trim().split("\n");
  assert.equal(lines.length, 6);
  for (const line of lines) {
    assert.ok(Buffer.byteLength(line, "utf8") + 1 <= 512);
    const parsed = JSON.parse(line);
    assert.equal(typeof parsed.timestamp, "string");
  }

  const summary = ledger.summary();
  assert.equal(summary.totalEntries, 6);
  assert.equal(summary.actionFusion.total, 2);
  assert.equal(summary.actionFusion.succeeded, 1);
  assert.equal(summary.actionFusion.failed, 1);
  assert.equal(summary.actionFusion.savedTurns, 2);
  assert.equal(summary.observationPack.archived, 1);
  assert.equal(summary.observationPack.deduped, 1);
  assert.equal(summary.observationPack.savedBytes, 20_000);
  assert.equal(summary.evidenceReducer.accepted, 1);
  assert.equal(summary.evidenceReducer.savedBytes, 11_100);
  assert.equal(summary.evidenceReducer.totalQuotes, 4);
  assert.equal(summary.economicCompact.compact, 1);
  assert.equal(summary.economicCompact.totalSavingTokens, 30_000);
});

test("EfficiencyLedger fails open on unwritable path and honors enabled: false", async (t) => {
  const dir = await makeTempDir(t, "kagari-ledger-failopen-");
  const blockingFile = join(dir, "not-a-dir");
  await writeFile(blockingFile, "occupied", "utf8");

  const unwritable = new EfficiencyLedger({ path: join(blockingFile, "ledger.jsonl") });
  assert.doesNotThrow(() => {
    unwritable.record({
      kind: "economic_compact",
      decision: "defer",
      contextTokens: 10_000,
      savingTokens: 2_000,
      breakeven: 15,
      horizon: 5,
      carriedDebt: 0,
    });
  });
  assert.equal(unwritable.summary().totalEntries, 1);

  const disabled = new EfficiencyLedger({ enabled: false });
  disabled.record({
    kind: "economic_compact",
    decision: "defer",
    contextTokens: 10_000,
    savingTokens: 2_000,
    breakeven: 15,
    horizon: 5,
    carriedDebt: 0,
  });
  assert.equal(disabled.summary().totalEntries, 0);
});

// ============================================================================
// 2. Action Fusion
// ============================================================================

test("Action Fusion happy path delegates clean edit args, runs then_run, and records savedTurns", async (t) => {
  const cwd = await makeTempDir(t, "kagari-af-happy-");
  await writeFile(join(cwd, "counter.js"), "export const value = 1;\n", "utf8");

  const ledger = new EfficiencyLedger();
  const capturedSpecs = [];
  const h = createMockContext({
    cwd,
    shellRunner: async (spec) => {
      capturedSpecs.push(spec);
      return {
        exitCode: 0,
        signal: null,
        done: Promise.resolve(),
        observed: {
          stdout: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) },
        },
        kill() {},
        async result() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            timeoutMs: spec.timeoutMs,
            stdout: { text: "3 tests passed\n", truncated: false },
            stderr: { text: "", truncated: false },
          };
        },
      };
    },
  });
  const { editCalls } = registerSimpleFsTools(h.tools, cwd);
  applyActionFusion(h.ctx, { ledger });

  const editAndRun = h.tools.get("edit_and_run");
  assert.ok(editAndRun);

  const result = await editAndRun.execute(
    {
      operation: "edit",
      file_path: "counter.js",
      old_string: "value = 1",
      new_string: "value = 42",
      then_run: { command: "node --test", timeout_ms: 999_999 },
    },
    { agent: { id: "agent-1" } },
  );

  assert.equal(result.mutationOk, true);
  assert.equal(result.thenRun.status, "succeeded");
  assert.equal(result.thenRun.exitCode, 0);
  // Underlying edit tool must receive strictly its own schema properties (no then_run/operation).
  assert.deepEqual(editCalls, [
    { file_path: "counter.js", old_string: "value = 1", new_string: "value = 42" },
  ]);
  // Timeout is hard-capped at 120_000 ms.
  assert.equal(capturedSpecs[0].timeoutMs, 120_000);
  assert.equal(await readFile(join(cwd, "counter.js"), "utf8"), "export const value = 42;\n");

  const rendered = renderEditAndRunResult(result);
  assert.match(rendered, /Updated counter\.js/);
  assert.match(rendered, /\[then_run:succeeded\]/);
  assert.match(rendered, /3 tests passed/);

  assert.equal(ledger.summary().actionFusion.succeeded, 1);
  assert.equal(ledger.summary().actionFusion.savedTurns, 1);
});

test("Action Fusion keeps edit on non-zero command exit and reports exit code", async (t) => {
  const cwd = await makeTempDir(t, "kagari-af-fail-");
  await writeFile(join(cwd, "app.js"), "const x = 1;\n", "utf8");

  const ledger = new EfficiencyLedger();
  const h = createMockContext({
    cwd,
    shellRunner: async (spec) => ({
      exitCode: 2,
      signal: null,
      done: Promise.resolve(),
      observed: {
        stdout: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) },
        stderr: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) },
      },
      kill() {},
      async result() {
        return {
          exitCode: 2,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: spec.timeoutMs,
          stdout: { text: "FAIL app.test.js\n", truncated: false },
          stderr: { text: "AssertionError: expected 2\n", truncated: false },
        };
      },
    }),
  });
  registerSimpleFsTools(h.tools, cwd);
  applyActionFusion(h.ctx, { ledger });

  const result = await h.tools.get("edit_and_run").execute(
    {
      operation: "edit",
      file_path: "app.js",
      old_string: "x = 1",
      new_string: "x = 3",
      then_run: { command: "pnpm test" },
    },
    { agent: { id: "agent-1" } },
  );

  assert.equal(result.mutationOk, true);
  assert.equal(result.thenRun.status, "failed");
  assert.equal(result.thenRun.exitCode, 2);
  // Edit is kept on disk despite command failure.
  assert.equal(await readFile(join(cwd, "app.js"), "utf8"), "const x = 3;\n");
  const rendered = renderEditAndRunResult(result);
  assert.match(rendered, /\[then_run:failed\]/);
  assert.match(rendered, /\[exit code: 2\]/);
  assert.equal(ledger.summary().actionFusion.failed, 1);
  assert.equal(ledger.summary().actionFusion.savedTurns, 1);
});

test("Action Fusion skips then_run when mutation throws or returns isError", async (t) => {
  const cwd = await makeTempDir(t, "kagari-af-muterr-");
  await writeFile(join(cwd, "a.js"), "hello\n", "utf8");

  let shellCalled = 0;
  const ledger = new EfficiencyLedger();
  const h = createMockContext({
    cwd,
    shellRunner: async () => {
      shellCalled += 1;
      throw new Error("should never run");
    },
  });
  registerSimpleFsTools(h.tools, cwd);
  // Add an apply_patch tool that returns an `isError: true` result instead of throwing.
  h.tools.set("apply_patch", {
    name: "apply_patch",
    async execute() {
      return { isError: true, content: [{ type: "text", text: "patch hunk rejected" }] };
    },
  });
  applyActionFusion(h.ctx, { ledger });

  const editAndRun = h.tools.get("edit_and_run");

  const thrownRes = await editAndRun.execute(
    {
      operation: "edit",
      file_path: "a.js",
      old_string: "DOES_NOT_EXIST",
      new_string: "world",
      then_run: { command: "pnpm test" },
    },
    { agent: { id: "agent-1" } },
  );
  assert.equal(thrownRes.mutationOk, false);
  assert.equal(thrownRes.thenRun.status, "skipped");
  assert.match(renderEditAndRunResult(thrownRes), /\[then_run:skipped: mutation failed\]/);

  const isErrRes = await editAndRun.execute(
    {
      operation: "apply_patch",
      input: "*** Begin Patch\n*** Update File: a.js\n@@\n-nope\n+yes\n*** End Patch\n",
      then_run: { command: "pnpm test" },
    },
    { agent: { id: "agent-1" } },
  );
  assert.equal(isErrRes.mutationOk, false);
  assert.equal(isErrRes.thenRun.status, "skipped");
  assert.match(renderEditAndRunResult(isErrRes), /\[then_run:skipped: mutation failed\]/);

  assert.equal(shellCalled, 0);
  assert.equal(ledger.summary().actionFusion.skipped, 2);
  assert.equal(ledger.summary().actionFusion.savedTurns, 0);
});

test("Action Fusion enforces kagariAdmission forbidden and held policies while keeping mutation", async (t) => {
  const cwd = await makeTempDir(t, "kagari-af-admission-");
  await writeFile(join(cwd, "file.txt"), "before\n", "utf8");

  let shellCalled = 0;
  const ledger = new EfficiencyLedger();
  const h = createMockContext({
    cwd,
    admissionVerdict: (cmd) =>
      cmd.includes("rm -rf")
        ? { policy: "forbidden", id: "no-destructive-rm", reason: "recursive delete is blocked" }
        : { policy: "held", id: "confirm-deploy", reason: "requires manual approval" },
    shellRunner: async () => {
      shellCalled += 1;
      throw new Error("should not execute");
    },
  });
  registerSimpleFsTools(h.tools, cwd);
  applyActionFusion(h.ctx, { ledger });

  const editAndRun = h.tools.get("edit_and_run");

  const forbiddenRes = await editAndRun.execute(
    {
      operation: "write",
      file_path: "file.txt",
      content: "after-forbidden\n",
      then_run: { command: "rm -rf build" },
    },
    { agent: { id: "agent-1" } },
  );
  assert.equal(forbiddenRes.mutationOk, true);
  assert.equal(forbiddenRes.thenRun.status, "skipped");
  assert.equal(await readFile(join(cwd, "file.txt"), "utf8"), "after-forbidden\n");
  assert.match(
    renderEditAndRunResult(forbiddenRes),
    /\[then_run:skipped: admission forbidden \(no-destructive-rm\): recursive delete is blocked\]/,
  );

  const heldRes = await editAndRun.execute(
    {
      operation: "write",
      file_path: "file.txt",
      content: "after-held\n",
      then_run: { command: "deploy --prod" },
    },
    { agent: { id: "agent-1" } },
  );
  assert.equal(heldRes.mutationOk, true);
  assert.equal(heldRes.thenRun.status, "skipped");
  assert.equal(await readFile(join(cwd, "file.txt"), "utf8"), "after-held\n");
  assert.match(
    renderEditAndRunResult(heldRes),
    /\[then_run:skipped: admission held \(confirm-deploy\): requires manual approval\]/,
  );
  assert.equal(shellCalled, 0);
});

test("Action Fusion detects concurrent external modification via SHA-256 and skips then_run", async (t) => {
  const cwd = await makeTempDir(t, "kagari-af-sha-");
  const target = join(cwd, "target.txt");
  await writeFile(target, "v1\n", "utf8");

  let shellCalled = 0;
  const ledger = new EfficiencyLedger();
  const h = createMockContext({
    cwd,
    shellRunner: async () => {
      shellCalled += 1;
      throw new Error("should not execute");
    },
  });
  registerSimpleFsTools(h.tools, cwd);
  applyActionFusion(h.ctx, {
    ledger,
    yieldForInterference: async () => {
      // Simulate an external process overwriting the file during the macrotask yield.
      await writeFile(target, "externally-tampered\n", "utf8");
    },
  });

  const result = await h.tools.get("edit_and_run").execute(
    {
      operation: "edit",
      file_path: "target.txt",
      old_string: "v1",
      new_string: "v2",
      then_run: { command: "pnpm test" },
    },
    { agent: { id: "agent-1" } },
  );

  assert.equal(result.mutationOk, true);
  assert.equal(result.thenRun.status, "skipped");
  assert.match(
    renderEditAndRunResult(result),
    /\[then_run:skipped: concurrent external modification detected\]/,
  );
  assert.equal(shellCalled, 0);
  assert.equal(typeof (await sha256File(target)), "string");
});

test("FileMutationQueue serializes concurrent calls targeting the same realpath via symlink alias", async (t) => {
  const dir = await makeTempDir(t, "kagari-af-queue-");
  const realFile = join(dir, "real.txt");
  const aliasFile = join(dir, "alias.txt");
  await writeFile(realFile, "init", "utf8");
  await symlink(realFile, aliasFile);

  const queue = new FileMutationQueue();
  const order = [];

  await Promise.all([
    queue.enqueue(realFile, async () => {
      order.push("start-1");
      await new Promise((r) => setTimeout(r, 30));
      order.push("end-1");
    }),
    queue.enqueue(aliasFile, async () => {
      order.push("start-2");
      order.push("end-2");
    }),
  ]);

  assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
});

// ============================================================================
// 3. ObservationPack
// ============================================================================

test("ObservationPack archives >10KB, deduplicates identical content, and skips receipts", async (t) => {
  const archiveDir = await makeTempDir(t, "kagari-obs-");
  const ledger = new EfficiencyLedger();
  const store = new ObservationPackStore({ archiveDir, ledger });

  // Below threshold -> skipped.
  assert.equal(await store.archiveText("read", "tiny content"), undefined);

  // Evidence receipts -> skipped even when >10KB.
  const largeReceipt = `${RECEIPT_SCHEMA}\nstatus=failure\n${"line\n".repeat(3000)}`;
  assert.equal(await store.archiveText("bash", largeReceipt), undefined);
  const solPiReceipt = `sol_pi_evidence_receipt_v1\nstatus=failure\n${"line\n".repeat(3000)}`;
  assert.equal(await store.archiveText("bash", solPiReceipt), undefined);

  // Large content (>10KB) -> archived on first call, deduped on second call.
  const largeLines =
    Array.from(
      { length: 400 },
      (_, i) => `line-${String(i).padStart(4, "0")}: ${"abcdefghij".repeat(3)}`,
    ).join("\n") + "\n";
  assert.ok(Buffer.byteLength(largeLines, "utf8") > 10_240);

  const first = await store.archiveText("read", largeLines);
  assert.ok(first);
  assert.match(first.id, /^obs_[a-f0-9]{20}$/);
  assert.equal(first.deduped, false);
  assert.equal(first.lines, 400);

  const second = await store.archiveText("bash", largeLines);
  assert.ok(second);
  assert.equal(second.id, first.id);
  assert.equal(second.deduped, true);

  const placeholder = store.buildPlaceholder(first, largeLines, "read");
  assert.ok(placeholder.includes(`id=${first.id}`));
  assert.ok(placeholder.includes(`obs_recall({ id: "${first.id}", offset: 0 })`));
  assert.ok(placeholder.includes("line-0000:"));
  assert.ok(placeholder.includes("line-0399:"));
  assert.ok(Buffer.byteLength(placeholder, "utf8") < first.bytes);

  const summary = ledger.summary();
  assert.equal(summary.observationPack.archived, 1);
  assert.equal(summary.observationPack.deduped, 1);
  assert.equal(summary.observationPack.packed, 1);
});

test("ObservationPack obs_recall paginates multi-byte UTF-8 losslessly and enforces hard caps", async (t) => {
  const archiveDir = await makeTempDir(t, "kagari-obs-recall-");
  const store = new ObservationPackStore({ archiveDir, thresholdBytes: 100 });

  // Mix of 1-byte ASCII, 3-byte CJK, and 4-byte emoji across 500 lines (>25 KiB).
  const original = Array.from(
    { length: 500 },
    (_, i) => `row-${i}: 中文测试🚀数据校验-${"甲乙丙丁".repeat(4)}\n`,
  ).join("");
  const totalBytes = Buffer.byteLength(original, "utf8");
  assert.ok(totalBytes > HARD_MAX_RECALL_BYTES);

  const archived = await store.archiveText("read", original);
  assert.ok(archived);

  // Request more than hard caps (e.g., 100 KiB and 1000 lines) -> must be clamped.
  const firstPage = await store.recall(archived.id, 0, 100_000, 1_000);
  assert.ok(Buffer.byteLength(firstPage.content, "utf8") <= HARD_MAX_RECALL_BYTES);
  const firstPageLines =
    firstPage.content.split("\n").length - (firstPage.content.endsWith("\n") ? 1 : 0);
  assert.ok(firstPageLines <= HARD_MAX_RECALL_LINES);
  assert.equal(firstPage.eof, false);

  // Paginate with small tricky odd byte size (17 bytes) to force cuts mid-CJK and mid-emoji!
  let offset = 0;
  let reconstructed = "";
  let pages = 0;
  while (true) {
    const page = await store.recall(archived.id, offset, 17, 100);
    assert.ok(
      !page.content.includes("\uFFFD"),
      `Found corrupted UTF-8 replacement char at offset ${offset}`,
    );
    reconstructed += page.content;
    pages += 1;
    if (page.eof) break;
    assert.ok(page.nextOffset > offset, "nextOffset must advance strictly");
    offset = page.nextOffset;
  }

  assert.ok(pages > 100);
  assert.equal(reconstructed, original);

  // Invalid / traversal IDs rejected.
  await assert.rejects(() => store.recall("../etc/passwd", 0), /invalid observation id/);
  await assert.rejects(() => store.recall("obs_00000000000000000000", 0), /unknown observation id/);
});

test("ObservationPack plugin provides service, attaches meta.observationPackId without mutating first send, enforces fullSends=2, and cleans up on agent/disposed", async (t) => {
  const archiveDir = await makeTempDir(t, "kagari-obs-plugin-");
  const h = createMockContext({ cwd: archiveDir });
  applyObservationPack(h.ctx, { archiveDir, thresholdBytes: 1024, fullSends: 2 });

  const store = h.provided.get("kagariObservationPack");
  assert.ok(store);
  assert.ok(h.tools.get("obs_recall"));

  const payload = "A".repeat(2048);
  const result = { content: [{ type: "text", text: payload }], meta: {} };
  const exec = {
    name: "read",
    callId: "call-1",
    agent: { id: "agent-1", session: { header: { id: "sess-1" } } },
  };

  const decision = await h.firePostExecute(exec, result);
  // Must NOT mutate first-send content!
  assert.equal(decision.content[0].text, payload);
  assert.match(result.meta.observationPackId, /^obs_[a-f0-9]{20}$/);

  // fullSends = 2 lifecycle.
  assert.equal(store.shouldPack("sess-1", "call-1"), false);
  store.recordSend("sess-1", "call-1");
  assert.equal(store.shouldPack("sess-1", "call-1"), false);
  store.recordSend("sess-1", "call-1");
  assert.equal(store.shouldPack("sess-1", "call-1"), true);

  // obs_recall tool returns exact content.
  const recalled = await h.tools.get("obs_recall").execute({
    id: result.meta.observationPackId,
    offset: 0,
  });
  assert.equal(recalled.content, payload);
  assert.equal(recalled.eof, true);

  // agent/disposed clears session state.
  h.fireDisposed({ agent: { id: "agent-1", session: { header: { id: "sess-1" } } } });
  assert.equal(store.getSendCount("sess-1", "call-1"), 0);
  assert.equal(store.getArchived("sess-1", "call-1"), undefined);
});

// ============================================================================
// 4. Evidence-Preserving Reducer
// ============================================================================

test("Evidence Reducer deterministically extracts verbatim pytest and cargo failure logs with strict shrink", async (t) => {
  const archiveDir = await makeTempDir(t, "kagari-reducer-det-");
  const ledger = new EfficiencyLedger();
  const h = createMockContext({ cwd: archiveDir });
  applyEvidenceReducer(h.ctx, { archiveDir, ledger, minBytes: 2048 });

  const pytestNoise = Array.from(
    { length: 120 },
    (_, i) => `tests/test_ok_${i}.py::test_pass_${i} PASSED`,
  ).join("\n");
  const pytestLog = [
    "============================= test session starts ==============================",
    pytestNoise,
    "__________________________________ test_math ___________________________________",
    "Traceback (most recent call last):",
    '  File "tests/test_math.py", line 14, in test_math',
    "    assert add(2, 2) == 5",
    "AssertionError: assert 4 == 5",
    "FAILED tests/test_math.py::test_math - AssertionError: assert 4 == 5",
    "========================= 1 failed, 120 passed in 1.24s ========================",
  ].join("\n");
  assert.ok(Buffer.byteLength(pytestLog, "utf8") > 2048);

  const pytestDecision = await h.firePostExecute(
    { name: "bash", arguments: { command: "pytest -v tests/" } },
    { isError: true, content: [{ type: "text", text: pytestLog }], value: { exitCode: 1 } },
  );
  const pytestReceiptText = pytestDecision.content[0].text;
  assert.ok(pytestReceiptText.startsWith(RECEIPT_SCHEMA));
  assert.ok(pytestReceiptText.includes("status=failure"));
  assert.ok(pytestReceiptText.includes("source_artifact="));
  assert.ok(pytestReceiptText.includes("AssertionError: assert 4 == 5"));
  assert.ok(
    Buffer.byteLength(pytestReceiptText, "utf8") < Buffer.byteLength(pytestLog, "utf8"),
    "Receipt must be strictly smaller than raw pytest log",
  );

  // Verify deterministic receipt directly: every quote is an exact substring of rawText.
  const directPytest = extractDeterministicReceipt(pytestLog, true, "0".repeat(64));
  assert.ok(directPytest.evidence.length > 0);
  for (const item of directPytest.evidence) {
    assert.ok(pytestLog.includes(item.quote), `Quote not verbatim substring: ${item.quote}`);
  }

  // Cargo test failure log through `edit_and_run` (must preserve mutation prefix!).
  const cargoNoise = Array.from(
    { length: 100 },
    (_, i) => `   Compiling crate_dep_${i} v0.1.0`,
  ).join("\n");
  const cargoLog = [
    cargoNoise,
    "error[E0308]: mismatched types",
    "  --> src/lib.rs:42:12",
    "   | expected `u32`, found `&str`",
    "warning: unused variable: `tmp`",
    "test result: FAILED. 12 passed; 1 failed; 0 ignored",
  ].join("\n");
  const fusedText = `Updated src/lib.rs\n[then_run:failed]\n${cargoLog}`;

  const cargoDecision = await h.firePostExecute(
    { name: "edit_and_run", arguments: { then_run: { command: "cargo test --workspace" } } },
    {
      isError: false,
      content: [{ type: "text", text: fusedText }],
      value: { thenRun: { status: "failed", exitCode: 101 } },
    },
  );
  const cargoReplaced = cargoDecision.content[0].text;
  assert.ok(cargoReplaced.startsWith("Updated src/lib.rs\n[then_run:failed]\n"));
  assert.ok(cargoReplaced.includes(RECEIPT_SCHEMA));
  assert.ok(cargoReplaced.includes("error[E0308]: mismatched types"));
  assert.ok(Buffer.byteLength(cargoReplaced, "utf8") < Buffer.byteLength(fusedText, "utf8"));

  assert.equal(ledger.summary().evidenceReducer.accepted, 2);
});

test("Evidence Reducer LLM mode rejects hallucinated quotes and missing failure evidence, failing open", async (t) => {
  const archiveDir = await makeTempDir(t, "kagari-reducer-llm-");
  const ledger = new EfficiencyLedger();

  const rawLog = [
    ...Array.from({ length: 120 }, (_, i) => `ok test_case_${i}`),
    "error TS2322: Type 'string' is not assignable to type 'number'.",
    "Found 1 error in src/index.ts:12",
  ].join("\n");

  // Case 1: LLM hallucinates/paraphrases a quote -> rejected as `unverifiable-quote`, fails open.
  let nextResponse = "";
  const h = createMockContext({ cwd: archiveDir });
  applyEvidenceReducer(h.ctx, {
    archiveDir,
    ledger,
    mode: "llm",
    minBytes: 1024,
    reduceFn: async (prompt) => {
      const shaMatch = prompt.match(/source_sha256 must equal "([a-f0-9]{64})"/);
      assert.ok(shaMatch);
      return nextResponse.replace("__SHA__", shaMatch[1]);
    },
  });

  nextResponse = JSON.stringify({
    schema: RECEIPT_SCHEMA,
    source_sha256: "__SHA__",
    status: "failure",
    uncertain: false,
    evidence: [
      { kind: "failure", quote: "Type string cannot be assigned to number (paraphrased!)" },
    ],
  });

  const hallucinatedDecision = await h.firePostExecute(
    { name: "bash", arguments: { command: "tsc --noEmit" } },
    { isError: true, content: [{ type: "text", text: rawLog }], value: { exitCode: 2 } },
  );
  assert.equal(hallucinatedDecision.content[0].text, rawLog);
  assert.equal(ledger.entries().at(-1)?.status, "fallback");
  assert.equal(ledger.entries().at(-1)?.reason, "unverifiable-quote");

  // Case 2: LLM omits failure evidence on failing log -> rejected as `missing-failure-evidence`, fails open.
  nextResponse = JSON.stringify({
    schema: RECEIPT_SCHEMA,
    source_sha256: "__SHA__",
    status: "failure",
    uncertain: false,
    evidence: [{ kind: "summary", quote: "ok test_case_0" }],
  });

  const missingFailDecision = await h.firePostExecute(
    { name: "bash", arguments: { command: "tsc --noEmit" } },
    { isError: true, content: [{ type: "text", text: rawLog }], value: { exitCode: 2 } },
  );
  assert.equal(missingFailDecision.content[0].text, rawLog);
  assert.equal(ledger.entries().at(-1)?.status, "fallback");
  assert.equal(ledger.entries().at(-1)?.reason, "missing-failure-evidence");

  // Direct validateReceipt unit check for strict shrink invariant (`receipt-not-smaller`).
  const tinyLog = "error: boom";
  const tinySha = createHash("sha256").update(tinyLog, "utf8").digest("hex");
  const tinyReceipt = extractDeterministicReceipt(tinyLog, true, tinySha);
  const shrinkCheck = validateReceipt(tinyLog, tinyReceipt, true);
  assert.equal(shrinkCheck.ok, false);
  assert.equal(shrinkCheck.reason, "receipt-not-smaller");
});

test("Evidence Reducer skips logs containing secrets without reducing", async (t) => {
  const archiveDir = await makeTempDir(t, "kagari-reducer-secret-");
  const ledger = new EfficiencyLedger();
  const h = createMockContext({ cwd: archiveDir });
  applyEvidenceReducer(h.ctx, { archiveDir, ledger, minBytes: 512 });

  const syntheticSecret = ["AKIA", "0123456789ABCDEF"].join("");
  const secretLog = `${"passed test line\n".repeat(60)}ENV_DUMP=${syntheticSecret}\nFAILED tests/auth.py::test_login\n`;

  const decision = await h.firePostExecute(
    { name: "bash", arguments: { command: "pytest tests/auth.py" } },
    { isError: true, content: [{ type: "text", text: secretLog }], value: { exitCode: 1 } },
  );

  assert.equal(decision.content[0].text, secretLog);
  assert.equal(ledger.entries().at(-1)?.status, "skipped");
  assert.equal(ledger.entries().at(-1)?.reason, "likely-secret");
});

// ============================================================================
// 5. Economic Compaction Gate
// ============================================================================

test("Economic Compaction Gate blocks compaction storm during cooldown and high cache debt, allows profitable compaction, and enforces window_override", () => {
  const ledger = new EfficiencyLedger();
  const controller = new EconomicCompactionController({ ledger });
  const sessionId = "sess-econ-1";

  // 1. High cache rewrite debt vs short horizon -> deferred_economic.
  // contextTokens=100_000, archive=11_000, memo=1_000 => saving=10_000, post=90_000,
  // newDebt = 90_000 * 11.5 = 1_035_000 => breakeven = 103.5 > effectiveHorizon(10 * 2 = 20).
  const unprofitable = controller.evaluate(sessionId, {
    contextTokens: 100_000,
    contextWindow: 200_000,
    archiveTokens: 11_000,
    remainingStepsEstimate: 10,
  });
  assert.equal(unprofitable.shouldCompact, false);
  assert.equal(unprofitable.decision, "defer");
  assert.equal(unprofitable.reason, "deferred_economic");
  assert.ok(unprofitable.breakeven !== null && unprofitable.breakeven > 100);

  // 2. Economically profitable first compaction:
  // contextTokens=100_000, archive=81_000, memo=1_000 => saving=80_000, post=20_000,
  // newDebt = 20_000 * 11.5 = 230_000 => breakeven = 2.875 <= effectiveHorizon(10 * 2 = 20).
  const profitable = controller.evaluate(sessionId, {
    contextTokens: 100_000,
    contextWindow: 200_000,
    archiveTokens: 81_000,
    remainingStepsEstimate: 10,
  });
  assert.equal(profitable.shouldCompact, true);
  assert.equal(profitable.decision, "compact");
  assert.equal(profitable.reason, "economic");
  controller.recordCompaction(sessionId, profitable.savingTokens, profitable.newDebtTokens);

  // 3. Cooldown active right after compaction (requestsSinceLastCompaction = 0 < 3).
  const duringCooldown = controller.evaluate(sessionId, {
    contextTokens: 60_000,
    contextWindow: 200_000,
    archiveTokens: 50_000,
    remainingStepsEstimate: 50,
  });
  assert.equal(duringCooldown.shouldCompact, false);
  assert.equal(duringCooldown.decision, "defer");
  assert.equal(duringCooldown.reason, "cooldown");

  // 4. Window protection override MUST bypass cooldown when contextTokens >= contextWindow - reserveTokens!
  const windowOverride = controller.evaluate(sessionId, {
    contextTokens: 185_000,
    contextWindow: 200_000,
    archiveTokens: 20_000,
    remainingStepsEstimate: 1,
  });
  assert.equal(windowOverride.shouldCompact, true);
  assert.equal(windowOverride.decision, "window_override");
  assert.equal(windowOverride.reason, "window_protection");

  // 5. Advance 3 requests -> cooldown clears AND carried debt is repaid each step!
  const debtBefore = controller.getState(sessionId).carriedDebtTokens;
  assert.equal(debtBefore, 230_000);
  controller.recordRequest(sessionId, 30_000);
  assert.equal(controller.getState(sessionId).carriedDebtTokens, 150_000);
  controller.recordRequest(sessionId, 40_000);
  assert.equal(controller.getState(sessionId).carriedDebtTokens, 70_000);
  controller.recordRequest(sessionId, 50_000);
  // 70_000 - 80_000 clamps to 0 and resets repayment rate to 0.
  assert.equal(controller.getState(sessionId).carriedDebtTokens, 0);
  assert.equal(controller.getState(sessionId).cacheDebtRepaymentTokens, 0);
  assert.equal(controller.getState(sessionId).requestsSinceLastCompaction, 3);

  // Verify subsequent compaction margin (1.5x) via pure evaluateCompaction.
  const marginBlocked = evaluateCompaction(
    {
      priorCompactionCount: 1,
      requestsSinceLastCompaction: 5,
      carriedDebtTokens: 0,
      cacheDebtRepaymentTokens: 0,
      lastContextTokens: null,
      positiveContextDeltaSum: 0,
      positiveContextDeltaCount: 0,
    },
    {
      contextTokens: 100_000,
      contextWindow: 200_000,
      archiveTokens: 70_000,
      remainingStepsEstimate: 6, // breakeven = (31_000*11.5)/69_000 = 5.166 <= 6, but 5.166 * 1.5 = 7.75 > 6
    },
  );
  assert.equal(marginBlocked.shouldCompact, false);
  assert.equal(marginBlocked.reason, "deferred_subsequent_margin");

  // Verify carried-debt gate (`deferred_carried_debt`) when individual breakeven passes margin
  // but combined (carriedDebt + newDebt) / (repayment + saving) exceeds horizon.
  const debtBlocked = evaluateCompaction(
    {
      priorCompactionCount: 1,
      requestsSinceLastCompaction: 5,
      carriedDebtTokens: 500_000,
      cacheDebtRepaymentTokens: 10_000,
      lastContextTokens: null,
      positiveContextDeltaSum: 0,
      positiveContextDeltaCount: 0,
    },
    {
      contextTokens: 100_000,
      contextWindow: 200_000,
      archiveTokens: 81_000,
      remainingStepsEstimate: 6, // breakeven=2.875 (*1.5=4.31 <= 6), combined=(730k/90k)=8.11 > 6
    },
  );
  assert.equal(debtBlocked.shouldCompact, false);
  assert.equal(debtBlocked.reason, "deferred_carried_debt");

  const summary = ledger.summary();
  assert.equal(summary.economicCompact.compact, 1);
  assert.equal(summary.economicCompact.defer, 2);
  assert.equal(summary.economicCompact.windowOverride, 1);
});

test("Economic Compaction plugin provides kagariEconomicCompact and resets session on agent/disposed", () => {
  const h = createMockContext();
  applyEconomicCompact(h.ctx, {});
  const controller = h.provided.get("kagariEconomicCompact");
  assert.ok(controller);

  controller.recordCompaction("sess-z", 10_000, 50_000);
  assert.equal(controller.getState("sess-z").priorCompactionCount, 1);

  h.fireDisposed({ agent: { id: "agent-z", session: { header: { id: "sess-z" } } } });
  assert.equal(controller.getState("sess-z").priorCompactionCount, 0);
  assert.equal(controller.getState("sess-z").carriedDebtTokens, 0);
});

// ============================================================================
// 6. Hybrid PTC (`kagari-hybrid-ptc` / `run_code`)
// ============================================================================

function attachMockSystemPrompt(h) {
  const sections = new Map();
  const systemPrompt = {
    section(def) {
      sections.set(def.name, def);
      return () => sections.delete(def.name);
    },
  };
  h.provided.set("systemPrompt", systemPrompt);
  return { sections, systemPrompt };
}

function findPresetRow(rows, id) {
  for (const row of rows) {
    if (row.id === id) return row;
    if (Array.isArray(row.config)) {
      const nested = findPresetRow(row.config, id);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

test("Hybrid PTC with enabled: false (or omitted) registers zero tools and zero prompt sections", () => {
  const h1 = createMockContext();
  const prompt1 = attachMockSystemPrompt(h1);
  applyHybridPtc(h1.ctx);
  assert.equal(h1.tools.has("run_code"), false);
  assert.equal(prompt1.sections.size, 0);

  const h2 = createMockContext();
  const prompt2 = attachMockSystemPrompt(h2);
  applyHybridPtc(h2.ctx, { enabled: false });
  assert.equal(h2.tools.has("run_code"), false);
  assert.equal(prompt2.sections.size, 0);
});

test("Hybrid PTC runs Promise.all([tools.read, tools.grep]) concurrently, tracks parallelPeak >= 2, captures inspect/console output, and disposes cleanly", async () => {
  const ledger = new EfficiencyLedger();
  const h = createMockContext();
  const { sections } = attachMockSystemPrompt(h);

  let active = 0;
  let observedPeak = 0;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  h.tools.set("read", {
    name: "read",
    output: {
      render: (_args, val) => [{ type: "text", text: `READ:${val.path}:${val.body}` }],
    },
    async execute(args) {
      active += 1;
      observedPeak = Math.max(observedPeak, active);
      await delay(30);
      active -= 1;
      return { path: args.file_path, body: "alpha\nbeta" };
    },
  });

  h.tools.set("grep", {
    name: "grep",
    async execute(args) {
      active += 1;
      observedPeak = Math.max(observedPeak, active);
      await delay(30);
      active -= 1;
      return { content: [{ type: "text", text: `GREP:${args.pattern}:3` }] };
    },
  });

  applyHybridPtc(h.ctx, { enabled: true, ledger, maxParallelSubCalls: 4 });

  const runCode = h.tools.get("run_code");
  assert.ok(runCode, "run_code tool must be registered when enabled: true");
  assert.deepEqual(runCode.parameters.required, ["code", "description"]);

  const section = sections.get(HYBRID_PTC_SECTION_NAME);
  assert.ok(section, "kagari:hybrid-ptc prompt section must be registered");
  assert.equal(section.order, HYBRID_PTC_SECTION_ORDER);
  assert.match(section.text, /run_code/);
  assert.match(section.text, /Promise\.all/);
  assert.match(section.text, /inspect/);

  const result = await runCode.execute(
    {
      description: "Read file and grep pattern in parallel",
      code: `
        const [a, b] = await Promise.all([
          tools.read({ file_path: "src/a.ts" }),
          tools.grep({ pattern: "TODO" }),
        ]);
        inspect("parallel:", a, b);
        console.log({ ok: true });
      `,
    },
    {},
  );

  assert.equal(result.subCalls, 2);
  assert.ok(result.parallelPeak >= 2, `expected parallelPeak >= 2, got ${result.parallelPeak}`);
  assert.ok(observedPeak >= 2, `expected real concurrent execution, got peak ${observedPeak}`);
  assert.equal(result.outputTruncated, false);
  assert.deepEqual(result.logs, ["parallel: READ:src/a.ts:alpha\nbeta GREP:TODO:3", '{"ok":true}']);

  const rendered = renderRunCodeResult(result);
  assert.match(rendered, /READ:src\/a\.ts:alpha/);
  assert.match(rendered, /GREP:TODO:3/);

  const summary = ledger.summary();
  assert.equal(summary.byKind.hybrid_ptc, 1);
  assert.equal(summary.hybridPtc.succeeded, 1);
  assert.equal(summary.hybridPtc.totalSubCalls, 2);
  assert.ok(summary.hybridPtc.maxParallelPeak >= 2);

  // Bounded UTF-8 truncation test.
  const hSmall = createMockContext();
  applyHybridPtc(hSmall.ctx, { enabled: true, maxOutputBytes: 12 });
  const smallResult = await hSmall.tools.get("run_code").execute(
    {
      description: "Verify bounded UTF-8 output truncation",
      code: 'inspect("hello世界world"); inspect("dropped");',
    },
    {},
  );
  assert.equal(smallResult.outputTruncated, true);
  assert.ok(Buffer.byteLength(smallResult.logs.join("\n"), "utf8") <= 12);
  assert.doesNotMatch(smallResult.logs.join("\n"), /\uFFFD/);

  // Collision guard: existing run_code is never overwritten.
  const hExisting = createMockContext();
  const existingTool = { name: "run_code", async execute() {} };
  hExisting.tools.set("run_code", existingTool);
  applyHybridPtc(hExisting.ctx, { enabled: true });
  assert.equal(hExisting.tools.get("run_code"), existingTool);

  // Lifecycle cleanup disposes both tool and prompt section.
  h.dispose();
  assert.equal(h.tools.has("run_code"), false);
  assert.equal(sections.has(HYBRID_PTC_SECTION_NAME), false);
});

test("Hybrid PTC refuses recursive tools.run_code and unknown tools cleanly", async () => {
  const ledger = new EfficiencyLedger();
  const h = createMockContext();
  applyHybridPtc(h.ctx, { enabled: true, ledger });
  const runCode = h.tools.get("run_code");

  await assert.rejects(
    () =>
      runCode.execute(
        {
          description: "Attempt recursive run_code call",
          code: 'await tools.run_code({ code: "inspect(1)", description: "nested" });',
        },
        {},
      ),
    /recursive call to "run_code" is not allowed/,
  );

  await assert.rejects(
    () =>
      runCode.execute(
        {
          description: "Attempt unknown tool call",
          code: "await tools.nonexistent_tool({ x: 1 });",
        },
        {},
      ),
    /unknown tool "nonexistent_tool"/,
  );

  assert.equal(ledger.summary().hybridPtc.failed, 2);
});

test("Hybrid PTC enforces maxSubCalls, kagariAdmission on tools.bash, and timeout", async () => {
  const ledger = new EfficiencyLedger();
  let bashExecuted = 0;
  const h = createMockContext({
    admissionVerdict: (cmd) =>
      cmd.includes("rm -rf")
        ? { policy: "forbidden", id: "deny-rm", reason: "destructive delete forbidden" }
        : { policy: "allow" },
  });

  h.tools.set("read", {
    name: "read",
    async execute(args) {
      return `content:${args.file_path}`;
    },
  });
  h.tools.set("bash", {
    name: "bash",
    async execute(args) {
      bashExecuted += 1;
      return `ran:${args.command}`;
    },
  });

  applyHybridPtc(h.ctx, {
    enabled: true,
    ledger,
    maxSubCalls: 2,
    maxTimeoutMs: 120,
    defaultTimeoutMs: 120,
  });
  const runCode = h.tools.get("run_code");

  // 1. Enforces maxSubCalls.
  await assert.rejects(
    () =>
      runCode.execute(
        {
          description: "Exceed maxSubCalls limit",
          code: `
            await tools.read({ file_path: "a" });
            await tools.read({ file_path: "b" });
            await tools.read({ file_path: "c" });
          `,
        },
        {},
      ),
    /maxSubCalls limit \(2\) exceeded/,
  );

  // 2. Enforces kagariAdmission forbidden check on tools.bash without executing bash.
  await assert.rejects(
    () =>
      runCode.execute(
        {
          description: "Attempt forbidden bash command",
          code: 'await tools.bash({ command: "rm -rf /tmp/fake" });',
        },
        {},
      ),
    /bash blocked by admission forbidden \(deny-rm\)/,
  );
  assert.equal(bashExecuted, 0);

  // Allowed bash command succeeds.
  const okBash = await runCode.execute(
    {
      description: "Run allowed bash command",
      code: 'inspect(await tools.bash({ command: "echo hi" }));',
    },
    {},
  );
  assert.equal(bashExecuted, 1);
  assert.deepEqual(okBash.logs, ["ran:echo hi"]);

  // 3. Enforces hard wall-clock timeout and records timeout outcome.
  await assert.rejects(
    () =>
      runCode.execute(
        {
          description: "Trigger timeout on slow async work",
          code: "await new Promise((resolve) => setTimeout(resolve, 2000));",
          timeoutMs: 80,
        },
        {},
      ),
    /timed out/,
  );

  const summary = ledger.summary();
  assert.equal(summary.hybridPtc.succeeded, 1);
  assert.equal(summary.hybridPtc.failed, 2);
  assert.equal(summary.hybridPtc.timeout, 1);
});

test("loadRlPreset and loadPreset toggle kagari-hybrid-ptc.config.enabled via hybridPtc override", () => {
  const rlDefault = loadRlPreset();
  const rlRow = findPresetRow(rlDefault.plugins, "kagari-hybrid-ptc");
  assert.ok(rlRow, "kagari-rl must mount kagari-hybrid-ptc inside admission group");
  assert.equal(rlRow.config.enabled, true);

  const rlDisabled = loadRlPreset({ hybridPtc: { enabled: false } });
  const rlDisabledRow = findPresetRow(rlDisabled.plugins, "kagari-hybrid-ptc");
  assert.ok(rlDisabledRow);
  assert.equal(rlDisabledRow.config.enabled, false);

  const kagariDefault = loadPreset();
  const kagariRow = findPresetRow(kagariDefault.plugins, "kagari-hybrid-ptc");
  assert.ok(kagariRow, "kagari must mount kagari-hybrid-ptc inside admission group");
  assert.equal(kagariRow.config.enabled, false);

  const kagariEnabled = loadPreset({ hybridPtc: { enabled: true, maxSubCalls: 32 } });
  const kagariEnabledRow = findPresetRow(kagariEnabled.plugins, "kagari-hybrid-ptc");
  assert.ok(kagariEnabledRow);
  assert.equal(kagariEnabledRow.config.enabled, true);
  assert.equal(kagariEnabledRow.config.maxSubCalls, 32);
});
