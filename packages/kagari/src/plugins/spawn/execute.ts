/**
 * Execution pipeline for the `subagent` tool: role/team/model route resolution,
 * prompt & brief assembly, child activation with external fallback, and
 * post-start tier/task/name wiring.
 * @module plugins/spawn/execute
 */

import type {
  AgentLike,
  KagariContext,
  SubagentProviderLike,
  ToolExecLike,
} from "../../types/dsh.ts";
import { briefAudit, setBrief } from "../lib/brief.ts";
import { errorMessage } from "../lib/errors.ts";
import type { AgentTeamsServiceLike, TeamTaskLike } from "../lib/host-services.ts";
import { appendChildName } from "../lib/name.ts";
import { isReviewChild } from "../lib/review-children.ts";
import { startActivation } from "../lib/subagents.ts";
import {
  isLeadTier,
  isWorkerTier,
  markAgentTier,
  registerPendingAgentTier,
  resolvePromptTier,
  type PromptTier,
} from "../lib/tier.ts";
import { recordChildStarted } from "../lib/turn-wait-state.ts";
import type { ResolvedSpawnConfig } from "./config.ts";
import { buildExternalDispatchPayload, type PromptInjectionDelivery } from "./external-payload.ts";
import type { SubagentOutput } from "./present.ts";
import {
  renderRolePrompt,
  type RenderedRolePrompt,
  type RoleDefinition,
  type RoleTier,
} from "./roles.ts";
import {
  listRegisteredProviders,
  parentDefaults,
  resolveProvider,
  resolveRoute,
  type ResolvedRoute,
} from "./routing.ts";

interface ActivationStartResult {
  readonly childId: string;
  readonly messageId?: string;
  readonly result?: Promise<unknown>;
}

interface BoundTaskContext {
  readonly team: AgentTeamsServiceLike;
  readonly task: TeamTaskLike & { readonly id: string | number; readonly revision: number };
}

export interface SpawnExecutionRuntime {
  readonly ctx: KagariContext;
  readonly config: ResolvedSpawnConfig;
  readonly pluginScope: object;
  readonly stepReviewRoles: WeakMap<object, Set<string>>;
}

function extractActivationStart(raw: Record<string, unknown>): ActivationStartResult {
  const resultCandidate = raw.result as { readonly then?: unknown } | undefined;
  return {
    childId:
      typeof raw.childId === "string"
        ? raw.childId
        : typeof raw.childId === "number"
          ? String(raw.childId)
          : "",
    ...(typeof raw.messageId === "string" ? { messageId: raw.messageId } : {}),
    ...(typeof resultCandidate?.then === "function"
      ? { result: raw.result as Promise<unknown> }
      : {}),
  };
}

/**
 * Validate and fetch the Team task referenced by `task_id` before creating the
 * child so an unready or owned task fails fast without leaving an orphan child.
 */
function resolveTeamTaskBinding(
  ctx: KagariContext,
  parent: AgentLike,
  callerTier: PromptTier,
  rawTaskId: unknown,
): BoundTaskContext | undefined {
  if (rawTaskId === undefined) return undefined;
  const team =
    typeof ctx.get === "function"
      ? (ctx.get("agentTeams") as AgentTeamsServiceLike | undefined)
      : undefined;
  if (team === undefined || typeof team.getTask !== "function") {
    throw new Error(
      'subagent: "task_id" needs the Agent Teams board (agent-team is not mounted in this composition)',
    );
  }
  if (!isLeadTier(callerTier)) {
    throw new Error(
      "subagent: only L0 Root Lead or L1 Coordinator may bind a Team task to a new child",
    );
  }
  const taskId =
    typeof rawTaskId === "string"
      ? rawTaskId
      : typeof rawTaskId === "number"
        ? String(rawTaskId)
        : "";
  const task = team.getTask(parent, taskId);
  if (task.ownerId !== undefined || task.status !== "pending") {
    throw new Error(
      `subagent: task ${task.id} is ${task.status}${task.ownerId === undefined ? "" : " and already owned"}; only a ready, unowned task can be bound`,
    );
  }
  if (!task.ready) {
    const blockers = task.blockedBy ?? [];
    throw new Error(
      `subagent: task ${task.id} is blocked by ${blockers.length === 0 ? "an unfinished dependency" : blockers.join(", ")}`,
    );
  }
  return {
    team,
    task: task as TeamTaskLike & { readonly id: string | number; readonly revision: number },
  };
}

