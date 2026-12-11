import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply as applyBash, PythonReplManager } from "../lib/plugins/bash/index.js";

function pidAlive(pid) {
  if (typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !pidAlive(pid);
}

test("stateful Python REPL persists variables, imports, and functions per session and isolates distinct sessions", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000 });
  try {
    const r1 = await manager.execute({
      sessionKey: "session-a",
      code: "import math\nx = 21\ndef double(v):\n    return v * 2\n",
      cwd: process.cwd(),
    });
    assert.equal(r1.kind, "foreground");
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.stderr.text, "");

    const pidA = manager.getWorkerPid("session-a");
    assert.ok(typeof pidA === "number" && pidA > 0);

    // Trailing expression is evaluated and printed, while previous imports & functions survive.
    const r2 = await manager.execute({
      sessionKey: "session-a",
      code: "double(x) + int(math.sqrt(16))",
      cwd: process.cwd(),
    });
    assert.equal(r2.exitCode, 0);
    assert.equal(r2.stdout.text.trim(), "46");
    assert.equal(manager.getWorkerPid("session-a"), pidA);

    // Distinct session has its own isolated namespace and worker process.
    const rB = await manager.execute({
      sessionKey: "session-b",
      code: "'x' in globals()",
      cwd: process.cwd(),
    });
    assert.equal(rB.exitCode, 0);
    assert.equal(rB.stdout.text.trim(), "False");
    const pidB = manager.getWorkerPid("session-b");
    assert.ok(typeof pidB === "number" && pidB !== pidA);
    assert.equal(manager.activeSessionCount(), 2);
  } finally {
    await manager.dispose();
  }
});

test("reset: true kills the old worker and starts a clean namespace", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000 });
  try {
    await manager.execute({
      sessionKey: "reset-sess",
      code: "secret_val = 999",
      cwd: process.cwd(),
    });
    const oldPid = manager.getWorkerPid("reset-sess");
    assert.ok(typeof oldPid === "number");

    const afterReset = await manager.execute({
      sessionKey: "reset-sess",
      code: "'secret_val' in globals()",
      cwd: process.cwd(),
      reset: true,
    });
    assert.equal(afterReset.exitCode, 0);
    assert.equal(afterReset.stdout.text.trim(), "False");

    const newPid = manager.getWorkerPid("reset-sess");
    assert.ok(typeof newPid === "number" && newPid !== oldPid);
    assert.equal(await waitForPidExit(oldPid), true);
  } finally {
    await manager.dispose();
  }
});

test("exceptions report traceback cleanly and keep the worker and prior state alive", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000 });
  try {
    await manager.execute({
      sessionKey: "err-sess",
      code: "counter = 7",
      cwd: process.cwd(),
    });
    const pid = manager.getWorkerPid("err-sess");

    const failed = await manager.execute({
      sessionKey: "err-sess",
      code: "print('before')\n1 / 0",
      cwd: process.cwd(),
    });
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.stdout.text, "before\n");
    assert.match(failed.stderr.text, /ZeroDivisionError/);
    assert.equal(manager.getWorkerPid("err-sess"), pid);

    const next = await manager.execute({
      sessionKey: "err-sess",
      code: "counter + 1",
      cwd: process.cwd(),
    });
    assert.equal(next.exitCode, 0);
    assert.equal(next.stdout.text.trim(), "8");
    assert.equal(manager.getWorkerPid("err-sess"), pid);
  } finally {
    await manager.dispose();
  }
});

test("timeout interrupts infinite loop via SIGINT and worker recovers cleanly", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000, interruptGraceMs: 400 });
  try {
    await manager.execute({
      sessionKey: "timeout-sess",
      code: "marker = 'survived'",
      cwd: process.cwd(),
    });

    const timed = await manager.execute({
      sessionKey: "timeout-sess",
      code: "while True:\n    pass",
      cwd: process.cwd(),
      timeoutMs: 150,
    });
    assert.equal(timed.timedOut, true);
    assert.equal(timed.aborted, false);
    assert.equal(timed.exitCode, null);
    assert.equal(timed.signal, "SIGINT");
    assert.match(timed.stderr.text, /KeyboardInterrupt/);

    // Subsequent call succeeds and preserves namespace after clean SIGINT recovery.
    const follow = await manager.execute({
      sessionKey: "timeout-sess",
      code: "marker",
      cwd: process.cwd(),
    });
    assert.equal(follow.exitCode, 0);
    assert.equal(follow.stdout.text.trim(), "'survived'");
  } finally {
    await manager.dispose();
  }
});

