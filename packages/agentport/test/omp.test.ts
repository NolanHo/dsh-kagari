import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import type { SubprocessOutcome } from "@deepseek-ai/dsh-subprocess";
import { describe, expect, it } from "vitest";
import { OmpAdapter, ompErrorMessage, ompHarnessArgs } from "../src/adapters/omp.ts";
import { isAgentPortError } from "../src/error.ts";
import type { ExternalEvent, ProviderRuntimeOptions } from "../src/types.ts";

/**
 * Minimal fake OMP RPC child driven by FAKE_OMP_MODE.
 * Speaks newline-delimited JSON matching OmpAdapter's protocol.
 */
const FAKE_OMP_SERVER = `
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.FAKE_OMP_MODE || "echo";
const sessionId = process.env.FAKE_OMP_SESSION || ("omp-" + process.pid);
const logPath = process.env.FAKE_OMP_LOG;
const gatePath = process.env.FAKE_OMP_GATE;
const log = (line) => { if (logPath) appendFileSync(logPath, line + "\\n"); };
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");

if (mode !== "hang-ready") {
  send({ type: "ready" });
}

let pendingPrompt = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  log(sessionId + " recv " + frame.type + (frame.id ? " " + frame.id : ""));

  if (frame.type === "get_state") {
    send({ type: "response", id: frame.id, success: true, data: { sessionFile: sessionId } });
    return;
  }

  if (frame.type === "extension_ui_response") {
    log(sessionId + " ui_response " + JSON.stringify(frame));
    if (pendingPrompt) {
      const p = pendingPrompt;
      pendingPrompt = null;
      send({ type: "response", id: p.id, success: true, data: { agentInvoked: true } });
      send({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "ok:" + String(frame.confirmed) },
      });
      send({ type: "prompt_result", id: p.id, status: "completed" });
    }
    return;
  }

  if (frame.type === "prompt") {
    if (mode === "crash-on-prompt") {
      process.stderr.write("omp crash boom\\n");
      process.exit(2);
      return;
    }
    if (mode === "wait-gate-confirm") {
      pendingPrompt = frame;
      const poll = setInterval(() => {
        if (gatePath && existsSync(gatePath)) {
          clearInterval(poll);
          send({ type: "extension_ui_request", id: "ui-confirm-1", method: "confirm" });
        }
      }, 10);
      return;
    }
    send({ type: "response", id: frame.id, success: true, data: { agentInvoked: true } });
    send({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "reply:" + frame.message },
    });
    send({ type: "prompt_result", id: frame.id, status: "completed" });
  }
});
`;

interface FakeSpawnSpec {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
}

interface OmpHarness {
  readonly ctx: Context;
  readonly dir: string;
  readonly logPath: string;
  readonly children: ChildProcessWithoutNullStreams[];
  readonly terminated: ChildProcessWithoutNullStreams[];
  options(overrides?: Partial<ProviderRuntimeOptions>): ProviderRuntimeOptions;
  cleanup(): Promise<void>;
}

