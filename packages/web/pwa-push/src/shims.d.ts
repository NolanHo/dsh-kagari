/**
 * Cordis context augmentation for the DSH services this plugin touches. A
 * third-party plugin resolves outside the DSH monorepo's single cordis
 * instance, so the upstream augmentations do not reach this Context — the
 * members below mirror the actual runtime shapes.
 */
import type { Context } from "@deepseek-ai/cordis";

/** The request face route handlers see (structural subset of IncomingMessage). */
export interface ApiRequest {
  url?: string;
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  [Symbol.asyncIterator](): AsyncIterator<string | Uint8Array>;
}

/** The response face route handlers write (structural subset of ServerResponse). */
export interface ApiResponse {
  writeHead(status: number, headers?: Record<string, string>): unknown;
  write(chunk: string | Uint8Array): unknown;
  end(chunk?: string | Uint8Array): unknown;
  on(event: "close", listener: () => void): unknown;
}

/** One named webserver route registration. */
export interface WebServerService {
  register(entry: {
    kind: "exact" | "prefix";
    path: string;
    handler: (req: ApiRequest, res: ApiResponse) => void | Promise<void>;
  }): () => void;
}

/**
 * The connection service's request fence: the same Host/Origin admission and
 * live-Peer requirement the /api gateway applies, so a plugin route inherits
 * the deployment's trusted authorities and browser-auth policy instead of
 * reimplementing them.
 */
export interface ConnectionService {
  requestRejection(request: ApiRequest): number | undefined;
}

/** The host's title service, as far as a notification needs it. */
export interface SessionTitleServiceLike {
  /**
   * Fold the session's own title events.
   * @param session - the exact live session.
   * @returns the current title, or undefined while none has been set.
   */
  get(session: unknown): { readonly title: string } | undefined;
}

/** The session face an observer needs: identity and header facts. */
export interface SessionLike {
  readonly id: string;
  readonly header: {
    readonly cwd?: string;
    readonly origin?: "subagent";
  };
}

/** One appended session event, as recorded. */
export interface SessionEventLike {
  readonly type: string;
  readonly seq: number;
  readonly data: unknown;
}

/** The logger face the host provides (`ctx.logger(name)`). */
export interface LoggerLike {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** The DSH-vendored lifecycle helper (auto-disposes the returned disposer). */
    effect(execute: () => (() => void) | void, label?: string): void;
    /** Scoped service injection (the vendored Context member). */
    inject(deps: string[], callback: (ctx: Context) => void): void;
    /** A named logger; the plugin's lines carry its name. */
    logger(name: string): LoggerLike;
    /** Resolve an optional peer service by name (undefined when the profile omits it). */
    get(name: string): unknown;
    webServer?: WebServerService;
    connection?: ConnectionService;
  }

  interface Events {
    /** The host's post-commit append feed for every session (declared in dsh-session). */
    "session/event"(session: SessionLike, event: SessionEventLike): void;
  }
}
