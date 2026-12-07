/**
 * `kagari-tool-defer` — isolated `tools` facade for preset-scoped deferred tools.
 *
 * 中文说明：挂在 `deferred-tools`（`isolate: { tools: true }`）组内，用纯对象门面把
 * 组内官方插件（`tool-schedule`、`present`、`skill-index`、`tool-workflow`、`tool-ralph`）
 * 的 `ctx.tools.register()` 转发回外层 preset 作用域的真实 `tools`，并自动包上一层
 * `kagariToolGate.whenFor()` 条件。纯对象门面避免触发 Cordis `Service.tracker` 解包，
 * 且零改动 DSH 内核、不污染全局 host 作用域。
 * @module plugins/tool-gate/defer
 */

import type {
  Disposer,
  KagariContext,
  ToolDefinitionLike,
  ToolsServiceLike,
} from "../../types/dsh.ts";
import type { KagariToolGateService, ToolWhenPredicate } from "./index.ts";

export const name = "kagari-tool-defer";

export const inject = ["kagariToolGate"];

interface RegisterOptionsLike {
  readonly when?: ToolWhenPredicate;
  readonly [key: string]: unknown;
}

interface OuterToolsLike extends ToolsServiceLike {
  register(definition: ToolDefinitionLike, options?: RegisterOptionsLike): Disposer;
  restrict?(...args: unknown[]): Disposer | undefined;
  guard?(...args: unknown[]): unknown;
  get?(...args: unknown[]): unknown;
  getAll?(...args: unknown[]): readonly ToolDefinitionLike[];
  definitions?(...args: unknown[]): readonly ToolDefinitionLike[];
  schemas?(...args: unknown[]): unknown;
  executable?(...args: unknown[]): unknown;
  resolve?(...args: unknown[]): unknown;
  execute?(...args: unknown[]): unknown;
  setExecutor?(...args: unknown[]): unknown;
  setRoot?(...args: unknown[]): unknown;
  readonly supportsHeldDecision?: unknown;
}

interface DeferredToolsContext extends KagariContext {
  readonly kagariToolGate?: KagariToolGateService;
}

export function apply(ctx: DeferredToolsContext): void {
  const gate = ctx.kagariToolGate;
  const outer = gate?.outerTools as OuterToolsLike | undefined;
  if (gate === undefined || outer === undefined) return;

  /** Plain object facade (never a Proxy over a Cordis Service, so getTraceable preserves it). */
  const deferredTools = {
    register(definition: ToolDefinitionLike, options: RegisterOptionsLike = {}): Disposer {
      const wrappedWhen = gate.whenFor(definition.name, options?.when);
      return outer.register(definition, { ...options, when: wrappedWhen });
    },
    restrict: (...args: unknown[]) => outer.restrict?.(...args),
    guard: (...args: unknown[]) => outer.guard?.(...args),
    get: (...args: unknown[]) => outer.get?.(...args),
    ...(typeof outer.getAll === "function"
      ? { getAll: (...args: unknown[]) => outer.getAll?.(...args) }
      : {}),
    definitions: (...args: unknown[]) => outer.definitions?.(...args),
    schemas: (...args: unknown[]) => outer.schemas?.(...args),
    executable: (...args: unknown[]) => outer.executable?.(...args),
    resolve: (...args: unknown[]) => outer.resolve?.(...args),
    execute: (...args: unknown[]) => outer.execute?.(...args),
    setExecutor: (...args: unknown[]) => outer.setExecutor?.(...args),
    ...(typeof outer.setRoot === "function"
      ? { setRoot: (...args: unknown[]) => outer.setRoot?.(...args) }
      : {}),
    get supportsHeldDecision() {
      return outer.supportsHeldDecision;
    },
  };

  ctx.provide?.("tools", deferredTools);
}
