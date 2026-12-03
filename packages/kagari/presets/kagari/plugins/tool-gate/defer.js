/**
 * `kagari-tool-defer` — isolated `tools` facade for preset-scoped deferred tools.
 *
 * 中文说明：挂在 `deferred-tools`（`isolate: { tools: true }`）组内，用纯对象门面把
 * 组内官方插件（`tool-schedule`、`present`、`skill-index`、`tool-workflow`、`tool-ralph`）
 * 的 `ctx.tools.register()` 转发回外层 preset 作用域的真实 `tools`，并自动包上一层
 * `kagariToolGate.whenFor()` 条件。纯对象门面避免触发 Cordis `Service.tracker` 解包，
 * 且零改动 DSH 内核、不污染全局 host 作用域。
 */

export const name = "kagari-tool-defer";

export const inject = ["kagariToolGate"];

/**
 * @param {Record<string, any>} ctx
 */
export function apply(ctx) {
  const gate = ctx.kagariToolGate;
  const outer = gate.outerTools;

  /** Plain object facade (never a Proxy over a Cordis Service, so getTraceable preserves it). */
  const deferredTools = {
    register(definition, options = {}) {
      const wrappedWhen = gate.whenFor(definition.name, options?.when);
      return outer.register(definition, { ...options, when: wrappedWhen });
    },
    restrict: (...args) => outer.restrict(...args),
    guard: (...args) => outer.guard(...args),
    get: (...args) => outer.get(...args),
    definitions: (...args) => outer.definitions(...args),
    schemas: (...args) => outer.schemas(...args),
    executable: (...args) => outer.executable(...args),
    resolve: (...args) => outer.resolve(...args),
    execute: (...args) => outer.execute(...args),
    setExecutor: (...args) => outer.setExecutor(...args),
    get supportsHeldDecision() {
      return outer.supportsHeldDecision;
    },
  };

  ctx.provide("tools", deferredTools);
}
