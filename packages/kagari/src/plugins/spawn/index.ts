/**
 * `kagari-spawn` — the scheduler's spawn and interrupt operations.
 *
 * Spawn uses the native spawn provider with `delivery: 'parent'`: the child
 * runs as a managed activation, and the manager pushes one settlement notice
 * to the parent when the child reaches a final state. The same policy makes
 * the manager inject the parent session id and the `send_message` return
 * guidance into the child's prompt. The settlement notice is the only channel
 * that carries the child's words; `wait_agent` reports status only. External
 * AgentPort children appear in the native catalog with their label.
 *
 * A caller selects a role, or names a provider and a product model id directly.
 * There is no alias table: the provider name is the host's own vocabulary, and
 * every spawn result reports the provider, model and effort that actually ran,
 * so a misreported model is auditable after the fact.
 *
 * Interrupt cancels the child's active turn with `keepInbox: true`, so queued
 * messages survive for a later turn.
 *
 * A configured role supplies prompt text and spawn defaults. The role prompt
 * renders into the user prompt, or into the child's system prompt when the
 * spawn provider advertises `systemPrompt` / `appendSystemPrompt`. A native
 * provider that does not advertise the requested slot (including the fork
 * provider, which has no start-time channel at all) gets the role prompt
 * joined into the user message instead of a failed dispatch.
 * @module plugins/spawn
 */

import type {
  AgentLike,
  ContentBlockLike,
  Disposer,
  KagariContext,
  ToolExecLike,
  ToolsServiceLike,
} from "../../types/dsh.ts";
import { briefAudit, clearBrief, setBrief, type BriefAudit } from "../lib/brief.ts";
import { scopeKeyOf } from "../lib/cordis-identity.ts";
import { resetWaitByDefault, setWaitByDefault } from "../lib/delegation.ts";
import { errorMessage } from "../lib/errors.ts";
import { attachJitContexts, type PostExecuteDecisionWithContexts } from "../lib/jit-context.ts";
import { appendChildName } from "../lib/name.ts";
import { isReviewChild } from "../lib/review-children.ts";
import { childStatus, directChildren, resolveChildRef, startActivation } from "../lib/subagents.ts";
import {
  clearAgentTier,
  isLeadTier,
  isWorkerTier,
  markAgentTier,
  registerPendingAgentTier,
  resolvePromptTier,
} from "../lib/tier.ts";
import { clearAgentWaitState, recordChildStarted } from "../lib/turn-wait-state.ts";
import { resolveSpawnConfig, type SpawnConfig } from "./config.ts";
import { buildExternalDispatchPayload, type PromptInjectionDelivery } from "./external-payload.ts";
import {
  describeRoles,
  renderRolePrompt,
  type RenderedRolePrompt,
  type RoleTier,
} from "./roles.ts";
import {
  listRegisteredProviders,
  parentDefaults,
  resolveProvider,
  resolveRoute,
} from "./routing.ts";

export const name = "kagari-spawn";

export const inject = ["tools", "subagents", "agents", "sessionTitle"];

interface TeamTaskLike {
  readonly id: string | number;
  readonly revision: number;
  readonly status: string;
  readonly ownerId?: string;
  readonly ready: boolean;
  readonly blockedBy: readonly string[];
  readonly subject?: string;
}

interface AgentTeamsServiceLike {
  getTask(parent: AgentLike, taskId: string): TeamTaskLike;
  updateTask(
    parent: AgentLike,
    update: {
      readonly taskId: string | number;
      readonly expectedRevision: number;
      readonly action: "reassign" | "claim";
      readonly owner?: string;
    },
  ): Promise<{ readonly revision: number }>;
}

interface ActivationStartResult {
  readonly childId: string;
  readonly messageId?: string;
  readonly result?: Promise<unknown>;
}

function extractActivationStart(raw: Record<string, unknown>): ActivationStartResult {
  const resultCandidate = raw.result as { readonly then?: unknown } | undefined;
  return {
    childId: typeof raw.childId === "string" ? raw.childId : String(raw.childId ?? ""),
    ...(typeof raw.messageId === "string" ? { messageId: raw.messageId } : {}),
    ...(typeof resultCandidate?.then === "function"
      ? { result: raw.result as Promise<unknown> }
      : {}),
  };
}

