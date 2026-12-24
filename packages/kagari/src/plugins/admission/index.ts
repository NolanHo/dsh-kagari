/**
 * `kagari-admission` — pre-execution rules for bash/pwsh.
 *
 * Two policies:
 * - forbidden: fail loud; the command never runs.
 * - held: a job is registered but no process starts. The model releases it
 *   with `job_bypass`; an unconfirmed held job auto-cancels after the TTL and
 *   settles through the jobs registry.
 *
 * There is no tool pre-execute "defer" decision, so a held call returns a deny
 * result whose reason carries the job id and bypass instructions. The job is
 * the authoritative handle: job_output/job_kill work on it like any job.
 *
 * A held command that is never released expires silently. Its settlement is
 * kept awaited, which is the host's signal that the completion was already
 * delivered, so no "finished [status: killed, held-expired]" notice arrives
 * for a command that never ran. A released command aborts that waiter first,
 * so its own completion still notifies like any other job.
 *
 * The plugin also formats promoted bash job notices consistently with kagari's
 * background-job wording.
 *
 * The compiled rules are also published as the `kagariAdmission` service, so a
 * kagari-owned probe that runs a command outside the bash tool applies the same
 * judgement the tool hook applies. Provider and consumer share one entry-local
 * isolation realm: a service published outside such a realm lands in the root
 * realm, and the agent-preset registry refuses to mount the whole preset.
 * @module plugins/admission
 */

