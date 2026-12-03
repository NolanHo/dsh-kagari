/**
 * The shell tool through the service-side per-command supervisor: one socket,
 * a stub ssh target, exact streams and exit status, and no carrier vocabulary
 * in the successful result.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { ShelloutClient } from "../src/core/client.ts";
import { ShelloutHosts } from "../src/dsh/host-service.ts";
import { resolveConfig } from "../src/dsh/provider.ts";
import { registerShellTool } from "../src/dsh/tool.ts";

const repo = resolve(import.meta.dirname, "../..");
const cargoTarget = process.env.CARGO_TARGET_DIR
  ? resolve(process.env.CARGO_TARGET_DIR)
  : resolve(repo, "runner-rs/target");
const debugSvc = resolve(cargoTarget, "debug/dsh-shellout-runner");
const debugSup = resolve(cargoTarget, "debug/dsh-runner-sup");
const releaseSvc = resolve(cargoTarget, "release/dsh-shellout-runner");
const releaseSup = resolve(cargoTarget, "release/dsh-runner-sup");
const svc = process.env.DSH_SHELLOUT_RUNNER_BIN ?? (existsSync(debugSvc) ? debugSvc : releaseSvc);
const sup = process.env.DSH_SHELLOUT_SUP_BIN ?? (existsSync(debugSup) ? debugSup : releaseSup);
const stub = resolve(repo, "scripts/stub-ssh.sh");
const ready = existsSync(svc) && existsSync(sup) && existsSync(stub);

interface CapturedTool {
  execute: (args: Record<string, unknown>, exec: { signal: AbortSignal }) => Promise<string>;
}

function toolsStub(captured: CapturedTool[]) {
  return {
    register(tool: CapturedTool) {
      captured.push(tool);
      return () => {};
    },
  };
}

async function startSvc(root: string): Promise<ChildProcess> {
  const socket = join(root, "control.sock");
  const child = spawn(
    svc,
    [
      "--socket",
      socket,
      "--state",
      join(root, "state"),
      "--history",
      join(root, "history.sqlite"),
      "--cwd",
      root,
    ],
    {
      stdio: "ignore",
      env: { ...process.env, STUB_SSH_LOG: join(root, "ssh.log") },
    },
  );
  const deadline = Date.now() + 20_000;
  while (!existsSync(socket)) {
    if (Date.now() > deadline) throw new Error("the service did not start");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return child;
}

interface FakeJob {
  id: string;
  streams: { stdout: string; stderr: string };
  progress: string[];
  cancel?: () => void;
  done?: Promise<{ status: string; detail: string }>;
}

function jobsStub(job: FakeJob) {
  return {
    start(spec: {
      output: readonly { channel: string; read: (from: number) => { text: string } }[];
      run: (handle: { id: string; updateProgress: (line: string) => void }) => {
        cancel: () => void;
        done: Promise<{ status: string; detail: string }>;
      };
    }) {
      const hooks = spec.run({
        id: job.id,
        updateProgress: (line: string) => {
          job.progress.push(line);
        },
      });
      job.cancel = hooks.cancel;
      job.done = hooks.done.then((outcome) => {
        const read = (channel: string) =>
          spec.output.find((source) => source.channel === channel)?.read(0).text ?? "";
        job.streams.stdout = read("stdout");
        job.streams.stderr = read("stderr");
        return outcome;
      });
      return job.id;
    },
  };
}

async function harness(job?: FakeJob) {
  const root = mkdtempSync(join(tmpdir(), "shell-tool-sup-"));
  const runner = await startSvc(root);
  const client = await ShelloutClient.connect({
    socketPath: join(root, "control.sock"),
    bootId: "tool-test",
    connectTimeoutMs: 5_000,
  });
  const killClient = await ShelloutClient.connect({
    socketPath: join(root, "control.sock"),
    bootId: "tool-test-kill",
    connectTimeoutMs: 5_000,
  });
  const watchClient = await ShelloutClient.connect({
    socketPath: join(root, "control.sock"),
    bootId: "tool-test-watch",
    connectTimeoutMs: 5_000,
  });
  const config = resolveConfig({ maxTimeoutMs: 10_000 }, { HOME: root });
  const hosts = new ShelloutHosts({
    hosts: {
      fake: { target: "fake", ssh: [stub], root: join(root, "remote") },
    },
    autoAliases: false,
    config,
  });
  hosts.setServiceClient(client, killClient, watchClient);
  const captured: CapturedTool[] = [];
  await registerShellTool(
    {
      inject: (_services: string[], callback: (scope: unknown) => void) =>
        callback({
          tools: toolsStub(captured),
          get: (name: string) => (name === "jobs" && job !== undefined ? jobsStub(job) : undefined),
        }),
      effect: () => {},
      get: (name: string) => (name === "jobs" && job !== undefined ? jobsStub(job) : undefined),
    } as never,
    {
      hosts,
      readScript: async (path) => ({
        path,
        bytes: Buffer.from(`#!/bin/sh\nprintf 'script-ok:%s' "$1"\n`),
      }),
    },
  );
  return { root, runner, client, hosts, tool: captured[0]! };
}

describe.skipIf(!ready)("shell tool via sup", () => {
  it("runs a command with exact streams and no internal vocabulary", async () => {
    const h = await harness();
    try {
      const result = await h.tool.execute(
        { host: "fake", command: "printf tool-ok; printf tool-err >&2; exit 5" },
        { signal: new AbortController().signal },
      );
      expect(result).toContain("host: fake");
      expect(result).toContain("exit: 5");
      expect(result).toContain("stdout:\ntool-ok");
      expect(result).toContain("stderr:\ntool-err");
      expect(result).not.toContain("jobs/");
      expect(result).not.toContain("sup ");
      expect(result).not.toContain("state=");
      expect(
        readFileSync(join(h.root, "ssh.log"), "utf8").trim().split("\n").length,
      ).toBeGreaterThanOrEqual(3);
    } finally {
      h.client.close();
      h.hosts.close();
      h.runner.kill("SIGTERM");
    }
  }, 30_000);

  it("starts a background run, streams it, and settles the job exactly once", async () => {
    const job: FakeJob = { id: "shell-1", streams: { stdout: "", stderr: "" }, progress: [] };
    const h = await harness(job);
    try {
      const result = await h.tool.execute(
        { host: "fake", command: "printf bg-out; printf bg-err >&2", background: true },
        { signal: new AbortController().signal },
      );
      expect(result).toContain("started shell job shell-1 on fake");
      expect(result).toContain("(run ");
      const outcome = await job.done;
      expect(outcome).toEqual({ status: "completed", detail: "exit code: 0" });
      expect(job.streams.stdout).toBe("bg-out");
      expect(job.streams.stderr).toBe("bg-err");
      expect(job.progress.length).toBeGreaterThanOrEqual(1);
      expect(job.progress[0]).toMatch(/^running \d+s · \d+ (B|KB|MB)( · pid \d+)?$/);
    } finally {
      h.client.close();
      h.hosts.close();
      h.runner.kill("SIGTERM");
    }
  }, 30_000);

  it("returns exact bytes for a settled run's read", async () => {
    const job: FakeJob = { id: "shell-2", streams: { stdout: "", stderr: "" }, progress: [] };
    const h = await harness(job);
    try {
      await h.tool.execute(
        { host: "fake", command: "printf done-out", background: true },
        { signal: new AbortController().signal },
      );
      await job.done;

      const [run] = await h.hosts.listRuns({ state: "all" });
      expect(run?.state).toBe("exited");
      const read = await h.hosts.readRun({ runId: run!.id, stream: "stdout", offset: 0 });
      expect(read.settled).toBe(true);
      expect(read.nextOffset).toBe(8);
      expect(Buffer.from(read.dataBase64, "base64").toString("utf8")).toBe("done-out");
    } finally {
      h.client.close();
      h.hosts.close();
      h.runner.kill("SIGTERM");
    }
  }, 30_000);

  it("sends a script body and args verbatim", async () => {
    const h = await harness();
    try {
      const result = await h.tool.execute(
        { host: "fake", script: "ignored-by-read-script.sh", args: ["a b"] },
        { signal: new AbortController().signal },
      );
      expect(result).toContain("script-ok:a b");
      expect(result).toContain("exit: 0");
    } finally {
      h.client.close();
      h.hosts.close();
      h.runner.kill("SIGTERM");
    }
  }, 30_000);

  it("renders a structured install failure", async () => {
    const h = await harness();
    try {
      const badHost = "bad";
      // Replace the host config used by the service payload.
      (h.hosts as unknown as { options: { hosts: Record<string, unknown> } }).options.hosts[
        badHost
      ] = {
        target: "fake",
        ssh: ["/definitely/missing/ssh"],
        root: join(h.root, "bad-remote"),
      };
      const result = await h.tool.execute(
        { host: badHost, command: "true" },
        { signal: new AbortController().signal },
      );
      expect(result).toContain("phase: transport");
      expect(result).toContain("host: bad");
      expect(result).toContain("alternative (run it yourself with the bash tool):");
      expect(result).toContain("ssh bad");
      expect(result).not.toContain("jobs/");
    } finally {
      h.client.close();
      h.hosts.close();
      h.runner.kill("SIGTERM");
    }
  }, 30_000);

  it("ends a watch promptly when its signal aborts", async () => {
    const h = await harness();
    const runId = randomUUID();
    const abort = new AbortController();
    try {
      await h.hosts.startOn("fake", {
        runId,
        command: "sleep 5",
        timeoutMs: 10_000,
      });
      const started = Date.now();
      const watch = (async () => {
        for await (const _event of h.hosts.watchRun({
          runId,
          streams: ["stdout"],
          maxWaitMs: 5_000,
          signal: abort.signal,
        })) {
          // The command emits no output; presence of an event is not required.
        }
      })();
      setTimeout(() => {
        abort.abort();
      }, 50);
      await Promise.race([
        watch,
        new Promise((_, reject) => {
          const timer = setTimeout(() => {
            reject(new Error("watch did not end after abort"));
          }, 1_500);
          timer.unref();
        }),
      ]);
      expect(Date.now() - started).toBeLessThan(1_500);
      await h.hosts.killRun(runId);
    } finally {
      h.client.close();
      h.hosts.close();
      h.runner.kill("SIGTERM");
    }
  }, 30_000);

  it("watches both streams independently from their offsets", async () => {
    const h = await harness();
    const runId = randomUUID();
    try {
      await h.hosts.startOn("fake", {
        runId,
        command: "printf out; sleep 0.1; printf err >&2; sleep 0.1; exit 7",
        timeoutMs: 10_000,
      });
      const events: {
        stream: "stdout" | "stderr";
        nextOffset: number;
        dataBase64: string;
        settled: boolean;
      }[] = [];
      for await (const event of h.hosts.watchRun({ runId, maxWaitMs: 2_000 })) {
        events.push(event);
        if (events.filter((entry) => entry.settled).length === 2) break;
      }
      const text = (stream: "stdout" | "stderr") =>
        events
          .filter((entry) => entry.stream === stream)
          .map((entry) => Buffer.from(entry.dataBase64, "base64").toString("utf8"))
          .join("");
      expect(text("stdout")).toBe("out");
      expect(text("stderr")).toBe("err");
      const stdout = events.filter((entry) => entry.stream === "stdout");
      const stderr = events.filter((entry) => entry.stream === "stderr");
      expect(stdout.at(-1)?.settled).toBe(true);
      expect(stderr.at(-1)?.settled).toBe(true);
      expect(Math.max(...stdout.map((entry) => entry.nextOffset))).toBe(3);
      expect(Math.max(...stderr.map((entry) => entry.nextOffset))).toBe(3);
    } finally {
      h.client.close();
      h.hosts.close();
      h.runner.kill("SIGTERM");
    }
  }, 30_000);
});
