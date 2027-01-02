/**
 * `dsh-shell-policy/admission` — standalone, zero-dependency transparent
 * pre-execution command safety gate for `bash`/`pwsh`.
 *
 * Mountable inside ANY DSH agent preset (`standard`, `ptc`, `kagari`,
 * `kagari-worker-ptc`, custom presets) OR globally at the Host bundle layer.
 * When mounted at the Host root layer, automatically respects Supermesh role
 * boundaries (enforcing on `worker` and regular coding sessions while skipping
 * `reception` / `orchestrator` / `manager` and `dsh-mnemon` background agents).
 * @module dsh-shell-policy/admission
 */

import { judgeInlineCode } from "./index.ts";
import {
  type AdmissionPluginConfig,
  type AdmissionRuleConfig,
  type AdmissionScopeConfig,
  type CommandEvaluateOptions,
  DEFAULT_RULES,
  createCommandEvaluator,
  evaluate,
} from "./admission-rules.ts";

export {
  DEFAULT_RULES,
  createCommandEvaluator,
  evaluate,
  type AdmissionPluginConfig,
  type AdmissionRuleConfig,
  type AdmissionScopeConfig,
  type CommandEvaluateOptions,
};

export const name = "dsh-shell-admission";

export const inject = ["tools"] as const;

type SupermeshRole = "reception" | "orchestrator" | "manager" | "worker";

const SUPERMESH_CONTROL_ROLES: ReadonlySet<string> = new Set([
  "reception",
  "orchestrator",
  "manager",
]);
const SUPERMESH_WORKER_HINTS_SYMBOL = Symbol.for("dsh-supermesh.worker-session-hints");
const DEFAULT_SUPERMESH_ROLES: ReadonlySet<SupermeshRole> = new Set(["worker"]);
const DEFAULT_EXCLUDE_PRESETS: ReadonlySet<string> = new Set(["chat"]);

interface AdmissionAgentLike {
  readonly id?: string;
  readonly ctx?: unknown;
  readonly session?: {
    readonly id?: string;
    readonly header?: {
      readonly id?: string;
      readonly parentSession?: string;
      readonly agentPreset?: string;
      readonly presetId?: string;
    };
  };
}

interface AdmissionToolExecLike {
  readonly agent?: AdmissionAgentLike;
  readonly name?: string;
  readonly arguments?: Record<string, unknown>;
}

interface AdmissionContextLike {
  readonly tools?: unknown;
  get?(service: string): unknown;
  on?(
    event: string,
    listener: (...args: never[]) => unknown,
    options?: { prepend?: boolean },
  ): () => void;
  effect?(run: () => (() => void) | void, label?: string): unknown;
}

function isMnemonAgent(agent: AdmissionAgentLike | undefined): boolean {
  if (agent === undefined) return false;
  const id = typeof agent.id === "string" ? agent.id : agent.session?.header?.id;
  if (typeof id === "string" && id.startsWith("mnemon-")) return true;
  const parent = agent.session?.header?.parentSession;
  return typeof parent === "string" && parent.startsWith("mnemon-");
}

function resolveAgentPresetId(
  ctx: AdmissionContextLike,
  agent: AdmissionAgentLike | undefined,
): string | undefined {
  if (agent === undefined) return undefined;
  const registry = ctx.get?.("agentPresets") as
    | { composedPreset?(agentCtx: unknown): string | undefined }
    | undefined;
  const composed =
    agent.ctx !== undefined && typeof registry?.composedPreset === "function"
      ? registry.composedPreset(agent.ctx)
      : undefined;
  if (typeof composed === "string" && composed.trim() !== "") return composed.trim();
  const headerPreset = agent.session?.header?.agentPreset ?? agent.session?.header?.presetId;
  return typeof headerPreset === "string" && headerPreset.trim() !== ""
    ? headerPreset.trim()
    : undefined;
}

