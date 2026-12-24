/**
 * dsh-hub/session: the Session→inbox producer. It watches the host's append
 * feed and delivers the events that want a human — a finished turn (only the
 * outcomes worth reading: completed / error / blocked / max-tokens) and an
 * approval request — into dsh-hub.
 *
 * A finished turn is not delivered at the moment it ends: the harness usually
 * injects the next message, and a background job may still be writing. The
 * entry waits for the Session to be idle (see `completion/settle`) so the inbox
 * reports a Session that is actually waiting on the human, not every step of
 * one that is still working.
 *
 * It owns no storage and no UI: the hub is the single authority for entries
 * and read state, and the delivery layer reads the hub, not the Session feed.
 *
 * @module dsh-hub/session
 */
import type { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import {
  DEFAULT_POLICY,
  entryForEvent,
  extractAssistantSnippet,
  type EntryInput,
  type Notify,
  type NotifyPolicy,
  type SessionEventLike,
  type SessionLike,
} from "./map.ts";
import { CompletionQueue, DEFAULT_SETTLE_SECONDS, type SettleTimer } from "./settle.ts";

/** Plugin identity for cordis rows. */
export const name = "dsh-hub/session";

/**
 * Events that mean the Session is working again: a waiting completion is
 * dropped, and the turn that is now starting will arm its own when it ends.
 */
const CANCEL_EVENTS: ReadonlySet<string> = new Set(["turn/start"]);

/**
 * Events that make the last completion look less final without starting work:
 * a message from the human, an injected message that may not wake the Session,
 * an inbox edit. The entry is still true, so the window restarts instead of the
 * entry being lost — an inject that never wakes the model would otherwise drop
 * the reminder forever.
 */
const RESTART_EVENTS: ReadonlySet<string> = new Set(["user/message", "agent/inbox/spliced"]);

/**
 * Completions that wait for the window. An interruption is a different thing:
 * the Session is not going to pick itself up, so it is delivered at once.
 */
const SETTLED_KIND = "session.completed";

/** Deployment settings. */
export interface Config {
  /** Reach for a normally finished turn. */
  completed?: Notify;
  /** Reach for error / blocked / max-tokens. */
  failures?: Notify;
  /** Reach for an approval request. */
  approvals?: Notify;
  /**
   * Seconds a finished turn waits for the Session to go quiet before it is
   * delivered; `0` delivers immediately.
   */
  settleSeconds?: number;
}

/** Schemastery schema of {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  completed: Schema.union(["push", "badge", "none"])
    .default(DEFAULT_POLICY.completed)
    .description("Reach for a normally finished turn."),
  failures: Schema.union(["push", "badge", "none"])
    .default(DEFAULT_POLICY.failures)
    .description("Reach for error / blocked / max-tokens."),
  approvals: Schema.union(["push", "badge", "none"])
    .default(DEFAULT_POLICY.approvals)
    .description("Reach for an approval request."),
  settleSeconds: Schema.natural()
    .default(DEFAULT_SETTLE_SECONDS)
    .description("Seconds a finished turn waits for the Session to go quiet; 0 delivers at once."),
});

/** The hub service face this producer consumes. */
interface HubService {
  push(input: Omit<EntryInput, "link"> & { link?: { sessionId?: string } }): Promise<unknown>;
}

/** The job registry face this producer reads at settle time. */
interface JobsLike {
  list(caller?: string): ReadonlyArray<{ status: string; owner?: string }>;
}

/** Maximum number of live session reply snippets retained in memory. */
const MAX_CACHED_SUMMARIES = 512;

/** Optional session title service face. */
interface SessionTitleLike {
  get(session: unknown): { readonly title?: string } | undefined;
}

/** Structural view of the host context this plugin uses. */
interface ProducerContext {
  inject(names: string[], run: (ctx: ProducerContext) => void): void;
  effect(scope: () => (() => void) | void, label?: string): void;
  on(
    name: "session/event",
    listener: (session: SessionLike, event: SessionEventLike) => void,
  ): () => void;
  on(name: "session/disposed", listener: (session: SessionLike) => void): () => void;
  get(name: string): unknown;
}

/** Timers, with the handles unref'd so a pending settle never holds the host open. */
const timer: SettleTimer = {
  set(callback, ms) {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clear(handle) {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

/**
 * Start the producer.
 * @param ctx - the host cordis context.
 * @param config - deployment settings, defaulted by the schema.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const policy: NotifyPolicy = {
    completed: config.completed ?? DEFAULT_POLICY.completed,
    failures: config.failures ?? DEFAULT_POLICY.failures,
    approvals: config.approvals ?? DEFAULT_POLICY.approvals,
  };
  const settleSeconds = config.settleSeconds ?? DEFAULT_SETTLE_SECONDS;
  const host = ctx as unknown as ProducerContext;
  if (policy.completed === "none" && policy.failures === "none" && policy.approvals === "none")
    return;

  host.inject(["hub"], (scoped: ProducerContext) => {
    const hub = scoped.get("hub") as HubService | undefined;
    if (hub === undefined) return;

    /** Live background jobs are asked at fire time: a job can settle meanwhile. */
    const hasRunningJobs = (sessionId: string): boolean => {
      const jobs = scoped.get("jobs") as JobsLike | undefined;
      if (jobs === undefined) return false;
      try {
        // `list(caller)` answers with this Session's jobs *and* every unowned
        // one. A job nobody owns is not this Session's work, and letting it
        // silence the inbox would starve every Session for as long as it runs.
        return jobs
          .list(sessionId)
          .some(
            (job) =>
              job.owner === sessionId && (job.status === "running" || job.status === "stopping"),
          );
      } catch (error) {
        console.warn("dsh-hub/session: could not read the job registry", error);
        return false;
      }
    };

    const deliver = (entry: EntryInput): void => {
      // Delivery is fire-and-forget: the append feed is a post-commit observer,
      // and a slow hub write must never hold a committed turn open.
      void hub.push(entry).catch((error: unknown) => {
        console.warn("dsh-hub/session: delivery failed", error);
      });
    };

    const latestSummaries = new Map<string, string>();
    const rememberSummary = (sessionId: string, summary: string): void => {
      latestSummaries.delete(sessionId);
      latestSummaries.set(sessionId, summary);
      while (latestSummaries.size > MAX_CACHED_SUMMARIES) {
        const oldest = latestSummaries.keys().next().value;
        if (oldest === undefined) break;
        latestSummaries.delete(oldest);
      }
    };

    const titleOf = (session: SessionLike): string | undefined => {
      try {
        const titles = scoped.get("sessionTitle") as SessionTitleLike | undefined;
        return titles?.get(session)?.title;
      } catch {
        return undefined;
      }
    };

    const queue = new CompletionQueue(timer, settleSeconds * 1000, deliver, { hasRunningJobs });

    console.info("dsh-hub/session: watching session/event", {
      completed: policy.completed,
      failures: policy.failures,
      approvals: policy.approvals,
      settleSeconds,
    });

    scoped.effect(
      () => () => {
        queue.dispose();
        latestSummaries.clear();
      },
      "dsh-hub/session.settle",
    );
    scoped.effect(
      () =>
        scoped.on("session/disposed", (session) => {
          latestSummaries.delete(session.id);
        }),
      "dsh-hub/session.disposed",
    );
    scoped.effect(
      () =>
        scoped.on("session/event", (session, event) => {
          if (CANCEL_EVENTS.has(event.type)) {
            // A new turn: whatever it reports when it ends will replace this.
            latestSummaries.delete(session.id);
            queue.cancel(session.id);
            return;
          }
          if (event.type === "assistant/message") {
            const snippet = extractAssistantSnippet(event);
            if (snippet !== undefined) rememberSummary(session.id, snippet);
            return;
          }
          if (RESTART_EVENTS.has(event.type)) {
            queue.restart(session.id);
            return;
          }
          const entry = entryForEvent(session, event, policy, {
            title: titleOf(session),
            summary: latestSummaries.get(session.id),
          });
          if (entry === undefined) return;
          // Only a plain completion waits. An approval is a question already on
          // the table, and a failure is an interruption: both go out at once.
          if (entry.kind !== SETTLED_KIND || settleSeconds === 0) {
            deliver(entry);
            return;
          }
          queue.arm(session.id, entry);
        }),
      "dsh-hub/session.events",
    );
  });
}
