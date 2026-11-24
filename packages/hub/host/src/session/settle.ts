/**
 * The settle window in front of a completion entry.
 *
 * A turn that ends is usually not the end of anything: the harness injects the
 * next message, the model keeps going, a background job is still writing. An
 * inbox entry for every `turn/end` therefore reads as noise. A finished turn
 * waits here instead — for the window to pass without another turn starting,
 * and for the Session to own no live background job — and is dropped outright
 * when the Session gets busy again.
 *
 * The timer is injected so the whole policy is testable without waiting.
 *
 * @module dsh-hub/session/settle
 */
import type { EntryInput } from "./map.ts";

/** Scheduling the queue needs; the host passes `setTimeout`/`clearTimeout`. */
export interface SettleTimer {
  /** Run `callback` after `ms`. */
  set(callback: () => void, ms: number): unknown;
  /** Cancel one scheduled callback. */
  clear(handle: unknown): void;
}

/** What the queue asks the world at fire time. */
export interface SettleWorld {
  /** Whether the Session still owns a background job that is running or stopping. */
  hasRunningJobs(sessionId: string): boolean;
}

/** One armed completion. */
interface Armed {
  readonly entry: EntryInput;
  handle: unknown;
}

/** Default window: long enough to cover an injected follow-up turn. */
export const DEFAULT_SETTLE_SECONDS = 10;

/**
 * Hold completion entries until the Session has been idle for the window.
 */
export class CompletionQueue {
  readonly #armed = new Map<string, Armed>();
  readonly #timer: SettleTimer;
  readonly #delayMs: number;
  readonly #deliver: (entry: EntryInput) => void;
  readonly #world: SettleWorld;

  /**
   * @param timer - scheduling (injected for tests).
   * @param delayMs - how long the Session must stay idle.
   * @param deliver - receives the entry once the Session has settled.
   * @param world - background-job facts asked at fire time.
   */
  constructor(
    timer: SettleTimer,
    delayMs: number,
    deliver: (entry: EntryInput) => void,
    world: SettleWorld,
  ) {
    this.#timer = timer;
    this.#delayMs = delayMs;
    this.#deliver = deliver;
    this.#world = world;
  }

  /**
   * Queue one completion, replacing anything already waiting for that Session.
   * @param sessionId - the Session the entry belongs to.
   * @param entry - the entry to deliver once it settles.
   */
  arm(sessionId: string, entry: EntryInput): void {
    this.cancel(sessionId);
    const handle = this.#timer.set(() => {
      this.#fire(sessionId);
    }, this.#delayMs);
    this.#armed.set(sessionId, { entry, handle });
  }

  /**
   * Restart the window for the completion already waiting on one Session.
   *
   * Something happened that is not a new turn — an injected message, an inbox
   * edit — so the completion may no longer be the latest word, but it is still
   * true: the Session may not wake up for it, and dropping the entry outright
   * would lose the reminder for good. Waiting again is the honest answer.
   * @param sessionId - the Session identity.
   */
  restart(sessionId: string): void {
    const armed = this.#armed.get(sessionId);
    if (armed === undefined) return;
    this.#timer.clear(armed.handle);
    const handle = this.#timer.set(() => {
      this.#fire(sessionId);
    }, this.#delayMs);
    this.#armed.set(sessionId, { entry: armed.entry, handle });
  }

  /**
   * Drop the completion waiting for one Session: it got busy again.
   * @param sessionId - the Session identity.
   */
  cancel(sessionId: string): void {
    const armed = this.#armed.get(sessionId);
    if (armed === undefined) return;
    this.#timer.clear(armed.handle);
    this.#armed.delete(sessionId);
  }

  /** Whether a completion is waiting for one Session (diagnostics and tests). */
  pending(sessionId: string): boolean {
    return this.#armed.has(sessionId);
  }

  /** Drop every waiting completion and cancel its timer. */
  dispose(): void {
    for (const armed of this.#armed.values()) this.#timer.clear(armed.handle);
    this.#armed.clear();
  }

  /** The window passed: deliver, or wait another window if work is still live. */
  #fire(sessionId: string): void {
    const armed = this.#armed.get(sessionId);
    if (armed === undefined) return;
    if (this.#world.hasRunningJobs(sessionId)) {
      const handle = this.#timer.set(() => {
        this.#fire(sessionId);
      }, this.#delayMs);
      this.#armed.set(sessionId, { entry: armed.entry, handle });
      return;
    }
    this.#armed.delete(sessionId);
    this.#deliver(armed.entry);
  }
}
