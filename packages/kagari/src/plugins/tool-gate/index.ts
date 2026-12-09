/**
 * `kagari-tool-gate` — three-tier tool visibility & `tool_search` activation.
 *
 * 中文说明：把实测 42-75+ 个工具面收敛为三层，同时零改动 DSH 内核并保 KV-Cache：
 * 1. 核心高频工具首轮常驻；
 * 2. 状态自动激活工具（`job_bypass`、`job_input`、`team_task_*`、`lsp`）按会话状态自动解锁，无需搜索；
 * 3. 低频/重型工具与全部 MCP 服务器按组延迟加载，通过 `tool_search` 单调激活（会话内永不卸载，
 *    走 DSH `developer/message` `tool-addition` 协议保前缀缓存）。
 * @module plugins/tool-gate
 */

import type { AgentLike, Disposer, KagariContext, ToolExecLike } from "../../types/dsh.ts";
import { isMnemonManagedAgent } from "../lib/mnemon.ts";
import { onAgentTierMarked } from "../lib/tier.ts";
import { createToolSearchDefinition } from "./tool-search.ts";
import {
  AUTO_SYNC_TRIGGER_TOOLS,
  createToolVisibilityController,
  extractAgent,
  type KagariToolGateService,
  type ToolGateConfig,
  type ToolWhenPredicate,
} from "./visibility.ts";

export type { KagariToolGateService, ToolGateConfig, ToolWhenPredicate };

export const name = "kagari-tool-gate";

export const inject = ["tools", "agents"];

export function apply(ctx: KagariContext, config: ToolGateConfig = {}): void {
  const visibility = createToolVisibilityController(ctx, config);

  // Publish isolated service for `kagari-tool-defer` inside the same `tool-gate` isolate realm.
  ctx.provide?.("kagariToolGate", visibility.createGateService());

  // Restrict deferred host/MCP tools and sync step-1 auto-activations (team_task_*, lsp)
  // right inside serial `agent/created` so step 1 `resolve()` sees the exact initial tool set.
  // DSH passes `{ agent, source, signal }` as the `agent/created` payload.
  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on(
      "agent/created",
      async (
        payload: { readonly agent?: AgentLike; readonly signal?: AbortSignal } | AgentLike,
      ) => {
        const agent = extractAgent(payload);
        const signal =
          payload !== null && typeof payload === "object" && "signal" in payload
            ? (payload.signal as AbortSignal | undefined)
            : undefined;
        await visibility.syncAutoActivations(agent, signal);
      },
    );
  }, "kagari-tool-gate.agent-created");

  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on("agent/disposed", (payload: { readonly agent?: AgentLike } | AgentLike) => {
      visibility.untrackAgent(extractAgent(payload));
    });
  }, "kagari-tool-gate.agent-disposed");

  // Catch MCP servers / global tools registered asynchronously after `agent/created`
  // (e.g. slow stdio startup or mid-session reconnect) before the next step's `resolve()`.
  // Scoped strictly to `trackedAgents` (preset-owned agents); never iterate global
  // `ctx.agents.list()`, which includes agents bound to other presets (e.g. `standard`).
  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on("tools/change", () => {
      visibility.handleToolsChange();
    });
  }, "kagari-tool-gate.tools-change");

  // Sync state-based auto-activations (team_task_*, lsp) before each step.
  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on(
      "agent/pre-step",
      async (
        event: { readonly agent?: AgentLike; readonly signal?: AbortSignal } | undefined,
        next: () => Promise<unknown>,
      ) => {
        await visibility.syncAutoActivations(event?.agent, event?.signal);
        return next();
      },
    );
  }, "kagari-tool-gate.pre-step");

  // Re-sync auto-activations immediately when workspace/file/team tools finish
  // (before the next step's `tools.resolve()` runs, which precedes `agent/pre-step`).
  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on(
      "tools/post-execute",
      async (
        exec: ToolExecLike | undefined,
        result: { readonly isError?: boolean } | undefined,
        next: () => Promise<unknown>,
      ) => {
        const decision = await next();
        if (
          result?.isError !== true &&
          exec?.agent !== undefined &&
          typeof exec.name === "string" &&
          AUTO_SYNC_TRIGGER_TOOLS.has(exec.name)
        ) {
          try {
            await visibility.syncAutoActivations(exec.agent, exec.signal, {
              forceLspRescan: true,
            });
          } catch {
            // Non-fatal: never break a completed tool result.
          }
        }
        return decision;
      },
    );
  }, "kagari-tool-gate.post-execute");

  // Reconcile immediately when `kagari-spawn` marks a child's tier after `startActivation`.
  ctx.effect?.((): Disposer => {
    const offTier = onAgentTierMarked((sessionId) => {
      const target = visibility.findAgent(sessionId);
      if (target !== undefined) {
        void visibility.syncAutoActivations(target).catch(() => undefined);
      }
    });
    return () => {
      offTier();
      visibility.clear();
    };
  }, "kagari-tool-gate.tier-and-cleanup");

  const toolSearchDef = createToolSearchDefinition(visibility);

  ctx.tools?.register(toolSearchDef, {
    when: ({ agent }: { readonly agent?: AgentLike }) =>
      agent === undefined || !isMnemonManagedAgent(agent),
  });
}
