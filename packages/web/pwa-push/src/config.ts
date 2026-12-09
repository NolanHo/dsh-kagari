/**
 * Plugin configuration: the `pwa-push` row of the web profile, validated at
 * load and re-resolved for a direct `apply()`.
 *
 * Every field is optional and carries its default here, so a deployment that
 * names only the row gets working Web Push: state under `$DSH_HOME/pwa-push`, a
 * VAPID key pair generated on first use, a notification for every completed,
 * blocked, or failed turn, no notification for subagent children, and
 * high-urgency delivery (a locked phone wakes for it).
 * @module dsh-pwa-push/config
 */

import { homedir } from "node:os";
import { join } from "node:path";
import z from "@deepseek-ai/schemastery";

/** Cordis plugin name: the loader id, and every log line's prefix. */
export const PLUGIN_NAME = "dsh-pwa-push";

/** Reason kinds a turn can end with that this plugin knows how to phrase. */
export const NOTIFIABLE_REASONS = ["completed", "blocked", "error", "max-tokens"] as const;

/** One turn-end reason this plugin can turn into a notification. */
export type NotifiableReason = (typeof NOTIFIABLE_REASONS)[number];

/** The reasons a fresh deployment notifies on. */
export const DEFAULT_NOTIFY_ON: NotifiableReason[] = ["completed", "blocked", "error"];

/** Delivery urgency, as the Web Push `Urgency` header spells it. */
export type PushUrgency = "very-low" | "low" | "normal" | "high";

/**
 * Where the plugin's key pair and subscription registry live by default.
 * @returns `<DSH_HOME>/pwa-push`, falling back to `~/.dsh/pwa-push`.
 */
export function defaultStateDir(): string {
  const home = process.env["DSH_HOME"] ?? join(homedir(), ".dsh");
  return join(home, "pwa-push");
}

/** Resolved configuration every part of the plugin reads. */
export interface PwaPushSettings {
  /** Directory holding `vapid.json` and `subscriptions.json` (mode 0700). */
  stateDir: string;
  /** VAPID `sub` claim: a `mailto:` or `https:` contact URL. */
  subject: string;
  /** Turn-end reasons that produce a notification; `aborted` is never sent. */
  notifyOn: NotifiableReason[];
  /** Seconds to hold a hub entry before pushing, so an entry the human is already looking at settles first. */
  delaySeconds: number;
  /** Whether a subagent child's turn end notifies (default off: the parent reports). */
  includeSubagents: boolean;
  /** How long the push service keeps an undelivered message, in seconds. */
  ttlSeconds: number;
  /** Per-request outbound HTTP timeout for push delivery, in milliseconds. */
  timeoutMs: number;
  /** Delivery urgency for every message. */
  urgency: PushUrgency;
  /** Cap on stored subscriptions; registering past it evicts the oldest. */
  maxSubscriptions: number;
  /** Longest session title the notification headline carries, ellipsized past it. */
  titleMaxLength: number;
  /** Prefix of the plugin's JSON routes. */
  apiPrefix: string;
  /** Origin-root path the service worker is served at (its default scope is `/`). */
  workerPath: string;
}

const reasonSchema = z.union(NOTIFIABLE_REASONS.map((reason) => z.const(reason)));

/** Schemastery schema for the `pwa-push` profile row. */
export const Config = z.object({
  stateDir: z.string().default(defaultStateDir()),
  subject: z.string().default("mailto:noreply@localhost"),
  notifyOn: z.array(reasonSchema).default(DEFAULT_NOTIFY_ON),
  delaySeconds: z.number().min(0).max(3600).default(20),
  includeSubagents: z.boolean().default(false),
  ttlSeconds: z.number().min(0).max(2419200).default(3600),
  timeoutMs: z.number().min(1000).max(60000).default(10000),
  urgency: z.union(["very-low", "low", "normal", "high"] as const).default("high"),
  maxSubscriptions: z.number().min(1).max(1000).default(20),
  titleMaxLength: z.number().min(8).max(120).default(40),
  apiPrefix: z.string().default("/plugins/dsh-pwa-push/api"),
  workerPath: z.string().default("/sw.js"),
});

/**
 * Apply defaults to a profile row (or to nothing, for a direct `apply()`).
 * @param config - the row as written in cordis.yml, if any.
 * @returns every setting resolved, with paths normalized for route matching.
 */
export function resolveSettings(config?: Partial<PwaPushSettings>): PwaPushSettings {
  const notifyOn = (config?.notifyOn ?? DEFAULT_NOTIFY_ON).filter(
    (reason): reason is NotifiableReason =>
      (NOTIFIABLE_REASONS as readonly string[]).includes(reason),
  );
  return {
    stateDir: config?.stateDir ?? defaultStateDir(),
    subject: config?.subject ?? "mailto:noreply@localhost",
    notifyOn: notifyOn.length === 0 ? [...DEFAULT_NOTIFY_ON] : notifyOn,
    delaySeconds: config?.delaySeconds ?? 20,
    includeSubagents: config?.includeSubagents ?? false,
    ttlSeconds: config?.ttlSeconds ?? 3600,
    timeoutMs: config?.timeoutMs ?? 10_000,
    urgency: config?.urgency ?? "high",
    maxSubscriptions: config?.maxSubscriptions ?? 20,
    titleMaxLength: config?.titleMaxLength ?? 40,
    apiPrefix: normalizePath(config?.apiPrefix ?? "/plugins/dsh-pwa-push/api"),
    workerPath: normalizePath(config?.workerPath ?? "/sw.js"),
  };
}

/**
 * Strip a trailing slash so a route path matches the webserver's contract
 * ("absolute pathname, no trailing slash").
 * @param path - a configured path.
 * @returns the same path without a trailing slash (never empty).
 */
function normalizePath(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (trimmed === "") return "/";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}
