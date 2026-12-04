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
 */

import { briefAudit, setBrief } from "../lib/brief.js";
import { setWaitByDefault } from "../lib/delegation.js";
import { appendChildName } from "../lib/name.js";
import { describeRoles, loadRoles, renderRolePrompt } from "./roles.js";
import { childStatus, directChildren, resolveChildRef, startActivation } from "../lib/subagents.js";
import { isReviewChild } from "../lib/review-children.js";
import { isLeadTier, isWorkerTier, markAgentTier, resolvePromptTier } from "../lib/tier.js";
import { recordChildStarted } from "../lib/turn-wait-state.js";

export const name = "kagari-spawn";

export const inject = ["tools", "subagents", "agents", "sessionTitle"];

const DEFAULT_MAX_DEPTH = 3;

/**
 * Default per-model-family execution harness mapping.
 *
 * 中文：模型族默认 harness 映射表——不写 `provider` 时，不同模型族自动落到最匹配的
 * 执行后端（例如 `deepseek-*` 走原生 DSH，`gpt-*` 在宿主已挂载 `agentport:codex` 时
 * 自动走 codex）。调用方显式传 `provider` 或部署在 `modelRoutes` 里显式指定时仍可覆盖。
 */
const DEFAULT_MODEL_HARNESS_DEFAULTS = Object.freeze({
  "deepseek-": "native",
  "gpt-": "agentport:codex",
});

/**
 * Known AgentPort adapters that accept `appendSystemPrompt` natively.
 * Unknown or capability-false external providers fall back to prepending the
 * instructions into the user prompt so persona/philosophy is never dropped.
 */
const SYSTEM_INJECTION_ADAPTERS = Object.freeze(new Set(["codex", "omp", "claude"]));

/**
 * Validate optional `modelHarnessDefaults` map (`prefix -> "native" | "agentport:<adapter>"`).
 * @param {unknown} raw
 * @returns {Readonly<Record<string, string>>}
 */
function loadModelHarnessDefaults(raw) {
  if (raw === undefined) return DEFAULT_MODEL_HARNESS_DEFAULTS;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error('kagari-spawn: "modelHarnessDefaults" must be a map of prefix to harness');
  }
  const merged = { ...DEFAULT_MODEL_HARNESS_DEFAULTS };
  for (const [prefix, target] of Object.entries(raw)) {
    if (prefix.trim() === "") {
      throw new Error('kagari-spawn: "modelHarnessDefaults" has an empty prefix');
    }
    if (target === null || target === false) {
      delete merged[prefix];
      continue;
    }
    if (
      typeof target !== "string" ||
      (target.trim() !== "native" && !target.trim().startsWith("agentport:"))
    ) {
      throw new Error(
        `kagari-spawn: "modelHarnessDefaults.${prefix}" must be "native" or "agentport:<adapter>"`,
      );
    }
    merged[prefix.trim()] = target.trim();
  }
  return Object.freeze(merged);
}

/**
 * Match a product model id against `modelHarnessDefaults`.
 * @param {string} model
 * @param {Readonly<Record<string, string>>} table
 * @returns {string | undefined}
 */
function matchModelHarnessDefault(model, table) {
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  for (const [prefix, target] of Object.entries(table)) {
    if (target === "native" && bare.startsWith(prefix)) return "native";
    if (target.startsWith("agentport:") && !model.includes("/") && model.startsWith(prefix)) {
      return target;
    }
  }
  return undefined;
}

/**
 * Validate `externalPromptInjection` mode (`"system-first"` default or `"user"`).
 * @param {unknown} raw
 * @returns {"system-first" | "user"}
 */