/** Resolve display label, tagging native L1 coordinators for cold-resume classification. */
function resolveChildLabel(
  args: Record<string, unknown>,
  role: Readonly<RoleDefinition> | undefined,
  childName: string | undefined,
  external: boolean,
  childTier: RoleTier,
): string {
  const requestedLabel =
    (typeof args.description === "string" ? args.description : undefined) ??
    role?.description ??
    role?.name ??
    childName ??
    role?.id;
  const baseLabel =
    external && childName !== undefined
      ? childName
      : typeof requestedLabel === "string" && requestedLabel.trim() !== ""
        ? requestedLabel.trim()
        : "kagari child";
  if (
    !external &&
    childTier === "coordinator" &&
    !/^(?:coordinator|roundtable)(?:\b|[-_:]|$)|\[L1\]/i.test(baseLabel)
  ) {
    return `[L1] ${baseLabel}`;
  }
  return baseLabel;
}

interface DispatchEnvelope {
  readonly rendered: RenderedRolePrompt;
  readonly agentOptions: Record<string, unknown> | undefined;
  readonly promptInjection: PromptInjectionDelivery | undefined;
}

function buildDispatchEnvelope(options: {
  readonly external: boolean;
  readonly route: ResolvedRoute;
  readonly role: Readonly<RoleDefinition> | undefined;
  readonly effectivePromptText: string;
  readonly externalAppendSystemPrompt: string | undefined;
  readonly provider: SubagentProviderLike | undefined;
  readonly externalPromptInjection: ResolvedSpawnConfig["externalPromptInjection"];
  readonly childName: string | undefined;
  readonly mode: string | undefined;
}): DispatchEnvelope {
  const {
    external,
    route,
    role,
    effectivePromptText,
    externalAppendSystemPrompt,
    provider,
    externalPromptInjection,
    childName,
    mode,
  } = options;
  if (external) {
    const externalPayload = buildExternalDispatchPayload(
      route,
      role,
      effectivePromptText,
      externalAppendSystemPrompt,
      provider,
      externalPromptInjection,
      childName,
    );
    return {
      rendered: { prompt: externalPayload.prompt },
      agentOptions: externalPayload.agentOptions,
      promptInjection: externalPayload.injection,
    };
  }
  // A native provider without the requested start-time channel gets the
  // role prompt joined into the user message instead of a failed spawn.
  // The fork provider never has either channel (it inherits the parent's
  // system prompt and seeds only history), so it always takes this path.
  const roleCapability =
    role?.channel === "system"
      ? "systemPrompt"
      : role?.channel === "appendSystem"
        ? "appendSystemPrompt"
        : undefined;
  const nativeRoleFallback =
    role !== undefined &&
    roleCapability !== undefined &&
    (mode === "fork" || (provider?.capabilities ?? {})[roleCapability] !== true);
  const rendered: RenderedRolePrompt =
    role === undefined
      ? { prompt: effectivePromptText }
      : nativeRoleFallback
        ? { prompt: `${role.prompt}\n\n${effectivePromptText}` }
        : renderRolePrompt(role, effectivePromptText, provider?.capabilities ?? {});
  return {
    rendered,
    agentOptions: {
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    },
    promptInjection: undefined,
  };
}

/**
 * Execute one `subagent` tool call: validate tier/role/task, resolve route,
 * start activation (with external `appendSystem` -> `user` retry), and record
 * post-start tier, Team task binding, brief audit, and child name.
 */