test("swallowed KeyboardInterrupt escalates to SIGKILL and recycles the worker cleanly", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000, interruptGraceMs: 150 });
  try {
    await manager.execute({
      sessionKey: "kill-sess",
      code: "x = 1",
      cwd: process.cwd(),
    });
    const oldPid = manager.getWorkerPid("kill-sess");

    const killed = await manager.execute({
      sessionKey: "kill-sess",
      code: "import signal, time\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\nwhile True:\n    time.sleep(0.05)",
      cwd: process.cwd(),
      timeoutMs: 120,
    });
    assert.equal(killed.timedOut, true);
    assert.equal(killed.signal, "SIGKILL");
    assert.equal(await waitForPidExit(oldPid), true);

    // Next call seamlessly respawns a clean worker.
    const fresh = await manager.execute({
      sessionKey: "kill-sess",
      code: "2 + 2",
      cwd: process.cwd(),
    });
    assert.equal(fresh.exitCode, 0);
    assert.equal(fresh.stdout.text.trim(), "4");
    assert.notEqual(manager.getWorkerPid("kill-sess"), oldPid);
  } finally {
    await manager.dispose();
  }
});

test("AbortSignal cancels a running Python loop cleanly", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000, interruptGraceMs: 300 });
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("user stopped")), 120);

    const res = await manager.execute({
      sessionKey: "abort-sess",
      code: "import time\ntime.sleep(10)",
      cwd: process.cwd(),
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    assert.equal(res.aborted, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.exitCode, null);

    // Worker still usable after abort.
    const ok = await manager.execute({
      sessionKey: "abort-sess",
      code: "10 * 3",
      cwd: process.cwd(),
    });
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.stdout.text.trim(), "30");
  } finally {
    await manager.dispose();
  }
});

test("bounded output capture truncates runaway stdout without OOM or corrupting framing", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000, maxOutputChars: 128 });
  try {
    const res = await manager.execute({
      sessionKey: "bound-sess",
      code: "print('A' * 10000)",
      cwd: process.cwd(),
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.truncated, true);
    assert.equal(res.stdout.text.length, 128);

    const follow = await manager.execute({
      sessionKey: "bound-sess",
      code: "print('ok')",
      cwd: process.cwd(),
    });
    assert.equal(follow.exitCode, 0);
    assert.equal(follow.stdout.truncated, false);
    assert.equal(follow.stdout.text, "ok\n");
  } finally {
    await manager.dispose();
  }
});

test("idle TTL auto-evicts idle workers and dispose() kills all live children without leaked PIDs", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 120, interruptGraceMs: 200 });
  try {
    await manager.execute({
      sessionKey: "ttl-sess",
      code: "v = 42",
      cwd: process.cwd(),
    });
    const pid1 = manager.getWorkerPid("ttl-sess");
    assert.ok(typeof pid1 === "number" && pidAlive(pid1));

    assert.equal(await waitForPidExit(pid1, 1500), true);
    assert.equal(manager.activeSessionCount(), 0);

    // Respawns cleanly after eviction with fresh state.
    const afterEvict = await manager.execute({
      sessionKey: "ttl-sess",
      code: "'v' in globals()",
      cwd: process.cwd(),
    });
    assert.equal(afterEvict.stdout.text.trim(), "False");
    const pid2 = manager.getWorkerPid("ttl-sess");
    assert.ok(typeof pid2 === "number" && pid2 !== pid1);

    await manager.dispose();
    assert.equal(await waitForPidExit(pid2, 1500), true);
    assert.equal(manager.activeSessionCount(), 0);
  } finally {
    await manager.dispose();
  }
});

