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

export type ConfigFormPathOp =
  | { readonly op: "set"; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: "unset"; readonly path: readonly string[] };

export interface ConfigFormSnapshot<T> {
  readonly status: "loading" | "ready" | "unavailable";
  readonly value: T | undefined;
  readonly base: unknown;
  readonly user: unknown;
  readonly revision: number | undefined;
  readonly writable: boolean;
  readonly error?: string;
}

export interface ConfigFormLike<T> {
  getSnapshot(): ConfigFormSnapshot<T>;
  subscribe(listener: () => void): ClientDisposer;
  mutate(ops: readonly ConfigFormPathOp[], expectedRevision?: number): Promise<boolean>;
  set?(field: string, value: unknown): Promise<boolean>;
  unset?(field: string): Promise<boolean>;
}

export interface ClientConfigFormsService {
  get<T>(entryId: string): ConfigFormLike<T>;
  whileServed(
    namespaces: readonly string[],
    register: (served: ReadonlySet<string>) => ClientDisposer,
  ): ClientDisposer;
}

export interface SlotRegistrationOptions {
  readonly name: string;
  readonly id: string;
  readonly order?: number;
  readonly label?: () => string;
  readonly locale?: string;
  readonly inject?: () => object;
}

export interface ClientSlotsService {
  inject(slotName: string, register: () => ClientDisposer): ClientDisposer;
  register(options: SlotRegistrationOptions, component: unknown): ClientDisposer;
}

export interface SnapshotStoreLike<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): ClientDisposer;
}

export interface ClientContext {
  readonly locale: ClientLocaleService;
  readonly sessions: ClientSessionsService;
  readonly uiWorkspace?: ClientUiWorkspaceService;
  readonly uiSession?: ClientUiSessionService;
  readonly slots?: ClientSlotsService;
  readonly configForms?: ClientConfigFormsService;
  get?(service: string): unknown;
  effect(run: () => ClientDisposer | void, label?: string): ClientDisposer;
  inject?(
    deps: readonly string[],
    callback: (ctx: ClientContext) => ClientDisposer | void,
  ): ClientDisposer | void;
}
