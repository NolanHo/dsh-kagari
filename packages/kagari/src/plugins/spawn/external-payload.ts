/**
 * External AgentPort dispatch payload assembly for `kagari-spawn`.
 * @module plugins/spawn/external-payload
 */

import type { SubagentProviderLike } from "../../types/dsh.ts";
import type { ExternalPromptInjectionMode } from "./config.ts";
import type { RoleDefinition } from "./roles.ts";
import { splitExternalProvider, type ResolvedRoute } from "./routing.ts";

/**
 * Known AgentPort adapters that accept `appendSystemPrompt` natively.
 * Unknown or capability-false external providers fall back to prepending the
 * instructions into the user prompt so persona/philosophy is never dropped.
 */
export const SYSTEM_INJECTION_ADAPTERS: ReadonlySet<string> = Object.freeze(
  new Set(["codex", "omp", "claude"]),
);

export type PromptInjectionDelivery = "appendSystem" | "user" | "none";

export interface ExternalDispatchPayload {
  readonly prompt: string;
  readonly appendSystemPrompt?: string;
  readonly injection: PromptInjectionDelivery;
  readonly agentOptions: { readonly agentport: Record<string, unknown> } | undefined;
}

/**
 * Combine base external instructions and role persona for an AgentPort child,
 * honoring system-first / user-fallback delivery so NO role channel (`system`,
 * `appendSystem`, or `user`) is ever silently dropped.
 *
 * 中文：外部 AgentPort 子代理的 prompt 注入规则——能走 system（`appendSystemPrompt`）
 * 就走 system，adapter 不支持或配置强制 `user` 时自动拼到 user prompt 顶部；无论角色
 * 声明的是 `system`、`appendSystem` 还是 `user`，其 PERSONA.md 都会完整送达，绝不静默丢弃。
 */
export function buildExternalDispatchPayload(
  route: Pick<ResolvedRoute, "provider" | "model" | "reasoningEffort" | "harness">,
  role: Readonly<RoleDefinition> | undefined,
  promptText: string,
  baseAppendSystemPrompt: string | undefined,
  provider: SubagentProviderLike | undefined,
  injectionMode: ExternalPromptInjectionMode,
  label: string | undefined,
): ExternalDispatchPayload {
  const { adapter } = splitExternalProvider(route.provider);
  const supportsSystem =
    injectionMode !== "user" &&
    provider?.capabilities?.appendSystemPrompt !== false &&
    (provider?.capabilities?.appendSystemPrompt === true || SYSTEM_INJECTION_ADAPTERS.has(adapter));

  // Collect all system-intended pieces (base L2 philosophy + role persona unless role pinned `user`).
  const systemParts: string[] = [];
  if (typeof baseAppendSystemPrompt === "string" && baseAppendSystemPrompt.trim() !== "") {
    systemParts.push(baseAppendSystemPrompt.trim());
  }
  const rolePrompt =
    role !== undefined && typeof role.prompt === "string" && role.prompt.trim() !== ""
      ? role.prompt.trim()
      : undefined;
  const userParts: string[] = [];
  if (rolePrompt !== undefined) {
    if (role?.channel === "user") userParts.push(rolePrompt);
    else systemParts.push(rolePrompt);
  }

  let appendSystemPrompt: string | undefined;
  let injection: PromptInjectionDelivery = "none";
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

  const agentport: Record<string, unknown> = {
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