function loadExternalPromptInjection(raw) {
  if (raw === undefined) return "system-first";
  if (raw === "system-first" || raw === "user") return raw;
  throw new Error('kagari-spawn: "externalPromptInjection" must be "system-first" or "user"');
}
const DEFAULT_PROVIDER_PREFERENCE = Object.freeze(["agentport", "native"]);
const PROVIDER_FAMILIES = Object.freeze(["agentport", "native"]);
/**
 * Validate the provider-family allowlist. A provider in the AgentPort namespace
 * pins the external family, so this list only gates the native family:
 * `agentport` keeps an external-only deployment valid, while an explicit
 * `agentport:<adapter>` provider is never overridden by the list. `allowNative`
 * is the hard mask.
 * @param {unknown} raw - the configured `providerPreference`.
 * @returns {ReadonlyArray<'agentport' | 'native'>}
 */
function loadProviderPreference(raw) {
  if (raw === undefined) return DEFAULT_PROVIDER_PREFERENCE;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('kagari-spawn: "providerPreference" must be a non-empty array');
  }
  const preference = [];
  for (const value of raw) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error('kagari-spawn: "providerPreference" entries must be non-empty strings');
    }
    const family = value.trim();
    if (!PROVIDER_FAMILIES.includes(family)) {
      throw new Error(
        `kagari-spawn: "providerPreference" entry "${family}" must be "agentport" or "native"`,
      );
    }
    if (preference.includes(family)) {
      throw new Error(`kagari-spawn: duplicate "providerPreference" entry "${family}"`);
    }
    preference.push(family);
  }
  return Object.freeze(preference);
}

/**
 * Validate the native-provider mask.
 * @param {unknown} raw - the configured `allowNative`.
 * @returns {boolean}
 */
function loadAllowNative(raw) {
  if (raw === undefined) return true;
  if (typeof raw !== "boolean") throw new Error('kagari-spawn: "allowNative" must be a boolean');
  return raw;
}

/**
 * Registered provider names for diagnostics.
 * @param {object} ctx - plugin context.
 * @returns {string}
 */
function availableProviders(ctx) {
  const names = typeof ctx.subagents.list === "function" ? ctx.subagents.list() : [];
  return names.length === 0 ? "(none registered)" : names.join(", ");
}

/**
 * Resolve the registered provider for one dispatch.
 *
 * The route names its provider directly: a name in the AgentPort namespace is
 * an external child, anything else is a host provider. `providerPreference` and
 * `allowNative` gate the native family only; an explicit external provider is
 * never overridden by that policy.
 * @param {object} ctx - plugin context.
 * @param {object} route - result of `resolveRoute`.
 * @param {'spawn' | 'fork' | undefined} requestedMode - caller mode.
 * @param {{providerPreference: ReadonlyArray<string>, allowNative: boolean}} policy - provider policy.
 * @returns {{providerName: string, provider: object | undefined, mode?: 'spawn' | 'fork'}}
 */
function resolveProvider(ctx, route, requestedMode, policy) {
  const providerFor = (name) =>
    typeof ctx.subagents.getProvider === "function" ? ctx.subagents.getProvider(name) : undefined;
  if (route.external) {
    if (requestedMode !== undefined) {
      throw new Error(
        `subagent: "mode" is native-only; provider "${route.provider}" runs an external AgentPort child`,
      );
    }
    const provider = providerFor(route.provider);
    if (provider === undefined) {
      throw new Error(
        `subagent: provider "${route.provider}" is not registered (registered: ${availableProviders(ctx)})`,
      );
    }
    return { providerName: route.provider, provider };
  }
  const mode = requestedMode ?? "spawn";
  if (!policy.providerPreference.includes("native")) {
    throw new Error(
      "subagent: this deployment excludes the native provider family; name an AgentPort provider " +
        'or add "native" to providerPreference',
    );
  }
  if (!policy.allowNative) {
    throw new Error(
      mode === "fork"
        ? 'subagent: mode "fork" requires the native fork provider, but allowNative is false'
        : "subagent: the native spawn provider is disabled by allowNative: false",
    );
  }
  const providerName = mode === "fork" ? "fork" : "spawn";
  const provider = providerFor(providerName);
  if (provider === undefined) {
    throw new Error(
      `subagent: the native ${providerName} provider is not registered ` +
        `(registered: ${availableProviders(ctx)})`,
    );
  }
  return { providerName, provider, mode };
}

