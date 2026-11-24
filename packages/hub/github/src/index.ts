/**
 * dsh-hub-github: follow a GitHub issue or pull request and deliver the
 * activity a human must act on into dsh-hub — a human reply, or a terminal
 * state change (issue closed, PR merged or closed).
 *
 * Two halves:
 * - a poller over a small watch registry (public repositories only, bots never
 *   ring, an organization denylist),
 * - a `hub_watch` tool so an agent working on an upstream contribution can put
 *   the thread it is waiting on into the human's inbox.
 *
 * The plugin never writes to GitHub: it reads the API and delivers entries.
 *
 * @module dsh-hub-github
 */
import { execFileSync } from "node:child_process";
import type { Context } from "cordis";
import Schema from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import {
  attentionFromComment,
  attentionFromState,
  DEFAULT_POLICY,
  type Attention,
  type FilterPolicy,
} from "./filter.ts";
import { GithubClient, GithubHttpError } from "./github.ts";
import { WatchRegistry, type Watch } from "./watch.ts";

/** Plugin identity for cordis rows. */
export const name = "dsh-hub-github";

/** Deployment settings. */
export interface Config {
  /** Token with public-repo read access; falls back to GITHUB_TOKEN, then `gh auth token`. */
  token?: string;
  /** Poll interval in seconds. */
  pollSeconds?: number;
  /** Organizations whose repositories never notify. */
  orgDenylist?: string[];
  /** Extra bot logins to ignore. */
  botDenylist?: string[];
  /** State directory; defaults to `<DSH_HOME>/hub-github`. */
  stateDir?: string;
}

/** Schemastery schema of {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  token: Schema.string()
    .role("secret")
    .description("GitHub token; falls back to GITHUB_TOKEN, then gh auth token."),
  pollSeconds: Schema.natural().default(300).description("Poll interval in seconds."),
  orgDenylist: Schema.array(Schema.string())
    .default(["MindLab-Research"])
    .description("Organizations whose repositories never notify."),
  botDenylist: Schema.array(Schema.string()).default([]).description("Extra bot logins to ignore."),
  stateDir: Schema.string().description("State directory; defaults to <DSH_HOME>/hub-github."),
});

/** The hub service face this plugin delivers through. */
interface HubService {
  push(input: {
    kind: string;
    source: string;
    externalId?: string;
    title: string;
    body?: string;
    payload?: unknown;
    severity?: "info" | "warn" | "error";
    notify?: "push" | "badge" | "none";
    link?: { sessionId?: string; url?: string };
  }): Promise<unknown>;
}

/** Structural view of the host context this plugin uses. */
interface GithubContext {
  inject(names: string[], run: (ctx: GithubContext) => void): void;
  effect(scope: () => (() => void) | void, label?: string): void;
  get(name: string): unknown;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  baseDir?: string;
  tools?: { register(definition: unknown): unknown };
  logger?: unknown;
}

/** Resolve the token without ever writing it anywhere. */
function resolveToken(configured: string | undefined): string | undefined {
  const fromConfig = configured?.trim();
  if (fromConfig !== undefined && fromConfig !== "") return fromConfig;
  const fromEnv = process.env.GITHUB_TOKEN?.trim();
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  try {
    const token = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    return token === "" ? undefined : token;
  } catch {
    return undefined;
  }
}

/** What one poll round needs from its owner. */
export interface PollDeps {
  /** GitHub reader; absent means the poller is disabled for this deployment. */
  readonly client: GithubClient | undefined;
  readonly registry: WatchRegistry;
  readonly policy: FilterPolicy;
  readonly hub: HubService;
  /** Repository reads that succeeded, so a poll does not re-ask for each watch. */
  readonly repoCache: Map<string, { full_name: string; private: boolean }>;
  /** Watches whose last poll failed; keeps one warning per outage. */
  readonly unreadable: Set<string>;
  readonly warn: (message: string, detail: Record<string, unknown>) => void;
  readonly info: (message: string, detail: Record<string, unknown>) => void;
}

