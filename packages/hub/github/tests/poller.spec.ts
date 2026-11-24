/**
 * The poller's failure bookkeeping: one warning per outage, one recovery log,
 * and outage state that does not survive a watch being removed.
 *
 * The poll is driven directly (`pollWatchList`) so a "second round" is just a
 * second call — no timers, no waiting, and the same code the host runs.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GithubClient } from "../src/github.ts";
import { pollWatchList, type PollDeps } from "../src/index.ts";
import { DEFAULT_POLICY } from "../src/filter.ts";
import { WatchRegistry, type Watch } from "../src/watch.ts";

const WATCH: Watch = {
  repo: "octo/repo",
  number: 7,
  addedAt: 1,
  lastSeenAt: "2026-11-20T00:00:00Z",
};

const ISSUE = {
  number: 7,
  title: "an upstream thread",
  state: "open",
  html_url: "https://github.com/octo/repo/issues/7",
  closed_at: null,
};

/** Answer one GitHub path; a `number` answer is an HTTP status with no body. */
function stubGithub(routes: Record<string, unknown | number>): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const path = url.pathname;
    let body = routes[path];
    if (typeof body === "number")
      return { status: body, ok: false, text: async () => `HTTP ${String(body)}` };
    if (body === undefined) return { status: 404, ok: false, text: async () => "Not Found" };
    // Like the real API, a comment listing honours `since`.
    const since = url.searchParams.get("since");
    if (since !== null && path.endsWith("/comments") && Array.isArray(body))
      body = (body as Array<{ created_at: string }>).filter((row) => row.created_at > since);
    return { status: 200, ok: true, json: async () => body };
  }) as unknown as typeof fetch;
}

describe("pollWatchList", () => {
  const originalFetch = globalThis.fetch;
  let stateDir = "";
  let warnings: string[] = [];
  let infos: string[] = [];

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "hub-poller-"));
    warnings = [];
    infos = [];
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(stateDir, { recursive: true, force: true });
  });

  function deps(overrides: Partial<PollDeps> = {}): PollDeps {
    return {
      client: new GithubClient("fixture-token"),
      registry: new WatchRegistry(stateDir),
      policy: DEFAULT_POLICY,
      hub: { push: async () => ({ ok: true }) } as unknown as PollDeps["hub"],
      repoCache: new Map(),
      unreadable: new Set(),
      warn: (message, detail) => warnings.push(`${message} ${JSON.stringify(detail)}`),
      info: (message, detail) => infos.push(`${message} ${JSON.stringify(detail)}`),
      ...overrides,
    };
  }

  async function seed(watches: readonly Watch[]): Promise<void> {
    await new WatchRegistry(stateDir).save(watches);
  }

  it("warns once for a watch that stays unreadable, and logs the recovery once", async () => {
    await seed([WATCH]);
    const shared = deps();

    stubGithub({});
    await expect(pollWatchList(shared)).resolves.toMatchObject({ watches: 1, failed: 1 });
    await expect(pollWatchList(shared)).resolves.toMatchObject({ watches: 1, failed: 1 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("octo/repo#7");

    stubGithub({
      "/repos/octo/repo": { full_name: "octo/repo", private: false },
      "/repos/octo/repo/issues/7": ISSUE,
      "/repos/octo/repo/issues/7/comments": [],
      "/repos/octo/repo/pulls/7/comments": [],
    });
    await expect(pollWatchList(shared)).resolves.toMatchObject({ watches: 1, failed: 0 });
    expect(infos).toHaveLength(1);
    expect(infos[0]).toContain("readable again");

    // Healthy rounds stay quiet.
    await pollWatchList(shared);
    expect(warnings).toHaveLength(1);
    expect(infos).toHaveLength(1);
  });

  it("treats a repository that comes back as a recovery, not a permanent outage", async () => {
    await seed([WATCH]);
    const shared = deps();

    stubGithub({});
    await pollWatchList(shared);
    expect(warnings).toHaveLength(1);

    // The same watch, now readable: the failed repo read must not have been
    // cached as "this repository does not exist".
    stubGithub({
      "/repos/octo/repo": { full_name: "octo/repo", private: false },
      "/repos/octo/repo/issues/7": ISSUE,
      "/repos/octo/repo/issues/7/comments": [],
      "/repos/octo/repo/pulls/7/comments": [],
    });
    await expect(pollWatchList(shared)).resolves.toMatchObject({ failed: 0 });
    expect(infos).toHaveLength(1);
  });

  it("warns once for an API error in the middle of a watch", async () => {
    await seed([WATCH]);
    const shared = deps();
    stubGithub({
      "/repos/octo/repo": { full_name: "octo/repo", private: false },
      "/repos/octo/repo/issues/7": ISSUE,
      "/repos/octo/repo/issues/7/comments": 403,
      "/repos/octo/repo/pulls/7/comments": [],
    });

    await pollWatchList(shared);
    await pollWatchList(shared);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("403");
  });

  it("forgets outage state when the watch is removed", async () => {
    await seed([WATCH]);
    const shared = deps();
    stubGithub({});
    await pollWatchList(shared);
    expect(warnings).toHaveLength(1);

    await seed([]);
    await expect(pollWatchList(shared)).resolves.toMatchObject({ watches: 0 });
    expect(shared.unreadable.size).toBe(0);

    // Re-adding the same watch is a new outage, and it says so again.
    await seed([WATCH]);
    await pollWatchList(shared);
    expect(warnings).toHaveLength(2);
  });

  it("delivers one entry for a human reply and keeps the cursor moving", async () => {
    await seed([WATCH]);
    const pushes: unknown[] = [];
    const shared = deps({
      hub: {
        push: async (input: unknown) => {
          pushes.push(input);
          return { ok: true };
        },
      } as unknown as PollDeps["hub"],
    });
    stubGithub({
      "/repos/octo/repo": { full_name: "octo/repo", private: false },
      "/repos/octo/repo/issues/7": ISSUE,
      "/repos/octo/repo/issues/7/comments": [
        {
          id: 1,
          body: "please take a look",
          user: { login: "someone", type: "User" },
          created_at: "2026-11-21T00:00:00Z",
          html_url: "https://github.com/octo/repo/issues/7#c1",
        },
      ],
      "/repos/octo/repo/pulls/7/comments": [],
    });

    await expect(pollWatchList(shared)).resolves.toMatchObject({ delivered: 1, failed: 0 });
    expect(pushes).toHaveLength(1);
    expect((await new WatchRegistry(stateDir).load())[0]?.lastSeenAt).toBe("2026-11-21T00:00:00Z");

    // The same comment is not delivered twice.
    await expect(pollWatchList(shared)).resolves.toMatchObject({ delivered: 0 });
    expect(pushes).toHaveLength(1);
  });
});
