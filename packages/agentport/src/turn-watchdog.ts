/**
 * Turn-level inactivity watchdog and guarded async stream wrapper.
 * @module agentport/turn-watchdog
 */

import type { LlmFailure } from "@deepseek-ai/dsh-llm";
import type { ExternalEvent } from "./types.ts";

/**
 * Sentinel the turn watchdog resolves with. A stalled product stream leaves
 * `iterator.next()` pending forever, so {@link watchdogIterator} races that call
 * against this deadline instead of awaiting the adapter alone.
 */
export const TURN_WATCHDOG_EXPIRED = Symbol("agentport:turn-watchdog");

/** One deadline for the turn that is currently open. */
export interface TurnWatchdog {
  /** Resolves when the deadline expires; it never rejects. */
  readonly expired: Promise<typeof TURN_WATCHDOG_EXPIRED>;
  /** Whether the deadline has already expired for this turn. */
  readonly fired: boolean;
  /** Restart the deadline; every event the adapter streams proves progress. */
  refresh(): void;
  /** Stop the deadline for good; a turn that closed must never fire. */
  disarm(): void;
}

/**
 * Arm the one deadline of a turn that just opened. {@link TurnWatchdog.refresh}
 * restarts it on every adapter event and {@link TurnWatchdog.disarm} stops it on
 * every close path, so one timer covers the whole turn and can never fire after
 * the turn closed. `deadlineMs <= 0` disables it: the expiry promise then never
 * settles and {@link watchdogIterator} waits on the adapter alone.
 * @param deadlineMs - silence the turn tolerates before it ends itself.
 * @param onExpire - optional callback invoked immediately when the deadline fires.
 */
export function armTurnWatchdog(deadlineMs: number, onExpire?: () => void): TurnWatchdog {
  const expiry = Promise.withResolvers<typeof TURN_WATCHDOG_EXPIRED>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let fired = false;
  const restart = (): void => {
    if (closed || deadlineMs <= 0) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      fired = true;
      onExpire?.();
      expiry.resolve(TURN_WATCHDOG_EXPIRED);
    }, deadlineMs);
    // A pending deadline on an otherwise idle agent must not hold the host open.
    timer.unref?.();
  };
  restart();
  return {
    expired: expiry.promise,
    get fired() {
      return fired;
    },
    refresh: restart,
    disarm() {
      closed = true;
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

/**
 * Wrap one adapter stream in the turn's deadline. Each pull races the adapter's
 * `next()` against the deadline, so a stream that stops yielding ends the
 * iteration instead of leaving the turn awaiting it forever.
 *
 * Closing a stream the deadline abandoned would await a wedged adapter, so that
 * path releases the source best-effort. Every other close is responsive by
 * construction — the caller can only stop the iteration after a yield — and is
 * awaited, so adapter cleanup lands before the turn's own bookkeeping.
 * @param source - the product's event stream for this turn.
 * @param watchdog - deadline of the turn that owns this stream.
 */
export async function* watchdogIterator(
  source: AsyncIterable<ExternalEvent>,
  watchdog: TurnWatchdog,
): AsyncGenerator<ExternalEvent> {
  const events = source[Symbol.asyncIterator]();
  let abandoned = false;
  try {
    for (;;) {
      const next = await Promise.race([events.next(), watchdog.expired]);
      if (next === TURN_WATCHDOG_EXPIRED) {
        abandoned = true;
        return;
      }
      if (next.done === true) return;
      // Any streamed event proves progress, including the events that carry no
      // durable activity record of their own.
      watchdog.refresh();
      yield next.value;
    }
  } finally {
    if (abandoned) void events.return?.()?.catch(() => undefined);
    else await events.return?.();
  }
}

/**
 * Failure recorded when the turn-level deadline fires. It is model-visible in
 * `turn/end` and in the child's terminal fact, so it names the watchdog, the
 * silence it measured and the option that owns the deadline, and it says what
 * the watchdog deliberately did not do.
 * @param adapterId - product whose stream went silent.
 * @param deadlineMs - silence the turn tolerated.
 */
export function turnWatchdogFailure(adapterId: string, deadlineMs: number): LlmFailure {
  return {
    message: `agentport turn watchdog: "${adapterId}" streamed no event for ${deadlineMs} ms, so the turn was ended; the product process was not stopped (turnWatchdogMs).`,
    code: "TURN_WATCHDOG",
  };
}