import { type AdmissionVerdict, judgeInlineCode } from "dsh-shell-policy";
import type {
  AgentLike,
  Disposer,
  KagariContext,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";
import { clearHeldJob } from "../lib/held-jobs.ts";
import { requireService } from "../lib/host-services.ts";
import { isReviewChild } from "../lib/review-children.ts";
import { disposeAgentTier, resolvePromptTier } from "../lib/tier.ts";
import { recordJobStarted } from "../lib/turn-wait-state.ts";
import {
  DEFAULT_HELD_TTL_MS,
  type HeldRecord,
  heldCommandPreview,
  heldText,
  holdCommand,
  type JobBypassValue,
  MIN_BYPASS_REASON,
  promotedText,
} from "./held-jobs.ts";
import {
  type AdmissionPluginConfig,
  type AdmissionRuleConfig,
  type CommandEvaluateOptions,
  createCommandEvaluator,
} from "./rules.ts";

export type { AdmissionPluginConfig, AdmissionRuleConfig };

export const name = "kagari-admission";

export const inject = ["tools", "jobs", "shell", "shellEnv", "workingDirectory"];

export function apply(ctx: KagariContext, config: AdmissionPluginConfig = {}): void {
  const ttlMs =
    typeof config.heldTtlMs === "number" && config.heldTtlMs > 0
      ? config.heldTtlMs
      : DEFAULT_HELD_TTL_MS;
  const evaluateCommand = createCommandEvaluator(config);
  /** jobId -> held record. */
  const held = new Map<string, HeldRecord>();
  /** Agents that have seen at least one held job in this session (monotonic for KV-Cache stability). */
  const sawHeldAgent = new Set<string>();
  /** Per-agent `job_bypass` deny disposers lifted monotonically once a held job appears. */
  const bypassDisposers = new Map<string, Disposer>();
  /** Live agents tracked for `job_bypass` restriction sync and teardown. */
  const trackedAgents = new Map<string, AgentLike>();

  const tools = requireService(ctx.tools, name, "tools");
  const jobs = ctx.jobs;

  function shouldAllowJobBypass(agent: AgentLike): boolean {
    if (sawHeldAgent.has(agent.id)) return true;
    if (resolvePromptTier({ agent }) === "sidecar:inspector") {
      const parentId = agent.session?.header?.parentSession;
      return typeof parentId === "string" && parentId !== "" && sawHeldAgent.has(parentId);
    }
    return false;
  }

  function syncJobBypassVisibility(agent: AgentLike | undefined): void {
    if (agent === undefined || agent === null || typeof agent !== "object") return;
    const agentTools = agent.ctx?.tools;
    if (agentTools === undefined || typeof agentTools.restrict !== "function") return;
    if (shouldAllowJobBypass(agent)) {
      const dispose = bypassDisposers.get(agent.id);
      if (dispose !== undefined) {
        bypassDisposers.delete(agent.id);
        try {
          dispose();
        } catch {
          // Agent scope may already be closing.
        }
      }
      return;
    }
    if (bypassDisposers.has(agent.id)) return;
    try {
      const dispose = agentTools.restrict({ deny: ["job_bypass"] });
      if (typeof dispose === "function") bypassDisposers.set(agent.id, dispose);
    } catch {
      // Agent scope may be unavailable in minimal test fixtures.
    }
  }

  // A kagari-owned probe runs outside the bash tool, so the tool hook never
  // sees it; this service gives it the same rules and the same verdict.
  ctx.provide?.(
    "kagariAdmission",
    Object.freeze({
      /**
       * Judge one command against the admission rules.
       * @param command - the command line about to run.
       * @param options - optional execution context (`remoteHost` exempts local detach rules).
       * @returns matched verdict or `undefined`.
       */
      judge(command: string, options?: CommandEvaluateOptions): AdmissionVerdict | undefined {
        return evaluateCommand(command, options);
      },
    }),
  );

  ctx.effect?.(() => {
    const offCreated =
      typeof ctx.on === "function"
        ? ctx.on("agent/created", (rawPayload: unknown) => {
            const record =
              rawPayload !== null && rawPayload !== undefined && typeof rawPayload === "object"
                ? (rawPayload as { readonly agent?: AgentLike })
                : undefined;
            const agent =
              record?.agent !== undefined && typeof record.agent === "object"
                ? record.agent
                : rawPayload !== null &&
                    rawPayload !== undefined &&
                    typeof rawPayload === "object" &&
                    "id" in rawPayload
                  ? (rawPayload as AgentLike)
                  : undefined;
            if (agent === undefined || typeof agent.id !== "string") return;
            trackedAgents.set(agent.id, agent);
            syncJobBypassVisibility(agent);
          })
        : undefined;
    const offDisposed =
      typeof ctx.on === "function"
        ? ctx.on("agent/disposed", (rawPayload: unknown) => {
            const record =
              rawPayload !== null && rawPayload !== undefined && typeof rawPayload === "object"
                ? (rawPayload as { readonly agent?: AgentLike; readonly id?: unknown })
                : undefined;
            const disposedId =
              typeof record?.agent?.id === "string"
                ? record.agent.id
                : typeof record?.id === "string"
                  ? record.id
                  : undefined;
            const sessionId =
              typeof record?.agent?.session?.header?.id === "string"
                ? record.agent.session.header.id
                : undefined;
            if (disposedId !== undefined) {
              sawHeldAgent.delete(disposedId);
              trackedAgents.delete(disposedId);
              bypassDisposers.delete(disposedId);
              disposeAgentTier(disposedId);
              for (const [jobId, heldRecord] of [...held.entries()]) {
                if (heldRecord.owner !== disposedId) continue;
                held.delete(jobId);
                try {
                  heldRecord.cancel("agent-disposed");
                } catch {
                  heldRecord.abortSilence();
                }
              }
            }
            if (sessionId !== undefined && sessionId !== disposedId) {
              disposeAgentTier(sessionId);
            }
          })
        : undefined;
    return () => {
      offCreated?.();
      offDisposed?.();
      for (const [jobId, heldRecord] of [...held.entries()]) {
        held.delete(jobId);
        try {
          heldRecord.cancel("plugin-disposed");
        } catch {
          heldRecord.abortSilence();
        }
      }
      held.clear();
      for (const dispose of bypassDisposers.values()) {
        try {
          dispose();
        } catch {
          // Best-effort cleanup on plugin teardown.
        }
      }
      bypassDisposers.clear();
      trackedAgents.clear();
      sawHeldAgent.clear();
    };
  }, "kagari-admission.agent-lifecycle");

  ctx.effect?.(
    () =>
      typeof ctx.on === "function"
        ? ctx.on(
            "tools/pre-execute",
            async (rawExec: unknown, rawNext: unknown) => {
              const exec = rawExec as ToolExecLike;
              const next = rawNext as () => unknown;
              // Inspector Sidecars (`kagari-goal-review`) enforce strict read-only denial
              // themselves; never register held jobs for them ahead of goal-review.
              if (exec.agent !== undefined && isReviewChild(exec.agent.id)) return next();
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

              if (exec.agent === undefined) {
                return {
                  kind: "deny",
                  reason: "KAGARI_ADMISSION: a held command requires a calling agent",
                  info: { name: "KagariAdmissionError", code: "KAGARI_HELD" },
                };
              }
              const heldCommand = heldCommandPreview(command, code, language);
              try {
                const record = await holdCommand(
                  ctx,
                  name,
                  exec as ToolExecLike & { readonly agent: AgentLike },
                  heldCommand,
                  rule,
                  held,
                  ttlMs,
                );
                sawHeldAgent.add(exec.agent.id);
                syncJobBypassVisibility(exec.agent);
                for (const candidate of trackedAgents.values()) {
                  if (candidate.session?.header?.parentSession === exec.agent.id) {
                    syncJobBypassVisibility(candidate);
                  }
                }
                const reason = heldText(record);
                if (tools.supportsHeldDecision === true) {
                  return {
                    kind: "held",
                    content: [{ type: "text", text: reason }],
                    value: {
                      kind: "held",
                      jobId: record.jobId,
                      rule: record.rule.id,
                      reason: record.rule.reason,
                      ttlMs: record.ttlMs,
                      command: heldCommand,
                    },
                    meta: { kind: "held", jobId: record.jobId, rule: record.rule.id },
                  };
                }
                return {
                  kind: "deny",
                  reason,
                  info: { name: "KagariAdmissionError", code: "KAGARI_HELD", reason },
                };
              } catch (error) {
                const reason = `KAGARI_ADMISSION: could not register a held job: ${errorMessage(error)}`;
                return {
                  kind: "deny",
                  reason,
                  info: { name: "KagariAdmissionError", code: "KAGARI_HELD" },
                };
              }
            },
            { prepend: true },
          )
        : undefined,
    "kagari-admission.pre-execute",
  );

  ctx.effect?.(
    () =>
      typeof ctx.on === "function"
        ? ctx.on(
            "tools/post-execute",
            async (rawExec: unknown, rawResult: unknown, rawNext: unknown) => {
              const exec = rawExec as ToolExecLike;
              const result = rawResult as ToolResultLike;
              const next = rawNext as () => Promise<{
                readonly kind: string;
                readonly [key: string]: unknown;
              }>;
              const decision = await next();
              if (decision.kind !== "accept") return decision;
              if (exec.name !== "bash" && exec.name !== "pwsh") return decision;
              if (result.isError === true) return decision;
              const value = result.value as
                | { readonly kind?: string; readonly jobId?: string; readonly output?: string }
                | undefined;
              if (value?.kind !== "promoted" || typeof value.jobId !== "string") return decision;
              return {
                ...decision,
                kind: "accept",
                content: [
                  {
                    type: "text",
                    text: promotedText({ jobId: value.jobId, output: value.output }),
                  },
                ],
              };
            },
          )
        : undefined,
    "kagari-admission.post-execute",
  );

  tools.register<Record<string, unknown>, JobBypassValue>({
    name: "job_bypass",
    description: "Release a job held by kagari admission so its command executes.",
    parameters: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Held job id from the admission response." },
        // 中文：bypass 必须带理由。规则被 held 时唯一的把关就是这一步，写成反射的
        // 「放行一下」等于没有规则；理由会进结果与图示，成为可查的判断记录。
        reason: {
          type: "string",
          description:
            "Why this held command must run as written, and why the rule's suggested alternative does not work here. One sentence; it is recorded with the release.",
        },
      },
      required: ["job_id", "reason"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["accepted", "jobId"],
        properties: {
          accepted: { type: "boolean" },
          jobId: { type: "string" },
          reason: { type: "string" },
          justification: { type: "string" },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: value.accepted
            ? `job ${value.jobId} released: ${value.justification ?? ""}`.trimEnd()
            : (value.reason ?? `no held job ${value.jobId}`),
        },
      ],
      presentationMeta: (_args, value) => ({ accepted: value.accepted, jobId: value.jobId }),
    },
    presentCall(args) {
      const jobId = typeof args?.job_id === "string" ? args.job_id : "held job";
      return { card: "generic", title: `Release ${jobId}` };
    },
    presentResult(_args, result) {
      if (result.isError) return undefined;
      const accepted = result.meta?.accepted === true;
      return {
        card: "generic",
        title: accepted ? "Held job released" : "Held job not released",
        content: result.content,
      };
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      // A release is a judgement, not a keystroke: require the judgement to be
      // written down, and refuse the reflex that a one-word reason exposes.
      const justification = typeof args.reason === "string" ? args.reason.trim() : "";
      if (justification.length < MIN_BYPASS_REASON) {
        throw new Error(
          `job_bypass: "reason" must state why the held command must run (at least ${MIN_BYPASS_REASON} characters); a held rule exists so the release is a decision`,
        );
      }
      if (exec?.agent === undefined) {
        throw new Error("job_bypass: releasing a held job requires a calling agent");
      }
      const jobId =
        typeof args.job_id === "string"
          ? args.job_id
          : typeof args.job_id === "number"
            ? String(args.job_id)
            : "";
      const record = held.get(jobId);
      if (record === undefined) {
        return { accepted: false, jobId, reason: `no held job ${jobId}` };
      }
      if (record.owner !== exec.agent.id) {
        return {
          accepted: false,
          jobId,
          reason: `held job ${jobId} belongs to another session`,
        };
      }
      if (typeof ctx.jobs?.get === "function") {
        try {
          ctx.jobs.get(jobId, exec.agent.id);
        } catch (error) {
          return {
            accepted: false,
            jobId,
            reason: errorMessage(error),
          };
        }
      }
      if (record.heldByJobs) {
        try {
          // `release` is owner-fenced: an owned held job rejects a caller-less
          // release with "belongs to another session".
          jobs?.release?.(jobId, exec.agent.id);
        } catch (error) {
          return {
            accepted: false,
            jobId,
            reason: errorMessage(error),
          };
        }
      }
      held.delete(jobId);
      clearHeldJob(ctx.jobs, jobId);
      const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
      recordJobStarted(agents, exec.agent.id, Date.now());
      record.gate.resolve("bypass");
      return { accepted: true, jobId, justification };
    },
  });
}
