import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  apply,
  createKanonMemorySource,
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
  it("queries canon first and falls back to memory when canon hits < limit", async () => {
    const calls: Array<{ surface?: unknown; query?: unknown; limit?: unknown }> = [];
    const client = new KanonClient({
      endpoint: "http://127.0.0.1:39090",
      fetchImpl: stubFetch({
        "/v1/query": (body) => {
          calls.push({ surface: body?.surface, query: body?.query, limit: body?.limit });
          if (body?.surface === "canon") {
            return {
              index: { indexed_seq: 42 },
              matches: [
                {
                  path: "canon/projects/dsh-kagari/README.md",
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
      { surface: "canon", query: "dsh-kagari", limit: 4 },
      { surface: "memory", query: "dsh-kagari", limit: 3 },
    ]);
    expect(res.searchedSurfaces).toEqual(["canon", "memory"]);
    expect(res.matches).toHaveLength(2);
    expect(res.matches[0]?.surface).toBe("canon");
    expect(res.matches[1]?.surface).toBe("memory");
  });

  it("skips memory fallback when canon already satisfies limit", async () => {
    const surfaces: unknown[] = [];
    const client = new KanonClient({
      fetchImpl: stubFetch({
        "/v1/query": (body) => {
          surfaces.push(body?.surface);
          return {
            matches: [
              { path: "canon/a.md", title: "A", score: 100 },
              { path: "canon/b.md", title: "B", score: 90 },
            ],
          };
        },
      }),
    });
    const res = await client.searchTwoStage({ query: "a", limit: 2 });
    expect(surfaces).toEqual(["canon"]);
    expect(res.matches).toHaveLength(2);
  });
});

describe("validateKanonWritePath", () => {
  it("allows canon/ and memory/ markdown paths and rejects artifacts, inbox, and traversal", () => {
    expect(validateKanonWritePath("canon/ops/test.md")).toEqual({
      relPath: "canon/ops/test.md",
      surface: "canon",
    });
    expect(validateKanonWritePath("memory/projects/demo.md")).toEqual({
      relPath: "memory/projects/demo.md",
      surface: "memory",
    });
    expect(() => validateKanonWritePath("artifacts/datasets/train.md")).toThrow(/artifacts/);
    expect(() => validateKanonWritePath("memory/inbox/raw.md")).toThrow(/memory\/inbox/);
    expect(() => validateKanonWritePath("../outside.md")).toThrow(/escapes/);
    expect(() => validateKanonWritePath("/etc/passwd.md")).toThrow(/relative/);
    expect(() => validateKanonWritePath("canon/ops/script.sh")).toThrow(/\.md/);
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
            body?.surface === "canon"
              ? {
                  index: { indexed_seq: 10 },
                  matches: [
                    {
                      path: "canon/ops/service.md",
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

      const sourceDef = createKanonMemorySource({ docsRoot: dir, client });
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
      expect(evidence.items[0]?.id).toBe("canon/ops/service.md");
      expect(evidence.items[0]?.text).toContain("[canon] canon/ops/service.md");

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
          path: "canon/projects/demo/note.md",
          title: "Demo Note",
          content: "Verified design decision.",
        },
      });
      expect(receipt.status).toBe("succeeded");
      const written = readFileSync(join(dir, "canon/projects/demo/note.md"), "utf8");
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
        { client, docsRoot: dir },
      );
      expect(registeredTool).toBeDefined();
      const tool = registeredTool!;
      expect(tool.name).toBe("kanon_search");
      expect((tool.isConcurrencySafe as () => boolean)()).toBe(true);
      const toolOut = (await (
        tool.execute as (
          args: unknown,
          exec: unknown,
        ) => Promise<{ text: string; matches: unknown[] }>
      )({ query: "restart" }, {})) as { text: string; matches: unknown[] };
      expect(toolOut.matches).toHaveLength(1);
      expect(toolOut.text).toContain("canon/ops/service.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mounts into Cordis ctx with optional mnemonMemory service", () => {
    const installed: unknown[] = [];
    const registered: string[] = [];
    const ctx = {
      get(service: string) {
        if (service === "mnemonMemory") {
          return {
            installContributions(contrib: unknown) {
              installed.push(contrib);
              return () => {};
            },
          };
        }
        return undefined;
      },
      mnemonMemory: {
        installContributions(contrib: unknown) {
          installed.push(contrib);
          return () => {};
        },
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
    expect(installed).toHaveLength(1);
    expect(registered).toEqual(["kanon_search"]);
  });
});