function detectSupermeshRole(
  ctx: AdmissionContextLike,
  agent: AdmissionAgentLike | undefined,
): SupermeshRole | undefined {
  if (agent === undefined) return undefined;
  const preset = resolveAgentPresetId(ctx, agent);
  if (preset !== undefined && SUPERMESH_CONTROL_ROLES.has(preset)) {
    return preset as SupermeshRole;
  }
  const hints = (globalThis as Record<symbol, unknown>)[SUPERMESH_WORKER_HINTS_SYMBOL];
  const sid = agent.session?.id ?? agent.id ?? agent.session?.header?.id;
  if (hints instanceof Set && typeof sid === "string" && hints.has(sid)) {
    return "worker";
  }
  return undefined;
}

function shouldEnforceForAgent(
  ctx: AdmissionContextLike,
  agent: AdmissionAgentLike | undefined,
  scope: AdmissionScopeConfig | undefined,
): boolean {
  if (agent === undefined) return true;
  if (isMnemonAgent(agent)) return false;

  const role = detectSupermeshRole(ctx, agent);
  if (role !== undefined) {
    const allowedRoles =
      scope?.supermeshRoles !== undefined
        ? new Set<SupermeshRole>(scope.supermeshRoles)
        : DEFAULT_SUPERMESH_ROLES;
    return allowedRoles.has(role);
  }

  const preset = resolveAgentPresetId(ctx, agent);
  if (scope?.includePresets !== undefined && scope.includePresets.length > 0) {
    return preset !== undefined && scope.includePresets.includes(preset);
  }
  if (preset !== undefined) {
    const excluded =
      scope?.excludePresets !== undefined
        ? new Set<string>(scope.excludePresets)
        : DEFAULT_EXCLUDE_PRESETS;
    if (excluded.has(preset)) return false;
  }
  return true;
}

export function apply(ctx: AdmissionContextLike, config: AdmissionPluginConfig = {}): void {
  if (config.enabled === false) return;
  if (ctx.tools === undefined) {
    throw new Error(`${name}: host service "tools" is unavailable`);
  }
  const evaluateCommand = createCommandEvaluator(config);

  ctx.effect?.(
    () =>
      typeof ctx.on === "function"
        ? ctx.on(
            "tools/pre-execute",
            async (rawExec: unknown, rawNext: unknown) => {
              const exec = rawExec as AdmissionToolExecLike;
              const next = rawNext as () => unknown;
              if (exec.name !== "bash" && exec.name !== "pwsh") return next();
              if (!shouldEnforceForAgent(ctx, exec.agent, config.scope)) return next();

              const command = exec.arguments?.command;
              const code = exec.arguments?.code;
              const language =
                typeof exec.arguments?.language === "string" ? exec.arguments.language : undefined;
              const remoteHost =
                typeof exec.arguments?.host === "string" && exec.arguments.host !== "";

              const rule =
                typeof command === "string" && command.trim() !== ""
                  ? evaluateCommand(command, { remoteHost })
                  : typeof code === "string" && code.trim() !== ""
                    ? judgeInlineCode(code, language)
                    : undefined;
              if (rule === undefined) return next();

              if (rule.policy === "forbidden") {
                // 中文：高危命令（如 rm -rf /、dd 写设备、pkill/killall 等）直接硬拒绝。
                const reason = `KAGARI_FORBIDDEN: matched rule "${rule.id}": ${rule.reason}`;
                return {
                  kind: "deny",
                  reason,
                  info: { name: "KagariAdmissionError", code: "KAGARI_FORBIDDEN" },
                };
              }

              // 中文：高风险命令（如递归删除、全盘扫描、长静默 sleep）拦下并要求改写或确认。
              const reason = `KAGARI_ADMISSION_BLOCKED: matched rule "${rule.id}": ${rule.reason}. Rewrite the command safely or ask the owner for explicit confirmation.`;
              return {
                kind: "deny",
                reason,
                info: { name: "KagariAdmissionError", code: "KAGARI_HELD", reason },
              };
            },
            { prepend: true },
          )
        : undefined,
    "dsh-shell-admission.pre-execute",
  );
}
