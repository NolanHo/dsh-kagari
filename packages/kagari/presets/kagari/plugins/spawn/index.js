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
import { childStatus, directChildren, startActivation } from "../lib/subagents.js";
import { isReviewChild } from "../lib/review-children.js";

export const name = "kagari-spawn";

export const inject = ["tools", "subagents", "agents", "sessionTitle"];

const DEFAULT_MAX_DEPTH = 3;

/**
 * Model families that only the host's own providers serve.
 *
 * An AgentPort provider is a different product behind an adapter; it has its
 * own model lineup and no route to these ids. The list is data, not a rule: a
 * prefix here says "this family is host-only", nothing more.
 *
 * A gateway may namespace its ids (`group/deepseek-flash` names a routing group
 * with automatic fallback), so the prefix is matched against the bare id.
 */
const NATIVE_ONLY_PREFIXES = ["deepseek-"];

/**
 * Whether a model id names a family only the host serves.
 * @param {string} model - the product model id, possibly group-namespaced.
 * @returns {boolean} true when no external adapter can serve it.
 */
function isNativeOnlyModel(model) {
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  return NATIVE_ONLY_PREFIXES.some((prefix) => bare.startsWith(prefix));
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
 * Build AgentPort's per-call options for an external dispatch.
 *
 * AgentPort reads `agentOptions.agentport`; the prompt channels, harness,
 * label, adapter model, and reasoning effort ride there. The provider's
 * adapter/harness validates every field before the external process starts.
 * The top-level `agentOptions.reasoningEffort` is native-only, so effort must
 * travel inside the AgentPort envelope.
 * @param {{model: string, reasoningEffort?: string, harness?: string}} route - the resolved route.
 * @param {{appendSystemPrompt?: string}} rendered - rendered prompt channels.
 * @param {string | undefined} label - child label.
 * @returns {object | undefined} the agentOptions envelope.
 */
function externalAgentOptions(route, rendered, label) {
  const agentport = {
    ...(rendered.appendSystemPrompt === undefined
      ? {}
      : { appendSystemPrompt: rendered.appendSystemPrompt }),
    ...(route.harness === undefined ? {} : { harness: route.harness }),
    ...(label === undefined ? {} : { label }),
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
  };
  return Object.keys(agentport).length === 0 ? undefined : { agentport };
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
    // A native-only family never gets an external backend, not even by default:
    // accepting it here would put every spawn through a route that cannot serve.
    if (
      typeof provider === "string" &&
      provider.startsWith("agentport:") &&
      isNativeOnlyModel(model)
    ) {
      throw new Error(
        `kagari-spawn: "modelRoutes.${model}" names an AgentPort provider, but that model family is native-only`,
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
function resolveRoute(role, args, defaults = {}) {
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
  // 中文：模型自己的默认后端。同一个模型可能在不同 harness 上都有，默认值按模型挑过，
  // 所以「只写 model」就已经是最优组合；调用方写 provider 仍然可以覆盖。
  const route = defaults.modelRoutes?.[model];
  // 中文：原生模型 id 不写在外部后端上。调用方**没写** provider 时，这一类模型直接落
  // 原生路由（provider 留空 = 宿主自己的默认路由），不再被默认配置或角色钉到 AgentPort
  // 上去。写了外部 provider 还配原生模型是自相矛盾，仍然报错——那是在明确要求一件
  // 办不到的事，静默改写会让调用方拿到一个不是它要的后端。
  const nativeOnlyModel = isNativeOnlyModel(model);
  const routeProvider = route?.provider;
  // A native-only family keeps a native provider even when the default route
  // points at AgentPort; `loadModelRoutes` already refused an external entry for
  // such a model, so anything reaching here is native.
  const provider =
    callerProvider ?? routeProvider ?? (nativeOnlyModel ? undefined : defaults.provider);
  if (provider === undefined && !nativeOnlyModel) {
    throw new Error('subagent: pass "provider", or configure defaultProvider');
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
  };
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

  ctx.tools.register({
    name: "subagent",
    description:
      // 中文：说明压到四段——怎么起、结果怎么回、路由谁定、审查怎么派。
      // 审查的判据（适用线、两个轴、合并、降级披露）在宪法 `### Review gate`；
      // 这里只写怎么派：当 gate 适用时两席并行、两套模型、等齐、按 gate 合并，
      // 不复述合并规则本身。
      // 删掉的是重复解释（role 不带路由、AgentPort 前缀语义在 parameters 里已写）。
      "Create a child session and deliver its first message. One settlement notice carries the child's closing text at a final state (completed, errored, aborted, evicted, held-expired); it is the only channel for the child's words. " +
      "`provider` and `model` fall back to the configured default route; a role adds persona and spawn defaults only. An AgentPort provider (`agentport:codex`, ...) runs an external child. " +
      "With a Team task, create it first, reassign it to the returned name (only the Lead may reassign), and complete it after collecting the settlement. " +
      "When the review gate applies, dispatch two independent reviews in parallel with both models — reviewer + consult, or reviewer twice with a different `model` — wait for both with `wait_agent`, and merge the two results per the review gate. " +
      describeRoles(roles),
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "First user message for the child. Role personas are prepended by the tool.",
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
            // 只有在默认那条路出故障、或要做 A/B 时才该用；描述里必须把这句话说清楚，
            // 否则模型会习惯性显式指定，默认值就白调了。
            "Host provider name: a native LLM provider (`magpie`, `magpie-claude`, ...) or an AgentPort provider (`agentport:codex`, `agentport:codex:<harness>`). Normally omit it: each model already carries its own default backend, chosen for that model, and naming a provider replaces it. Write one only when the default route is failing or you are deliberately comparing backends. Required unless the role pins one; a role's provider cannot be overridden.",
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
          name: { type: "string" },
          messageId: { type: "string" },
          backend: { type: "string" },
          provider: { type: "string" },
          model: { type: "string" },
          reasoningEffort: { type: "string" },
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
        return [
          {
            type: "text",
            text:
              `spawned ${value.childId} (${facts.join(", ")})` +
              (value.taskId === undefined ? "" : `, Team task ${value.taskId}`) +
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
        throw new Error("subagent: the goal reviewer is read-only and cannot spawn children");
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
      const childName =
        typeof args.name === "string" && args.name.trim() !== "" ? args.name.trim() : undefined;
      const route = resolveRoute(role, args, defaults);
      const external = route.external;
      // 中文：写完 provider 之后仍然落在外部、且模型是原生 id —— 只剩「显式要求外部
      // 后端 + 原生模型」这一种，自相矛盾，在起子会话之前拒掉。不写 provider 的情况
      // 已经在 resolveRoute 里落到原生路由了。
      if (external && isNativeOnlyModel(route.model)) {
        throw new Error(
          `subagent: ${route.model} is a native model and cannot run on ${route.provider}; omit \`provider\` (it then defaults to the native route) or name a model the external product serves`,
        );
      }
      // Bind before creating the child: a task that is not ready must fail the
      // call, not leave a running child holding work someone else owns.
      let task;
      const team = typeof ctx.get === "function" ? ctx.get("agentTeams") : undefined;
      if (args.task_id !== undefined) {
        if (team === undefined) {
          throw new Error(
            'subagent: "task_id" needs the Agent Teams board (agent-team is not mounted in this composition)',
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
      if (external && role !== undefined && role.channel === "system") {
        throw new Error(
          `subagent: role "${role.id}" renders into the child system prompt, which an external child cannot replace; ` +
            'give the role channel "appendSystem" or "user".',
        );
      }
      if (external && args.preset !== undefined) {
        const owner = role === undefined ? "an external provider" : `role "${role.id}"`;
        throw new Error(`subagent: ${owner} is external; "preset" is not supported`);
      }
      const resolved = resolveProvider(ctx, route, args.mode, providerPolicy);
      const providerName = resolved.providerName;
      const provider = resolved.provider;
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
        !external &&
        role !== undefined &&
        role.channel !== "user" &&
        (resolved.mode === "fork" || (provider?.capabilities ?? {})[roleCapability] !== true);
      const rendered =
        role === undefined
          ? { prompt: promptText }
          : nativeRoleFallback
            ? { prompt: `${role.prompt}\n\n${promptText}` }
            : renderRolePrompt(
                role,
                promptText,
                // The AgentPort provider carries both channels through agentOptions.agentport;
                // its adapter/harness validates support before the external process starts.
                external
                  ? { systemPrompt: true, appendSystemPrompt: true }
                  : (provider?.capabilities ?? {}),
              );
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
      const agentOptions = external
        ? externalAgentOptions(route, rendered, childName)
        : {
            provider: route.provider,
            model: route.model,
            ...(route.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: route.reasoningEffort }),
          };
      let started;
      {
        const prompt = [
          { type: "text", text: rendered === undefined ? promptText : rendered.prompt },
        ];
        const request = {
          prompt,
          parent,
          ...(selectedPreset === undefined ? {} : { agentPreset: selectedPreset }),
          ...(agentOptions === undefined ? {} : { agentOptions }),
          ...(selectedCwd === undefined ? {} : { cwd: selectedCwd }),
          ...(external || rendered.systemPrompt === undefined
            ? {}
            : { systemPrompt: rendered.systemPrompt }),
          ...(external || rendered.appendSystemPrompt === undefined
            ? {}
            : { appendSystemPrompt: rendered.appendSystemPrompt }),
          ...(external ? {} : { maxDepth: selectedMaxDepth }),
        };
        started = await startActivation(ctx, {
          provider: providerName,
          label,
          request,
          signal: exec.signal,
          delivery: "parent",
        });
      }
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
          bound = await team.updateTask(parent, {
            taskId: task.id,
            expectedRevision: task.revision,
            action: "reassign",
            owner: started.childId,
          });
        } catch (error) {
          // The child is real and its id must not be lost: report the failed
          // bind so the Lead can retry the reassign with the current revision.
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
        ...(reportedName === undefined ? {} : { name: reportedName }),
        ...(started.messageId === undefined ? {} : { messageId: started.messageId }),
        backend: route.external ? route.provider : "internal",
        ...(route.external || route.provider === undefined ? {} : { provider: route.provider }),
        ...(route.model === undefined ? {} : { model: route.model }),
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
        ...(task === undefined ? {} : { taskId: String(task.id) }),
        ...(bound === undefined ? {} : { taskRevision: bound.revision }),
        ...(bindError === undefined ? {} : { taskBindError: bindError }),
        briefComplete: audit,
      };
    },
  });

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
      if (!children.some((child) => child.id === args.agent)) {
        throw new Error(`interrupt_agent: "${args.agent}" is not a direct child of this agent`);
      }
      const entry = children.find((candidate) => candidate.id === args.agent);
      const running = entry !== undefined && childStatus(ctx, entry) === "running";
      // The manager owns the signal, so it reaches an external child that has no
      // resident Agent at all — the same rule the guard and the roster use to
      // decide whether that child is running.
      const service = ctx.subagents;
      if (typeof service?.interrupt === "function") {
        try {
          service.interrupt(args.agent, { kind: "ancestor", agent: parent });
        } catch {
          // A child that settled between the check and the signal, or one this
          // caller does not own, is not an interrupted turn.
          return { interrupted: false, childId: args.agent };
        }
        return { interrupted: running, childId: args.agent };
      }
      const child = ctx.agents.get(args.agent);
      if (child === undefined || child.status !== "running") {
        return { interrupted: false, childId: args.agent };
      }
      try {
        child.cancel({ kind: "user" }, { keepInbox: true });
      } catch {
        // The child may stop between the status check and the cancel; that is
        // not an interrupted turn.
        return { interrupted: false, childId: args.agent };
      }
      return { interrupted: child.status !== "idle", childId: args.agent };
    },
  });
}
