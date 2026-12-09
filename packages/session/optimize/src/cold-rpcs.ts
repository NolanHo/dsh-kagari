import type { Context } from "@deepseek-ai/cordis";
import type { Session, SessionId } from "@deepseek-ai/dsh-session";
import type { HistoryWindow } from "./window.ts";

export interface SkillListRequestLike {
  readonly sessionId: SessionId;
}

export interface SkillListResultLike {
  readonly skills: readonly {
    readonly name: string;
    readonly path?: string;
    readonly description: string;
    readonly whenToUse?: string;
    readonly modelInvocable: boolean;
  }[];
}

export interface SkillCatalogLike {
  list(request: SkillListRequestLike, signal: AbortSignal): Promise<SkillListResultLike>;
}

interface SkillRegistryLike {
  list(options: { readonly cwd: string; readonly scope?: unknown }): Promise<
    readonly {
      readonly name: string;
      readonly path?: string;
      readonly description: string;
      readonly whenToUse?: string;
      readonly invocation: { readonly userInvocable: boolean; readonly modelInvocable: boolean };
    }[]
  >;
}

interface AgentPresetsLike {
  acquireScope(
    agentPreset: string | undefined,
  ): Promise<({ readonly key: unknown } & AsyncDisposable) | undefined>;
}

interface ProjectionCacheLike {
  cachedSnapshot(
    meta: unknown,
    keys?: readonly string[],
  ): { readonly asOfSeq: number; readonly values: Record<string, unknown> } | undefined;
}

interface CommandRuntimeLike {
  list(agentOrScope: unknown): readonly unknown[];
}

export interface GatewayPeerLike {
  readonly disposed?: boolean;
  readonly principal?: { readonly kind?: string };
}

export interface GatewayLike {
  invokeRpc(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    peer: GatewayPeerLike,
  ): Promise<unknown>;
  openWireStream?(
    endpoint: string,
    payload: unknown,
    uplink: AsyncIterable<unknown>,
    peer: GatewayPeerLike,
    signal: AbortSignal,
    control: AbortController,
    uplinkWindow?: unknown,
  ): Promise<AsyncIterable<unknown>>;
}

