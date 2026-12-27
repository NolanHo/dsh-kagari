/**
 * `kagari-admission` — transparent pre-execution command safety gate for `bash`/`pwsh`.
 *
 * Designed for hosts running without container/bwrap isolation (`danger-full-access`):
 * evaluates shell commands (and inline scripts) against `dsh-shell-policy` rules
 * via `tools/pre-execute` and fails loud on disallowed commands (`rm -rf /`,
 * `chmod -R 777 /`, `pkill`/`killall`, raw device writes, etc.).
 *
 * Restraint invariants (docs/HARNESS_DESIGN.md):
 * - Single `tools/pre-execute` hook (`inject = ["tools"]`).
 * - No custom `isolate` realm or `ctx.provide` service.
 * - No hidden `job_bypass` tool or dynamic `tools.restrict` visibility manipulation.
 * - Works directly on official `@deepseek-ai/dsh-tool-bash` and `@deepseek-ai/dsh-tool-pwsh`.
 * @module plugins/admission
 */

import { judgeInlineCode } from "dsh-shell-policy";
import type { KagariContext, ToolExecLike } from "../../types/dsh.ts";
import { requireService } from "../lib/host-services.ts";
import {
  type AdmissionPluginConfig,
  type AdmissionRuleConfig,
  type CommandEvaluateOptions,
  createCommandEvaluator,
} from "./rules.ts";

export type { AdmissionPluginConfig, AdmissionRuleConfig, CommandEvaluateOptions };

export const name = "kagari-admission";

export const inject = ["tools"] as const;

export function apply(ctx: KagariContext, config: AdmissionPluginConfig = {}): void {
  // Ensure the tools service is available at activation time.
  requireService(ctx.tools, name, "tools");
  const evaluateCommand = createCommandEvaluator(config);

  ctx.effect?.(
    () =>
      typeof ctx.on === "function"
        ? ctx.on(
            "tools/pre-execute",
            async (rawExec: unknown, rawNext: unknown) => {
              const exec = rawExec as ToolExecLike;
              const next = rawNext as () => unknown;
              if (exec.name !== "bash" && exec.name !== "pwsh") return next();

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
                const reason = `KAGARI_FORBIDDEN: matched rule "${rule.id}": ${rule.reason}`;
                return {
                  kind: "deny",
                  reason,
                  info: { name: "KagariAdmissionError", code: "KAGARI_FORBIDDEN" },
                };
              }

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
    "kagari-admission.pre-execute",
  );
}