/**
 * Combine base external instructions and role persona for an AgentPort child,
 * honoring system-first / user-fallback delivery so NO role channel (`system`,
 * `appendSystem`, or `user`) is ever silently dropped.
 *
 * 中文：外部 AgentPort 子代理的 prompt 注入规则——能走 system（`appendSystemPrompt`）
 * 就走 system，adapter 不支持或配置强制 `user` 时自动拼到 user prompt 顶部；无论角色
 * 声明的是 `system`、`appendSystem` 还是 `user`，其 PERSONA.md 都会完整送达，绝不静默丢弃。
 * @param {{provider: string, model: string, reasoningEffort?: string, harness?: string}} route
 * @param {Readonly<object> | undefined} role
 * @param {string} promptText
 * @param {string | undefined} baseAppendSystemPrompt
 * @param {object | undefined} provider
 * @param {"system-first" | "user"} injectionMode
 * @returns {{
 *   prompt: string,
 *   appendSystemPrompt?: string,
 *   injection: "appendSystem" | "user" | "none",
 *   agentOptions: object | undefined,
 * }}
 */
function buildExternalDispatchPayload(
  route,
  role,
  promptText,
  baseAppendSystemPrompt,
  provider,
  injectionMode,
  label,
) {
  const { adapter } = splitExternalProvider(route.provider);
  const supportsSystem =
    injectionMode !== "user" &&
    provider?.capabilities?.appendSystemPrompt !== false &&
    (provider?.capabilities?.appendSystemPrompt === true || SYSTEM_INJECTION_ADAPTERS.has(adapter));

  // Collect all system-intended pieces (base L2 philosophy + role persona unless role pinned `user`).
  const systemParts = [];
  if (typeof baseAppendSystemPrompt === "string" && baseAppendSystemPrompt.trim() !== "") {
    systemParts.push(baseAppendSystemPrompt.trim());
  }
  const rolePrompt =
    role !== undefined && typeof role.prompt === "string" && role.prompt.trim() !== ""
      ? role.prompt.trim()
      : undefined;
  const userParts = [];
  if (rolePrompt !== undefined) {
    if (role.channel === "user") userParts.push(rolePrompt);
    else systemParts.push(rolePrompt);
  }

  let appendSystemPrompt;
  /** @type {"appendSystem" | "user" | "none"} */
  let injection = "none";
  if (systemParts.length > 0) {
    if (supportsSystem) {
      appendSystemPrompt = systemParts.join("\n\n");
      injection = "appendSystem";
    } else {
      userParts.unshift(...systemParts);
      injection = "user";
    }
  } else if (userParts.length > 0) {
    injection = "user";
  }

  const finalPrompt =
    userParts.length === 0 ? promptText : `${userParts.join("\n\n")}\n\n${promptText}`;

  const agentport = {
    ...(appendSystemPrompt === undefined ? {} : { appendSystemPrompt }),
    ...(route.harness === undefined ? {} : { harness: route.harness }),
    ...(label === undefined ? {} : { label }),
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
  };

  return {
    prompt: finalPrompt,
    appendSystemPrompt,
    injection,
    agentOptions: Object.keys(agentport).length === 0 ? undefined : { agentport },
  };
}

/**
 * Split an AgentPort provider name into its adapter and optional harness.
 * `agentport:codex` is the adapter default; `agentport:codex:gpt-6` pins a
 * harness the adapter validates.
 * @param {string} provider - a provider name in the AgentPort namespace.
 * @returns {{adapter: string, harness?: string}}
 */
function splitExternalProvider(provider) {
  const [, adapter = "", ...rest] = provider.split(":");
  return {
    adapter,
    ...(rest.length === 0 ? {} : { harness: rest.join(":") }),
  };
}