test("concurrent calls on the same session serialize cleanly without frame corruption", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000 });
  try {
    const calls = Array.from({ length: 6 }, (_, index) =>
      manager.execute({
        sessionKey: "concurrent-sess",
        code: `import time\ntime.sleep(0.01)\nprint("call-${index}")\nacc = globals().get("acc", 0) + 1\nacc`,
        cwd: process.cwd(),
      }),
    );
    const results = await Promise.all(calls);
    for (let i = 0; i < results.length; i += 1) {
      assert.equal(results[i].exitCode, 0);
      assert.equal(results[i].stdout.text, `call-${i}\n${i + 1}\n`);
    }
  } finally {
    await manager.dispose();
  }
});

test("kagari-bash integrates stateful Python REPL with workdir, shellEnv, admission guard, validation, and agent/disposed cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-py-repl-"));
  const tools = new Map();
  const cleanups = [];
  const listeners = new Map();
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") cleanups.push(dispose);
    },
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    tools: { register: (def) => tools.set(def.name, def) },
    shell: {
      resolve: () => {
        throw new Error("should not invoke stateless shell for stateful python");
      },
      execute: () => {
        throw new Error("should not invoke stateless shell for stateful python");
      },
    },
    shellEnv: {
      collect: () => ({ KAGARI_REPL_TEST_TOKEN: "hello-env" }),
    },
    jobs: {
      start: () => {
        throw new Error("should not start a shell job for stateful python");
      },
    },
    workingDirectory: {
      ensure: async () => dir,
    },
  };

  try {
    applyBash(ctx, { pythonRepl: { idleTtlMs: 60_000 } });
    const bash = tools.get("bash");
    const exec = {
      agent: { id: "agent-1", session: { header: { id: "sess-1" } } },
      callId: "c1",
    };

    // Runs in resolved workdir with shellEnv injected.
    const r1 = await bash.execute(
      {
        language: "python",
        code: "import os\nbase_val = os.environ.get('KAGARI_REPL_TEST_TOKEN')\nprint(os.path.realpath(os.getcwd()))\nbase_val",
        stateful: true,
      },
      exec,
    );
    assert.equal(r1.kind, "foreground");
    assert.equal(r1.exitCode, 0);
    assert.match(r1.stdout.text, /hello-env/);

    // Subsequent call sees persisted variable.
    const r2 = await bash.execute(
      {
        language: "python",
        code: "base_val.upper()",
        stateful: true,
      },
      exec,
    );
    assert.equal(r2.exitCode, 0);
    assert.equal(r2.stdout.text.trim(), "'HELLO-ENV'");

    // Catastrophic inline Python code is refused by judgeInlineCode.
    await assert.rejects(
      bash.execute(
        {
          language: "python",
          code: 'import shutil\nshutil.rmtree("/")',
          stateful: true,
        },
        exec,
      ),
      /KAGARI_FORBIDDEN/,
    );

    // Parameter validation checks.
    await assert.rejects(
      bash.execute({ language: "node", code: "1+1", stateful: true }, exec),
      /stateful: true/,
    );
    await assert.rejects(
      bash.execute({ language: "python", code: "1+1", reset: true }, exec),
      /reset: true/,
    );
    await assert.rejects(
      bash.execute(
        { language: "python", code: "1+1", stateful: true, run_in_background: true },
        exec,
      ),
      /run_in_background/,
    );
    await assert.rejects(
      bash.execute({ language: "python", code: "1+1", stateful: true, host: "remote-box" }, exec),
      /cannot combine with "host"/,
    );
    await assert.rejects(
      bash.execute({ language: "python", code: "1+1", stateful: true, tmux: true }, exec),
      /tmux: true/,
    );

    // Firing `agent/disposed` clears the session worker so a later call sees a clean namespace.
    for (const fn of listeners.get("agent/disposed") ?? []) {
      fn({ agent: exec.agent });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));

    const r3 = await bash.execute(
      {
        language: "python",
        code: "'base_val' in globals()",
        stateful: true,
      },
      exec,
    );
    assert.equal(r3.exitCode, 0);
    assert.equal(r3.stdout.text.trim(), "False");

    // Truncated output without spillPath renders "[stdout truncated]" without claiming a spill file.
    const rendered = bash.output.render(
      {},
      {
        kind: "foreground",
        cwd: dir,
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        timeoutMs: 60_000,
        stdout: { text: "partial", truncated: true },
        stderr: { text: "err", truncated: true },
      },
    )[0].text;
    assert.match(rendered, /\[stdout truncated\]/);
    assert.match(rendered, /\[stderr truncated\]/);
    assert.doesNotMatch(rendered, /spill file/);
  } finally {
    await Promise.all(cleanups.map((fn) => fn()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("kagari-bash refuses stateful: true when active sandboxPolicy confinement is resolved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-py-sandbox-"));
  const cleanups = [];
  let currentPolicy = { mode: "workspace-write", workspaceRoot: dir };
  const tools = new Map();
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") cleanups.push(dispose);
    },
    get(key) {
      if (key === "sandboxPolicy") {
        return { resolve: () => currentPolicy };
      }
      return undefined;
    },
    tools: { register: (def) => tools.set(def.name, def) },
    shell: { resolve: () => ({}), execute: async () => ({}) },
    shellEnv: { collect: () => ({}) },
    jobs: { start: () => "j1" },
    workingDirectory: { ensure: async () => dir },
  };

  try {
    applyBash(ctx, { pythonRepl: { idleTtlMs: 60_000 } });
    const bash = tools.get("bash");
    const exec = {
      agent: { id: "sb-agent", session: { header: { id: "sb-sess" } } },
      callId: "c1",
    };

    await assert.rejects(
      bash.execute({ language: "python", code: "1 + 1", stateful: true }, exec),
      /sandbox confinement is active/,
    );

    currentPolicy = { mode: "read-only", workspaceRoot: dir };
    await assert.rejects(
      bash.execute({ language: "python", code: "1 + 1", stateful: true }, exec),
      /sandbox confinement is active/,
    );

    // Explicit unconfined mode (`danger-full-access`) permits stateful execution.
    currentPolicy = { mode: "danger-full-access", workspaceRoot: dir };
    const allowed = await bash.execute(
      { language: "python", code: "21 * 2", stateful: true },
      exec,
    );
    assert.equal(allowed.exitCode, 0);
    assert.equal(allowed.stdout.text.trim(), "42");
  } finally {
    await Promise.all(cleanups.map((fn) => fn()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("process-group teardown reaps background grandchildren on reset, timeout-kill, and dispose without pipe deadlock", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000, interruptGraceMs: 150 });
  try {
    // 1. Grandchild holding inherited stdio fds reaped on reset: true
    const r1 = await manager.execute({
      sessionKey: "pg-sess",
      code: "import subprocess\np = subprocess.Popen(['sleep', '60'])\nprint(p.pid)",
      cwd: process.cwd(),
    });
    assert.equal(r1.exitCode, 0);
    const grandchild1 = Number(r1.stdout.text.trim());
    assert.ok(Number.isInteger(grandchild1) && pidAlive(grandchild1));

    const r2 = await manager.execute({
      sessionKey: "pg-sess",
      code: "1 + 1",
      cwd: process.cwd(),
      reset: true,
    });
    assert.equal(r2.exitCode, 0);
    assert.equal(await waitForPidExit(grandchild1, 1500), true);

    // 2. Grandchild spawned during a timed-out call that ignores SIGINT is reaped on SIGKILL escalation
    const r3 = await manager.execute({
      sessionKey: "pg-sess",
      code: "import subprocess\np2 = subprocess.Popen(['sleep', '60'])\nprint(p2.pid)",
      cwd: process.cwd(),
    });
    const grandchild2 = Number(r3.stdout.text.trim());
    assert.ok(Number.isInteger(grandchild2) && pidAlive(grandchild2));

    const killed = await manager.execute({
      sessionKey: "pg-sess",
      code: "import signal, time\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\nwhile True:\n    time.sleep(0.05)",
      cwd: process.cwd(),
      timeoutMs: 100,
    });
    assert.equal(killed.timedOut, true);
    assert.equal(killed.signal, "SIGKILL");
    assert.equal(await waitForPidExit(grandchild2, 1500), true);

    // 3. Grandchild spawned before dispose() is reaped promptly without hanging
    const r4 = await manager.execute({
      sessionKey: "pg-sess",
      code: "import subprocess\np3 = subprocess.Popen(['sleep', '60'])\nprint(p3.pid)",
      cwd: process.cwd(),
    });
    const grandchild3 = Number(r4.stdout.text.trim());
    assert.ok(Number.isInteger(grandchild3) && pidAlive(grandchild3));

    const startedDispose = Date.now();
    await manager.dispose();
    assert.ok(Date.now() - startedDispose < 2000, "dispose settled promptly");
    assert.equal(await waitForPidExit(grandchild3, 1500), true);
  } finally {
    await manager.dispose();
  }
});

