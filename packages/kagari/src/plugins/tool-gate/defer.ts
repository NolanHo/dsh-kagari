/**
 * `kagari-tool-defer` — isolated `tools` facade for preset-scoped deferred tools.
 *
 * 中文说明：挂在 `deferred-tools`（`isolate: { tools: true }`）组内，用纯对象门面把
 * 组内官方插件（`tool-schedule`、`present`、`skill-index`、`tool-workflow`、`tool-ralph`）
 * 的 `ctx.tools.register()` / `ctx.tools.include()` 转发回外层 preset 作用域的真实 `tools`，
 * 并向 `kagariToolGate` 登记延迟工具名，由 `kagari-tool-gate` 通过 `agent.ctx.tools.restrict({ deny })`
 * 按会话单调解锁。纯对象门面避免触发 Cordis `Service.tracker` 解包，且零改动 DSH 内核、
 * 不污染全局 host 作用域。
 * @module plugins/tool-gate/defer
 */

import type {
  Disposer,
  KagariContext,
  ToolDefinitionLike,
  ToolsServiceLike,
} from "../../types/dsh.ts";
import type { KagariToolGateService } from "./index.ts";

export const name = "kagari-tool-defer";

export const inject = ["kagariToolGate"];

interface IncludedToolRegistryLike {
  get(name: string, scope?: unknown): ToolDefinitionLike | undefined;
  getAll(scope?: unknown): readonly ToolDefinitionLike[];
}

interface OuterToolsLike extends ToolsServiceLike {
  restrict?(...args: unknown[]): Disposer | undefined;
  guard?(...args: unknown[]): unknown;
  get?(...args: unknown[]): ToolDefinitionLike | undefined;
  getAll?(...args: unknown[]): readonly ToolDefinitionLike[];
  definitions?(...args: unknown[]): readonly ToolDefinitionLike[];
  execute?(...args: unknown[]): unknown;
  setRoot?(...args: unknown[]): unknown;
  setHosts?(...args: unknown[]): unknown;
}

interface DeferredToolsContext extends KagariContext {
  readonly kagariToolGate?: KagariToolGateService;
}

export function apply(ctx: DeferredToolsContext): void {
  const gate = ctx.kagariToolGate;
  const outer = gate?.outerTools as OuterToolsLike | undefined;
  if (gate === undefined || outer === undefined) return;

  const outerInclude = typeof outer.include === "function" ? outer.include.bind(outer) : undefined;

  /** Plain object facade (never a Proxy over a Cordis Service, so getTraceable preserves it). */
  const deferredTools = {
    register(definition: ToolDefinitionLike): Disposer {
      gate.recordDeferredPresetTool(definition.name);
      return outer.register(definition);
    },
    ...(outerInclude !== undefined
      ? {
          include(registry: IncludedToolRegistryLike): Disposer {
            for (const definition of registry.getAll()) {
              gate.recordDeferredPresetTool(definition.name);
            }
            return outerInclude(registry);
          },
        }
      : {}),
    restrict: (...args: unknown[]) => outer.restrict?.(...args),
    guard: (...args: unknown[]) => outer.guard?.(...args),
    get: (...args: unknown[]) => outer.get?.(...args),
    ...(typeof outer.getAll === "function"
      ? { getAll: (...args: unknown[]) => outer.getAll?.(...args) }
      : {}),
    definitions: (...args: unknown[]) => outer.definitions?.(...args),
    execute: (...args: unknown[]) => outer.execute?.(...args),
    ...(typeof outer.setRoot === "function"
      ? { setRoot: (...args: unknown[]) => outer.setRoot?.(...args) }
      : {}),
    ...(typeof outer.setHosts === "function"
      ? { setHosts: (...args: unknown[]) => outer.setHosts?.(...args) }
      : {}),
    get supportsHeldDecision() {
      return outer.supportsHeldDecision;
    },
  };

  ctx.provide?.("tools", deferredTools);
}
