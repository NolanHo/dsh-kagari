/**
 * In-process Rust N-API runner tests: exercises real command execution via
 * `dsh-runner-sup`, error field propagation (`code`, `phase`, `missing`),
 * concurrent non-blocking requests, clean teardown, and `apply()` mode routing.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";
import type {
  HelloResponse,
  SupKillResponse,
  SupListResponse,
  SupReadResponse,
  SupRunResponse,
  SupStartResponse,
} from "dsh-shellout-protocol";

import {
  EXPECTED_NATIVE_CONTRACT_SIGNATURE,
  isMatchingNativeAddon,
} from "../src/core/native-client.js";
import {
  NativeShelloutClient,
  ShelloutRpcError,
  apply,
  isNativeAddonAvailable,
  resolveConfig,
  resolveDefaultSupBinaryPath,
  type ShelloutHosts,
} from "../src/index.js";

const scratchDirs: string[] = [];

function makeScratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createClient(root: string): NativeShelloutClient {
  return NativeShelloutClient.create({
    stateDir: join(root, "state"),
    historyPath: join(root, "history.sqlite"),
    cwd: root,
    supBinaryPath: resolveDefaultSupBinaryPath(),
    timeoutMs: 15_000,
    maxTimeoutMs: 60_000,
    maxOutputBytes: 64_000,
  });
}

function stubContext(): {
  ctx: Record<string, unknown>;
  getHosts: () => ShelloutHosts | undefined;
  warnings: string[];
  infos: string[];
  dispose: () => void;
} {
  let providedHosts: ShelloutHosts | undefined;
  const warnings: string[] = [];
  const infos: string[] = [];
  const disposers: Array<() => void> = [];
  const ctx = {
    provide(name: string, value: unknown): void {
      if (name === "shelloutHosts") providedHosts = value as ShelloutHosts;
    },
    effect(run: () => void | (() => void)): () => void {
      const disposer = run();
      if (typeof disposer === "function") disposers.push(disposer);
      return () => {};
    },
    get(): undefined {
      return undefined;
    },
    inject(_names: string[], run: (scope: unknown) => void): void {
      run({ tools: { register: () => () => {} } });
    },
    logger: {
      warn: (message: string) => warnings.push(message),
      info: (message: string) => infos.push(message),
    },
  };
  return {
    ctx,
    getHosts: () => providedHosts,
    warnings,
    infos,
    dispose: () => {
      for (const disposer of disposers) disposer();
    },
  };
}

const hasNativeAddon = isNativeAddonAvailable();

describe("NativeShelloutClient contract signature validation", () => {
  test("matches current contract signature, rejects stale signatures, and respects disable env", () => {
    expect(isNativeAddonAvailable({ DSH_SHELLOUT_DISABLE_NATIVE: "1" })).toBe(false);
    const valid = {
      nativeContractSignature: () => EXPECTED_NATIVE_CONTRACT_SIGNATURE,
      NativeShelloutRunner: { create: () => ({}) },
    };
    expect(isMatchingNativeAddon(valid)).toBe(true);
    expect(
      isMatchingNativeAddon({
        ...valid,
        nativeContractSignature: () => "dsh-shellout-native:v0:stale",
      }),
    ).toBe(false);
    expect(
      isMatchingNativeAddon({
        ...valid,
        nativeContractSignature: undefined,
      }),
    ).toBe(false);
  });
});

describe.runIf(hasNativeAddon)("NativeShelloutClient (in-process N-API)", () => {
  test("handles hello, ping, and supRun via real dsh-runner-sup", async () => {
    const root = makeScratch("dsh-native-run-");
    const client = createClient(root);
    try {
      expect(client.connected).toBe(true);

      const hello = await client.request<HelloResponse>("hello", {
        protocol: "2.0",
        bootId: "native-boot-1",
        clientBuild: "test",
      });
      expect(hello.protocol).toBe("2.0");
      expect(hello.descriptor.cwd).toBe(root);
      expect(hello.descriptor.timeoutMs).toBe(15_000);
      expect(hello.descriptor.maxTimeoutMs).toBe(60_000);
      expect(hello.descriptor.maxOutputBytes).toBe(64_000);

      const ping = await client.request<{ ok: boolean }>("ping", { bootId: "native-boot-1" });
      expect(ping.ok).toBe(true);

      const run = await client.request<SupRunResponse>("supRun", {
        runId: `native-run-${randomUUID()}`,
        command: "printf 'hello-native\\n'; printf 'err-native\\n' >&2; exit 3",
        timeoutMs: 10_000,
      });
      expect(run.stdout).toBe("hello-native");
      expect(run.stderr).toBe("err-native");
      expect(run.exitCode).toBe(3);
      expect(run.signal).toBeNull();
      expect(run.timedOut).toBe(false);
    } finally {
      await client.closeAsync();
    }
  });

  test("supports supStart, supRead, supList, and supKill lifecycle", async () => {
    const root = makeScratch("dsh-native-lifecycle-");
    const client = createClient(root);
    try {
      const runId = `native-bg-${randomUUID()}`;
      const started = await client.request<SupStartResponse>("supStart", {
        runId,
        command: "printf 'line-1\\n'; sleep 30",
        timeoutMs: 30_000,
        owner: "sess-native",
        jobRef: "job-native-1",
      });
      expect(started.runId).toBe(runId);
      expect(started.state).toBe("running");
      expect(started.carrier).toBe("sup");

      // Wait for first line on stdout.
      const read1 = await client.request<SupReadResponse>("supRead", {
        runId,
        stream: "stdout",
        offset: 0,
        maxMs: 5_000,
      });
      expect(Buffer.from(read1.dataBase64, "base64").toString("utf8")).toBe("line-1\n");
      expect(read1.nextOffset).toBe(7);
      expect(read1.settled).toBe(false);

      // Verify supList shows the running job with owner/jobRef.
      const listed = await client.request<SupListResponse>("supList", {
        owner: "sess-native",
        state: "running",
      });
      expect(listed.runs.some((r) => r.id === runId && r.jobRef === "job-native-1")).toBe(true);

      // Kill it and verify settlement.
      const killed = await client.request<SupKillResponse>("supKill", { runId });
      expect(killed.killed).toBe(true);

      const finalRead = await client.request<SupReadResponse>("supRead", {
        runId,
        stream: "stdout",
        offset: read1.nextOffset,
        maxMs: 5_000,
      });
      expect(finalRead.settled).toBe(true);
      expect(finalRead.signal).not.toBeNull();
    } finally {
      await client.closeAsync();
    }
  });

  test("propagates ShelloutRpcError with exact code, phase, and missing fields", async () => {
    const root = makeScratch("dsh-native-errors-");
    const client = createClient(root);
    try {
      // Version mismatch error -> code = "version".
      await expect(
        client.request("hello", { protocol: "1.0", bootId: "b1", clientBuild: "test" }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(ShelloutRpcError);
        const rpc = error as ShelloutRpcError;
        expect(rpc.code).toBe("version");
        return true;
      });

      // Missing interpreter -> code = "sup", phase = "start", missing = "/definitely/missing/interp".
      await expect(
        client.request("supRun", {
          runId: `native-missing-${randomUUID()}`,
          script: "#!/definitely/missing/interp\necho hi\n",
          timeoutMs: 10_000,
        }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(ShelloutRpcError);
        const rpc = error as ShelloutRpcError;
        expect(rpc.code).toBe("sup");
        expect(rpc.phase).toBe("start");
        expect(rpc.missing?.replace(/\0+$/, "")).toBe("/definitely/missing/interp");
        return true;
      });

      // Unknown runId -> code = "sup".
      await expect(
        client.request("supRead", { runId: "no-such-run", stream: "stdout", offset: 0 }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(ShelloutRpcError);
        const rpc = error as ShelloutRpcError;
        expect(rpc.code).toBe("sup");
        expect(rpc.message).toMatch(/unknown runId/);
        return true;
      });
    } finally {
      await client.closeAsync();
    }
  });

  test("handles concurrent supRead and supKill without blocking each other", async () => {
    const root = makeScratch("dsh-native-concurrent-");
    const client = createClient(root);
    try {
      const runId = `native-conc-${randomUUID()}`;
      await client.request<SupStartResponse>("supStart", {
        runId,
        command: "sleep 30",
        timeoutMs: 30_000,
        owner: "sess-conc",
      });

      // Start a long-waiting supRead (10s window), then concurrently issue supList & supKill.
      const readPromise = client.request<SupReadResponse>("supRead", {
        runId,
        stream: "stdout",
        offset: 0,
        maxMs: 10_000,
      });

      // Give supRead a moment to enter its wait before issuing concurrent control calls.
      await new Promise((resolve) => setTimeout(resolve, 100));

      const controlStart = Date.now();
      const [listed, killed] = await Promise.all([
        client.request<SupListResponse>("supList", { owner: "sess-conc", state: "running" }),
        client.request<SupKillResponse>("supKill", { runId }),
      ]);
      const controlElapsed = Date.now() - controlStart;

      expect(listed.runs.some((r) => r.id === runId)).toBe(true);
      expect(killed.killed).toBe(true);
      // Control calls must finish well under the 10s supRead wait window.
      expect(controlElapsed).toBeLessThan(3_000);

      // The waiting supRead must wake up and report settlement promptly once killed.
      const readResult = await readPromise;
      expect(readResult.settled).toBe(true);
    } finally {
      await client.closeAsync();
    }
  });

  test("close() marks disconnected and rejects subsequent requests cleanly", async () => {
    const root = makeScratch("dsh-native-close-");
    const client = createClient(root);
    expect(client.connected).toBe(true);

    client.close();
    expect(client.connected).toBe(false);
    await client.closeAsync();

    await expect(client.request("ping", {})).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ShelloutRpcError);
      expect((error as ShelloutRpcError).code).toBe("protocol");
      expect((error as ShelloutRpcError).message).toMatch(/closed/);
      return true;
    });
  });
});

describe("mode resolution & apply() integration", () => {
  test("resolveConfig selects native when addon is available, socket on explicit socketPath or disable flag", () => {
    const expectedAuto = isNativeAddonAvailable({}) ? "native" : "socket";
    expect(resolveConfig({}, {}).mode).toBe(expectedAuto);
    expect(resolveConfig({ mode: "auto" }, {}).mode).toBe(expectedAuto);
    expect(resolveConfig({ mode: "native" }, {}).mode).toBe("native");
    expect(resolveConfig({ mode: "socket" }, {}).mode).toBe("socket");
    expect(resolveConfig({ socketPath: "/tmp/explicit.sock" }, {}).mode).toBe("socket");
    expect(resolveConfig({}, { DSH_SHELLOUT_DISABLE_NATIVE: "1" }).mode).toBe("socket");
  });

  test.runIf(hasNativeAddon)(
    "apply() auto mode initializes in-process native runner immediately and runs commands",
    async () => {
      const root = makeScratch("dsh-apply-native-");
      const { ctx, getHosts, warnings, infos, dispose } = stubContext();
      try {
        await apply(ctx as never, {
          stateDir: join(root, "state"),
          historyPath: join(root, "history.sqlite"),
          cwd: root,
          supBinaryPath: resolveDefaultSupBinaryPath(),
          hosts: {},
        });
        const hosts = getHosts();
        expect(hosts).toBeDefined();
        expect(hosts!.isConnected()).toBe(true);
        expect(warnings).toHaveLength(0);
        expect(infos.join("\n")).toMatch(/in-process native runner ready/);

        const result = await hosts!.runLocal({
          runId: `apply-local-${randomUUID()}`,
          command: "printf 'apply-native-ok\\n'",
          timeoutMs: 10_000,
        });
        expect(result.stdout).toBe("apply-native-ok");
        expect(result.exitCode).toBe(0);
      } finally {
        dispose();
      }
      expect(getHosts()?.isConnected()).toBe(false);
    },
  );

  test("apply() falls back to socket mode when DSH_SHELLOUT_DISABLE_NATIVE=1", async () => {
    const root = makeScratch("dsh-apply-disable-native-");
    const prevDisable = process.env.DSH_SHELLOUT_DISABLE_NATIVE;
    const prevHome = process.env.DSH_HOME;
    process.env.DSH_SHELLOUT_DISABLE_NATIVE = "1";
    process.env.DSH_HOME = root;
    const { ctx, getHosts, warnings, dispose } = stubContext();
    try {
      await apply(ctx as never, {
        connectTimeoutMs: 20,
        connectRetryMs: 40,
        hosts: {},
      });
      expect(getHosts()?.isConnected()).toBe(false);
      expect(warnings.join("\n")).toMatch(/runner socket/);
    } finally {
      dispose();
      if (prevDisable === undefined) delete process.env.DSH_SHELLOUT_DISABLE_NATIVE;
      else process.env.DSH_SHELLOUT_DISABLE_NATIVE = prevDisable;
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
    }
  });
});
