import { describe, expect, it, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  apply,
  createKanonMemorySource,
  inject,
  KanonClient,
  registerKanonSearchTool,
  validateKanonWritePath,
} from "../src/index.ts";

function stubFetch(
  routes: Record<string, (body?: Record<string, unknown>) => unknown>,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url).pathname;
    const handler = routes[path];
    if (!handler) {
      return new Response("not found", { status: 404 });
    }
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const data = handler(body);
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

describe("KanonClient two-stage search", () => {
  it("queries knowledge first and falls back to memory when knowledge hits < limit", async () => {
    const calls: Array<{ surface?: unknown; query?: unknown; limit?: unknown }> = [];
    const client = new KanonClient({
      endpoint: "http://127.0.0.1:39090",
      fetchImpl: stubFetch({
        "/v1/query": (body) => {
          calls.push({ surface: body?.surface, query: body?.query, limit: body?.limit });
          if (body?.surface === "knowledge") {
            return {
              index: { indexed_seq: 42 },
              matches: [
                {
                  path: "knowledge/projects/dsh-kagari/README.md",
                  title: "dsh-kagari",
                  heading: "dsh-kagari",
                  score: 950,
                  snippet: "scheduler preset docs",
                },
              ],
            };
          }
          return {
            index: { indexed_seq: 42 },
            matches: [
              {
                path: "memory/2026/12/a1b2c3d4.md",
                title: "工具门控复盘",
                heading: "工具门控复盘",
                score: 520,
                snippet: "首轮保持 2 个记忆读工具",
              },
            ],
          };
        },
      }),
    });

    const res = await client.searchTwoStage({ query: "dsh-kagari", limit: 4 });
    expect(calls).toEqual([
      { surface: "knowledge", query: "dsh-kagari", limit: 4 },
      { surface: "memory", query: "dsh-kagari", limit: 4 },
    ]);
    expect(res.searchedSurfaces).toEqual(["knowledge", "memory"]);
    expect(res.matches).toHaveLength(2);
    expect(res.matches[0]?.surface).toBe("knowledge");
    expect(res.matches[1]?.surface).toBe("memory");
  });

  it("fills limit from knowledge first even when memory is queried in parallel", async () => {
    const surfaces: unknown[] = [];
    const client = new KanonClient({
      fetchImpl: stubFetch({
        "/v1/query": (body) => {
          surfaces.push(body?.surface);
          if (body?.surface === "knowledge") {
            return {
              matches: [
                { path: "knowledge/a.md", title: "A", score: 100 },
                { path: "knowledge/b.md", title: "B", score: 90 },
              ],
            };
          }
          return {
            matches: [{ path: "memory/c.md", title: "C", score: 200 }],
          };
        },
      }),
    });
    const res = await client.searchTwoStage({ query: "a", limit: 2 });
    expect(surfaces).toEqual(["knowledge", "memory"]);
    expect(res.searchedSurfaces).toEqual(["knowledge", "memory"]);
    expect(res.matches.map((m) => m.path)).toEqual(["knowledge/a.md", "knowledge/b.md"]);
  });

  it("fires knowledge and memory queries concurrently while preserving knowledge-first ordering and deduplication", async () => {
    const started: string[] = [];
    const resolvers = new Map<string, (response: Response) => void>();
    const client = new KanonClient({
      fetchImpl: ((_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          surface?: string;
        };
        const surface = String(body.surface ?? "");
        started.push(surface);
        return new Promise<Response>((resolve) => {
          resolvers.set(surface, resolve);
        });
      }) as typeof fetch,
    });

    const pending = client.searchTwoStage({ query: "cache", limit: 3 });
    // Both surfaces must be dispatched in parallel before either resolves.
    expect(started).toEqual(["knowledge", "memory"]);
    expect(resolvers.size).toBe(2);

    // Resolve memory first to verify knowledge-first ordering does not depend on arrival order.
    resolvers.get("memory")?.(
      new Response(
        JSON.stringify({
          index: { indexed_seq: 9 },
          matches: [
            { path: "knowledge/shared.md", title: "Dup", score: 999 },
            { path: "memory/m1.md", title: "M1", score: 80 },
            { path: "memory/m2.md", title: "M2", score: 70 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    resolvers.get("knowledge")?.(
      new Response(
        JSON.stringify({
          index: { indexed_seq: 10 },
          matches: [
            { path: "knowledge/shared.md", title: "Shared", score: 50 },
            { path: "knowledge/k2.md", title: "K2", score: 40 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res = await pending;
    expect(res.searchedSurfaces).toEqual(["knowledge", "memory"]);
    expect(res.indexedSeq).toBe(10);
    expect(res.matches.map((m) => m.path)).toEqual([
      "knowledge/shared.md",
      "knowledge/k2.md",
      "memory/m1.md",
    ]);
  });

  it("tolerates single-surface failure in auto mode and throws when both surfaces fail", async () => {
    const partialClient = new KanonClient({
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          surface?: string;
        };
        if (body.surface === "memory") {
          return new Response("boom", { status: 500 });
        }
        return new Response(
          JSON.stringify({
            index: { indexed_seq: 7 },
            matches: [{ path: "knowledge/ok.md", title: "OK", score: 100 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const partial = await partialClient.searchTwoStage({ query: "ok", limit: 3 });
    expect(partial.searchedSurfaces).toEqual(["knowledge"]);
    expect(partial.matches.map((m) => m.path)).toEqual(["knowledge/ok.md"]);

    const failingClient = new KanonClient({
      fetchImpl: (async () => new Response("unavailable", { status: 503 })) as typeof fetch,
    });
    await expect(failingClient.searchTwoStage({ query: "ok", limit: 3 })).rejects.toThrow(
      /kanon HTTP 503/,
    );
  });

  it("infers surface from explicit pathPrefix under auto mode", async () => {
    const surfaces: unknown[] = [];
    const client = new KanonClient({
      fetchImpl: stubFetch({
        "/v1/query": (body) => {
          surfaces.push(body?.surface);
          return {
            matches: [
              {
                path: `${typeof body?.pathPrefix === "string" ? body.pathPrefix : "worklog/"}worklog.md`,
                title: "Log",
                score: 90,
              },
            ],
          };
        },
      }),
    });
    const wl = await client.searchTwoStage({ query: "cutover", pathPrefix: "worklog/2026-12/" });
    expect(wl.searchedSurfaces).toEqual(["worklog"]);
    const mem = await client.searchTwoStage({ query: "cutover", pathPrefix: "memory/2026/" });
    expect(mem.searchedSurfaces).toEqual(["memory"]);
    const kn = await client.searchTwoStage({ query: "cutover", pathPrefix: "knowledge/ops/" });
    expect(kn.searchedSurfaces).toEqual(["knowledge"]);
    expect(surfaces).toEqual(["worklog", "memory", "knowledge"]);
  });
});

describe("validateKanonWritePath", () => {
  it("allows knowledge/, memory/, and worklog/ markdown paths and rejects artifacts, inbox, and traversal", () => {
    expect(validateKanonWritePath("knowledge/ops/test.md")).toEqual({
      relPath: "knowledge/ops/test.md",
      surface: "knowledge",
    });
    expect(validateKanonWritePath("memory/projects/demo.md")).toEqual({
      relPath: "memory/projects/demo.md",
      surface: "memory",
    });
    expect(validateKanonWritePath("worklog/2026-12/03-demo/worklog.md")).toEqual({
      relPath: "worklog/2026-12/03-demo/worklog.md",
      surface: "worklog",
    });
    expect(() => validateKanonWritePath("artifacts/datasets/train.md")).toThrow(/artifacts/);
    expect(() => validateKanonWritePath("memory/inbox/raw.md")).toThrow(/memory\/inbox/);
    expect(() => validateKanonWritePath("../outside.md")).toThrow(/escapes/);
    expect(() => validateKanonWritePath("/etc/passwd.md")).toThrow(/relative/);
    expect(() => validateKanonWritePath("knowledge/ops/script.sh")).toThrow(/\.md/);
  });
});

describe("createKanonMemorySource & kanon_search tool", () => {
  it("implements dsh-mnemon narrative Source facts, projection, search, and atomic write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kagari-memory-"));
    try {
      const client = new KanonClient({
        fetchImpl: stubFetch({
          "/v1/index/health": () => ({
            root: dir,
            current_seq: 10,
            indexed_seq: 10,
            lag: 0,
            document_count: 123,
            stale: false,
          }),
          "/v1/query": (body) =>
            body?.surface === "knowledge"
              ? {
                  index: { indexed_seq: 10 },
                  matches: [
                    {
                      path: "knowledge/ops/service.md",
                      title: "Service runbook",
                      heading: "Restart",
                      score: 800,
                      snippet: "supervisorctl restart dsh-web",
                    },
                  ],
                }
              : { index: { indexed_seq: 10 }, matches: [] },
        }),
      });

      const sourceDef = createKanonMemorySource({ cwd: dir, client });
      expect(sourceDef.manifest.role).toBe("narrative");
      expect(sourceDef.manifest.typeId).toBe("kanon");

      const runtime = sourceDef.create({
        sourceInstanceKey: "kagari-kanon-source",
        provenance: { packageName: "dsh-kagari-memory", entryId: "kagari-memory" },
      });

      const facts = await runtime.facts({
        scope: { storage: "global" },
        scenario: "turn",
        budget: {
          maxProjectionCharacters: 4000,
          maxRoutes: 4,
          maxActions: 4,
          maxEvidenceResults: 6,
          maxEvidenceCharacters: 4000,
        },
      });
      expect(facts.availability).toBe("ready");
      expect(facts.role).toBe("narrative");
      expect(facts.routeIds).toEqual(["search"]);

      const proj = await runtime.project({
        scope: { storage: "global" },
        sourceInstanceKey: "kagari-kanon-source",
        expectedRevision: facts.revision,
        includeProjection: true,
        mode: "routed",
        maxCharacters: 600,
      });
      expect(proj.fragments[0]?.text).toContain("123 docs indexed");
      expect(proj.readGrant?.schema).toBe("kanon-docs/v1");

      const evidence = await runtime.query!({
        view: { id: "v1", scope: { storage: "global" } },
        route: {
          id: "kagari-kanon-source:search",
          sourceInstanceKey: "kagari-kanon-source",
          sourceRouteId: "search",
          description: "search",
          capability: "search",
          inputSchema: {},
          readGrantId: proj.readGrant!.id,
          maxCalls: 6,
        },
        grant: proj.readGrant!,
        input: { query: "restart", limit: 4 },
      });
      expect(evidence.items).toHaveLength(1);
      expect(evidence.items[0]?.id).toBe("knowledge/ops/service.md");
      expect(evidence.items[0]?.text).toContain("[knowledge] knowledge/ops/service.md");

      const receipt = await runtime.mutate!({
        view: { id: "v1", scope: { storage: "global" } },
        offer: {
          id: "kagari-kanon-source:write",
          sourceInstanceKey: "kagari-kanon-source",
          sourceActionId: "write",
          description: "write",
          capability: "write",
          inputSchema: {},
        },
        input: {
          path: "knowledge/projects/demo/note.md",
          title: "Demo Note",
          content: "Verified design decision.",
        },
      });
      expect(receipt.status).toBe("succeeded");
      const written = readFileSync(join(dir, "knowledge/projects/demo/note.md"), "utf8");
      expect(written).toContain('title: "Demo Note"');
      expect(written).toContain("Verified design decision.");

      // Test named `kanon_search` tool
      let registeredTool: Record<string, unknown> | undefined;
      registerKanonSearchTool(
        {
          register(def) {
            registeredTool = def;
            return () => {};
          },
        },
        { client, cwd: dir },
      );
      expect(registeredTool).toBeDefined();
      const tool = registeredTool!;
      expect(tool.name).toBe("kanon_search");
      expect(String(tool.description)).toContain(dir);
      expect((tool.isConcurrencySafe as () => boolean)()).toBe(true);
      const toolOut = (await (
        tool.execute as (
          args: unknown,
          exec: unknown,
        ) => Promise<{ text: string; matches: unknown[] }>
      )({ query: "restart" }, {})) as { text: string; matches: unknown[] };
      expect(toolOut.matches).toHaveLength(1);
      expect(toolOut.text).toContain("knowledge/ops/service.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("operates read-only without a hardcoded docs root when cwd/docsRoot is omitted", async () => {
    const client = new KanonClient({
      fetchImpl: stubFetch({
        "/v1/index/health": () => ({
          root: "",
          current_seq: 1,
          indexed_seq: 1,
          lag: 0,
          document_count: 5,
          stale: false,
        }),
        "/v1/query": () => ({
          index: { indexed_seq: 1 },
          matches: [
            {
              path: "knowledge/ops/test.md",
              title: "Test",
              heading: "Test",
              score: 100,
              snippet: "ok",
            },
          ],
        }),
      }),
    });

    const sourceDef = createKanonMemorySource({ client });
    expect(sourceDef.manifest.actions).toEqual([]);
    expect(sourceDef.manifest.capabilities).not.toContain("write");

    const runtime = sourceDef.create({
      sourceInstanceKey: "kagari-kanon-source",
      provenance: { packageName: "dsh-kagari-memory", entryId: "kagari-memory" },
    });
    const receipt = await runtime.mutate!({
      view: { id: "v1", scope: { storage: "global" } },
      offer: {
        id: "kagari-kanon-source:write",
        sourceInstanceKey: "kagari-kanon-source",
        sourceActionId: "write",
        description: "write",
        capability: "write",
        inputSchema: {},
      },
      input: { path: "knowledge/a.md", content: "hi" },
    });
    expect(receipt.status).toBe("failed");

    let toolDef: Record<string, unknown> | undefined;
    registerKanonSearchTool(
      {
        register(def) {
          toolDef = def;
          return () => {};
        },
      },
      { client },
    );
    expect(toolDef).toBeDefined();
    expect(String(toolDef!.description)).not.toContain("/root/docs");
    const out = (await (
      toolDef!.execute as (
        args: unknown,
        exec: unknown,
      ) => Promise<{ docsRoot: string; text: string }>
    )({ query: "test" }, {})) as { docsRoot: string; text: string };
    expect(out.docsRoot).toBe("");
    expect(out.text).toContain("knowledge/ops/test.md");

    const patchText = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
    expect(patchText).not.toContain("/root/docs");
    expect(patchText).toContain("storageScope: custom");
  });

  it("enforces append-only writes on existing worklog.md files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kagari-memory-worklog-"));
    try {
      const client = new KanonClient({ fetchImpl: stubFetch({}) });
      const runtime = createKanonMemorySource({ cwd: dir, client }).create({
        sourceInstanceKey: "kagari-kanon-source",
        provenance: { packageName: "dsh-kagari-memory", entryId: "kagari-memory" },
      });
      const offer = {
        id: "kagari-kanon-source:write",
        sourceInstanceKey: "kagari-kanon-source",
        sourceActionId: "write",
        description: "write",
        capability: "write" as const,
        inputSchema: {},
      };
      const view = { id: "v1", scope: { storage: "global" as const } };

      // Creating a new worklog.md succeeds.
      const created = await runtime.mutate!({
        view,
        offer,
        input: {
          path: "worklog/2026-12/04-demo/worklog.md",
          title: "Demo Worklog",
          content: "## Entry 1\nStarted work.",
        },
      });
      expect(created.status).toBe("succeeded");
      const initial = readFileSync(join(dir, "worklog/2026-12/04-demo/worklog.md"), "utf8");
      expect(initial).toContain("## Entry 1");

      // Rewriting / dropping earlier entries fails and leaves disk untouched.
      const refused = await runtime.mutate!({
        view,
        offer,
        input: {
          path: "worklog/2026-12/04-demo/worklog.md",
          content: "## Entry 2\nRewrote history.",
        },
      });
      expect(refused.status).toBe("failed");
      expect(readFileSync(join(dir, "worklog/2026-12/04-demo/worklog.md"), "utf8")).toBe(initial);

      // Prefix-preserving append succeeds without duplicating frontmatter.
      const appended = await runtime.mutate!({
        view,
        offer,
        input: {
          path: "worklog/2026-12/04-demo/worklog.md",
          content: `${initial}\n## Entry 2\nFinished work.\n`,
        },
      });
      expect(appended.status).toBe("succeeded");
      const afterAppend = readFileSync(join(dir, "worklog/2026-12/04-demo/worklog.md"), "utf8");
      expect(afterAppend.startsWith(initial)).toBe(true);
      expect(afterAppend).toContain("## Entry 2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mounts into Cordis ctx reactively via ctx.inject for optional mnemonMemory", () => {
    expect(inject).toEqual(["tools"]);
    const installed: unknown[] = [];
    const registered: string[] = [];
    let deferredCallback: ((scope: unknown) => void) | undefined;
    const mnemonService = {
      installContributions(contrib: unknown) {
        installed.push(contrib);
        return () => {};
      },
    };
    const ctx = {
      inject(services: readonly string[], callback: (scope: unknown) => void) {
        expect(services).toEqual(["mnemonMemory"]);
        deferredCallback = callback;
      },
      get() {
        return undefined;
      },
      tools: {
        register(def: { name: string }) {
          registered.push(def.name);
          return () => {};
        },
      },
      effect(fn: () => () => void) {
        return fn();
      },
    };
    apply(ctx as never, { endpoint: "http://127.0.0.1:39090" });
    expect(installed).toHaveLength(0);
    expect(registered).toEqual(["kanon_search"]);
    // Simulate dsh-mnemon starting asynchronously after kagari-memory.
    deferredCallback?.({
      get: (service: string) => (service === "mnemonMemory" ? mnemonService : undefined),
      mnemonMemory: mnemonService,
      effect: (fn: () => () => void) => fn(),
    });
    expect(installed).toHaveLength(1);
  });

  it("deduplicates concurrent probeHealth calls across simultaneous facts() and project()", async () => {
    let healthCalls = 0;
    let resolveHealth: ((response: Response) => void) | undefined;
    const client = new KanonClient({
      fetchImpl: ((input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (new URL(url).pathname === "/v1/index/health") {
          healthCalls += 1;
          return new Promise<Response>((resolve) => {
            resolveHealth = resolve;
          });
        }
        return Promise.resolve(new Response("not found", { status: 404 }));
      }) as typeof fetch,
    });

    const runtime = createKanonMemorySource({ client }).create({
      sourceInstanceKey: "kagari-kanon-source",
      provenance: { packageName: "dsh-kagari-memory", entryId: "kagari-memory" },
    });

    const factsPromise = runtime.facts({
      scope: { storage: "global" },
      scenario: "turn",
      budget: {
        maxProjectionCharacters: 4000,
        maxRoutes: 4,
        maxActions: 4,
        maxEvidenceResults: 6,
        maxEvidenceCharacters: 4000,
      },
    });
    const projectPromise = runtime.project({
      scope: { storage: "global" },
      sourceInstanceKey: "kagari-kanon-source",
      expectedRevision: "seq:0",
      includeProjection: true,
      mode: "routed",
      maxCharacters: 600,
    });

    expect(healthCalls).toBe(1);
    resolveHealth?.(
      new Response(
        JSON.stringify({
          root: "",
          current_seq: 7,
          indexed_seq: 7,
          lag: 0,
          document_count: 42,
          stale: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const [facts, proj] = await Promise.all([factsPromise, projectPromise]);
    expect(healthCalls).toBe(1);
    expect(facts.availability).toBe("ready");
    expect(facts.revision).toBe("seq:7");
    expect(proj.fragments[0]?.text).toContain("42 docs indexed");
  });

  it("bounds health probes with healthTimeoutMs and caches degraded status on timeout", async () => {
    let healthCalls = 0;
    const client = new KanonClient({
      timeoutMs: 8_000,
      fetchImpl: ((_input: string | URL | Request, init?: RequestInit) => {
        healthCalls += 1;
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(signal.reason ?? new Error("aborted"));
            return;
          }
          signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
            once: true,
          });
        });
      }) as typeof fetch,
    });

    const runtime = createKanonMemorySource({ client, healthTimeoutMs: 60 }).create({
      sourceInstanceKey: "kagari-kanon-source",
      provenance: { packageName: "dsh-kagari-memory", entryId: "kagari-memory" },
    });

    const start = Date.now();
    const facts = await runtime.facts({
      scope: { storage: "global" },
      scenario: "turn",
      budget: {
        maxProjectionCharacters: 4000,
        maxRoutes: 4,
        maxActions: 4,
        maxEvidenceResults: 6,
        maxEvidenceCharacters: 4000,
      },
    });
    const elapsedMs = Date.now() - start;

    expect(facts.availability).toBe("degraded");
    expect(facts.revision).toBe("offline");
    expect(elapsedMs).toBeLessThan(1_000);
    expect(healthCalls).toBe(1);

    // Subsequent project() reuses the cached degraded result instead of re-stalling.
    const proj = await runtime.project({
      scope: { storage: "global" },
      sourceInstanceKey: "kagari-kanon-source",
      expectedRevision: facts.revision,
      includeProjection: true,
      mode: "routed",
      maxCharacters: 600,
    });
    expect(healthCalls).toBe(1);
    expect(proj.fragments[0]?.text).toContain("server offline");
  });

  it("rejects symlink escapes, cleans up temp files on rename failure, and sanitizes YAML docType", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kagari-memory-sec-"));
    const outside = mkdtempSync(join(tmpdir(), "kagari-memory-outside-"));
    try {
      mkdirSync(join(dir, "knowledge"), { recursive: true });
      // Directory symlink escaping docsRoot
      symlinkSync(outside, join(dir, "knowledge", "escape-dir"));
      // File symlink pointing outside docsRoot
      writeFileSync(join(outside, "target.md"), "secret", "utf8");
      symlinkSync(join(outside, "target.md"), join(dir, "knowledge", "escape-file.md"));
      // Target path that is a directory so rename(tmpPath, absPath) fails with EISDIR
      mkdirSync(join(dir, "knowledge", "collide.md"), { recursive: true });

      const client = new KanonClient({ fetchImpl: stubFetch({}) });
      const runtime = createKanonMemorySource({ cwd: dir, client }).create({
        sourceInstanceKey: "kagari-kanon-source",
        provenance: { packageName: "dsh-kagari-memory", entryId: "kagari-memory" },
      });
      const offer = {
        id: "kagari-kanon-source:write",
        sourceInstanceKey: "kagari-kanon-source",
        sourceActionId: "write",
        description: "write",
        capability: "write" as const,
        inputSchema: {},
      };
      const view = { id: "v1", scope: { storage: "global" as const } };

      await expect(
        runtime.mutate!({
          view,
          offer,
          input: { path: "knowledge/escape-dir/pwn.md", content: "nope" },
        }),
      ).rejects.toThrow(/symlink/);

      await expect(
        runtime.mutate!({
          view,
          offer,
          input: { path: "knowledge/escape-file.md", content: "nope" },
        }),
      ).rejects.toThrow(/symlink/);

      // Failed rename must remove the temporary file
      await expect(
        runtime.mutate!({
          view,
          offer,
          input: { path: "knowledge/collide.md", content: "body" },
        }),
      ).rejects.toThrow();
      const leftInKnowledge = readdirSync(join(dir, "knowledge"));
      expect(leftInKnowledge.filter((name) => name.includes(".tmp-"))).toEqual([]);

      // YAML injection in docType must not emit extra frontmatter lines
      const receipt = await runtime.mutate!({
        view,
        offer,
        input: {
          path: "knowledge/yaml-safe.md",
          title: "Safe Title",
          docType: "Note\nstatus: archived\n---\ninjected",
          content: "Body text.",
        },
      });
      expect(receipt.status).toBe("succeeded");
      const written = readFileSync(join(dir, "knowledge/yaml-safe.md"), "utf8");
      const frontmatter = written.split("---\n")[1] ?? "";
      expect(frontmatter.split("\n").filter((line) => line.startsWith("status:"))).toEqual([
        "status: active",
      ]);
      expect(frontmatter).toContain('type: "Note status: archived --- injected"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does not poison cachedHealth when an individual caller aborts probeHealth", async () => {
    let healthCalls = 0;
    let resolveHealth: ((response: Response) => void) | undefined;
    const client = new KanonClient({
      fetchImpl: ((input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (new URL(url).pathname === "/v1/index/health") {
          healthCalls += 1;
          return new Promise<Response>((resolve, reject) => {
            resolveHealth = resolve;
            init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), {
              once: true,
            });
          });
        }
        return Promise.resolve(new Response("not found", { status: 404 }));
      }) as typeof fetch,
    });

    const runtime = createKanonMemorySource({ client, healthTimeoutMs: 2_000 }).create({
      sourceInstanceKey: "kagari-kanon-source",
      provenance: { packageName: "dsh-kagari-memory", entryId: "kagari-memory" },
    });
    const req = {
      scope: { storage: "global" as const },
      scenario: "turn" as const,
      budget: {
        maxProjectionCharacters: 4000,
        maxRoutes: 4,
        maxActions: 4,
        maxEvidenceResults: 6,
        maxEvidenceCharacters: 4000,
      },
    };

    const callerA = new AbortController();
    const pendingA = runtime.facts(req, callerA.signal);
    const pendingB = runtime.facts(req);

    // Caller A aborts while the shared health fetch is still in flight.
    callerA.abort(new Error("caller A cancelled"));
    await expect(pendingA).rejects.toThrow(/caller A cancelled/);

    // Now the backend responds healthy: caller B and subsequent callers must see ready.
    resolveHealth?.(
      new Response(
        JSON.stringify({
          root: "",
          current_seq: 11,
          indexed_seq: 11,
          lag: 0,
          document_count: 88,
          stale: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const factsB = await pendingB;
    expect(healthCalls).toBe(1);
    expect(factsB.availability).toBe("ready");
    expect(factsB.revision).toBe("seq:11");
  });

  it("applies exponential backoff when offline, resets on recovery, and clears backoff on successful query", async () => {
    vi.useFakeTimers();
    try {
      let healthCalls = 0;
      let serverOnline = false;
      let seq = 1;
      const client = new KanonClient({
        fetchImpl: (async (input: string | URL | Request) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === "/v1/index/health") {
            healthCalls += 1;
            if (!serverOnline) {
              throw new Error("ECONNREFUSED");
            }
            return new Response(
              JSON.stringify({
                root: "",
                current_seq: seq,
                indexed_seq: seq,
                lag: 0,
                document_count: 10,
                stale: false,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (pathname === "/v1/query") {
            if (!serverOnline) return new Response("offline", { status: 503 });
            return new Response(
              JSON.stringify({
                index: { indexed_seq: seq },
                matches: [{ path: "knowledge/ok.md", title: "OK", score: 100 }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      const runtime = createKanonMemorySource({
        client,
        offlineBackoffInitialMs: 1_000,
        offlineBackoffMaxMs: 3_500,
      }).create({
        sourceInstanceKey: "kagari-kanon-source",
        provenance: { packageName: "dsh-kagari-memory", entryId: "kagari-memory" },
      });
      const req = {
        scope: { storage: "global" as const },
        scenario: "turn" as const,
        budget: {
          maxProjectionCharacters: 4000,
          maxRoutes: 4,
          maxActions: 4,
          maxEvidenceResults: 6,
          maxEvidenceCharacters: 4000,
        },
      };

      // Failure #1 -> backoff 1000ms
      expect((await runtime.facts(req)).availability).toBe("degraded");
      expect(healthCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(999);
      expect((await runtime.facts(req)).availability).toBe("degraded");
      expect(healthCalls).toBe(1);

      // Failure #2 -> backoff 2000ms
      await vi.advanceTimersByTimeAsync(1);
      expect((await runtime.facts(req)).availability).toBe("degraded");
      expect(healthCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(1_999);
      expect((await runtime.facts(req)).availability).toBe("degraded");
      expect(healthCalls).toBe(2);

      // Failure #3 -> capped at 3500ms (2^2 * 1000 = 4000 -> 3500)
      await vi.advanceTimersByTimeAsync(1);
      expect((await runtime.facts(req)).availability).toBe("degraded");
      expect(healthCalls).toBe(3);
      await vi.advanceTimersByTimeAsync(3_499);
      expect((await runtime.facts(req)).availability).toBe("degraded");
      expect(healthCalls).toBe(3);

      // Explicit query succeeds while cached offline -> clears backoff immediately!
      serverOnline = true;
      seq = 2;
      const ev = await runtime.query!({
        view: { id: "v1", scope: { storage: "global" } },
        route: {
          id: "kagari-kanon-source:search",
          sourceInstanceKey: "kagari-kanon-source",
          sourceRouteId: "search",
          description: "search",
          capability: "search",
          inputSchema: {},
          readGrantId: "g1",
          maxCalls: 6,
        },
        grant: {
          id: "g1",
          sourceInstanceKey: "kagari-kanon-source",
          schema: "kanon-docs/v1",
          value: {},
          revision: "offline",
          consistency: "namespace-pinned-live-read",
        },
        input: { query: "ok" },
      });
      expect(ev.items).toHaveLength(1);

      // Next facts() probes immediately without waiting for the remaining backoff window.
      const recovered = await runtime.facts(req);
      expect(healthCalls).toBe(4);
      expect(recovered.availability).toBe("ready");
      expect(recovered.revision).toBe("seq:2");

      // If server goes offline again after recovery, backoff restarts from initialMs (1000ms).
      serverOnline = false;
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await runtime.facts(req)).availability).toBe("degraded");
      expect(healthCalls).toBe(5);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await runtime.facts(req)).availability).toBe("degraded");
      expect(healthCalls).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores sub-1ms/non-finite timing options and prevents stale in-flight probe from poisoning cache after query()", async () => {
    vi.useFakeTimers();
    try {
      let healthCalls = 0;
      let rejectPendingHealth: ((err: Error) => void) | undefined;
      const client = new KanonClient({
        timeoutMs: 0.5,
        fetchImpl: ((input: string | URL | Request) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === "/v1/index/health") {
            healthCalls += 1;
            if (healthCalls === 1) {
              return new Promise<Response>((_resolve, reject) => {
                rejectPendingHealth = reject;
              });
            }
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  root: "",
                  current_seq: 5,
                  indexed_seq: 5,
                  lag: 0,
                  document_count: 7,
                  stale: false,
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            );
          }
          if (pathname === "/v1/query") {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  index: { indexed_seq: 5 },
                  matches: [{ path: "knowledge/ok.md", title: "OK", score: 100 }],
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            );
          }
          return Promise.resolve(new Response("not found", { status: 404 }));
        }) as typeof fetch,
      });
      // Fractional timeoutMs < 1 must fall back to DEFAULT_KANON_TIMEOUT_MS rather than flooring to 0.
      expect(client.timeoutMs).toBeGreaterThanOrEqual(1_000);

      const runtime = createKanonMemorySource({
        client,
        healthTimeoutMs: 0.5,
        offlineBackoffInitialMs: 0.5,
        offlineBackoffMaxMs: Number.NaN,
      }).create({
        sourceInstanceKey: "kagari-kanon-source",
        provenance: { packageName: "dsh-kagari-memory", entryId: "kagari-memory" },
      });
      const req = {
        scope: { storage: "global" as const },
        scenario: "turn" as const,
        budget: {
          maxProjectionCharacters: 4000,
          maxRoutes: 4,
          maxActions: 4,
          maxEvidenceResults: 6,
          maxEvidenceCharacters: 4000,
        },
      };

      // Start an in-flight health probe while cachedHealth is still undefined.
      const staleFactsPromise = runtime.facts(req);
      expect(healthCalls).toBe(1);

      // A concurrent query() succeeds while that probe is still pending -> invalidates epoch.
      await runtime.query!({
        view: { id: "v1", scope: { storage: "global" } },
        route: {
          id: "kagari-kanon-source:search",
          sourceInstanceKey: "kagari-kanon-source",
          sourceRouteId: "search",
          description: "search",
          capability: "search",
          inputSchema: {},
          readGrantId: "g1",
          maxCalls: 6,
        },
        grant: {
          id: "g1",
          sourceInstanceKey: "kagari-kanon-source",
          schema: "kanon-docs/v1",
          value: {},
          revision: "offline",
          consistency: "namespace-pinned-live-read",
        },
        input: { query: "ok" },
      });

      // Now the stale pre-recovery probe rejects — it must NOT poison cachedHealth.
      rejectPendingHealth?.(new Error("stale ECONNREFUSED"));
      const staleFacts = await staleFactsPromise;
      expect(staleFacts.availability).toBe("degraded");

      // The very next facts() probes immediately and sees ready (not stuck in backoff).
      const freshFacts = await runtime.facts(req);
      expect(healthCalls).toBe(2);
      expect(freshFacts.availability).toBe("ready");
      expect(freshFacts.revision).toBe("seq:5");
    } finally {
      vi.useRealTimers();
    }
  });

  it("defaults KanonClient timeoutMs to 15000ms, respects explicit overrides, and returns actionable timeout guidance", async () => {
    const defaultClient = new KanonClient();
    expect(defaultClient.timeoutMs).toBe(15_000);

    const fastTimeoutClient = new KanonClient({
      timeoutMs: 25,
      fetchImpl: ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new Error("aborted")),
            { once: true },
          );
        })) as typeof fetch,
    });
    expect(fastTimeoutClient.timeoutMs).toBe(25);
    await expect(fastTimeoutClient.searchTwoStage({ query: "slow" })).rejects.toThrow(
      /timed out after 25ms.*surface: "knowledge".*mnemon_recall/u,
    );

    let toolDef: Record<string, unknown> | undefined;
    registerKanonSearchTool(
      {
        register(def) {
          toolDef = def;
          return () => {};
        },
      },
      { client: fastTimeoutClient },
    );
    expect(toolDef).toBeDefined();
    const executeTool = (toolDef as { execute: (args: unknown, exec: unknown) => Promise<unknown> })
      .execute;
    await expect(executeTool({ query: "slow" }, {})).rejects.toThrow(
      /kanon_search:.*timed out after 25ms.*surface: "knowledge".*mnemon_recall/u,
    );
  });
});
