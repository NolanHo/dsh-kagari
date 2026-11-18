/**
 * Host service: one transport cache, one script upload path, and the direct
 * ssh execution shape shared by tools and runtime adapters.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { ShelloutHosts } from "../src/dsh/host-service.ts";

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

function service(): ShelloutHosts {
  return new ShelloutHosts({
    hosts: { fake: { target: "fake", ssh: [fakeRemote], mode: "ssh" } },
    autoAliases: false,
    config,
    connect: async () => {
      throw new Error("runner connection is not used by the ssh path");
    },
  });
}

describe.skipIf(!ready)("host service", () => {
  it("runs a command through the direct ssh path with split streams", async () => {
    const hosts = service();
    try {
      const execution = await hosts.execute("fake", {
        command: "printf out; printf err >&2; exit 3",
        timeoutMs: 5_000,
      });
      const result = await execution.result();
      expect(result.exitCode).toBe(3);
      expect(result.stdout.text).toBe("out");
      expect(result.stderr.text).toBe("err");
      expect(result.timedOut).toBe(false);
    } finally {
      hosts.close();
    }
  }, 30_000);

  it("uploads one file and cleans up only its own directory", async () => {
    const hosts = service();
    const source = join(mkdtempSync(join(tmpdir(), "shellout-upload-")), "hello world.sh");
    writeFileSync(source, "#!/bin/sh\nprintf uploaded\n");
    try {
      const uploaded = await hosts.upload("fake", source, { bytes: readFileSync(source) });
      expect(uploaded.path).toMatch(/dsh-shellout-scripts-/);
      expect(uploaded.path).toMatch(/hello_world\.sh$/);
      const execution = await hosts.execute("fake", {
        command: `sh '${uploaded.path}'`,
        timeoutMs: 5_000,
      });
      expect((await execution.result()).stdout.text).toBe("uploaded");
      await uploaded.cleanup();
      expect(existsSync(uploaded.path)).toBe(false);
    } finally {
      hosts.close();
    }
  }, 30_000);

  it("runs inline runtime code through remote stdin", async () => {
    const hosts = service();
    try {
      const execution = await hosts.execute("fake", {
        command: "python3 -",
        stdin: "print('remote-python')",
        timeoutMs: 5_000,
      });
      expect((await execution.result()).stdout.text).toBe("remote-python\n");
    } finally {
      hosts.close();
    }
  }, 30_000);

  it("uploads a python script and runs it remotely", async () => {
    const hosts = service();
    const source = join(mkdtempSync(join(tmpdir(), "shellout-python-")), "run.py");
    writeFileSync(source, "print('uploaded-python')\n");
    try {
      const uploaded = await hosts.upload("fake", source, { bytes: readFileSync(source) });
      const execution = await hosts.execute("fake", {
        command: `python3 '${uploaded.path}'`,
        timeoutMs: 5_000,
      });
      expect((await execution.result()).stdout.text).toBe("uploaded-python\n");
      await uploaded.cleanup();
    } finally {
      hosts.close();
    }
  }, 30_000);

  it("exposes direct-ssh output while the run is live", async () => {
    const hosts = service();
    try {
      const execution = await hosts.execute("fake", {
        command: "printf a; sleep 0.2; printf b",
        timeoutMs: 5_000,
        onExpiry: "none",
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(execution.observed.stdout.readFrom(0).text).toContain("a");
      await execution.done;
      expect(execution.observed.stdout.readFrom(0).text).toBe("ab");
    } finally {
      hosts.close();
    }
  }, 30_000);

  it("settles a runner execution when the connection is lost", async () => {
    let close: (() => void) | undefined;
    let execPayload: { spec: { cwd: string } } | undefined;
    const client = {
      descriptor: { cwd: "/srv", timeoutMs: 5_000, maxTimeoutMs: 5_000, maxOutputBytes: 1024 },
      executions: [],
      request: async (method: string, payload: unknown) => {
        if (method === "exec") execPayload = payload as { spec: { cwd: string } };
        return method === "readStream" ? { text: "", nextOffset: 0, lossy: false } : {};
      },
      onSettled: () => () => {},
      onClose: (listener: () => void) => {
        close = listener;
        return () => {};
      },
      onDisconnect: () => () => {},
      onReconnect: () => () => {},
      close: () => {},
    };
    const hosts = new ShelloutHosts({
      hosts: { fake: { target: "fake", mode: "runner", cwd: "/srv/app" } },
      autoAliases: false,
      config,
      connect: async () => client as never,
    });
    try {
      const execution = await hosts.execute("fake", { command: "sleep 60", timeoutMs: 5_000 });
      expect(execPayload?.spec.cwd).toBe("/srv/app");
      const other = await hosts.execute("fake", {
        command: "sleep 60",
        workdir: "/tmp/other",
        timeoutMs: 5_000,
      });
      expect(execPayload?.spec.cwd).toBe("/tmp/other");
      close?.();
      expect((await execution.result()).exitCode).toBeNull();
      expect((await other.result()).exitCode).toBeNull();
      expect(execution.status).toBe("killed");
    } finally {
      hosts.close();
    }
  }, 30_000);

  it("marks direct output as truncated instead of claiming completeness", async () => {
    const hosts = service();
    try {
      const execution = await hosts.execute("fake", {
        command: "head -c 5000000 /dev/zero | tr '\\0' x",
        timeoutMs: 20_000,
      });
      const result = await execution.result();
      expect(result.stdout.truncated).toBe(true);
      expect(result.stdout.text.length).toBe(4 * 1024 * 1024);
    } finally {
      hosts.close();
    }
  }, 30_000);

  it("refuses an unknown host before touching a transport", async () => {
    const hosts = service();
    try {
      expect(() => hosts.entryFor("missing")).toThrow(/unknown remote_host/);
    } finally {
      hosts.close();
    }
  });
});
