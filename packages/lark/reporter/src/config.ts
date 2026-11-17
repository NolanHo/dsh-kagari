/**
 * Plugin configuration: the `lark-reporter` block of the assistant profile,
 * validated by Schemastery at load and re-resolved for a direct `apply()`.
 *
 * Every field is optional and every field has a SPEC §4.1 default, so a
 * deployment that says nothing gets the documented block. The two paths —
 * `dbPath` and `reportsDir` — default to the empty string, which is the
 * resolved spelling of "not configured": `apply()` refuses to install on it.
 * @module dsh-lark-reporter/config
 */

import z from "@deepseek-ai/schemastery";

/** Cordis plugin name: the loader id, every log line's prefix, the injection source. */
export const PLUGIN_NAME = "dsh-lark-reporter";

/** The provider/model pair a digest is asked of; required only when `summarize`. */
export interface ReporterModel {
  /** Registered provider route, handed to `ctx.llm.stream` as `provider`. */
  readonly provider: string;
  /** Model id, handed to `ctx.llm.stream` as `model`. */
  readonly model: string;
}

/** Raw configuration as the profile spells it; every field optional (SPEC §4.1). */
export interface ReporterConfig {
  /** Master switch (default `true`). Off registers no timer, no store and no tool. */
  enabled?: boolean;
  /** The report index. Required and non-empty whenever {@link ReporterConfig.enabled}. */
  dbPath?: string;
  /** Where report files are written. Required and non-empty whenever the plugin is enabled. */
  reportsDir?: string;
  /** Deployment interlock, same meaning as in `lark-channel` and `lark-reactor` (default `''`). */
  requireRole?: string;
  /** How often the pass wakes (default 300000). The pass is calendar-based; this only bounds lateness. */
  intervalMs?: number;
  /** Local wall-clock time the daily report covers up to, `HH:MM` (default `09:00`). */
  dailyAt?: string;
  /** Local weekday the weekly report covers up to, 0 = Sunday … 6 = Saturday (default 1, Monday). */
  weeklyOn?: number;
  /** How far back a room's rows may come from when the pass asks for rooms (default 172800000, 2 days). */
  lookbackMs?: number;
  /** How late a missed window may still fire (default 86400000, 24 h); older windows are skipped. */
  catchUpMs?: number;
  /** Cap on transcript rows one report covers (default 400). */
  maxRowsPerReport?: number;
  /** Ask the configured model for a short digest above the structured report (default `false`). */
  summarize?: boolean;
  /** The model the digest is asked of; required only when {@link ReporterConfig.summarize} is true. */
  model?: ReporterModel;
  /**
   * `file` writes the report to {@link ReporterConfig.reportsDir} and stops
   * there; `room` also delivers that same text into the report's own room
   * through the channel's `larkSend` surface (default `'file'`).
   */
  delivery?: "file" | "room";
  /**
   * How many failed sends one window may accumulate before it is recorded stuck
   * and never retried (default 3). A send that never happened — no `larkSend` in
   * this process — costs no attempt at all.
   */
  maxDeliveryAttempts?: number;
}

/**
 * The local wall clock a window ends at, `HH:MM` on a 24-hour clock. Anchored
 * and whole-string: `9:00`, `0900`, `24:00` and `09:00:00` are all a deployment
 * that meant a time and wrote something else.
 */
const CLOCK = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/**
 * Schemastery validation for {@link ReporterConfig}, carrying the SPEC §4.1
 * defaults.
 *
 * A count is a `natural().min(1)` rather than a `number()`: an interval of `0`
 * spins, a lookback of `0` sees no room, a catch-up of `0` skips every late
 * window, a cap of `0` reports nothing and a delivery budget of `0` could never
 * deliver anything — five deployments that look installed while behaving as if
 * the reporter were off. The loader refuses them before `apply()` runs, and
 * {@link resolveConfig} asks the same question of a caller that bypassed the
 * loader.
 *
 * `model` is optional as a whole and strict inside: `.default(undefined)` keeps
 * the key out of the output when a deployment named no model (the SPEC default),
 * while a model that is present must name both halves. `summarize: true` without
 * one is a *deployment* mistake rather than an unusable value, so it is refused
 * by {@link resolveConfig} (and therefore by `apply()`), not here.
 */
export const Config: z<ReporterConfig> = z.object({
  enabled: z.boolean().default(true),
  dbPath: z.string().default(""),
  reportsDir: z.string().default(""),
  requireRole: z.string().default(""),
  intervalMs: z.natural().min(1).default(300_000),
  dailyAt: z.string().pattern(CLOCK).default("09:00"),
  weeklyOn: z.natural().max(6).default(1),
  lookbackMs: z.natural().min(1).default(172_800_000),
  catchUpMs: z.natural().min(1).default(86_400_000),
  maxRowsPerReport: z.natural().min(1).default(400),
  summarize: z.boolean().default(false),
  model: z
    .union([
      z.const(undefined),
      z.object({ provider: z.string().required(), model: z.string().required() }),
    ])
    .default(undefined),
  delivery: z.union([z.const("file"), z.const("room")]).default("file"),
  /**
   * A budget of its own rather than a reuse of one of the four counts above: it
   * is spent per window, by the delivery path, and a deployment may want more
   * patience with a room that is briefly unreachable than the pass cadence
   * implies. Below one it cannot drive a retry loop at all.
   *
   * The `.max()` is the safe-integer half of the same rule: a budget beyond
   * `Number.MAX_SAFE_INTEGER` is not a number of attempts anything can count to,
   * and `resolveConfig` refuses it — the two validators answer the same question
   * about this field, as they do for every other.
   */
  maxDeliveryAttempts: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(3),
});

