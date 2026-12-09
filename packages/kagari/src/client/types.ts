/**
 * Structural TypeScript contracts for the `dsh-kagari` browser client plugin.
 *
 * Keeps the browser bundle completely free of non-platform `@deepseek-ai/*`
 * value imports while enforcing strict typing across locale, sessions,
 * uiSession, and uiWorkspace.
 * @module client/types
 */

export type ClientDisposer = () => void;

export type TranslateFn = (key: string) => string;

export interface SubagentCatalogEntry {
  readonly id: string;
  readonly mode?: string;
  readonly label?: string;
  readonly name?: string;
}

export interface SessionSummaryLike {
  readonly running?: boolean;
}

export interface SessionStatusLike {
  readonly running?: boolean | undefined;
}

export interface TurnOutlineEntryLike {
  readonly turn: number;
  readonly seq?: number;
  readonly prompt?: string;
  readonly response?: string;
}

export interface SessionProjectionLike {
  readonly values?: {
    readonly subagentCatalog?: readonly SubagentCatalogEntry[];
    readonly turnOutline?: readonly TurnOutlineEntryLike[];
  };
}

export interface SessionListSnapshotLike {
  readonly byId?: Readonly<Record<string, SessionSummaryLike | undefined>>;
  readonly projectionsBySession?: Readonly<Record<string, SessionProjectionLike | undefined>>;
}

export interface SessionEventPayload {
  readonly callId?: unknown;
  readonly name?: unknown;
  readonly arguments?: unknown;
  readonly [key: string]: unknown;
}

export interface SessionLogEvent {
  readonly type?: string;
  readonly time: number;
  readonly data?: SessionEventPayload;
}

export interface SessionWindowEntry {
  readonly type?: string;
  readonly event?: SessionLogEvent;
}

export interface SessionBindingLike {
  readonly eventSource?: {
    getSnapshot?(): { readonly entries?: readonly SessionWindowEntry[] };
  };
}

export interface ClientSessionsService {
  readonly list?: {
    getSnapshot?(): SessionListSnapshotLike | undefined;
    subscribe?(listener: () => void): ClientDisposer;
  };
  binding?(sessionId: string): SessionBindingLike | undefined;
}

export interface ClientUiSessionBindingSnapshot {
  readonly key?: string;
  readonly props?: Readonly<Record<string, unknown>>;
}

export interface ClientUiSessionService {
  readonly sessionStatus?: {
    getSnapshot?(): ReadonlyMap<string, SessionStatusLike> | undefined;
    subscribe?(listener: () => void): ClientDisposer;
  };
  readonly adapter?: {
    readonly current?: {
      getSnapshot?(): ClientUiSessionBindingSnapshot | undefined;
      subscribe?(listener: () => void): ClientDisposer;
    };
  };
}

export interface ClientLocaleService {
  register(
    namespace: string,
    dictionaries: Readonly<Record<string, Readonly<Record<string, string>>>>,
  ): ClientDisposer;
  bind(namespace: string): TranslateFn;
}

export interface ClientUiWorkspaceService {
  openSession?(sessionId: string): void;
}

export interface ClientContext {
  readonly locale: ClientLocaleService;
  readonly sessions: ClientSessionsService;
  readonly uiWorkspace?: ClientUiWorkspaceService;
  readonly uiSession?: ClientUiSessionService;
  get?(service: string): unknown;
  effect(run: () => ClientDisposer | void, label?: string): ClientDisposer;
}