test("switching workdir updates os.getcwd() and reports truthful cwd including user os.chdir()", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "kagari-py-cwd-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "kagari-py-cwd-b-"));
  const manager = new PythonReplManager({ idleTtlMs: 60_000 });
  try {
    const r1 = await manager.execute({
      sessionKey: "cwd-sess",
      code: "import os\nos.path.realpath(os.getcwd())",
      cwd: dirA,
    });
    assert.equal(r1.exitCode, 0);
    assert.ok(r1.cwd.endsWith(dirA.split("/").pop()));

    // Switch workdir to dirB on same worker
    const pid = manager.getWorkerPid("cwd-sess");
    const r2 = await manager.execute({
      sessionKey: "cwd-sess",
      code: "import os\nos.getcwd()",
      cwd: dirB,
    });
    assert.equal(r2.exitCode, 0);
    assert.equal(manager.getWorkerPid("cwd-sess"), pid);
    assert.ok(r2.cwd.endsWith(dirB.split("/").pop()));
    assert.ok(r2.stdout.text.includes(dirB.split("/").pop()));

    // User code calling os.chdir(dirA) is reflected truthfully in result.cwd
    const r3 = await manager.execute({
      sessionKey: "cwd-sess",
      code: `import os\nos.chdir(${JSON.stringify(dirA)})\nos.getcwd()`,
      cwd: dirB,
    });
    assert.equal(r3.exitCode, 0);
    assert.ok(r3.cwd.endsWith(dirA.split("/").pop()));

    // Next call passing dirB switches back to dirB cleanly
    const r4 = await manager.execute({
      sessionKey: "cwd-sess",
      code: "import os\nos.getcwd()",
      cwd: dirB,
    });
    assert.equal(r4.exitCode, 0);
    assert.ok(r4.cwd.endsWith(dirB.split("/").pop()));
  } finally {
    await manager.dispose();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("giant exception message (ValueError 100k chars) stays bounded without SIGKILL and keeps worker alive", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000, maxOutputChars: 1024 });
  try {
    await manager.execute({
      sessionKey: "big-err",
      code: "keep = 123",
      cwd: process.cwd(),
    });
    const pid = manager.getWorkerPid("big-err");

    const failed = await manager.execute({
      sessionKey: "big-err",
      code: "raise ValueError('A' * 100_000)",
      cwd: process.cwd(),
    });
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.signal, null);
    assert.equal(failed.stderr.truncated, true);
    assert.match(failed.stderr.text, /ValueError/);
    assert.equal(manager.getWorkerPid("big-err"), pid);

    const follow = await manager.execute({
      sessionKey: "big-err",
      code: "keep",
      cwd: process.cwd(),
    });
    assert.equal(follow.exitCode, 0);
    assert.equal(follow.stdout.text.trim(), "123");
  } finally {
    await manager.dispose();
  }
});