async function createOmpHarness(): Promise<OmpHarness> {
  const dir = await mkdtemp(join(tmpdir(), "agentport-omp-test-"));
  const scriptPath = join(dir, "fake-omp.mjs");
  const logPath = join(dir, "omp.log");
  await writeFile(scriptPath, FAKE_OMP_SERVER);
  await writeFile(logPath, "");
  const children: ChildProcessWithoutNullStreams[] = [];
  const terminated: ChildProcessWithoutNullStreams[] = [];
  const ctx = new Context();
  ctx.provide("subprocess", {
    spawn(spec: FakeSpawnSpec) {
      const [command, ...args] = spec.argv;
      if (command === undefined) throw new Error("fake subprocess: empty argv");
      const child = spawn(command, args, {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env, FAKE_OMP_LOG: logPath },
      });
      children.push(child);
      const chunks: Buffer[] = [];
      child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
      const exited = Promise.withResolvers<SubprocessOutcome>();
      child.once("close", (code, signal) => exited.resolve({ exitCode: code, signal }));
      const done = exited.promise;
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        collected: {
          stderr: {
            readFrom: async () => ({ text: Buffer.concat(chunks).toString("utf8") }),
          },
        },
        done,
        terminate: () => {
          terminated.push(child);
          child.kill("SIGTERM");
        },
        waitForExit: async () => {
          await done;
          return true;
        },
      };
    },
  } as never);
  return {
    ctx,
    dir,
    logPath,
    children,
    terminated,
    options(overrides: Partial<ProviderRuntimeOptions> = {}): ProviderRuntimeOptions {
      return {
        command: process.execPath,
        args: [scriptPath],
        env: {},
        timeoutMs: 5_000,
        ...overrides,
      };
    },
    async cleanup() {
      for (const child of children) {
        if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function waitForLog(logPath: string, needle: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = await readFile(logPath, "utf8").catch(() => "");
    if (text.includes(needle)) return text;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for "${needle}" in log:\n${text}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function collect(
  iterable: AsyncIterable<ExternalEvent>,
): Promise<{ events: ExternalEvent[]; error?: Error }> {
  const events: ExternalEvent[] = [];
  try {
    for await (const event of iterable) events.push(event);
    return { events };
  } catch (error) {
    return { events, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

const PROMPT = [{ type: "text" as const, text: "hello" }];

describe("OMP launch arguments", () => {
  it("passes the configured model and harness channels", () => {
    const args = ompHarnessArgs({
      command: "omp",
      args: ["--mode", "rpc"],
      env: {},
      model: "gpt-6.1-sol",
      reasoningEffort: "high",
      appendSystemPrompt: "append",
    });
    expect(args).toEqual([
      "--append-system-prompt=append",
      "--model=gpt-6.1-sol",
      "--thinking=high",
    ]);
  });

  it("extracts structured error messages from failed prompt_result frames", () => {
    expect(ompErrorMessage({ status: "completed" })).toBeUndefined();
    expect(ompErrorMessage({ status: "error", error: "upstream 503" })).toBe("upstream 503");
    expect(ompErrorMessage({ status: "failed", error: { message: "quota exceeded" } })).toBe(
      "quota exceeded",
    );
    expect(ompErrorMessage({ status: "failed" })).toBe("OMP turn failed");
  });
});

describe("OmpAdapter lifecycle and concurrency", () => {
  it("isolates pending RPCs and permissionMode across concurrent sessions", async () => {
    const h = await createOmpHarness();
    const adapter = new OmpAdapter(h.ctx);
    const gatePath = join(h.dir, "release-a.gate");
    try {
      const optsA = h.options({
        permissionMode: "allow",
        env: {
          FAKE_OMP_SESSION: "sess-a",
          FAKE_OMP_MODE: "wait-gate-confirm",
          FAKE_OMP_GATE: gatePath,
        },
      });
      const optsB = h.options({
        permissionMode: "reject",
        env: {
          FAKE_OMP_SESSION: "sess-b",
          FAKE_OMP_MODE: "crash-on-prompt",
        },
      });

      const sessionA = await adapter.start(optsA, h.dir);
      const runA = collect(adapter.prompt(sessionA, PROMPT, new AbortController().signal, optsA));
      await waitForLog(h.logPath, "sess-a recv prompt");

      // Starting session B with permissionMode="reject" and crashing it must
      // neither overwrite session A's "allow" mode nor reject session A's RPC.
      const sessionB = await adapter.start(optsB, h.dir);
      const resultB = await collect(
        adapter.prompt(sessionB, PROMPT, new AbortController().signal, optsB),
      );
      expect(resultB.error).toBeDefined();
      expect(resultB.error?.message).toContain("omp crash boom");
      expect(adapter.isAlive(sessionB)).toBe(false);
      expect(adapter.isAlive(sessionA)).toBe(true);

      // Release session A so it sends its confirm UI request and finishes.
      appendFileSync(gatePath, "go");
      const resultA = await runA;
      expect(resultA.error).toBeUndefined();
      expect(resultA.events).toEqual([
        { kind: "text_delta", text: "ok:true" },
        { kind: "turn_end", stopReason: "completed" },
      ]);
      const log = await readFile(h.logPath, "utf8");
      expect(log).toContain(
        'sess-a ui_response {"type":"extension_ui_response","id":"ui-confirm-1","confirmed":true}',
      );

      await adapter.dispose(sessionA);
    } finally {
      await h.cleanup();
    }
  });

  it("bounds #launch startup with timeoutMs and terminates the hung child", async () => {
    const h = await createOmpHarness();
    const adapter = new OmpAdapter(h.ctx);
    try {
      const opts = h.options({
        timeoutMs: 120,
        env: { FAKE_OMP_SESSION: "sess-hang", FAKE_OMP_MODE: "hang-ready" },
      });
      let caught: unknown;
      try {
        await adapter.start(opts, h.dir);
      } catch (error) {
        caught = error;
      }
      expect(isAgentPortError(caught)).toBe(true);
      if (isAgentPortError(caught)) {
        expect(caught.code).toBe("AGENTPORT_STARTUP_TIMEOUT");
        expect(caught.stage).toBe("ready");
      }
      expect(h.children).toHaveLength(1);
      expect(h.terminated).toHaveLength(1);
      expect(h.children[0]!.exitCode !== null || h.children[0]!.signalCode !== null).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("short-circuits prompt() cleanly when signal is already aborted without sending RPC", async () => {
    const h = await createOmpHarness();
    const adapter = new OmpAdapter(h.ctx);
    try {
      const opts = h.options({ env: { FAKE_OMP_SESSION: "sess-abort", FAKE_OMP_MODE: "echo" } });
      const session = await adapter.start(opts, h.dir);
      const controller = new AbortController();
      controller.abort();

      const result = await collect(adapter.prompt(session, PROMPT, controller.signal, opts));
      expect(result.error).toBeUndefined();
      expect(result.events).toEqual([]);

      const log = await readFile(h.logPath, "utf8");
      expect(log).not.toContain("sess-abort recv prompt");

      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("reports isAlive accurately across live, crashed, disposed, and unknown sessions", async () => {
    const h = await createOmpHarness();
    const adapter = new OmpAdapter(h.ctx);
    try {
      expect(adapter.isAlive({ remoteId: "never-started", cwd: h.dir })).toBe(false);

      const crashOpts = h.options({
        env: { FAKE_OMP_SESSION: "sess-crash", FAKE_OMP_MODE: "crash-on-prompt" },
      });
      const crashing = await adapter.start(crashOpts, h.dir);
      expect(adapter.isAlive(crashing)).toBe(true);
      const crashResult = await collect(
        adapter.prompt(crashing, PROMPT, new AbortController().signal, crashOpts),
      );
      expect(crashResult.error).toBeDefined();
      expect(adapter.isAlive(crashing)).toBe(false);

      const liveOpts = h.options({
        env: { FAKE_OMP_SESSION: "sess-live", FAKE_OMP_MODE: "echo" },
      });
      const live = await adapter.start(liveOpts, h.dir);
      expect(adapter.isAlive(live)).toBe(true);
      await adapter.dispose(live);
      expect(adapter.isAlive(live)).toBe(false);
    } finally {
      await h.cleanup();
    }
  });
});
