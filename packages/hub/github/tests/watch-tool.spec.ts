/**
 * The `hub_watch` tool: a watch is only recorded when the poller could actually
 * serve it, and the refusal says why.
 *
 * The plugin is mounted with a fake cordis context and a stubbed `fetch`, so the
 * test drives the real tool entry point and the real GitHub client — the part
 * that decides whether a watch is kept is the part under test.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, type Config } from "../src/index.ts";

/** One registered tool entry point. */
interface RegisteredTool {
  execute: (args: unknown) => Promise<unknown>;
}

/** Stand-in token: the client never leaves the process, `fetch` is stubbed. */
const FIXTURE_TOKEN = "fixture-token";

/** What mounting the plugin produced. */
interface Mounted {
  tool: RegisteredTool;
  /** Run every cleanup the plugin registered (stops the poller). */
  stop: () => void;
}

function mount(config: Config): Mounted {
  const tools: RegisteredTool[] = [];
  const cleanups: Array<() => unknown> = [];
  const scoped = {
    inject: (_names: string[], run: (ctx: unknown) => void): void => run(scoped),
    effect: (scope: () => (() => unknown) | void): void => {
      const off = scope();
      if (typeof off === "function") cleanups.push(off);
    },
    get: (name: string): unknown =>
      name === "hub" ? { push: async () => ({ ok: true }) } : undefined,
    tools: { register: (definition: RegisteredTool) => tools.push(definition) },
  };
  apply(scoped as never, config);
  const tool = tools[0];
  if (tool === undefined) throw new Error("hub_watch was not registered");
  return {
    tool,
    stop: () => {
      for (const cleanup of cleanups) void cleanup();
    },
  };
}

/** Answer one GitHub path, `404` when the path is not in the table. */
function stubGithub(routes: Record<string, unknown>): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const path = url.replace("https://api.github.com", "");
    const body = routes[path];
    if (body === undefined) return { status: 404, ok: false, text: async () => "Not Found" };
    return { status: 200, ok: true, json: async () => body };
  }) as unknown as typeof fetch;
}

const ISSUE = {
  number: 7,
  title: "an upstream thread",
  state: "open",
  html_url: "https://github.com/octo/repo/issues/7",
  user: { login: "nolanho", type: "User" },
  closed_at: null,
};

describe("hub_watch", () => {
  const originalFetch = globalThis.fetch;
  const originalPath = process.env.PATH;
  const originalToken = process.env.GITHUB_TOKEN;
  let stateDir = "";

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "hub-github-"));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    process.env.PATH = originalPath;
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
    await rm(stateDir, { recursive: true, force: true });
  });

  it("refuses to record a watch when no token can poll it", async () => {
    // No configured token, no environment token, and no `gh` on PATH to fall
    // back to: this is the deployment where a watch could never deliver.
    delete process.env.GITHUB_TOKEN;
    process.env.PATH = "/nonexistent";
    stubGithub({});
    const mounted = mount({ stateDir });
    await expect(
      mounted.tool.execute({ action: "add", repo: "octo/repo", number: 7 }),
    ).rejects.toThrow(/no GitHub token/);
    mounted.stop();
  });

  it("refuses a watch on a thread the token cannot read", async () => {
    stubGithub({
      "/repos/octo/repo": { full_name: "octo/repo", private: false },
      // no /repos/octo/repo/issues/7 → 404
    });
    const mounted = mount({ token: FIXTURE_TOKEN, stateDir });
    await expect(
      mounted.tool.execute({ action: "add", repo: "octo/repo", number: 7 }),
    ).rejects.toThrow(/cannot read octo\/repo#7/);
    await expect(readFile(join(stateDir, "watches.json"), "utf8")).rejects.toThrow();
    mounted.stop();
  });

  it("records a watch it can serve", async () => {
    stubGithub({
      "/repos/octo/repo": { full_name: "octo/repo", private: false },
      "/repos/octo/repo/issues/7": ISSUE,
    });
    const mounted = mount({ token: FIXTURE_TOKEN, stateDir });
    const result = (await mounted.tool.execute({
      action: "add",
      repo: "octo/repo",
      number: 7,
      note: "waiting on a reply",
    })) as { watches: Array<{ repo: string; number: number; note?: string }> };

    expect(result.watches).toEqual([{ repo: "octo/repo", number: 7, note: "waiting on a reply" }]);
    const stored = JSON.parse(await readFile(join(stateDir, "watches.json"), "utf8")) as {
      watches: Array<{ repo: string; number: number }>;
    };
    expect(stored.watches).toHaveLength(1);
    mounted.stop();
  });

  it("refuses a repository in the organization denylist before touching the thread", async () => {
    stubGithub({ "/repos/octo/repo": { full_name: "octo/repo", private: false } });
    const mounted = mount({ token: FIXTURE_TOKEN, stateDir, orgDenylist: ["octo"] });
    await expect(
      mounted.tool.execute({ action: "add", repo: "octo/repo", number: 7 }),
    ).rejects.toThrow(/organization denylist/);
    mounted.stop();
  });
});