test("shellEnv updates and removals synchronize onto an existing worker without respawn", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000 });
  try {
    const r1 = await manager.execute({
      sessionKey: "env-sess",
      code: "import os\nos.environ.get('KAGARI_SYNC_TEST')",
      cwd: process.cwd(),
      env: { KAGARI_SYNC_TEST: "v1" },
    });
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.stdout.text.trim(), "'v1'");
    const pid = manager.getWorkerPid("env-sess");

    const r2 = await manager.execute({
      sessionKey: "env-sess",
      code: "os.environ.get('KAGARI_SYNC_TEST')",
      cwd: process.cwd(),
      env: { KAGARI_SYNC_TEST: "v2" },
    });
    assert.equal(r2.exitCode, 0);
    assert.equal(r2.stdout.text.trim(), "'v2'");
    assert.equal(manager.getWorkerPid("env-sess"), pid);

    const r3 = await manager.execute({
      sessionKey: "env-sess",
      code: "os.environ.get('KAGARI_SYNC_TEST', 'MISSING')",
      cwd: process.cwd(),
      env: {},
    });
    assert.equal(r3.exitCode, 0);
    assert.equal(r3.stdout.text.trim(), "'MISSING'");
    assert.equal(manager.getWorkerPid("env-sess"), pid);
  } finally {
    await manager.dispose();
  }
});

