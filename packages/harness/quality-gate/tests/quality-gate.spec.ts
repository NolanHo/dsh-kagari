import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { apply, collectWorkspaceGroundTruth, detectSupermeshRole, name } from "../src/index.ts";
import { SUPERMESH_WORKER_HINTS_SYMBOL, resolveAgentCwd } from "../src/scope.ts";

function makeLlmStream(text: string) {
  return async function* () {
    yield { type: "text-delta", text };
    yield { type: "finish", finishReason: "stop" };
  };
}

describe("dsh-quality-gate (Supermesh Worker two-stage gate + Host scope)", () => {
  it("exports suite metadata and detects Supermesh roles cleanly", () => {
    expect(name).toBe("dsh-quality-gate");
    const hints = new Set<string>(["worker-42"]);
    (globalThis as Record<symbol, unknown>)[SUPERMESH_WORKER_HINTS_SYMBOL] = hints;
    try {
      const ctx = {
        get(service: string) {
          if (service === "agentPresets") {
            return { composedPreset: (c: { preset?: string }) => c?.preset };
          }
          if (service === "workingDirectory") {
            return { get: () => "/tmp/live-worktree" };
          }
          return undefined;
        },
      };
      expect(detectSupermeshRole(ctx, { id: "mgr-1", ctx: { preset: "manager" } })).toBe("manager");
      expect(detectSupermeshRole(ctx, { id: "worker-42", session: { id: "worker-42" } })).toBe(
        "worker",
      );
      expect(
        detectSupermeshRole(ctx, { id: "std-1", ctx: { preset: "standard" } }),
      ).toBeUndefined();
      expect(
        resolveAgentCwd(ctx, {
          id: "worker-42",
          session: { id: "worker-42", header: { cwd: "/tmp/root" } },
        }),
      ).toBe("/tmp/live-worktree");
    } finally {
      delete (globalThis as Record<symbol, unknown>)[SUPERMESH_WORKER_HINTS_SYMBOL];
    }
  });

  it("collectWorkspaceGroundTruth surfaces committed feature branch diffs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-qg-git-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
      git("init", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");
      writeFileSync(join(dir, "a.js"), "export const a = 1;\n");
      git("add", ".");
      git("commit", "-m", "init");
      git("checkout", "-b", "dsh/feat-x");
      writeFileSync(join(dir, "a.js"), "export const a = 2;\n");
      git("add", ".");
      git("commit", "-m", "feat: update a");

      const truth = await collectWorkspaceGroundTruth(dir);
      expect(truth.hasChanges).toBe(true);
      expect(truth.summary).toContain("branch dsh/feat-x vs main");
      expect(truth.summary).toContain("a.js");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gates Supermesh report(ready) in Stage 1 (dirty-edit) -> Stage 2 (blind-verifier) and skips duplicate turn-stopping", async () => {
    const preHandlers: Array<(exec: unknown, next: () => unknown) => Promise<unknown>> = [];
    const postHandlers: Array<
      (exec: unknown, res: unknown, next: () => unknown) => Promise<unknown>
    > = [];
    const stopHandlers: Array<(payload: unknown) => Promise<void> | void> = [];
    const exemptedTools: string[] = [];
    let verdictText = "VERDICT: REJECT\n- Missing edge case test for negative inputs.";
    let llmCalls = 0;

    const ctx = {
      tools: { getAll: () => [] },
      llm: {
        stream: () => {
          llmCalls += 1;
          return makeLlmStream(verdictText)();
        },
      },
      betterPtc: {
        register(toolName: string) {
          exemptedTools.push(toolName);
          return () => {};
        },
      },
      effect(fn: () => (() => void) | void) {
        fn();
      },
      on(event: string, listener: never, opts?: { prepend?: boolean }) {
        if (event === "tools/pre-execute") {
          if (opts?.prepend) preHandlers.unshift(listener);
          else preHandlers.push(listener);
        } else if (event === "tools/post-execute") {
          postHandlers.push(listener);
        } else if (event === "agent/turn-stopping") {
          stopHandlers.push(listener);
        }
        return () => {};
      },
    };

    apply(ctx, {
      dirtyEdit: { enabled: true, maxNudges: 2 },
      blindVerifier: { enabled: true, maxReviews: 2, model: "" },
      exitGuard: { enabled: true },
    });

    expect(exemptedTools).toContain("report");
    expect(exemptedTools).toContain("wait_agent");
    expect(exemptedTools).toContain("job_output");

    const runPre = async (exec: unknown) => {
      let idx = 0;
      const dispatch = async (): Promise<unknown> => {
        const fn = preHandlers[idx++];
        if (fn === undefined) return { kind: "allow" };
        return fn(exec, dispatch);
      };
      return dispatch();
    };
    const runPost = async (exec: unknown, res: unknown) => {
      let idx = 0;
      const dispatch = async (): Promise<unknown> => {
        const fn = postHandlers[idx++];
        if (fn === undefined) return res;
        return fn(exec, res, dispatch);
      };
      return dispatch();
    };

    const steered: unknown[] = [];
    const worker = {
      id: "worker-session-1",
      options: { provider: "mock", model: "mock-model" },
      session: {
        id: "worker-session-1",
        header: { id: "worker-session-1", cwd: process.cwd() },
        snapshotEvents: () => [
          { type: "user/message", data: { content: [{ type: "text", text: "Add multiply()" }] } },
        ],
      },
      steer: (msg: unknown) => steered.push(msg),
    };

    // 1. Worker edits file without running tests
    const editExec = { agent: worker, name: "edit", arguments: { file_path: "math.mjs" } };
    await runPre(editExec);
    await runPost(editExec, { content: [{ type: "text", text: "ok" }] });

    // 2. Worker tries to call report(ready) immediately -> Stage 1 (dirty-edit) denies with 0 LLM calls!
    const reportExec = {
      agent: worker,
      name: "report",
      arguments: { state: "ready", summary: "done" },
    };
    const stage1 = (await runPre(reportExec)) as { kind: string; reason?: string };
    expect(stage1.kind).toBe("deny");
    expect(stage1.reason).toContain("QUALITY_GATE_UNVERIFIED_EDITS");
    expect(llmCalls).toBe(0);

    // 3. Worker runs passing test command
    const testExec = {
      agent: worker,
      name: "bash",
      arguments: { command: "node --test math.test.mjs" },
    };
    await runPre(testExec);
    await runPost(testExec, { content: [{ type: "text", text: "pass 2" }], meta: { exitCode: 0 } });

    // 4. Worker calls report(ready) -> Stage 2 (blind-verifier) runs and REJECTS BEFORE Manager receives it!
    const stage2Reject = (await runPre(reportExec)) as { kind: string; reason?: string };
    expect(stage2Reject.kind).toBe("deny");
    expect(stage2Reject.reason).toContain("BLIND_VERIFIER_REJECTED");
    expect(llmCalls).toBe(1);

    // 5. Worker fixes issue, passes blind verifier -> report(ready) ALLOWED
    verdictText = "VERDICT: PASS\n- All tests pass.";
    const stage2Pass = (await runPre(reportExec)) as { kind: string };
    expect(stage2Pass.kind).toBe("allow");
    expect(llmCalls).toBe(2);
    await runPost(reportExec, { content: [{ type: "text", text: "reported" }] });

    // 6. agent/turn-stopping fires right after -> MUST NOT run duplicate blind audit or steer!
    for (const fn of stopHandlers) await fn({ agent: worker });
    expect(llmCalls).toBe(2);
    expect(steered).toHaveLength(0);
  });
});