/** Configuration with every default applied; what the runtime code reads. */
export interface ResolvedConfig {
  enabled: boolean;
  /** `''` means "no path configured", which `apply()` refuses to install on. */
  dbPath: string;
  /** `''` means "no path configured", which `apply()` refuses to install on. */
  reportsDir: string;
  /** `''` means no interlock. */
  requireRole: string;
  intervalMs: number;
  dailyAt: string;
  weeklyOn: number;
  lookbackMs: number;
  catchUpMs: number;
  maxRowsPerReport: number;
  summarize: boolean;
  /** Present exactly when a deployment configured one; never invented. */
  model: ReporterModel | undefined;
  delivery: "file" | "room";
  /** How many failed sends one window may accumulate before it is recorded stuck. */
  maxDeliveryAttempts: number;
}

/** Reject a numeric field the runtime cannot use as written. */
function assertCount(label: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(
      `${PLUGIN_NAME}: ${label} must be a safe integer >= 1, got ${String(value)}`,
    );
  }
}

/**
 * The model a digest may be asked of, or `undefined` when none was named.
 *
 * `''` does not name a provider or a model any more than an absent key does: a
 * digest call routed to the empty string is a deployment mistake hiding behind
 * a key that looks configured.
 * @param model - the pair as configured, if it was.
 * @returns the pair, or `undefined` when it is not a usable one.
 */
function modelPair(model: ReporterModel | undefined): ReporterModel | undefined {
  if (model === undefined) return undefined;
  if (typeof model.provider !== "string" || typeof model.model !== "string") return undefined;
  if (model.provider === "" || model.model === "") return undefined;
  return { provider: model.provider, model: model.model };
}

/**
 * Apply the SPEC §4.1 defaults to a configuration, rejecting every value the
 * runtime cannot use, with a message that names the offending field.
 *
 * The defaults live here as well as in {@link Config} because `apply()` is
 * callable directly — a harness, a replay, or a hand-written host row bypasses
 * Schemastery entirely, and a plugin that read `undefined` for its own cadence
 * would look installed while never firing.
 *
 * The refusals, each naming its field:
 *
 * - `intervalMs`, `lookbackMs`, `catchUpMs`, `maxRowsPerReport` and
 *   `maxDeliveryAttempts` below 1 (and any value that is not a safe integer) — a
 *   timer, a window, a cap or a delivery budget of zero makes the plugin look
 *   installed while doing nothing.
 * - `dailyAt` that is not `HH:MM` on a 24-hour clock (`00:00`–`23:59`).
 * - `weeklyOn` outside 0–6.
 * - `delivery` that is neither `'file'` nor `'room'`. Both values are accepted
 *   here and by `apply()`: `'room'` is a delivery this version makes, through the
 *   channel's `larkSend` surface, and a process that provides no such surface is
 *   a warning per pass rather than a configuration error.
 * - `summarize: true` with no `model` (or a `model` that does not name both a
 *   `provider` and a `model`).
 * @param config - raw plugin configuration.
 * @returns the configuration the runtime reads.
 * @throws TypeError naming the field whenever a value cannot be used.
 */
export function resolveConfig(config: ReporterConfig): ResolvedConfig {
  const resolved: ResolvedConfig = {
    enabled: config.enabled ?? true,
    // The resolved spelling of "no path configured" is the empty string rather
    // than `undefined`: one value to test for, and YAML has no `undefined`.
    dbPath: config.dbPath ?? "",
    reportsDir: config.reportsDir ?? "",
    requireRole: config.requireRole ?? "",
    intervalMs: config.intervalMs ?? 300_000,
    dailyAt: config.dailyAt ?? "09:00",
    weeklyOn: config.weeklyOn ?? 1,
    lookbackMs: config.lookbackMs ?? 172_800_000,
    catchUpMs: config.catchUpMs ?? 86_400_000,
    maxRowsPerReport: config.maxRowsPerReport ?? 400,
    summarize: config.summarize ?? false,
    model: modelPair(config.model),
    delivery: config.delivery ?? "file",
    maxDeliveryAttempts: config.maxDeliveryAttempts ?? 3,
  };
  assertCount("intervalMs", resolved.intervalMs);
  assertCount("lookbackMs", resolved.lookbackMs);
  assertCount("catchUpMs", resolved.catchUpMs);
  assertCount("maxRowsPerReport", resolved.maxRowsPerReport);
  assertCount("maxDeliveryAttempts", resolved.maxDeliveryAttempts);
  if (!CLOCK.test(resolved.dailyAt)) {
    throw new TypeError(
      `${PLUGIN_NAME}: dailyAt must be "HH:MM" on a 24-hour clock (00:00-23:59), ` +
        `got ${JSON.stringify(resolved.dailyAt)}`,
    );
  }
  if (!Number.isSafeInteger(resolved.weeklyOn) || resolved.weeklyOn < 0 || resolved.weeklyOn > 6) {
    throw new TypeError(
      `${PLUGIN_NAME}: weeklyOn must be a whole weekday 0-6 (0 = Sunday), got ${String(resolved.weeklyOn)}`,
    );
  }
  if (resolved.delivery !== "file" && resolved.delivery !== "room") {
    throw new TypeError(
      `${PLUGIN_NAME}: delivery must be "file" or "room", got ${JSON.stringify(resolved.delivery)}`,
    );
  }
  if (resolved.summarize && resolved.model === undefined) {
    throw new TypeError(
      `${PLUGIN_NAME}: model must name both a provider and a model when summarize is true — ` +
        "there is no model to ask for the digest",
    );
  }
  return resolved;
}
