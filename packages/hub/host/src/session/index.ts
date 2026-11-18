/**
 * dsh-hub/session: the Session→inbox producer. It watches the host's append
 * feed and delivers the events that want a human — a finished turn (only the
 * outcomes worth reading: completed / error / blocked / max-tokens) and an
 * approval request — into dsh-hub.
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

/** Plugin identity for cordis rows. */
export const name = "dsh-hub/session";

/** Deployment settings. */
export interface Config {
  /** Reach for a normally finished turn. */
  completed?: Notify;
  /** Reach for error / blocked / max-tokens. */
  failures?: Notify;
  /** Reach for an approval request. */
  approvals?: Notify;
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
});

/** The hub service face this producer consumes. */
interface HubService {
  push(input: Omit<EntryInput, "link"> & { link?: { sessionId?: string } }): Promise<unknown>;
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
  const host = ctx as unknown as ProducerContext;
  if (policy.completed === "none" && policy.failures === "none" && policy.approvals === "none")
    return;

  host.inject(["hub"], (scoped: ProducerContext) => {
    const hub = scoped.get("hub") as HubService | undefined;
    if (hub === undefined) return;
    console.info("dsh-hub/session: watching session/event", {
      completed: policy.completed,
      failures: policy.failures,
      approvals: policy.approvals,
    });
    scoped.effect(
      () =>
        scoped.on("session/event", (session, event) => {
          const entry = entryForEvent(session, event, policy);
          if (entry === undefined) return;
          // Delivery is fire-and-forget: the append feed is a post-commit observer,
          // and a slow hub write must never hold a committed turn open.
          void hub.push(entry).catch((error: unknown) => {
            console.warn("dsh-hub/session: delivery failed", error);
          });
        }),
      "dsh-hub/session.events",
    );
  });
}