interface SubagentOutput {
  readonly childId: string;
  readonly external: boolean;
  readonly tier: RoleTier;
  readonly name?: string;
  readonly messageId?: string;
  readonly backend: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly promptInjection?: PromptInjectionDelivery;
  readonly taskId?: string;
  readonly taskRevision?: number;
  readonly taskBindError?: string;
  readonly briefComplete: BriefAudit;
}

interface InterruptOutput {
  readonly interrupted: boolean;
  readonly childId: string;
}

interface PresentResultInput {
  readonly isError?: boolean;
  readonly meta?: Record<string, unknown>;
  readonly content?: readonly ContentBlockLike[];
}

type ExtendedToolsService = ToolsServiceLike & {
  register(
    definition: Record<string, unknown>,
    options?: { readonly when?: (actCtx: { readonly agent?: AgentLike } | undefined) => boolean },
  ): Disposer;
};

/**
 * Mount `subagent` and `interrupt_agent` onto the Cordis context.
 * @param ctx - plugin context.
 * @param config - spawn configuration.
 */
export function apply(ctx: KagariContext, config: SpawnConfig = {}): void {
  const {
    maxDepth,
    roles,
    defaults,
    externalPromptInjection,
    providerPolicy,
    waitByDefault,
    externalAppendSystemPrompt,
  } = resolveSpawnConfig(config);
  const pluginScope = scopeKeyOf(ctx);
  if (waitByDefault !== undefined) {
    setWaitByDefault(waitByDefault, pluginScope);
    ctx.effect?.(() => () => resetWaitByDefault(pluginScope), "kagari-spawn.wait-posture");
  }
  ctx.effect?.(() => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on("agent/disposed", (payload: unknown) => {
      const record =
        payload !== null && payload !== undefined && typeof payload === "object"
          ? (payload as { readonly agent?: AgentLike; readonly id?: unknown })
          : undefined;
      const disposedId =
        typeof record?.agent?.id === "string"
          ? record.agent.id
          : typeof record?.id === "string"
            ? record.id
            : undefined;
      if (disposedId === undefined) return;
      clearAgentTier(disposedId);
      clearBrief(disposedId, pluginScope);
      clearAgentWaitState(ctx.agents, disposedId);
    });
  }, "kagari-spawn.agent-disposed");

  const tools = ctx.tools as ExtendedToolsService | undefined;
  if (tools === undefined) throw new Error("kagari-spawn: tools service is unavailable");

  // 中文：追踪同一 step 内发起的审查角色（在 execute 同步入口即登记），并行同轮派发
  // `reviewer` + `code-quality-reviewer` 时零提醒；仅单派 `reviewer` 且缺少轴 2 时通过
  // JIT `additionalContexts` 给出一行配对提示，解决生产遥测中轴 2 漏派问题。
  const stepReviewRoles = new WeakMap<object, Set<string>>();
  const stepReviewHinted = new WeakSet<object>();
  const hasQualityReviewerRole =
    roles instanceof Map
      ? roles.has("code-quality-reviewer")
      : Object.hasOwn(roles, "code-quality-reviewer");

  ctx.effect?.(() => {
    if (typeof ctx.on !== "function") return undefined;
    const offPre = ctx.on(
      "agent/pre-step",
      (event: { readonly agent?: AgentLike } | undefined, next: () => unknown) => {
        if (event?.agent !== undefined && typeof event.agent === "object") {
          stepReviewRoles.delete(event.agent);
          stepReviewHinted.delete(event.agent);
        }
        return next();
      },
    );
    const offPost = ctx.on(
      "tools/post-execute",
      async (
        exec: ToolExecLike,
        result: { readonly isError?: boolean } | undefined,
        next: () => Promise<PostExecuteDecisionWithContexts>,
      ) => {
        const decision = await next();
        if (!hasQualityReviewerRole) return decision;
        if (exec?.name !== "subagent" || result?.isError === true) return decision;
        const agent = exec.agent;
        if (agent === undefined || agent === null || typeof agent !== "object") return decision;
        const role = typeof exec.arguments?.role === "string" ? exec.arguments.role.trim() : "";
        if (role !== "reviewer") return decision;
        const seen = stepReviewRoles.get(agent);
        if (seen?.has("code-quality-reviewer") === true || stepReviewHinted.has(agent)) {
          return decision;
        }
        stepReviewHinted.add(agent);
        // 中文：双塔审查配对提示——仅在模型单派 `reviewer` 而未同轮并行派发 `code-quality-reviewer` 时触发。
        return attachJitContexts(decision, [
          {
            source: "kagari-spawn",
            summary: "dual-review pairing hint",
            text: '[review-gate] Dispatched `reviewer` (Axis 1: correctness/spec) without `code-quality-reviewer` (Axis 2: structure/quality/failure paths) in this step. If this change crosses the review gate, pair it in parallel with `subagent({ role: "code-quality-reviewer", ... })` on a distinct model/provider; disregard if below the gate.',
          },
        ]);
      },
    );
    return () => {
      offPre();
      offPost();
    };
  }, "kagari-spawn.review-pairing");

  tools.register(
    {
      name: "subagent",
      description:
        // 中文：说明压到四段——怎么起、结果怎么回、路由谁定、审查怎么派。
        // 审查的判据（适用线、两个轴、合并、降级披露）在宪法 `### Review gate`；
        // 明确点名双塔角色 `reviewer` + `code-quality-reviewer` 并行派发；
        // 绑定 Team 任务直接传 `task_id` 一步完成，不再引导手动 reassign。
        "Create a child session and deliver its first message. One settlement notice carries the child's closing text at a final state (completed, errored, aborted, evicted, held-expired); it is the only channel for the child's words. " +
        "`provider` and `model` fall back to the configured default route; a role adds persona and spawn defaults only. An AgentPort provider (`agentport:codex`, ...) runs an external child. " +
        "With a Team task, create it first and pass `task_id` to bind it in one call (only the Lead may reassign), then complete it after collecting the settlement. " +
        "When the review gate applies, dispatch two independent reviews in parallel across distinct models/providers — `reviewer` (correctness/spec) + `code-quality-reviewer` (structure/quality/failure paths) — wait for both with `wait_agent`, and merge the two results per the review gate. " +
        describeRoles(roles),
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description:
              "First user message for the child. Role personas are prepended by the tool.",
          },
          role: {
            type: "string",
            description:
              "Configured role id. It supplies the persona, its channel, cwd and spawn defaults; the provider and model come from the call.",
          },
          description: { type: "string", description: "Short display label for the child." },
          // 中文：绑任务。传了就校验「ready 且无 owner」，建完子会话立刻 reassign，
          // 结果里带回新的 revision，于是 complete 可以直接一次调用、不用先 get。
          task_id: {
            type: "string",
            description:
              "Team task to bind this child to. The task must be ready and unowned; the call reassigns it to the child, so no separate team_task_update is needed. The result carries the task revision for a single-call complete.",
          },
          name: {
            type: "string",
            description:
              "Durable independent name; internal children store it in the title log, external AgentPort children use it as the label.",
          },
          preset: {
            type: "string",
            description:
              "Preset id for an internal child composition; omission joins the parent preset. External roles reject it.",
          },
          provider: {
            type: "string",
            description:
              // 中文：provider 是覆盖手段而不是必填项。默认后端按模型选过，写它等于换人，
              // 只有在默认那条路出故障、或要做 A/B 时才该用；role 不再锁定 provider。
              "Host provider name: a native LLM provider or an AgentPort provider (`agentport:codex`, `agentport:codex:<harness>`). Normally omit it: each model already carries its own default backend (or inherits the parent session's provider), and naming a provider replaces it. Write one only when the default route is failing or you are deliberately comparing backends.",
          },
          model: {
            type: "string",
            description:
              // 中文：只写 model 就用该模型的默认后端——推荐用法。原生家族（deepseek-*）
              // 自带原生路由；写外部 provider 配原生模型是自相矛盾，会被拒。
              "Product model id. Omitting `provider` uses this model's own default backend, which is the recommended call. A native-only family (`deepseek-*`) always routes native; an explicit external provider with such a model is refused.",
          },
          reasoning_effort: {
            type: "string",
            description:
              "Reasoning effort for this child, overriding the role's effort. The provider validates the value.",
          },
          cwd: { type: "string", description: "Absolute working directory for the child." },
          tier: {
            type: "string",
            enum: ["coordinator", "worker"],
            description:
              "Explicit task tier for a native child: worker (L2, default) or coordinator (L1, allows further delegation and shared Team coordination). External children are always L2.",
          },
          mode: {
            type: "string",
            enum: ["spawn", "fork"],
            description:
              "Native execution mode: spawn starts a fresh child (default), fork seeds it with the parent completed-turn prefix. External AgentPort children reject it.",
          },
        },
        required: [],
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["childId"],
          properties: {
            childId: { type: "string" },
            external: { type: "boolean" },
            tier: { type: "string" },
            name: { type: "string" },
            messageId: { type: "string" },
            backend: { type: "string" },
            provider: { type: "string" },
            model: { type: "string" },
            reasoningEffort: { type: "string" },
            promptInjection: { type: "string" },
            taskId: { type: "string" },
            taskRevision: { type: "number" },
            taskBindError: { type: "string" },
            briefComplete: {
              type: "object",
              additionalProperties: false,
              properties: {
                goal: { type: "boolean" },
                acceptance: { type: "boolean" },
                constraints: { type: "boolean" },
                scope: { type: "boolean" },
                interaction: { type: "boolean" },
              },
            },
          },
        },
        presentationMeta(
          args: Record<string, unknown> | undefined,
          value: SubagentOutput,
        ): Record<string, unknown> {
          return {
            childId: value.childId,
            ...(value.name === undefined ? {} : { name: value.name }),
            ...(value.backend === undefined ? {} : { backend: value.backend }),
            ...(value.provider === undefined ? {} : { provider: value.provider }),
            ...(typeof args?.role === "string" ? { role: args.role } : {}),
            ...(value.model === undefined ? {} : { model: value.model }),
            ...(value.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: value.reasoningEffort }),
            ...(typeof args?.description === "string" ? { label: args.description } : {}),
          };
        },
        render: (_args: Record<string, unknown> | undefined, value: SubagentOutput) => {
          const facts = [
            value.backend === undefined ? undefined : `backend ${value.backend}`,
            value.model === undefined ? undefined : `model ${value.model}`,
            value.reasoningEffort === undefined ? undefined : `effort ${value.reasoningEffort}`,
          ].filter((fact): fact is string => fact !== undefined);
          const taskNote =
            value.taskId === undefined
              ? ""
              : value.taskBindError !== undefined
                ? `, Team task ${value.taskId} bind FAILED (${value.taskBindError} — retry team_task_update reassign)`
                : `, Team task ${value.taskId}${value.taskRevision === undefined ? "" : ` (revision ${value.taskRevision})`}`;
          return [
            {
              type: "text",
              text:
                `spawned ${value.childId} (${facts.join(", ")})` +
                taskNote +
                "; a settlement notice will arrive with its closing text",
            },
          ];
        },
      },
      presentCall(args: Record<string, unknown> | undefined) {
        const displayName =
          typeof args?.name === "string" && args.name.trim() !== ""
            ? args.name.trim()
            : typeof args?.role === "string"
              ? args.role
              : undefined;
        const prompt =
          typeof args?.prompt === "string" && args.prompt !== ""
            ? [
                {
                  type: "text",
                  text: args.prompt.length > 600 ? `${args.prompt.slice(0, 600)}…` : args.prompt,
                },
              ]
            : undefined;
        return {
          card: "generic",
          title: displayName === undefined ? "Spawn subagent" : `Spawn ${displayName}`,
          ...(prompt === undefined ? {} : { content: prompt }),
        };
      },
      presentResult(_args: Record<string, unknown> | undefined, result: PresentResultInput) {
        if (result.isError) return undefined;
        const meta = result.meta ?? {};
        const childId = typeof meta.childId === "string" ? meta.childId : "unknown";
        const lines = [`child: ${childId}`];
        if (typeof meta.name === "string") lines.push(`name: ${meta.name}`);
        if (typeof meta.label === "string") lines.push(`label: ${meta.label}`);
        if (typeof meta.role === "string") lines.push(`role: ${meta.role}`);
        if (typeof meta.backend === "string") lines.push(`backend: ${meta.backend}`);
        if (typeof meta.model === "string") lines.push(`model: ${meta.model}`);
        if (typeof meta.reasoningEffort === "string") lines.push(`effort: ${meta.reasoningEffort}`);
        return {
          card: "generic",
          title: typeof meta.name === "string" ? `Spawned ${meta.name}` : `Spawned ${childId}`,
          content: [{ type: "text", text: lines.join("\n") }],
        };
      },
      isConcurrencySafe: () => true,
      async execute(args: Record<string, unknown>, exec: ToolExecLike): Promise<SubagentOutput> {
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
          throw new Error(
            `subagent: unknown role "${String(args.role)}" (configured: ${available === "" ? "(none)" : available})`,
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
        // Bind before creating the child: a task that is not ready must fail the
        // call, not leave a running child holding work someone else owns.
        let task: TeamTaskLike | undefined;
        const team =
          typeof ctx.get === "function"
            ? (ctx.get("agentTeams") as AgentTeamsServiceLike | undefined)
            : undefined;
        const isRootCaller = callerTier === "root";
        if (args.task_id !== undefined) {
          if (team === undefined) {
            throw new Error(
              'subagent: "task_id" needs the Agent Teams board (agent-team is not mounted in this composition)',
            );
          }
          if (!isLeadTier(callerTier)) {
            throw new Error(
              "subagent: only L0 Root Lead or L1 Coordinator may bind a Team task to a new child",
            );
          }
          task = team.getTask(parent, String(args.task_id));
          if (task.ownerId !== undefined || task.status !== "pending") {
            throw new Error(
              `subagent: task ${task.id} is ${task.status}${task.ownerId === undefined ? "" : " and already owned"}; only a ready, unowned task can be bound`,
            );
          }
          if (!task.ready) {
            throw new Error(
              `subagent: task ${task.id} is blocked by ${task.blockedBy.length === 0 ? "an unfinished dependency" : task.blockedBy.join(", ")}`,
            );
          }
        }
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
        // Tag native L1 coordinator descriptors with a durable `[L1]` marker when
        // the label does not already identify a coordinator/roundtable, so cold
        // resumes after host restart still classify the child as L1 coordinator.
        const label =
          !external &&
          childTier === "coordinator" &&
          !/^(?:coordinator|roundtable)(?:\b|[-_:]|$)|\[L1\]/i.test(baseLabel)
            ? `[L1] ${baseLabel}`
            : baseLabel;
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

        let rendered: RenderedRolePrompt;
        let agentOptions: Record<string, unknown> | undefined;
        let promptInjection: PromptInjectionDelivery | undefined;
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
          rendered = { prompt: externalPayload.prompt };
          agentOptions = externalPayload.agentOptions;
          promptInjection = externalPayload.injection;
        } else {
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
            (resolved.mode === "fork" || (provider?.capabilities ?? {})[roleCapability] !== true);
          rendered =
            role === undefined
              ? { prompt: effectivePromptText }
              : nativeRoleFallback
                ? { prompt: `${role.prompt}\n\n${effectivePromptText}` }
                : renderRolePrompt(role, effectivePromptText, provider?.capabilities ?? {});
          agentOptions = {
            provider: route.provider,
            model: route.model,
            ...(route.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: route.reasoningEffort }),
          };
        }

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
        if (task !== undefined && team !== undefined) {
          try {
            if (isRootCaller) {
              bound = await team.updateTask(parent, {
                taskId: task.id,
                expectedRevision: task.revision,
                action: "reassign",
                owner: started.childId,
              });
            } else {
              // DSH agent-team restricts `reassign` to root; L1 Coordinator claims
              // ownership on the shared board and tracks its L2 child's completion.
              bound = await team.updateTask(parent, {
                taskId: task.id,
                expectedRevision: task.revision,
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
          ...(route.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: route.reasoningEffort }),
          ...(promptInjection === undefined ? {} : { promptInjection }),
          ...(task === undefined ? {} : { taskId: String(task.id) }),
          ...(bound === undefined ? {} : { taskRevision: bound.revision }),
          ...(bindError === undefined ? {} : { taskBindError: bindError }),
          briefComplete: audit,
        };
      },
    },
    {
      // Hide `subagent` from L2 Leaf Workers so delegation strictly follows L0/L1 -> L2.
      // Keep the schema visible on `sidecar:inspector` so forked inspector prompts
      // preserve L0's KV-Cache prefix; runtime execution stays hard-denied in execute()
      // and kagari-goal-review.
      when: (actCtx) => {
        const agent = actCtx?.agent;
        if (agent === undefined) return true;
        const tier = resolvePromptTier({ agent });
        return isLeadTier(tier) || tier === "sidecar:inspector";
      },
    },
  );

  tools.register({
    name: "interrupt_agent",
    description:
      "Interrupt a direct child's active turn, including an external AgentPort child. Queued messages survive (keepInbox); the session remains usable for a corrective message.",
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", description: "A direct child's name or durable session id." },
      },
      required: ["agent"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["interrupted", "childId"],
        properties: {
          interrupted: { type: "boolean" },
          childId: { type: "string" },
        },
      },
      render: (_args: Record<string, unknown> | undefined, value: InterruptOutput) => [
        {
          type: "text",
          text: value.interrupted
            ? `interrupted ${value.childId}`
            : `cannot interrupt ${value.childId}`,
        },
      ],
      presentationMeta: (_args: Record<string, unknown> | undefined, value: InterruptOutput) => ({
        interrupted: value.interrupted,
        childId: value.childId,
      }),
    },
    presentCall(args: Record<string, unknown> | undefined) {
      const childId = typeof args?.agent === "string" ? args.agent : "child";
      return { card: "generic", title: `Interrupt ${childId}` };
    },
    presentResult(_args: Record<string, unknown> | undefined, result: PresentResultInput) {
      if (result.isError) return undefined;
      const interrupted = result.meta?.interrupted === true;
      return {
        card: "generic",
        title: interrupted ? "Child interrupted" : "Child not interrupted",
        content: result.content,
      };
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>, exec: ToolExecLike): Promise<InterruptOutput> {
      const parent = exec.agent;
      if (parent === undefined) throw new Error("interrupt_agent requires a calling agent");
      const agentRef = typeof args.agent === "string" ? args.agent : String(args.agent ?? "");
      const children = await directChildren(ctx, parent.id, exec.signal);
      const targetId = await resolveChildRef(ctx, parent, agentRef, children, exec.signal);
      if (targetId === undefined) {
        throw new Error(`interrupt_agent: "${agentRef}" is not a direct child of this agent`);
      }
      const entry = children.find((candidate) => candidate.id === targetId);
      const running = entry !== undefined && childStatus(ctx, entry) === "running";
      // The manager owns the signal, so it reaches an external child that has no
      // resident Agent at all — the same rule the guard and the roster use to
      // decide whether that child is running.
      const service = ctx.subagents;
      if (typeof service?.interrupt === "function") {
        try {
          service.interrupt(targetId, { kind: "ancestor", agent: parent });
        } catch {
          // A child that settled between the check and the signal, or one this
          // caller does not own, is not an interrupted turn.
          return { interrupted: false, childId: targetId };
        }
        return { interrupted: running, childId: targetId };
      }
      const child = ctx.agents?.get(targetId);
      if (child === undefined || child.status !== "running") {
        return { interrupted: false, childId: targetId };
      }
      try {
        child.cancel?.({ kind: "user" }, { keepInbox: true });
      } catch {
        // The child may stop between the status check and the cancel; that is
        // not an interrupted turn.
        return { interrupted: false, childId: targetId };
      }
      const statusAfter = (ctx.agents?.get(targetId) ?? child).status;
      return { interrupted: statusAfter !== "idle", childId: targetId };
    },
  });
}