test("SystemExit(0) and SystemExit() succeed cleanly while non-zero SystemExit fails and keeps worker alive", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000 });
  try {
    const r0 = await manager.execute({
      sessionKey: "sysexit-sess",
      code: "import sys\nsys.exit(0)",
      cwd: process.cwd(),
    });
    assert.equal(r0.exitCode, 0);
    assert.equal(r0.stderr.text, "");

    const rNone = await manager.execute({
      sessionKey: "sysexit-sess",
      code: "sys.exit()",
      cwd: process.cwd(),
    });
    assert.equal(rNone.exitCode, 0);
    assert.equal(rNone.stderr.text, "");

    const rErr = await manager.execute({
      sessionKey: "sysexit-sess",
      code: "sys.exit(2)",
      cwd: process.cwd(),
    });
    assert.equal(rErr.exitCode, 1);
    assert.match(rErr.stderr.text, /SystemExit\(2\)/);

    // Worker stays alive and responsive.
    const rOk = await manager.execute({
      sessionKey: "sysexit-sess",
      code: "3 + 4",
      cwd: process.cwd(),
    });
    assert.equal(rOk.exitCode, 0);
    assert.equal(rOk.stdout.text.trim(), "7");
  } finally {
    await manager.dispose();
  }
});

test("rapid timeout-near-completion never leaks a stale SIGINT into Call N+1", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000, interruptGraceMs: 250 });
  try {
    // Run several short sleeps right near the timeout boundary, followed immediately by a clean call.
    for (let i = 0; i < 4; i += 1) {
      await manager.execute({
        sessionKey: "race-sess",
        code: "import time\ntime.sleep(0.08)\n'done'",
        cwd: process.cwd(),
        timeoutMs: 60,
      });
      const next = await manager.execute({
        sessionKey: "race-sess",
        code: `import time\ntime.sleep(0.02)\n${i + 10}`,
        cwd: process.cwd(),
        timeoutMs: 2_000,
      });
      assert.equal(next.exitCode, 0);
      assert.equal(next.signal, null);
      assert.equal(next.stdout.text.trim(), String(i + 10));
    }
  } finally {
    await manager.dispose();
  }
});

test("hard worker crash (os._exit) drains buffered stderr diagnostics once without duplication", async () => {
  const manager = new PythonReplManager({ idleTtlMs: 60_000 });
  try {
    const crashed = await manager.execute({
      sessionKey: "crash-stderr-sess",
      code: 'import os\nos.write(2, b"fatal C-ext diagnostic before _exit\\n")\nos._exit(42)',
      cwd: process.cwd(),
      timeoutMs: 5_000,
    });
    assert.equal(crashed.exitCode, 42);
    const matches = crashed.stderr.text.match(/fatal C-ext diagnostic before _exit/g) ?? [];
    assert.equal(matches.length, 1, "stderr diagnostic must be captured exactly once");
  } finally {
    await manager.dispose();
  }
});