/**
 * Read the per-model default route table.
 *
 * A model can be served by more than one backend, and the backend it is tuned
 * for differs per model, so the table answers "which backend does this model
 * belong to" once instead of leaving every caller to guess. A caller may still
 * name `provider` and override it; the table is the default, not a lock.
 * @param {unknown} raw - the configured `modelRoutes` map.
 * @returns {Readonly<Record<string, {provider?: string, reasoningEffort?: string}>>}
 */
function loadModelRoutes(raw) {
  if (raw === undefined) return Object.freeze({});
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error('kagari-spawn: "modelRoutes" must be a map of model id to route');
  }
  const routes = {};
  for (const [model, value] of Object.entries(raw)) {
    if (model.trim() === "") throw new Error('kagari-spawn: "modelRoutes" has an empty model id');
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`kagari-spawn: "modelRoutes.${model}" must be a map`);
    }
    const provider = value.provider;
    const reasoningEffort = value.reasoningEffort;
    if (provider !== undefined && (typeof provider !== "string" || provider.trim() === "")) {
      throw new Error(`kagari-spawn: "modelRoutes.${model}.provider" must be a non-empty string`);
    }
    if (
      reasoningEffort !== undefined &&
      (typeof reasoningEffort !== "string" || reasoningEffort.trim() === "")
    ) {
      throw new Error(
        `kagari-spawn: "modelRoutes.${model}.reasoningEffort" must be a non-empty string`,
      );
    }
    routes[model] = Object.freeze({
      ...(provider === undefined ? {} : { provider: provider.trim() }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort.trim() }),
    });
  }
  return Object.freeze(routes);
}

/**
 * Resolve one spawn request into the provider and model it dispatches through.
 *
 * A role pins its provider; a caller may override the product model but never
 * the provider, because moving a role to another provider would change what
 * answers. With no role, the caller names both. There is no alias table: the
 * host's provider names and product model ids are the vocabulary.
 * @param {Readonly<object> | undefined} role - the selected role.
 * @param {{provider?: string, model?: string, reasoning_effort?: string}} args - caller overrides.
 * @returns {{provider: string, model: string, external: boolean, harness?: string, reasoningEffort?: string}}
 */
/**
 * Inherit default provider/model/effort from the calling parent agent when the
 * preset does not pin deployment-specific defaults.
 * @param {object} parent
 * @returns {{ provider?: string, model?: string, reasoningEffort?: string }}
 */
function parentDefaults(parent) {
  const options = parent?.options ?? {};
  const header = parent?.session?.header ?? {};
  const rawProvider =
    typeof options.provider === "string" && options.provider.trim() !== ""
      ? options.provider.trim()
      : typeof header.provider === "string" && header.provider.trim() !== ""
        ? header.provider.trim()
        : undefined;
  // Never inherit the bare internal "agentport" sentinel as a host provider.
  const provider = rawProvider === "agentport" ? undefined : rawProvider;
  const model =
    typeof options.model === "string" && options.model.trim() !== ""
      ? options.model.trim()
      : typeof header.model === "string" && header.model.trim() !== ""
        ? header.model.trim()
        : undefined;
  const reasoningEffort =
    typeof options.reasoningEffort === "string" && options.reasoningEffort.trim() !== ""
      ? options.reasoningEffort.trim()
      : undefined;
  return { provider, model, reasoningEffort };
}

