/**
 * The client service slices this plugin binds, declared structurally.
 *
 * The plugin keeps its own view of the Cordis context (the dsh-rewind pattern),
 * so the package's only `@deepseek-ai/*` value import is the ui-primitives
 * platform module the dialog and the menu rows come from — the build's purity
 * gate fails if any other enters the client bundle. A slice names exactly the
 * members this plugin reads or calls, so a service that drifts away from it
 * fails at runtime instead of compiling against a type the deployed build does
 * not carry.
 */
import type { ReactNode } from "react";

/** The slice of the client locale service this plugin binds. */
export interface LocaleServiceLike {
  getSnapshot(): { active: string };
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void;
}

/** A bare snapshot source: the currency of a registration's `hooks` compartment. */
export interface SnapshotSourceLike<T> {
  /**
   * @returns the current snapshot; the same reference until the next change.
   */
  getSnapshot(): T;
  /**
   * @param listener - the change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void;
}

/** One session row as far as a written record is concerned. */
export interface SessionSummaryLike {
  /** The session's last human-input timestamp (epoch ms). */
  updatedAt: number;
}

/** The session-list snapshot this plugin's rows read. */
export interface SessionListStateLike {
  /** The listed rows by session id. */
  byId: Readonly<Record<string, SessionSummaryLike | undefined>>;
}

/** The client sessions service slice this plugin calls. */
export interface SessionsServiceLike {
  /** The list feed: the `updatedAt` a written record must observe, as a live source. */
  list: SnapshotSourceLike<SessionListStateLike>;
}

/** One slot registration: the options this plugin uses. */
export interface SlotEntryLike {
  readonly name: string;
  readonly id: string;
  readonly order: number;
  readonly inject?: () => Record<string, unknown>;
}

/** The client slots registry slice this plugin calls. */
export interface SlotsServiceLike {
  /**
   * Install one contribution per declaration lifetime of `key`, waiting for a
   * declaration that does not exist yet and removing the contribution when it
   * collapses.
   * @param key - the slot to contribute into.
   * @param install - creates the contribution disposer, or a generator of them
   *   to install several transactionally.
   */
  inject(key: string, install: () => unknown): void;
  /**
   * @param entry - the registration options.
   * @param component - the row or overlay the entry renders.
   * @returns the disposer removing the contribution.
   */
  register<P extends object>(entry: SlotEntryLike, component: (props: P) => ReactNode): () => void;
}
