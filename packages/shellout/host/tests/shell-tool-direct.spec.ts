/**
 * `shell` tool on a direct-ssh host: a single script uploads inside the call,
 * runs, and disappears without a separate rsync tool call.
 */
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { ShelloutHosts } from "../src/dsh/host-service.ts";
import { registerShellTool } from "../src/dsh/tool.ts";

const repo = resolve(import.meta.dirname, "../..");
const fakeRemote = resolve(repo, "scripts/fake-remote.sh");
const ready = existsSync(fakeRemote);

const config = {
  local: {
    timeoutMs: 10_000,
    maxTimeoutMs: 10_000,
    maxOutputBytes: 1_048_576,
    maxSpillBytes: 1_048_576,
    graceMs: 100,
  },
} as never;

describe.skipIf(!ready)("shell tool direct host", () => {
  it("uploads a single script and runs it as one call", async () => {
    const tools: Array<{
      execute: (args: Record<string, unknown>, exec: unknown) => Promise<string>;
    }> = [];
    const ctx = {
      inject: (_services: string[], callback: (scope: unknown) => void) =>
        callback({ tools: { register: (tool: (typeof tools)[number]) => tools.push(tool) } }),
      effect: () => {},
    };
    const hosts = new ShelloutHosts({
      hosts: { fake: { target: "fake", ssh: [fakeRemote], mode: "ssh" } },
      autoAliases: false,
      config,
      connect: async () => {
        throw new Error("not used");
      },
    });
    await registerShellTool(ctx as never, {
      hosts,
      local: {} as never,
      readScript: async (path) => ({
        path,
        bytes: Buffer.from("#!/bin/sh\nprintf from-fs-bytes\n"),
      }),
    });
    const tool = tools[0] as {
      execute: (args: Record<string, unknown>, exec: unknown) => Promise<string>;
    };
    const source = join(mkdtempSync(join(tmpdir(), "shellout-tool-script-")), "run.sh");
    writeFileSync(source, "#!/bin/sh\nprintf uploaded-tool\n");
    const result = await tool.execute(
      { script: source, host: "fake" },
      { signal: new AbortController().signal },
    );
    expect(result).toContain("host: fake");
    expect(result).toContain("path: ssh (no runner there)");
    expect(result).toContain("from-fs-bytes");
    expect(result).toContain("exit: 0");
    hosts.close();
  }, 30_000);

  it("runs a local tty script without trying to upload it", async () => {
    const tools: Array<{
      execute: (args: Record<string, unknown>, exec: unknown) => Promise<string>;
    }> = [];
    const ctx = {
      inject: (_services: string[], callback: (scope: unknown) => void) =>
        callback({ tools: { register: (tool: (typeof tools)[number]) => tools.push(tool) } }),
      effect: () => {},
    };
    const hosts = new ShelloutHosts({
      hosts: {},
      autoAliases: false,
      config,
      connect: async () => {
        throw new Error("not used");
      },
    });
    await registerShellTool(ctx as never, {
      hosts,
      local: {} as never,
      readScript: async (path) => ({ path, bytes: Buffer.from("") }),
    });
    const source = join(mkdtempSync(join(tmpdir(), "shellout-tool-tty-")), "run.sh");
    writeFileSync(source, "#!/bin/sh\nprintf local-tty\n");
    const result = await tools[0]!.execute(
      { script: source, tty: true },
      { signal: new AbortController().signal },
    );
    expect(result).toContain("local-tty");
    hosts.close();
  }, 30_000);
});