/** Counts of one poll round. */
export interface PollStats {
  /** Watches the round covered. */
  readonly watches: number;
  /** Entries delivered. */
  readonly delivered: number;
  /** Watches that failed *this round*; warnings are deduplicated separately. */
  readonly failed: number;
}

/**
 * Run one poll round over the recorded watches.
 *
 * A watch that fails says so once and again only after recovering, and its
 * state is dropped when the watch is removed — a re-added watch must not stay
 * silent because of a warning from its previous life.
 * @param deps - reader, registry, caches and the log sinks.
 * @returns what the round did.
 */
async function deliver(hub: HubService, attention: Attention): Promise<void> {
  await hub.push({
    kind: attention.kind,
    source: "github",
    externalId: attention.dedupeKey,
    title: attention.title,
    body: attention.body,
    severity: "info",
    notify: attention.notify,
    link: { url: attention.url },
  });
}

export async function pollWatchList(deps: PollDeps): Promise<PollStats> {
  const { client, registry, policy, repoCache, unreadable } = deps;
  if (client === undefined) return { watches: 0, delivered: 0, failed: 0 };
  const watches = await registry.load();
  const watching = new Set(watches.map((watch) => `${watch.repo}#${String(watch.number)}`));
  for (const identity of unreadable) if (!watching.has(identity)) unreadable.delete(identity);
  if (watches.length === 0) return { watches: 0, delivered: 0, failed: 0 };

  let changed = false;
  let delivered = 0;
  let failed = 0;
  const noteOutage = (identity: string, detail: string): void => {
    failed += 1;
    if (unreadable.has(identity)) return;
    unreadable.add(identity);
    deps.warn("dsh-hub-github: watch unreadable", { identity, detail });
  };
  const noteHealthy = (identity: string): void => {
    if (unreadable.delete(identity))
      deps.info("dsh-hub-github: watch readable again", { identity });
  };

  for (const watch of watches) {
    const identity = `${watch.repo}#${String(watch.number)}`;
    try {
      // Only a successful read is cached: a failed one is not a fact about the
      // repository, and caching it would mean never noticing its recovery.
      let repo = repoCache.get(watch.repo);
      if (repo === undefined) {
        const fetched = await client.repository(watch.repo);
        if (fetched !== undefined) repoCache.set(watch.repo, fetched);
        repo = fetched;
      }
      if (repo === undefined) {
        noteOutage(identity, "repository not readable");
        continue;
      }

      const thread = await client.thread(watch.repo, watch.number);
      if (thread === undefined) {
        // A 404 is either a deleted thread or a repository this token may no
        // longer read; either way the watch stays until a human removes it.
        noteOutage(identity, "thread not readable");
        continue;
      }

      const comments = [
        ...(await client.issueComments(watch.repo, watch.number, watch.lastSeenAt)),
        ...(await client.reviewComments(watch.repo, watch.number, watch.lastSeenAt)),
      ].sort((left, right) => left.created_at.localeCompare(right.created_at));

      for (const comment of comments) {
        const attention = attentionFromComment(repo, thread, comment, policy);
        if (attention !== undefined) {
          await deliver(deps.hub, attention);
          delivered += 1;
        }
        if (comment.created_at > watch.lastSeenAt) {
          watch.lastSeenAt = comment.created_at;
          changed = true;
        }
      }

      const state = attentionFromState(
        repo,
        thread,
        { state: watch.lastState, merged: watch.lastMerged },
        policy,
      );
      const merged = thread.merged_at !== null && thread.merged_at !== undefined;
      if (state !== undefined) {
        await deliver(deps.hub, state);
        delivered += 1;
      }
      if (watch.lastState !== thread.state || watch.lastMerged !== merged) {
        watch.lastState = thread.state;
        watch.lastMerged = merged;
        changed = true;
      }
      // Recovered only once the whole watch was processed: "healthy" is the
      // poll for that watch succeeding, not merely its thread being readable.
      noteHealthy(identity);
    } catch (error) {
      const detail =
        error instanceof GithubHttpError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      noteOutage(identity, detail);
    }
  }
  if (changed) await registry.save(watches);
  return { watches: watches.length, delivered, failed };
}

