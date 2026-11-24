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
import type { Context } from "cordis";
import Schema from "@deepseek-ai/schemastery";
import {
  DEFAULT_POLICY,
  entryForEvent,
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
 * Events that mean the Session is working again, so a waiting completion is
 * dropped instead of delivered: a new turn, a message from the human, or an
 * injected message that starts the next one.
 */
const BUSY_EVENTS: ReadonlySet<string> = new Set([
  "turn/start",
  "user/message",
  "agent/inbox/spliced",
]);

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
  list(caller?: string): ReadonlyArray<{ status: string }>;
}

/** Structural view of the host context this plugin uses. */
interface ProducerContext {
  inject(names: string[], run: (ctx: ProducerContext) => void): void;
  effect(scope: () => (() => void) | void, label?: string): void;
  on(
    name: "session/event",
    listener: (session: SessionLike, event: SessionEventLike) => void,
  ): () => void;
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
        return jobs
          .list(sessionId)
          .some((job) => job.status === "running" || job.status === "stopping");
      } catch {
        // A registry that refuses this caller is not evidence of work.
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
      },
      "dsh-hub/session.settle",
    );
    scoped.effect(
      () =>
        scoped.on("session/event", (session, event) => {
          if (BUSY_EVENTS.has(event.type)) {
            // The Session is working again: a completion it was about to report
            // is already stale.
            queue.cancel(session.id);
            return;
          }
          const entry = entryForEvent(session, event, policy);
          if (entry === undefined) return;
          // An approval is a question waiting on the human right now; there is
          // nothing to wait for.
          if (event.type === "approval/asked" || settleSeconds === 0) {
            deliver(entry);
            return;
          }
          queue.arm(session.id, entry);
        }),
      "dsh-hub/session.events",
    );
  });
}
