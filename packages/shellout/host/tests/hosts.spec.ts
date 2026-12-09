/**
 * Host aliases are the only thing the model names, so a wrong one has to be
 * answered with the configured names rather than with a shell error from
 * whatever machine the typo happened to reach.
 */
import { describe, expect, it } from "vitest";

import { ShelloutHosts } from "../src/dsh/host-service.ts";
import {
  resolveHost,
  splitTarget,
  sshWordsFor,
  suggestAliases,
  type Hosts,
} from "../src/dsh/hosts.ts";
import { resolveConfig } from "../src/dsh/provider.ts";

const hosts: Hosts = {
  "gpu-a": {
    target: "root@gpu-a.example",
    root: "/var/lib/dsh-shellout",
    cwd: "/workspace",
  },
  "gpu-b": { target: "root@gpu-b.example" },
  lab: { target: "lab-1.example.test" },
};

describe("host registry", () => {
  it("resolves a configured alias", () => {
    expect(resolveHost(hosts, "lab").target).toBe("lab-1.example.test");
  });

  it("answers an unknown alias with the closest configured ones", () => {
    const suggestions = suggestAliases(hosts, "gpu-c");
    expect(suggestions).toContain("gpu-a");
    expect(suggestions).toContain("gpu-b");
    expect(() => resolveHost(hosts, "gpu-c")).toThrow(/Did you mean gpu-a, gpu-b/);
  });

  it("accepts a name the ssh config defines, but not an unconfigured address", () => {
    const aliases = ["gpu-a", "workstation"];
    expect(resolveHost(hosts, "workstation", { aliases })).toEqual({ target: "workstation" });
    expect(() => resolveHost({}, "root@192.0.2.5:2222", { aliases })).toThrow(/unknown host/);
    expect(resolveHost({ db: { target: "root@192.0.2.5:2222" } }, "db")).toEqual({
      target: "root@192.0.2.5:2222",
    });
    // Without the ssh list the same name is refused, so the fallback is what
    // makes it work rather than a loosened check.
    expect(() => resolveHost(hosts, "workstation")).toThrow(/unknown host/);
  });

  it("accepts bracketed IPv6 destinations and strips brackets for OpenSSH", () => {
    const entry = resolveHost({ six: { target: "root@[::1]:22" } }, "six");
    expect(splitTarget(entry.target)).toEqual({ destination: "root@::1", port: "22" });
    expect(splitTarget("user@[2001:db8::1]")).toEqual({ destination: "user@2001:db8::1" });
    expect(splitTarget("[2001:db8::1]:2222")).toEqual({ destination: "2001:db8::1", port: "2222" });
    expect(splitTarget("[2001:db8::1]")).toEqual({ destination: "2001:db8::1" });
  });

  it("rejects an ssh option-looking target", () => {
    expect(() => resolveHost({ bad: { target: "-oProxyCommand=sh" } }, "bad")).toThrow(
      /invalid ssh target/,
    );
    expect(() => resolveHost({}, "-oProxyCommand=sh", { aliases: ["-oProxyCommand=sh"] })).toThrow(
      /invalid ssh target/,
    );
  });

  it("says so when nothing is close and lists what exists", () => {
    expect(() => resolveHost(hosts, "zzzzzzzzzz")).toThrow(/Known hosts: gpu-a, gpu-b, lab/);
    expect(() => resolveHost({}, "anything")).toThrow(/No hosts are configured/);
  });

  it("carries a port written into the target", () => {
    expect(splitTarget("root@192.0.2.5:2222")).toEqual({
      destination: "root@192.0.2.5",
      port: "2222",
    });
    expect(splitTarget("mac-1.example.test")).toEqual({ destination: "mac-1.example.test" });
    // A host that already names its port keeps it, and is not given a second one.
    const entry = { target: "root@192.0.2.5:2222", ssh: ["ssh", "-p", "2200"] };
    expect(sshWordsFor(entry)).toEqual(["ssh", "-p", "2200"]);
    expect(sshWordsFor({ target: "root@192.0.2.5:2222" })).toEqual([
      "ssh",
      "-o",
      "BatchMode=yes",
      "-p",
      "2222",
    ]);
  });
});