/**
 * Start the watch poller and register the tool.
 * @param ctx - the host cordis context.
 * @param config - deployment settings, defaulted by the schema.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const host = ctx as unknown as GithubContext;
  const policy: FilterPolicy = {
    orgDenylist: config.orgDenylist ?? DEFAULT_POLICY.orgDenylist,
    botDenylist: config.botDenylist ?? DEFAULT_POLICY.botDenylist,
  };
  const stateDir =
    config.stateDir ?? `${process.env.DSH_HOME ?? `${process.env.HOME ?? "."}/.dsh`}/hub-github`;
  const registry = new WatchRegistry(stateDir);
  const pollMs = Math.max(30, config.pollSeconds ?? 300) * 1000;
  const token = resolveToken(config.token);
  const client = token === undefined ? undefined : new GithubClient(token);
  const repoCache = new Map<string, { full_name: string; private: boolean }>();
  /** Threads whose last poll could not read them; keeps one warning per outage. */
  const unreadable = new Set<string>();
  let running = false;

  // A poller that cannot poll must say so: silence is what made an earlier
  // "the inbox never got a GitHub entry" report impossible to diagnose.
  console.info("dsh-hub-github: poller configured", {
    stateDir,
    pollSeconds: pollMs / 1000,
    token: client !== undefined,
  });
  if (client === undefined)
    console.warn(
      "dsh-hub-github: no GitHub token (config.token, GITHUB_TOKEN, or `gh auth token`); existing watches stay recorded and are never polled, and `hub_watch add` refuses new ones",
    );

  const pollOnce = async (
    hub: HubService,
    // `failed` counts watches that failed *this round*, not first outages: it
    // is the per-poll summary, while the warnings are deduplicated separately.
  ): Promise<{ watches: number; delivered: number; failed: number }> =>
    pollWatchList({
      client,
      registry,
      policy,
      hub,
      repoCache,
      unreadable,
      warn: (message, detail) => {
        console.warn(message, detail);
      },
      info: (message, detail) => {
        console.info(message, detail);
      },
    });

  host.inject(["hub"], (scoped: GithubContext) => {
    const hub = scoped.get("hub") as HubService | undefined;
    if (hub === undefined) return;

    let inFlight: Promise<void> | undefined;
    let firstPoll = true;
    const tick = (): void => {
      if (running) return;
      running = true;
      inFlight = pollOnce(hub)
        .then((summary) => {
          if (firstPoll) {
            firstPoll = false;
            console.info("dsh-hub-github: first poll", summary);
            return;
          }
          if (summary.delivered > 0) console.info("dsh-hub-github: delivered", summary);
        })
        .catch((error: unknown) => {
          console.warn("dsh-hub-github: poll failed", error);
        })
        .finally(() => {
          running = false;
        });
    };
    if (client !== undefined) tick();
    const timer = setInterval(tick, pollMs);
    // Teardown waits for an in-flight poll: its entries belong to this
    // process, and the hub's domain must still be open when they land.
    scoped.effect(
      () => () => {
        clearInterval(timer);
        return inFlight;
      },
      "dsh-hub-github.poller",
    );

    scoped.tools?.register(
      defineTool({
        name: "hub_watch",
        description:
          "Keep a GitHub issue or pull request in the human's inbox. Use it after opening or commenting on an upstream " +
          "issue/PR that you are waiting on: when a human (never a bot) replies, or the issue closes or the PR merges, " +
          "the human gets an entry. Public repositories only; repositories in the configured organization denylist are " +
          "refused. Actions: add (repo + number), remove (repo + number), list (no arguments).",
        parameters: {
          action: {
            type: "string",
            enum: ["add", "remove", "list"],
            required: true,
            description: "add a watch, remove one, or list the current ones.",
          },
          repo: { type: "string", description: "Repository as owner/name." },
          number: { type: "integer", description: "Issue or pull request number." },
          note: { type: "string", description: "Why this thread matters; stored with the watch." },
        },
        output: {
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              watches: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    repo: { type: "string", required: true },
                    number: { type: "integer", required: true },
                    note: { type: "string" },
                  },
                },
              },
            },
          },
          render: (_args, value) => [
            {
              type: "text",
              text:
                value.watches.length === 0
                  ? "dsh-hub-github: no watches."
                  : `dsh-hub-github: ${String(value.watches.length)} watch(es)\n${value.watches.map((watch) => `- ${watch.repo}#${String(watch.number)}${watch.note === undefined ? "" : ` — ${watch.note}`}`).join("\n")}`,
            },
          ],
        },
        async execute(args) {
          const watches = await registry.load();
          if (args.action === "list") {
            return {
              watches: watches.map(({ repo, number, note }) => ({
                repo,
                number,
                ...(note === undefined ? {} : { note }),
              })),
            };
          }
          if (args.repo === undefined || args.number === undefined) {
            throw new Error("hub_watch: repo and number are required for add and remove");
          }
          const repo = args.repo.trim();
          if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
            throw new Error(`hub_watch: "${repo}" is not owner/name`);
          const existing = watches.findIndex(
            (watch) => watch.repo === repo && watch.number === args.number,
          );
          if (args.action === "remove") {
            if (existing >= 0) {
              watches.splice(existing, 1);
              await registry.save(watches);
            }
            return {
              watches: watches.map(({ repo: r, number, note }) => ({
                repo: r,
                number,
                ...(note === undefined ? {} : { note }),
              })),
            };
          }
          // Without a token the poller is disabled, so recording a watch would
          // promise a delivery that can never happen.
          if (client === undefined)
            throw new Error(
              "hub_watch: no GitHub token is configured, so a watch could never deliver (set config.token, GITHUB_TOKEN, or run `gh auth login`)",
            );
          const repository = await client.repository(repo);
          if (repository === undefined) throw new Error(`hub_watch: cannot read ${repo}`);
          if (!attentionAllowed(repository, policy)) {
            throw new Error(
              `hub_watch: ${repo} is private or in the organization denylist, so it would never notify`,
            );
          }
          if (existing >= 0) {
            if (args.note !== undefined)
              watches[existing] = { ...watches[existing], note: args.note };
          } else {
            // The repository being readable says nothing about the thread: a
            // watch on a number this token cannot read would 404 on every
            // poll. Only a new watch pays for that read — refreshing the note
            // of an existing one must not fail on a thread hiccup.
            const thread = await client.thread(repo, args.number);
            if (thread === undefined)
              throw new Error(
                `hub_watch: cannot read ${repo}#${String(args.number)} (deleted, or invisible to this token)`,
              );
            const added: Watch = {
              repo,
              number: args.number,
              ...(args.note === undefined ? {} : { note: args.note }),
              addedAt: Date.now(),
              lastSeenAt: new Date().toISOString(),
            };
            watches.push(added);
          }
          await registry.save(watches);
          return {
            watches: watches.map(({ repo: r, number, note }) => ({
              repo: r,
              number,
              ...(note === undefined ? {} : { note }),
            })),
          };
        },
      }),
    );
  });
}

/** Whether a repository may notify at all (used by the tool's admission check). */
function attentionAllowed(
  repository: { full_name: string; private: boolean },
  policy: FilterPolicy,
): boolean {
  if (repository.private) return false;
  const owner = repository.full_name.split("/")[0] ?? "";
  return !policy.orgDenylist.some((entry) => entry.toLowerCase() === owner.toLowerCase());
}