export async function executeSubagent(
  runtime: SpawnExecutionRuntime,
  args: Record<string, unknown>,
  exec: ToolExecLike,
): Promise<SubagentOutput> {
  const { ctx, config, pluginScope, stepReviewRoles } = runtime;
  const {
    maxDepth,
    roles,
    defaults,
    externalPromptInjection,
    providerPolicy,
    externalAppendSystemPrompt,
  } = config;

  const parent = exec.agent;
  if (parent === undefined) throw new Error("subagent requires a calling agent");
  if (isReviewChild(parent.id)) {
    throw new Error("subagent: the Inspector Sidecar is read-only and cannot spawn children");
  }
  const callerTier = resolvePromptTier({ agent: parent });
  if (isWorkerTier(callerTier)) {
    throw new Error(
      "subagent: L2 leaf workers cannot spawn subagents; send PARALLEL_SUGGESTION: to your superior via send_message instead",
    );
  }

  // Record review seat synchronously before any `await` so parallel fan-out
  // (`reviewer` + `code-quality-reviewer` in the same step) suppresses the pairing hint.
  const requestedRole = typeof args.role === "string" ? args.role.trim() : "";
  if (requestedRole === "reviewer" || requestedRole === "code-quality-reviewer") {
    let seen = stepReviewRoles.get(parent);
    if (seen === undefined) {
      seen = new Set();
      stepReviewRoles.set(parent, seen);
    }
    seen.add(requestedRole);
  }

  const promptText =
    typeof args.prompt === "string" && args.prompt.trim() !== "" ? args.prompt : undefined;
  if (promptText === undefined) {
    throw new Error("subagent requires a non-empty prompt");
  }
  const role =
    args.role === undefined
      ? undefined
      : typeof args.role === "string"
        ? roles.get(args.role)
        : undefined;
  if (args.role !== undefined && role === undefined) {
    const available = [...roles.keys()].join(", ");
    const renderedRole =
      typeof args.role === "string"
        ? args.role
        : typeof args.role === "number" || typeof args.role === "boolean"
          ? String(args.role)
          : JSON.stringify(args.role);
    throw new Error(
      `subagent: unknown role "${renderedRole}" (configured: ${available === "" ? "(none)" : available})`,
    );
  }
  if (args.tier !== undefined && args.tier !== "coordinator" && args.tier !== "worker") {
    throw new Error('subagent: "tier" must be "coordinator" or "worker"');
  }
  const requestedTier: RoleTier | undefined = args.tier;
  const childName =
    typeof args.name === "string" && args.name.trim() !== "" ? args.name.trim() : undefined;

  const inherited = parentDefaults(parent);
  const effectiveDefaults = {
    ...defaults,
    provider: defaults.provider ?? inherited.provider,
    model: defaults.model ?? inherited.model,
    reasoningEffort: defaults.reasoningEffort ?? inherited.reasoningEffort,
  };
  const registeredProviders = listRegisteredProviders(ctx);
  const route = resolveRoute(role, args, effectiveDefaults, registeredProviders);
  const external = route.external;
  const childTier: RoleTier = external ? "worker" : (requestedTier ?? role?.tier ?? "worker");

  const isRootCaller = callerTier === "root";
  const taskBinding = resolveTeamTaskBinding(ctx, parent, callerTier, args.task_id);
  const task = taskBinding?.task;

  if (args.mode !== undefined && args.mode !== "spawn" && args.mode !== "fork") {
    throw new Error('subagent: "mode" must be "spawn" or "fork"');
  }
  const requestedMode: "spawn" | "fork" | undefined = args.mode;
  if (external && args.preset !== undefined) {
    const owner = role === undefined ? "an external provider" : `role "${role.id}"`;
    throw new Error(`subagent: ${owner} is external; "preset" is not supported`);
  }

  const resolved = resolveProvider(ctx, route, requestedMode, providerPolicy);
  const providerName = resolved.providerName;
  const provider = resolved.provider;

  const label = resolveChildLabel(args, role, childName, external, childTier);
  const selectedPreset = external
    ? undefined
    : ((typeof args.preset === "string" ? args.preset : undefined) ?? role?.preset);
  const selectedCwd = (typeof args.cwd === "string" ? args.cwd : undefined) ?? role?.cwd;
  // A role may tighten the deployment depth cap, never raise it.
  const selectedMaxDepth =
    role?.maxDepth === undefined ? maxDepth : Math.min(role.maxDepth, maxDepth);

  // For L1 coordinator spawning against a Team task, prepend the task reference
  // so the child knows which board item it owns while L1 tracks claim/completion.
  const effectivePromptText =
    !isRootCaller && task !== undefined
      ? `[TEAM TASK ${task.id}: ${task.subject ?? "assigned by L1 coordinator"}]\n\n${promptText}`
      : promptText;

  const envelope = buildDispatchEnvelope({
    external,
    route,
    role,
    effectivePromptText,
    externalAppendSystemPrompt,
    provider,
    externalPromptInjection,
    childName,
    mode: resolved.mode,
  });
  const { rendered, agentOptions } = envelope;
  let promptInjection = envelope.promptInjection;

  const hostValidName =
    !external &&
    childName !== undefined &&
    childName !== "lead" &&
    /^[a-z][a-z0-9-]{0,31}$/.test(childName)
      ? childName
      : undefined;

  const buildRequest = (
    promptBody: string,
    optionsEnvelope: Record<string, unknown> | undefined,
  ): Record<string, unknown> => ({
    prompt: [{ type: "text", text: promptBody }],
    parent,
    ...(selectedPreset === undefined ? {} : { agentPreset: selectedPreset }),
    ...(optionsEnvelope === undefined ? {} : { agentOptions: optionsEnvelope }),
    ...(selectedCwd === undefined ? {} : { cwd: selectedCwd }),
    ...(external || rendered.systemPrompt === undefined
      ? {}
      : { systemPrompt: rendered.systemPrompt }),
    ...(external || rendered.appendSystemPrompt === undefined
      ? {}
      : { appendSystemPrompt: rendered.appendSystemPrompt }),
    ...(external ? {} : { maxDepth: selectedMaxDepth }),
  });

  let started: ActivationStartResult;
  const releasePendingTier = !external
    ? registerPendingAgentTier(parent.id, label, childTier)
    : undefined;
  try {
    started = extractActivationStart(
      await startActivation(ctx, {
        provider: providerName,
        label,
        ...(hostValidName === undefined ? {} : { name: hostValidName }),
        request: buildRequest(rendered.prompt, agentOptions),
        signal: exec.signal,
        delivery: "parent",
      }),
    );
  } catch (error) {
    // System-first, user-fallback: if an external adapter refuses appendSystemPrompt
    // at start time, automatically retry once by prepending instructions to user prompt.
    const msg = errorMessage(error);
    if (
      external &&
      promptInjection === "appendSystem" &&
      /appendSystemPrompt|harness-unsupported/i.test(msg)
    ) {
      const fallbackPayload = buildExternalDispatchPayload(
        route,
        role,
        effectivePromptText,
        externalAppendSystemPrompt,
        provider,
        "user",
        childName,
      );
      promptInjection = fallbackPayload.injection;
      started = extractActivationStart(
        await startActivation(ctx, {
          provider: providerName,
          label,
          request: buildRequest(fallbackPayload.prompt, fallbackPayload.agentOptions),
          signal: exec.signal,
          delivery: "parent",
        }),
      );
    } else {
      throw error;
    }
  } finally {
    releasePendingTier?.();
  }

  if (!external) {
    markAgentTier(started.childId, childTier);
  }
  recordChildStarted(ctx.agents, parent.id, started.childId);
  // The manager owns settlement notification through parent delivery; the
  // activation result must not surface as an unhandled rejection. A host that
  // reports settlement only through the watch ledger returns no result promise.
  started.result?.then(
    () => {},
    () => {},
  );

  let bound: { readonly revision: number } | undefined;
  let bindError: string | undefined;
  if (taskBinding !== undefined && typeof taskBinding.team.updateTask === "function") {
    try {
      if (isRootCaller) {
        bound = await taskBinding.team.updateTask(parent, {
          taskId: taskBinding.task.id,
          expectedRevision: taskBinding.task.revision,
          action: "reassign",
          owner: started.childId,
        });
      } else {
        // DSH agent-team restricts `reassign` to root; L1 Coordinator claims
        // ownership on the shared board and tracks its L2 child's completion.
        bound = await taskBinding.team.updateTask(parent, {
          taskId: taskBinding.task.id,
          expectedRevision: taskBinding.task.revision,
          action: "claim",
        });
      }
    } catch (error) {
      // The child is real and its id must not be lost: report the failed
      // bind so the caller can retry with the current revision.
      bindError = errorMessage(error);
    }
  }

  const audit = briefAudit(promptText);
  setBrief(started.childId, audit, pluginScope);
  const persistedName =
    childName === undefined || external
      ? undefined
      : appendChildName(ctx, ctx.agents?.get(started.childId), childName);
  const reportedName = external ? childName : persistedName;

  // Every field must be lossless JSON: an explicit `undefined` is rejected
  // by the tool-result guard, and for an external provider `provider` is
  // genuinely absent (the route is `agentport:*`, which `backend` carries).
  return {
    childId: started.childId,
    external,
    tier: childTier,
    ...(reportedName === undefined ? {} : { name: reportedName }),
    ...(started.messageId === undefined ? {} : { messageId: started.messageId }),
    backend: route.external ? route.provider : "internal",
    ...(route.external || route.provider === undefined ? {} : { provider: route.provider }),
    ...(route.model === undefined ? {} : { model: route.model }),
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    ...(promptInjection === undefined ? {} : { promptInjection }),
    ...(task === undefined ? {} : { taskId: String(task.id) }),
    ...(bound === undefined ? {} : { taskRevision: bound.revision }),
    ...(bindError === undefined ? {} : { taskBindError: bindError }),
    briefComplete: audit,
  };
}
