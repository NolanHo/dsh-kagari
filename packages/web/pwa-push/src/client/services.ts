/**
 * The client service slices this plugin binds, declared structurally.
 *
 * The plugin keeps its own view of the Cordis context (the dsh-rewind pattern),
 * so the package's only `@deepseek-ai/*` value import in the browser half is the
 * ui-primitives platform module — the build's purity gate fails if any other
 * enters the client bundle. A slice names exactly the members this plugin reads
 * or calls, so a service that drifts away from it fails at runtime instead of
 * compiling against a type the deployed build does not carry.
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

/** One slot registration this plugin makes. */
export interface SlotRegistration {
  /** The slot's declared name. */
  name: string;
  /** Entry id, unique within the slot. */
  id: string;
  /** Order relative to the slot's other entries. */
  order?: number;
  /** Locale namespace whose dictionaries the slot's `t` resolves against. */
  locale?: string;
  /** The props handed to the component rendered into the slot. */
  inject?: () => Record<string, unknown>;
}

/** The slice of the client slots service this plugin calls. */
export interface SlotsServiceLike {
  /**
   * @param name - the slot name to wait for and contribute to.
   * @param contribution - registers the entries; runs when the slot is declared.
   * @returns the disposer removing this contribution.
   */
  inject(name: string, contribution: () => Iterable<() => void>): () => void;
  /**
   * @param registration - the entry to add.
   * @param component - the component rendered for it.
   * @returns the disposer removing the entry.
   */
  register(registration: SlotRegistration, component: (props: never) => ReactNode): () => void;
}

/** The Cordis services and effect seat this plugin's `apply` uses. */
export interface PushClientContext {
  slots: SlotsServiceLike;
  locale: LocaleServiceLike;
  effect(install: () => (() => void) | void, label: string): void;
  get?(name: string): unknown;
}
