/**
 * Local structural contract for the CLIENT SHELL services this plugin touches
 * (slots, sessions, locale, and the conversation view's owner props).
 *
 * dsh-session-recall is a standalone package: it value-imports nothing outside the
 * platform module table, so instead of importing the shell's packages it
 * mirrors the narrow method/property slice it consumes. Session *data* shapes
 * are not mirrored here — they live in `src/shared/events.ts` and are consumed
 * by both faces.
 *
 * Every member here is checked structurally by TypeScript at the call site.
 */
import type { ReactNode } from "react";

import type { RecallEntryLike } from "../shared/events.ts";

/** The projection's event shapes, owned by the shared module. */
export type { RecallEntryLike } from "../shared/events.ts";

/** Contiguous Session event window exposed by one binding. */
export interface RecallWindow {
  /** Window entries in ascending `seq` order. */
  readonly entries: readonly RecallEntryLike[];
  /** Whether older history remains on the host. */
  readonly hasMore: boolean;
  /** Monotonic window revision; every publication increments it. */
  readonly revision: number;
}

/** Observable snapshot source over a Session event window. */
export interface RecallEventSource {
  /** @returns the current immutable window snapshot. */
  getSnapshot(): RecallWindow;
  /**
   * Observe window publications.
   * @param listener - change callback.
   * @returns unsubscribe function.
   */
  subscribe(listener: () => void): () => void;
}

/** Session behavior verbs this view calls. */
export interface RecallSession {
  /** Page one older user turn into the window. */
  loadOlder(): Promise<void>;
  /**
   * Page history backwards in one call until the window covers `seq`, then
   * publish every page together (the transcript's turn-jump loader).
   * @param seq - durable event seq the window must reach.
   */
  loadThrough(seq: number): Promise<void>;
}

/** Live client binding of one Session. */
export interface RecallBinding {
  /** The outward session face. */
  readonly session: RecallSession;
  /** The Session's contiguous event window. */
  readonly eventSource: RecallEventSource;
}

/** Sessions service slice: resolve a live binding by identity. */
export interface RecallSessionsService {
  /**
   * @param sessionId - Session identity.
   * @returns the live binding, or undefined when the generation is not retained.
   */
  binding(sessionId: string): RecallBinding | undefined;
}

/** Namespace-bound translate function (`{name}` placeholders). */
export type RecallTranslate = (key: string, params?: Record<string, string | number>) => string;

/** Locale service slice: dictionary registration and namespace binding. */
export interface RecallLocaleService {
  /**
   * @param namespace - dictionary namespace.
   * @param dictionaries - per-locale dictionaries.
   * @returns disposer removing the dictionaries.
   */
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void;
  /**
   * @param namespace - dictionary namespace.
   * @returns a translate function bound to that namespace.
   */
  bind(namespace: string): RecallTranslate;
}

/** Standard scope props the conversation view owner supplies. */
export interface RecallScopeProps {
  /** Current Session identity. */
  readonly sessionId: string;
  /** Translate function bound to this plugin's locale namespace. */
  readonly t: RecallTranslate;
}

/** Selector hook the slot renderer synthesizes from the `hooks` inject face. */
export type RecallSnapshotSelector<Snapshot> = <Selected>(
  selector: (snapshot: Snapshot) => Selected,
  equal?: (left: Selected, right: Selected) => boolean,
) => Selected;

/** What `inject(sessionId)` returns: sources and actions for one view occurrence. */
export interface RecallInjected {
  /** Fixed-name snapshot sources; `recall` becomes the `useRecall` hook. */
  readonly hooks: { readonly recall: RecallEventSource };
  /** Read the current window without a subscription (history filling). */
  readRecall(): RecallWindow;
  /** Page one older user turn into the window. */
  loadOlder(): Promise<void>;
  /** Load history back to `seq` in one call, publishing once. */
  loadThrough(seq: number): Promise<void>;
}

/** Props the view receives after the renderer materializes the inject face. */
export interface RecallInjectedProps {
  /** Selector hook over the Session event window. */
  readonly useRecall: RecallSnapshotSelector<RecallWindow>;
  /** Read the current window without a subscription (history filling). */
  readonly readRecall: () => RecallWindow;
  /** Page one older user turn into the window. */
  readonly loadOlder: () => Promise<void>;
  /** Load history back to `seq` in one call, publishing once. */
  readonly loadThrough: (seq: number) => Promise<void>;
}

/** One `conversation.view` registration as this plugin makes it. */
export interface RecallViewRegistration {
  /** Slot key being extended. */
  readonly name: "conversation.view";
  /** Stable entry id; the third tab's address. */
  readonly id: string;
  /** Ascending tab order (chat 0, trajectory 10, recall 20). */
  readonly order: number;
  /** Locale namespace owned by this entry's label and component copy. */
  readonly locale: string;
  /** Tab label, re-read on every render. */
  readonly label: () => string;
  /**
   * Bind this occurrence to its Session.
   * @param sessionId - current Session identity.
   * @returns sources and actions for the view component.
   */
  readonly inject: (sessionId: string) => RecallInjected;
}

/** Slots service slice: extend an owned slot and register into it. */
export interface RecallSlotsService {
  /**
   * Wait for a slot declaration, then install.
   * @param name - slot key.
   * @param install - installs the entry once the slot exists.
   * @returns the declaration effect's disposer.
   */
  inject(name: string, install: () => unknown): unknown;
  /**
   * @param entry - registration metadata.
   * @param component - view component.
   * @returns disposer removing the entry.
   */
  register(
    entry: RecallViewRegistration,
    component: (props: RecallScopeProps & RecallInjectedProps) => ReactNode,
  ): () => void;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Conversation view slot registry (provided by the client renderer). */
    slots: RecallSlotsService;
    /** Session bindings and their event windows (session controller). */
    sessions: RecallSessionsService;
    /** Active locale dictionaries and namespace bindings. */
    locale: RecallLocaleService;
  }
}
