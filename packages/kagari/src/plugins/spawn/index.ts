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

import type { AgentLike, Disposer, KagariContext, ToolExecLike } from "../../types/dsh.ts";
import { clearBrief } from "../lib/brief.ts";
import { scopeKeyOf } from "../lib/cordis-identity.ts";
import { resetWaitByDefault, setWaitByDefault } from "../lib/delegation.ts";
import { type ExtendedToolsService, requireService } from "../lib/host-services.ts";
import { attachJitContexts, type PostExecuteDecisionWithContexts } from "../lib/jit-context.ts";
import { clearAgentTier, isLeadTier, onAgentTierMarked, resolvePromptTier } from "../lib/tier.ts";
import { clearAgentWaitState } from "../lib/turn-wait-state.ts";
import { resolveSpawnConfig, type SpawnConfig } from "./config.ts";
import { executeSubagent } from "./execute.ts";
import { executeInterruptAgent } from "./interrupt.ts";
import {
  INTERRUPT_OUTPUT_SCHEMA,
  INTERRUPT_PARAMETERS,
  interruptPresentationMeta,
  presentInterruptCall,
  presentInterruptResult,
  presentSubagentCall,
  presentSubagentResult,
  renderInterruptOutput,
  renderSubagentOutput,
  SUBAGENT_OUTPUT_SCHEMA,
  SUBAGENT_PARAMETERS,
  subagentPresentationMeta,
} from "./present.ts";
import { describeRoles } from "./roles.ts";

export const name = "kagari-spawn";

export const inject = ["tools", "subagents", "agents", "sessionTitle"];

/**
 * Mount `subagent` and `interrupt_agent` onto the Cordis context.
 * @param ctx - plugin context.
 * @param config - spawn configuration.
 */
export function apply(ctx: KagariContext, config: SpawnConfig = {}): void {
  const resolvedConfig = resolveSpawnConfig(config);
  const { roles, waitByDefault } = resolvedConfig;
  const pluginScope = scopeKeyOf(ctx);

  if (waitByDefault !== undefined) {
    setWaitByDefault(waitByDefault, pluginScope);
    ctx.effect?.(() => () => resetWaitByDefault(pluginScope), "kagari-spawn.wait-posture");
  }

  /** Per-agent `subagent` deny disposers hiding delegation from L2 leaf workers & infra sidecars. */
  const subagentDisposers = new Map<string, Disposer>();
  /** Live agents tracked for `subagent` restriction reconciliation (e.g. tier upgrades). */
  const trackedAgents = new Map<string, AgentLike>();

  function shouldAllowSubagent(agent: AgentLike): boolean {
    const tier = resolvePromptTier({ agent });
    return isLeadTier(tier) || tier === "sidecar:inspector";
  }

  function syncSubagentVisibility(agent: AgentLike | undefined): void {
    if (agent === undefined || agent === null || typeof agent !== "object") return;
    const agentTools = agent.ctx?.tools;
    if (agentTools === undefined || typeof agentTools.restrict !== "function") return;
    if (shouldAllowSubagent(agent)) {
      const dispose = subagentDisposers.get(agent.id);
      if (dispose !== undefined) {
        subagentDisposers.delete(agent.id);
        try {
          dispose();
        } catch {
          // Agent scope may already be closing.
        }
      }
      return;
    }
    if (subagentDisposers.has(agent.id)) return;
    try {
      const dispose = agentTools.restrict({ deny: ["subagent"] });
      if (typeof dispose === "function") subagentDisposers.set(agent.id, dispose);
    } catch {
      // Agent scope may be unavailable in minimal test fixtures.
    }
  }

  ctx.effect?.(() => {
    const offCreated =
      typeof ctx.on === "function"
        ? ctx.on("agent/created", (payload: unknown) => {
            const record =
              payload !== null && payload !== undefined && typeof payload === "object"
                ? (payload as { readonly agent?: AgentLike })
                : undefined;
            const agent =
              record?.agent !== undefined && typeof record.agent === "object"
                ? record.agent
                : payload !== null &&
                    payload !== undefined &&
                    typeof payload === "object" &&
                    "id" in payload
                  ? (payload as AgentLike)
                  : undefined;
            if (agent === undefined || typeof agent.id !== "string") return;
            trackedAgents.set(agent.id, agent);
            syncSubagentVisibility(agent);
          })
        : undefined;
    const offTier = onAgentTierMarked((sessionId) => {
      const target = trackedAgents.get(sessionId);
      if (target !== undefined) syncSubagentVisibility(target);
    });
    const offDisposed =
      typeof ctx.on === "function"
        ? ctx.on("agent/disposed", (payload: unknown) => {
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
            trackedAgents.delete(disposedId);
            subagentDisposers.delete(disposedId);
            clearAgentTier(disposedId);
            clearBrief(disposedId, pluginScope);
            clearAgentWaitState(ctx.agents, disposedId);
          })
        : undefined;
    return () => {
      offCreated?.();
      offTier();
      offDisposed?.();
      for (const dispose of subagentDisposers.values()) {
        try {
          dispose();
        } catch {
          // Best-effort cleanup on plugin teardown.
        }
      }
      subagentDisposers.clear();
      trackedAgents.clear();
    };
  }, "kagari-spawn.agent-lifecycle");

  const tools: ExtendedToolsService = requireService(ctx.tools, name, "tools");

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

  const runtime = { ctx, config: resolvedConfig, pluginScope, stepReviewRoles };

  tools.register({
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
    parameters: SUBAGENT_PARAMETERS,
    output: {
      schema: SUBAGENT_OUTPUT_SCHEMA,
      presentationMeta: subagentPresentationMeta,
      render: renderSubagentOutput,
    },
    presentCall: presentSubagentCall,
    presentResult: presentSubagentResult,
    isConcurrencySafe: () => true,
    execute: (args, exec) => executeSubagent(runtime, args ?? {}, exec),
  });

  tools.register({
    name: "interrupt_agent",
    description:
      "Interrupt a direct child's active turn, including an external AgentPort child. Queued messages survive (keepInbox); the session remains usable for a corrective message.",
    parameters: INTERRUPT_PARAMETERS,
    output: {
      schema: INTERRUPT_OUTPUT_SCHEMA,
      render: renderInterruptOutput,
      presentationMeta: interruptPresentationMeta,
    },
    presentCall: presentInterruptCall,
    presentResult: presentInterruptResult,
    isConcurrencySafe: () => true,
    execute: (args, exec) => executeInterruptAgent(ctx, args ?? {}, exec),
  });
}
