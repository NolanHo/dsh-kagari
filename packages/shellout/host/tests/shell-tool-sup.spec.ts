/**
 * The shell tool through the service-side per-command supervisor: one socket,
 * a stub ssh target, exact streams and exit status, and no carrier vocabulary
 * in the successful result.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { ShelloutClient } from "../src/core/client.ts";
import { ShelloutHosts } from "../src/dsh/host-service.ts";
import { registerShellTool } from "../src/dsh/tool.ts";

const repo = resolve(import.meta.dirname, "../..");
const svc = resolve(repo, "runner-rs/target/debug/dsh-shellout-runner");
const sup = resolve(repo, "runner-rs/target/debug/dsh-runner-sup");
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

async function harness() {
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
  const config = {
    local: {
      timeoutMs: 10_000,
      maxTimeoutMs: 10_000,
      maxOutputBytes: 1_048_576,
      maxSpillBytes: 1_048_576,
      graceMs: 100,
    },
  } as never;
  const hosts = new ShelloutHosts({
    hosts: {
      fake: { target: "fake", ssh: [stub], root: join(root, "remote") },
    },
    autoAliases: false,
    config,
  });
  hosts.setServiceClient(client, killClient);
  const captured: CapturedTool[] = [];
  await registerShellTool(
    {
      inject: (_services: string[], callback: (scope: unknown) => void) =>
        callback({ tools: toolsStub(captured) }),
      effect: () => {},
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
});
