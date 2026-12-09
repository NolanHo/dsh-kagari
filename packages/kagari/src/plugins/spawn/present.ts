/**
 * Schemas, text renderers, and tool-card presenters for `subagent` and
 * `interrupt_agent`.
 * @module plugins/spawn/present
 */

import type { ContentBlockLike, ToolResultLike } from "../../types/dsh.ts";
import type { BriefAudit } from "../lib/brief.ts";
import type { PromptInjectionDelivery } from "./external-payload.ts";
import type { RoleTier } from "./roles.ts";

export interface SubagentOutput {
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

export interface InterruptOutput {
  readonly interrupted: boolean;
  readonly childId: string;
}

export const SUBAGENT_PARAMETERS: Record<string, unknown> = {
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
};

export const SUBAGENT_OUTPUT_SCHEMA: Record<string, unknown> = {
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
};

export const INTERRUPT_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    agent: { type: "string", description: "A direct child's name or durable session id." },
  },
  required: ["agent"],
};

export const INTERRUPT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["interrupted", "childId"],
  properties: {
    interrupted: { type: "boolean" },
    childId: { type: "string" },
  },
};

/** Extract card metadata persisted with a `subagent` tool result. */
export function subagentPresentationMeta(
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
    ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
    ...(typeof args?.description === "string" ? { label: args.description } : {}),
  };
}

/** Render the model-visible closing text for a `subagent` call. */
export function renderSubagentOutput(
  _args: Record<string, unknown> | undefined,
  value: SubagentOutput,
): readonly ContentBlockLike[] {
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
}

/** Render the call card for a `subagent` invocation. */
export function presentSubagentCall(
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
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
}

/** Render the result card for a `subagent` invocation. */
export function presentSubagentResult(
  _args: Record<string, unknown> | undefined,
  result: ToolResultLike,
): Record<string, unknown> | undefined {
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
}

/** Render the model-visible text for an `interrupt_agent` result. */
export function renderInterruptOutput(
  _args: Record<string, unknown> | undefined,
  value: InterruptOutput,
): readonly ContentBlockLike[] {
  return [
    {
      type: "text",
      text: value.interrupted
        ? `interrupted ${value.childId}`
        : `cannot interrupt ${value.childId}`,
    },
  ];
}

/** Extract card metadata persisted with an `interrupt_agent` result. */
export function interruptPresentationMeta(
  _args: Record<string, unknown> | undefined,
  value: InterruptOutput,
): Record<string, unknown> {
  return {
    interrupted: value.interrupted,
    childId: value.childId,
  };
}

/** Render the call card for an `interrupt_agent` invocation. */
export function presentInterruptCall(
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const childId = typeof args?.agent === "string" ? args.agent : "child";
  return { card: "generic", title: `Interrupt ${childId}` };
}

/** Render the result card for an `interrupt_agent` invocation. */
export function presentInterruptResult(
  _args: Record<string, unknown> | undefined,
  result: ToolResultLike,
): Record<string, unknown> | undefined {
  if (result.isError) return undefined;
  const interrupted = result.meta?.interrupted === true;
  return {
    card: "generic",
    title: interrupted ? "Child interrupted" : "Child not interrupted",
    content: result.content,
  };
}