function resolveRoute(role, args, defaults = {}, registeredProviders = undefined) {
  const callerProvider =
    typeof args.provider === "string" && args.provider.trim() !== ""
      ? args.provider.trim()
      : undefined;
  const callerModel =
    typeof args.model === "string" && args.model.trim() !== "" ? args.model.trim() : undefined;
  const callerEffort =
    typeof args.reasoning_effort === "string" && args.reasoning_effort.trim() !== ""
      ? args.reasoning_effort.trim()
      : undefined;
  const model = callerModel ?? defaults.model;
  if (model === undefined) {
    throw new Error('subagent: pass "model" (product model id), or configure defaultModel');
  }
  // 中文：模型自己的默认后端。优先级：调用方显式 provider > 部署 modelRoutes 表 >
  // 模型族默认 harness（如 deepseek-* -> native，gpt-* -> agentport:codex）> 环境默认。
  const route = defaults.modelRoutes?.[model];
  const familyDefault = matchModelHarnessDefault(
    model,
    defaults.modelHarnessDefaults ?? DEFAULT_MODEL_HARNESS_DEFAULTS,
  );
  const nativeOnlyModel = familyDefault === "native";
  const familyExternal =
    familyDefault !== undefined &&
    familyDefault.startsWith("agentport:") &&
    (registeredProviders === undefined || registeredProviders.has(familyDefault))
      ? familyDefault
      : undefined;
  // A caller's provider and the table's entry are both explicit statements; only
  // the ambient default is "nobody said anything".
  const declared = callerProvider ?? route?.provider ?? familyExternal;
  const provider = declared ?? defaults.provider;
  if (provider === undefined) {
    throw new Error('subagent: pass "provider", or configure defaultProvider');
  }
  // 中文：原生族靠默认值落原生；如果默认值是外部家族，那说明没人给这条模型配过
  // 原生后端。悄悄用外部后端跑等于把「默认原生」反着实现，留空又会让宿主在第一步
  // 报 no provider/model —— 所以直接要一个明确的 provider。
  if (nativeOnlyModel && declared === undefined && provider.startsWith("agentport:")) {
    throw new Error(
      `subagent: ${model} belongs to a native model family, but the default route is ${provider}; pass a native "provider" (or fix defaultProvider)`,
    );
  }
  const reasoningEffort = callerEffort ?? route?.reasoningEffort ?? defaults.reasoningEffort;
  const external = provider !== undefined && provider.startsWith("agentport:");
  return {
    provider,
    model,
    external,
    ...(external ? { harness: splitExternalProvider(provider).harness } : {}),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
}

export function apply(ctx, config = {}) {
  if (
    config.maxDepth !== undefined &&
    (!Number.isSafeInteger(config.maxDepth) || config.maxDepth < 0)
  ) {
    throw new Error('kagari-spawn: "maxDepth" must be a non-negative safe integer');
  }
  const maxDepth =
    Number.isSafeInteger(config.maxDepth) && config.maxDepth >= 0
      ? config.maxDepth
      : DEFAULT_MAX_DEPTH;
  const roles = loadRoles(config.roles, { root: config.rolesRoot });
  // 中文：无 role、无显式路由时的默认落点。只是两个字符串，不是别名表：
  // 想换默认就改这里，调用方仍可逐次覆盖 model。
  const defaultFor = (key) =>
    typeof config[key] === "string" && config[key].trim() !== "" ? config[key].trim() : undefined;
  const defaults = {
    provider: defaultFor("defaultProvider"),
    model: defaultFor("defaultModel"),
    reasoningEffort: defaultFor("defaultReasoningEffort"),
    modelRoutes: loadModelRoutes(config.modelRoutes),
    modelHarnessDefaults: loadModelHarnessDefaults(config.modelHarnessDefaults),
  };
  const externalPromptInjection = loadExternalPromptInjection(config.externalPromptInjection);
  if ((defaults.provider === undefined) !== (defaults.model === undefined)) {
    throw new Error('kagari-spawn: "defaultProvider" and "defaultModel" must be set together');
  }
  const providerPreference = loadProviderPreference(config.providerPreference);
  const allowNative = loadAllowNative(config.allowNative);
  if (
    !providerPreference.includes("agentport") &&
    (!providerPreference.includes("native") || !allowNative)
  ) {
    throw new Error(
      'kagari-spawn: no delegation provider is enabled; providerPreference must include "agentport", ' +
        'or "native" with allowNative: true',
    );
  }
  const providerPolicy = { providerPreference, allowNative };
  const delegation = config.delegation ?? {};
  if (delegation === null || typeof delegation !== "object" || Array.isArray(delegation)) {
    throw new Error('kagari-spawn: "delegation" must be an object');
  }
  if (delegation.waitByDefault !== undefined) setWaitByDefault(delegation.waitByDefault);
  const externalAppendSystemPrompt = defaultFor("externalAppendSystemPrompt");

  ctx.tools.register(
    {
      name: "subagent",
      description:
        // 中文：说明压到四段——怎么起、结果怎么回、路由谁定、审查怎么派。
        // 审查的判据（适用线、两个轴、合并、降级披露）在宪法 `### Review gate`；
        // 绑定 Team 任务直接传 `task_id` 一步完成，不再引导手动 reassign。
        "Create a child session and deliver its first message. One settlement notice carries the child's closing text at a final state (completed, errored, aborted, evicted, held-expired); it is the only channel for the child's words. " +
        "`provider` and `model` fall back to the configured default route; a role adds persona and spawn defaults only. An AgentPort provider (`agentport:codex`, ...) runs an external child. " +
        "With a Team task, create it first and pass `task_id` to bind it in one call (only the Lead may reassign), then complete it after collecting the settlement. " +
        "When the review gate applies, dispatch two independent reviews in parallel with both models — reviewer + consult, or reviewer twice with a different `model` — wait for both with `wait_agent`, and merge the two results per the review gate. " +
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
        presentationMeta(args, value) {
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
        render: (_args, value) => {
          const facts = [
            value.backend === undefined ? undefined : `backend ${value.backend}`,
            value.model === undefined ? undefined : `model ${value.model}`,
            value.reasoningEffort === undefined ? undefined : `effort ${value.reasoningEffort}`,
          ].filter((fact) => fact !== undefined);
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
      presentCall(args) {
        const name =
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
          title: name === undefined ? "Spawn subagent" : `Spawn ${name}`,
          ...(prompt === undefined ? {} : { content: prompt }),
        };
      },
      presentResult(_args, result) {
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
      async execute(args, exec) {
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
        const promptText =
          typeof args.prompt === "string" && args.prompt.trim() !== "" ? args.prompt : undefined;
        if (promptText === undefined) {
          throw new Error("subagent requires a non-empty prompt");
        }
        const role = args.role === undefined ? undefined : roles.get(args.role);
        if (args.role !== undefined && role === undefined) {
          const available = [...roles.keys()].join(", ");
          throw new Error(
            `subagent: unknown role "${args.role}" (configured: ${available === "" ? "(none)" : available})`,
          );
        }
        if (args.tier !== undefined && args.tier !== "coordinator" && args.tier !== "worker") {
          throw new Error('subagent: "tier" must be "coordinator" or "worker"');
        }
        const childName =
          typeof args.name === "string" && args.name.trim() !== "" ? args.name.trim() : undefined;
        const inherited = parentDefaults(parent);
        const effectiveDefaults = {
          ...defaults,
          provider: defaults.provider ?? inherited.provider,
          model: defaults.model ?? inherited.model,
          reasoningEffort: defaults.reasoningEffort ?? inherited.reasoningEffort,
        };
        const registeredProviders =
          typeof ctx.subagents.list === "function" ? new Set(ctx.subagents.list()) : undefined;
        const route = resolveRoute(role, args, effectiveDefaults, registeredProviders);
        const external = route.external;
        const childTier = external ? "worker" : (args.tier ?? role?.tier ?? "worker");
        // Bind before creating the child: a task that is not ready must fail the
        // call, not leave a running child holding work someone else owns.
        let task;
        const team = typeof ctx.get === "function" ? ctx.get("agentTeams") : undefined;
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
          task = team.getTask(parent, args.task_id);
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
        if (external && args.preset !== undefined) {
          const owner = role === undefined ? "an external provider" : `role "${role.id}"`;
          throw new Error(`subagent: ${owner} is external; "preset" is not supported`);
        }
        const resolved = resolveProvider(ctx, route, args.mode, providerPolicy);
        const providerName = resolved.providerName;
        const provider = resolved.provider;

        const requestedLabel =
          args.description ?? role?.description ?? role?.name ?? childName ?? role?.id;
        const label =
          external && childName !== undefined
            ? childName
            : typeof requestedLabel === "string" && requestedLabel.trim() !== ""
              ? requestedLabel.trim()
              : "kagari child";
        const selectedPreset = external ? undefined : (args.preset ?? role?.preset);
        const selectedCwd = args.cwd ?? role?.cwd;
        // A role may tighten the deployment depth cap, never raise it.
        const selectedMaxDepth =
          role?.maxDepth === undefined ? maxDepth : Math.min(role.maxDepth, maxDepth);

        // For L1 coordinator spawning against a Team task, prepend the task reference
        // so the child knows which board item it owns while L1 tracks claim/completion.
        const effectivePromptText =
          !isRootCaller && task !== undefined
            ? `[TEAM TASK ${task.id}: ${task.subject ?? "assigned by L1 coordinator"}]\n\n${promptText}`
            : promptText;

        let rendered;
        let agentOptions;
        /** @type {"appendSystem" | "user" | "none" | undefined} */
        let promptInjection;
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
            role.channel !== "user" &&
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
        const buildRequest = (promptBody, optionsEnvelope) => ({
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

        let started;
        try {
          started = await startActivation(ctx, {
            provider: providerName,
            label,
            ...(hostValidName === undefined ? {} : { name: hostValidName }),
            request: buildRequest(rendered.prompt, agentOptions),
            signal: exec.signal,
            delivery: "parent",
          });
        } catch (error) {
          // System-first, user-fallback: if an external adapter refuses appendSystemPrompt
          // at start time, automatically retry once by prepending instructions to user prompt.
          const msg = error instanceof Error ? error.message : String(error);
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
            started = await startActivation(ctx, {
              provider: providerName,
              label,
              request: buildRequest(fallbackPayload.prompt, fallbackPayload.agentOptions),
              signal: exec.signal,
              delivery: "parent",
            });
          } else {
            throw error;
          }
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
        let bound;
        let bindError;
        if (task !== undefined) {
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
            bindError = error instanceof Error ? error.message : String(error);
          }
        }
        const audit = briefAudit(promptText);
        setBrief(started.childId, audit);
        const persistedName =
          childName === undefined || external
            ? undefined
            : appendChildName(ctx, ctx.agents.get(started.childId), childName);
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
      when: (actCtx) => {
        const agent = actCtx?.agent;
        if (agent === undefined) return true;
        return isLeadTier(resolvePromptTier({ agent }));
      },
    },
  );

  ctx.tools.register({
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
      render: (_args, value) => [
        {
          type: "text",
          text: value.interrupted
            ? `interrupted ${value.childId}`
            : `cannot interrupt ${value.childId}`,
        },
      ],
      presentationMeta: (_args, value) => ({
        interrupted: value.interrupted,
        childId: value.childId,
      }),
    },
    presentCall(args) {
      const childId = typeof args?.agent === "string" ? args.agent : "child";
      return { card: "generic", title: `Interrupt ${childId}` };
    },
    presentResult(_args, result) {
      if (result.isError) return undefined;
      const interrupted = result.meta?.interrupted === true;
      return {
        card: "generic",
        title: interrupted ? "Child interrupted" : "Child not interrupted",
        content: result.content,
      };
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent;
      if (parent === undefined) throw new Error("interrupt_agent requires a calling agent");
      const children = await directChildren(ctx, parent.id, exec.signal);
      const targetId = await resolveChildRef(ctx, parent, args.agent, children, exec.signal);
      if (targetId === undefined) {
        throw new Error(`interrupt_agent: "${args.agent}" is not a direct child of this agent`);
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
      const child = ctx.agents.get(targetId);
      if (child === undefined || child.status !== "running") {
        return { interrupted: false, childId: targetId };
      }
      try {
        child.cancel({ kind: "user" }, { keepInbox: true });
      } catch {
        // The child may stop between the status check and the cancel; that is
        // not an interrupted turn.
        return { interrupted: false, childId: targetId };
      }
      return { interrupted: child.status !== "idle", childId: targetId };
    },
  });
}