describe("ShelloutHosts local execution & registerTool option", () => {
  it("defaults registerTool to true and allows suppressing the standalone shell tool", () => {
    expect(resolveConfig({}).registerTool).toBe(true);
    expect(resolveConfig({ registerTool: false }).registerTool).toBe(false);
  });

  it("tracks connection liveness and omits host on wire for startLocal/runLocal", async () => {
    const calls: { method: string; payload: unknown }[] = [];
    const service = new ShelloutHosts({
      hosts: {},
      autoAliases: false,
      config: resolveConfig({}),
    });
    expect(service.isConnected()).toBe(false);

    let supConnected = true;
    let supClosed = 0;
    let killClosed = 0;
    let watchClosed = 0;
    service.setServiceClient(
      {
        get connected() {
          return supConnected;
        },
        request: async (method: string, payload: unknown) => {
          calls.push({ method, payload });
          return {
            runId: "local-1",
            state: "running",
            carrier: "sup",
            tmux: false,
            timeoutMs: 600_000,
          };
        },
        close() {
          supClosed += 1;
          supConnected = false;
        },
      } as never,
      {
        close() {
          killClosed += 1;
        },
      } as never,
      {
        close() {
          watchClosed += 1;
        },
      } as never,
    );
    expect(service.isConnected()).toBe(true);

    // Dropping the underlying runner socket must flip isConnected() to false
    // so callers fall back instead of routing through a dead control plane.
    supConnected = false;
    expect(service.isConnected()).toBe(false);
    supConnected = true;
    expect(service.isConnected()).toBe(true);

    await service.startLocal(
      { runId: "local-1", command: "bash -i", cwd: "/work", timeoutMs: 600_000, pty: true },
      { owner: "session-1", jobRef: "job-1" },
    );
    expect(calls[0]!.method).toBe("supStart");
    expect((calls[0]!.payload as Record<string, unknown>).host).toBeUndefined();
    expect((calls[0]!.payload as Record<string, unknown>).pty).toBe(true);
    expect((calls[0]!.payload as Record<string, unknown>).owner).toBe("session-1");

    const written = await service.writeRun({
      runId: "local-1",
      dataBase64: Buffer.from("hi\n").toString("base64"),
    });
    expect(calls[1]!.method).toBe("supWrite");
    expect(calls[1]!.payload).toEqual({
      runId: "local-1",
      data: Buffer.from("hi\n").toString("base64"),
    });
    expect(written).toBeUndefined();

    service.close();
    expect(service.isConnected()).toBe(false);
    expect(supClosed).toBe(1);
    expect(killClosed).toBe(1);
    expect(watchClosed).toBe(1);
    await expect(service.listRuns()).resolves.toEqual([]);
  });

  it("forwards request.env in runOn and startOn", async () => {
    const calls: { method: string; payload: Record<string, unknown> }[] = [];
    const service = new ShelloutHosts({
      hosts: { box: { target: "ops@[2001:db8::1]:2222" } },
      autoAliases: false,
      config: resolveConfig({}),
    });
    service.setServiceClient({
      connected: true,
      request: async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        return method === "supRun"
          ? { stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false, truncated: false }
          : { runId: "r-1", state: "running", carrier: "sup", tmux: false, timeoutMs: 1_000 };
      },
      close() {},
    } as never);

    await service.runOn("box", {
      runId: "r-run",
      command: "env",
      timeoutMs: 1_000,
      env: { FOO: "bar" },
    });
    await service.startOn("box", {
      runId: "r-start",
      command: "env",
      timeoutMs: 1_000,
      env: { BAZ: "qux" },
    });

    expect(calls[0]!.method).toBe("supRun");
    expect(calls[0]!.payload.env).toEqual({ FOO: "bar" });
    expect((calls[0]!.payload.host as Record<string, unknown>).target).toBe("ops@2001:db8::1");
    expect(calls[1]!.method).toBe("supStart");
    expect(calls[1]!.payload.env).toEqual({ BAZ: "qux" });
  });
});