interface GoalProjectionLike {
  readonly goal: Record<string, unknown>;
  readonly roundsStarted: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export async function fastColdSkillList(
  ctx: Context,
  window: HistoryWindow,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<SkillListResultLike | undefined> {
  if (ctx.sessions.get(sessionId) !== undefined) return undefined;
  const agents = ctx.get("agents" as never) as { get(id: SessionId): unknown } | undefined;
  if (agents?.get(sessionId) !== undefined) return undefined;
  const persistence = ctx.get("sessionPersistence");
  const cache = ctx.get("sessionProjectionCache" as never) as ProjectionCacheLike | undefined;
  const skillRegistry = ctx.get("skills" as never) as SkillRegistryLike | undefined;
  const workingDirectory = ctx.get("workingDirectory" as never) as
    | { defaultDirectory: string }
    | undefined;
  if (persistence === undefined || skillRegistry === undefined || workingDirectory === undefined) {
    return undefined;
  }
  const snapshot = await persistence.stat(sessionId, { signal }).catch(() => undefined);
  if (snapshot === undefined) return undefined;
  const cached =
    cache?.cachedSnapshot(snapshot.header, ["workingDirectory", "agentPreset"]) ??
    (await window.projections(sessionId, signal));
  if (cached === undefined) return undefined;

  const cwd =
    (typeof cached.values.workingDirectory === "string"
      ? cached.values.workingDirectory
      : undefined) ??
    snapshot.header.cwd ??
    workingDirectory.defaultDirectory;
  const agentPreset =
    (typeof cached.values.agentPreset === "string" ? cached.values.agentPreset : undefined) ??
    (typeof snapshot.header.agentPreset === "string" ? snapshot.header.agentPreset : undefined);

  const presets = ctx.get("agentPresets" as never) as AgentPresetsLike | undefined;
  let lease: ({ readonly key: unknown } & AsyncDisposable) | undefined;
  if (presets !== undefined) {
    try {
      lease = await presets.acquireScope(agentPreset);
    } catch {
      return undefined;
    }
  }
  try {
    const listed = await skillRegistry.list({ cwd, scope: lease?.key });
    return {
      skills: listed
        .filter((skill) => skill.invocation.userInvocable)
        .map((skill) => ({
          name: skill.name,
          ...(skill.path === undefined ? {} : { path: skill.path }),
          description: skill.description,
          ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
          modelInvocable: skill.invocation.modelInvocable,
        })),
    };
  } catch {
    return undefined;
  } finally {
    if (lease !== undefined) await lease[Symbol.asyncDispose]();
  }
}

function extractOwnerSingleStringArg(
  payload: unknown,
  peer: GatewayPeerLike,
  field: "agentId" | "sessionId",
): SessionId | undefined {
  if (peer?.disposed === true || peer?.principal?.kind !== "owner") return undefined;
  if (typeof payload !== "object" || payload === null || !("args" in payload)) return undefined;
  const args = (payload as { args?: unknown }).args;
  if (typeof args !== "object" || args === null || !(field in args)) return undefined;
  const value = (args as Record<string, unknown>)[field];
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (Reflect.ownKeys(args).length !== 1) return undefined;
  return value as SessionId;
}

function extractOwnerAgentId(payload: unknown, peer: GatewayPeerLike): SessionId | undefined {
  return extractOwnerSingleStringArg(payload, peer, "agentId");
}

export async function deferColdForgePanelFollow(
  ctx: Context,
  payload: unknown,
  uplink: AsyncIterable<unknown>,
  peer: GatewayPeerLike,
  signal: AbortSignal,
  control: AbortController,
  uplinkWindow: unknown,
  originalOpenWireStream: NonNullable<GatewayLike["openWireStream"]>,
): Promise<AsyncIterable<unknown> | undefined> {
  const sessionId = extractOwnerSingleStringArg(payload, peer, "sessionId");
  if (sessionId === undefined) return undefined;
  if (ctx.sessions.get(sessionId) !== undefined) return undefined;
  const agents = ctx.get("agents" as never) as { get(id: SessionId): unknown } | undefined;
  if (agents?.get(sessionId) !== undefined) return undefined;
  if (ctx.get("forgePanel" as never) === undefined) return undefined;
  const persistence = ctx.get("sessionPersistence");
  if (persistence === undefined) return undefined;

  const snapshot = await persistence.stat(sessionId, { signal }).catch(() => undefined);
  if (snapshot === undefined) return undefined;
  signal.throwIfAborted();
  // Re-check after await in case the Session activated concurrently.
  if (ctx.sessions.get(sessionId) !== undefined) return undefined;

  const cache = ctx.get("sessionProjectionCache" as never) as ProjectionCacheLike | undefined;
  const cached = cache?.cachedSnapshot(snapshot.header, [
    "workingDirectory",
    "forgeChangeRequests",
  ]);
  const workingDirectory = ctx.get("workingDirectory" as never) as
    | { defaultDirectory: string }
    | undefined;
  const directory =
    (typeof cached?.values.workingDirectory === "string"
      ? cached.values.workingDirectory
      : undefined) ??
    snapshot.header.cwd ??
    workingDirectory?.defaultDirectory ??
    process.cwd();
  const rawChangeRequests = Array.isArray(cached?.values.forgeChangeRequests)
    ? (cached.values.forgeChangeRequests as readonly Record<string, unknown>[])
    : [];

  const coldInitialState = {
    directory,
    checkout: { state: "pending" as const },
    repository: null,
    readiness: null,
    changeRequests: rawChangeRequests.map((entry) => ({ ...entry, snapshot: null })),
    worktree: {
      editable: false,
      blocker: null,
      request: null,
      created: null,
      creation: null,
      failure: null,
      missing: null,
      restoration: null,
      waiting: null,
    },
    local: null,
  };

  return (async function* (): AsyncIterable<unknown> {
    yield coldInitialState;
    if (signal.aborted) return;

    // Wait quietly until either the follower disconnects or the Session
    // activates (`session/created`), then hand off seamlessly to the live
    // ForgePanel stream without ever activating cold history Sessions.
    let wake: (() => void) | undefined;
    const onWake = () => {
      wake?.();
    };
    const offCreated = ctx.on("session/created", (created: Session) => {
      if (created.id === sessionId) onWake();
    });
    signal.addEventListener("abort", onWake, { once: true });
    try {
      while (!signal.aborted && ctx.sessions.get(sessionId) === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    } finally {
      offCreated();
      signal.removeEventListener("abort", onWake);
    }

    if (signal.aborted) return;
    const liveStream = await originalOpenWireStream(
      "forgePanel/follow",
      payload,
      uplink,
      peer,
      signal,
      control,
      uplinkWindow,
    );
    yield* liveStream;
  })();
}

function isGoalProjection(value: unknown): value is GoalProjectionLike {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.goal === "object" &&
    record.goal !== null &&
    typeof record.roundsStarted === "number" &&
    typeof record.createdAt === "number" &&
    typeof record.updatedAt === "number"
  );
}

export async function fastColdGoalsGet(
  ctx: Context,
  window: HistoryWindow,
  payload: unknown,
  signal: AbortSignal,
  peer: GatewayPeerLike,
): Promise<{ readonly ok: true; readonly value: unknown } | undefined> {
  const sessionId = extractOwnerAgentId(payload, peer);
  if (sessionId === undefined) return undefined;
  if (ctx.sessions?.get(sessionId) !== undefined) return undefined;
  const agents = ctx.get("agents" as never) as { get(id: SessionId): unknown } | undefined;
  if (agents?.get(sessionId) !== undefined) return undefined;
  if (ctx.get("goals" as never) === undefined) return undefined;
  const persistence = ctx.get("sessionPersistence");
  if (persistence === undefined) return undefined;

  const snapshot = await persistence.stat(sessionId, { signal }).catch(() => undefined);
  if (snapshot === undefined) return undefined;
  signal.throwIfAborted();

  const cache = ctx.get("sessionProjectionCache" as never) as ProjectionCacheLike | undefined;
  let values: Record<string, unknown> | undefined = cache?.cachedSnapshot(snapshot.header, [
    "goal",
  ])?.values;
  if (values === undefined || !("goal" in values)) {
    const projected = await window.projections(sessionId, signal);
    values = projected?.values as Record<string, unknown> | undefined;
  }
  if (values === undefined || !("goal" in values)) return undefined;

  const current = values.goal;
  if (current === null) return { ok: true, value: undefined };
  if (!isGoalProjection(current)) return undefined;
  // A cold (non-live) Session never holds process-local continuation authority:
  // both native `dsh-goal` and `dsh-better-goal` initialize runtime activation to `"disarmed"`.
  return {
    ok: true,
    value: {
      ...current.goal,
      roundsStarted: current.roundsStarted,
      createdAt: current.createdAt,
      updatedAt: current.updatedAt,
      activation: "disarmed",
    },
  };
}

export async function fastColdCommandsList(
  ctx: Context,
  payload: unknown,
  signal: AbortSignal,
  peer: GatewayPeerLike,
): Promise<{ readonly ok: true; readonly value: readonly unknown[] } | undefined> {
  const sessionId = extractOwnerAgentId(payload, peer);
  if (sessionId === undefined) return undefined;
  const agents = ctx.get("agents" as never) as { get(id: SessionId): unknown } | undefined;
  if (agents?.get(sessionId) !== undefined) return undefined;
  const commands = ctx.get("commands" as never) as CommandRuntimeLike | undefined;
  const persistence = ctx.get("sessionPersistence");
  if (commands === undefined || persistence === undefined) return undefined;

  const snapshot = await persistence.stat(sessionId, { signal }).catch(() => undefined);
  if (snapshot === undefined) return undefined;
  signal.throwIfAborted();

  const cache = ctx.get("sessionProjectionCache" as never) as ProjectionCacheLike | undefined;
  const cached = cache?.cachedSnapshot(snapshot.header, ["agentPreset"]);
  const agentPreset =
    (typeof cached?.values.agentPreset === "string" ? cached.values.agentPreset : undefined) ??
    (typeof snapshot.header.agentPreset === "string" ? snapshot.header.agentPreset : undefined);

  const presets = ctx.get("agentPresets" as never) as AgentPresetsLike | undefined;
  let lease: ({ readonly key: unknown } & AsyncDisposable) | undefined;
  if (presets !== undefined) {
    try {
      lease = await presets.acquireScope(agentPreset);
    } catch {
      return undefined;
    }
  }
  try {
    const value = commands.list(lease?.key);
    return { ok: true, value };
  } catch {
    return undefined;
  } finally {
    if (lease !== undefined) await lease[Symbol.asyncDispose]();
  }
}
