/**
 * Route and provider resolution for `kagari-spawn`.
 * @module plugins/spawn/routing
 */

import type {
  AgentLike,
  KagariContext,
  SubagentProviderLike,
  SubagentServiceLike,
} from "../../types/dsh.ts";
import { nonEmptyString } from "../lib/config.ts";
import {
  DEFAULT_MODEL_HARNESS_DEFAULTS,
  type ProviderPolicy,
  type SpawnDefaults,
} from "./config.ts";
import type { RoleDefinition } from "./roles.ts";

export interface SplitExternalProvider {
  readonly adapter: string;
  readonly harness?: string;
}

export interface ParentDefaults {
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
}

export interface RouteArgs {
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly reasoning_effort?: unknown;
}

export interface ResolvedRoute {
  readonly provider: string;
  readonly model: string;
  readonly external: boolean;
  readonly harness?: string;
  readonly reasoningEffort?: string;
}

export interface ResolvedProvider {
  readonly providerName: string;
  readonly provider: SubagentProviderLike | undefined;
  readonly mode?: "spawn" | "fork";
}

type SubagentsWithList = SubagentServiceLike & {
  list?: () => readonly string[];
};

/**
 * Split an AgentPort provider name into its adapter and optional harness.
 * `agentport:codex` is the adapter default; `agentport:codex:gpt-6` pins a
 * harness the adapter validates.
 * @param provider - a provider name in the AgentPort namespace.
 * @returns parsed adapter and optional harness.
 */
export function splitExternalProvider(provider: string): SplitExternalProvider {
  const [, adapter = "", ...rest] = provider.split(":");
  return {
    adapter,
    ...(rest.length === 0 ? {} : { harness: rest.join(":") }),
  };
}

/**
 * Match a product model id against `modelHarnessDefaults`.
 * @param model - product model id.
 * @param table - prefix-to-harness table.
 * @returns matching harness target, or undefined.
 */
export function matchModelHarnessDefault(
  model: string,
  table: Readonly<Record<string, string>>,
): string | undefined {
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
 * Inherit default provider/model/effort from the calling parent agent when the
 * preset does not pin deployment-specific defaults.
 * @param parent - calling parent agent.
 * @returns inherited defaults.
 */
export function parentDefaults(parent: AgentLike | undefined): ParentDefaults {
  const options = parent?.options ?? {};
  const header = parent?.session?.header ?? {};
  const rawProvider = nonEmptyString(options.provider) ?? nonEmptyString(header.provider);
  // Never inherit the bare internal "agentport" sentinel as a host provider.
  const provider = rawProvider === "agentport" ? undefined : rawProvider;
  const model = nonEmptyString(options.model) ?? nonEmptyString(header.model);
  const reasoningEffort = nonEmptyString(options.reasoningEffort);
  return { provider, model, reasoningEffort };
}

/**
 * List registered provider names from `ctx.subagents` if available.
 * @param ctx - plugin context.
 * @returns registered provider names, or undefined when unavailable.
 */
export function listRegisteredProviders(ctx: KagariContext): ReadonlySet<string> | undefined {
  const subagents = ctx.subagents as SubagentsWithList | undefined;
  return typeof subagents?.list === "function" ? new Set(subagents.list()) : undefined;
}

/**
 * Registered provider names for diagnostics.
 * @param ctx - plugin context.
 * @returns formatted provider list.
 */
export function availableProviders(ctx: KagariContext): string {
  const subagents = ctx.subagents as SubagentsWithList | undefined;
  const names = typeof subagents?.list === "function" ? subagents.list() : [];
  return names.length === 0 ? "(none registered)" : names.join(", ");
}

/**
 * Resolve one spawn request into the provider and model it dispatches through.
 *
 * A role supplies persona and spawn defaults only; routing comes from caller
 * args, `modelRoutes`, `modelHarnessDefaults`, and ambient defaults.
 * @param _role - the selected role (reserved; does not pin routes).
 * @param args - caller overrides.
 * @param defaults - deployment and inherited defaults.
 * @param registeredProviders - set of currently registered providers.
 * @returns resolved provider, model, and effort.
 */
export function resolveRoute(
  _role: Readonly<RoleDefinition> | undefined,
  args: RouteArgs,
  defaults: Partial<SpawnDefaults> = {},
  registeredProviders?: ReadonlySet<string>,
): ResolvedRoute {
  const callerProvider = nonEmptyString(args.provider);
  const callerModel = nonEmptyString(args.model);
  const callerEffort = nonEmptyString(args.reasoning_effort);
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
  // 中文：原生族模型（如 deepseek-*）始终走原生后端；无论来自显式 provider / modelRoutes
  // 还是环境 defaultProvider，指向外部 agentport:* 后端都直接拒绝并给出明确区分的错误。
  if (nativeOnlyModel && provider.startsWith("agentport:")) {
    if (declared !== undefined) {
      throw new Error(
        `subagent: ${model} belongs to a native-only model family and cannot run through external provider "${provider}"; omit "provider" or pass a native provider`,
      );
    }
    throw new Error(
      `subagent: ${model} belongs to a native model family, but the default route is ${provider}; pass a native "provider" (or fix defaultProvider)`,
    );
  }
  const reasoningEffort = callerEffort ?? route?.reasoningEffort ?? defaults.reasoningEffort;
  const external = provider.startsWith("agentport:");
  return {
    provider,
    model,
    external,
    ...(external ? { harness: splitExternalProvider(provider).harness } : {}),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
}

/**
 * Resolve the registered provider for one dispatch.
 *
 * The route names its provider directly: a name in the AgentPort namespace is
 * an external child, anything else is a host provider. `providerPreference` and
 * `allowNative` gate the native family only; an explicit external provider is
 * never overridden by that policy.
 * @param ctx - plugin context.
 * @param route - result of {@link resolveRoute}.
 * @param requestedMode - caller mode.
 * @param policy - provider policy.
 * @returns resolved host provider registration.
 */
export function resolveProvider(
  ctx: KagariContext,
  route: ResolvedRoute,
  requestedMode: "spawn" | "fork" | undefined,
  policy: ProviderPolicy,
): ResolvedProvider {
  const providerFor = (providerId: string): SubagentProviderLike | undefined =>
    typeof ctx.subagents?.getProvider === "function"
      ? ctx.subagents.getProvider(providerId)
      : undefined;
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
