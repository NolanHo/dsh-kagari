/**
 * Completion-notice delivery, wake-budget tracking, settlement suppression,
 * and output-limit finalization for `kagari-jobs`.
 * @module plugins/jobs/settlement
 */

import type {
  AgentLike,
  Disposer,
  KagariContext,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { createNoticeMessage, deliverNotice } from "../lib/notice.ts";
import {
  boundSingleText,
  completionSummary,
  fitCompletionNotice,
  fitWithSuffix,
  inlineCompletionNotice,
  type JobReadBody,
  type JobReadSnapshot,
  type PublicJob,
  type RawJobRecord,
  rawSingleText,
  readBody,
  statusLine,
  type TextBlock,
} from "./format.ts";

export type CompletionDeliveryMode = "wakeup" | "quiet";

export interface JobSettlementEventLike {
  readonly type: string;
  readonly id?: string;
  readonly cause?: string;
  readonly awaited?: boolean;
  readonly job?: RawJobRecord;
}

export interface AgentInboxLike {
  readonly nextStep?: readonly { readonly source?: { readonly kind?: string } }[];
  remove?(messageId: string): void;
}

export interface JobOwnerAgentLike extends AgentLike {
  readonly inbox?: AgentInboxLike;
}

export interface JobRegistryForSettlement {
  list(owner: string | undefined): readonly RawJobRecord[];
  read(id: string, owner: string | undefined): JobReadSnapshot;
  events?: {
    subscribe(
      options: { readonly owners: string },
      listener: (event: JobSettlementEventLike) => void,
    ): Disposer;
  };
}

export interface SettlementOptions {
  readonly delivery: CompletionDeliveryMode;
  readonly wakeBudget: number | undefined;
  readonly inlineBytes: number;
  readonly onRemoved?: (jobId: string) => void;
}

interface PendingNotice {
  readonly owner: string;
  readonly messageId: string;
  readonly inline: boolean;
  readonly held?: string;
}

interface EventListenerOptions {
  readonly prepend?: boolean;
}

interface ExtendedEventContext {
  on(
    event: string,
    listener: (...args: unknown[]) => unknown,
    options?: EventListenerOptions,
  ): Disposer;
}

export interface SettlementCoordinator {
  beginReleasedRead(id: string): () => void;
  consumePendingNotice(id: string, body: JobReadBody): void;
  clearSuppressedSettlement(id: string): void;
  markKilledByModel(id: string): void;
  finalizeJobContent(exec: ToolExecLike, result: ToolResultLike): readonly TextBlock[] | undefined;
  attachListeners(): void;
}

function visibleOutputLimit(
  jobs: JobRegistryForSettlement,
  exec: ToolExecLike,
): number | undefined {
  if (exec.name !== "job_output" && exec.name !== "job_kill") return undefined;
  const jobId = exec.arguments?.job_id;
  if (typeof jobId !== "string" || jobId.length === 0) return undefined;
  try {
    return jobs.list(exec.agent?.id).find((job) => job.id === jobId)?.outputLimitBytes;
  } catch {
    return undefined;
  }
}

function lookupOwnerAgent(ctx: KagariContext, ownerId: string): JobOwnerAgentLike | undefined {
  const agents =
    typeof ctx.get === "function"
      ? (ctx.get("agents") as { get?(id: string): JobOwnerAgentLike | undefined } | undefined)
      : undefined;
  return agents?.get?.(ownerId);
}

/**
 * Create the per-plugin settlement coordinator managing completion notices,
 * wake budgets, deferred reads during user steer, and per-job byte caps.
 */
export function createSettlementCoordinator(
  ctx: KagariContext,
  jobs: JobRegistryForSettlement,
  options: SettlementOptions,
): SettlementCoordinator {
  const { delivery, wakeBudget, inlineBytes } = options;

  const spentWakes = new WeakMap<object, number>();
  const pending = new Map<string, PendingNotice>();
  const killedByModel = new Set<string>();
  const releasedReads = new Map<string, { pending: number }>();
  const suppressedSettlements = new Map<string, JobSettlementEventLike>();
  const outputLimits = new WeakMap<object, number>();

  const deliverSettlement = (event: JobSettlementEventLike): void => {
    const job = event.job;
    const ownerId = job?.owner;
    if (event.cause === "teardown" || job === undefined || ownerId === undefined) return;
    const owner = lookupOwnerAgent(ctx, ownerId);
    if (owner === undefined) return;
    const held =
      inlineBytes > 0 && (job.output?.total ?? 0) <= inlineBytes
        ? readBody(jobs.read(job.id, ownerId)).text
        : undefined;
    const inline = held === undefined ? undefined : inlineCompletionNotice(job, held, inlineBytes);
    const message = createNoticeMessage(
      "tool-jobs",
      inline ?? fitCompletionNotice(job),
      completionSummary(job),
    );
    pending.set(job.id, {
      owner: ownerId,
      messageId: message.id,
      inline: inline !== undefined,
      ...(held === undefined ? {} : { held }),
    });
    if (delivery === "wakeup") {
      if (wakeBudget === undefined) {
        deliverNotice(owner, message);
        return;
      }
      if (owner.status === "idle") {
        const spent = spentWakes.get(owner) ?? 0;
        if (spent < wakeBudget) {
          spentWakes.set(owner, spent + 1);
          deliverNotice(owner, message);
          return;
        }
      }
    }
    owner.inject?.(message);
  };

  const beginReleasedRead = (id: string): (() => void) => {
    const claim = releasedReads.get(id) ?? { pending: 0 };
    releasedReads.set(id, claim);
    claim.pending += 1;
    return () => {
      claim.pending -= 1;
      if (claim.pending !== 0) return;
      releasedReads.delete(id);
      const deferred = suppressedSettlements.get(id);
      if (deferred === undefined) return;
      suppressedSettlements.delete(id);
      deliverSettlement(deferred);
    };
  };

  const finalizeJobContent = (
    exec: ToolExecLike,
    result: ToolResultLike,
  ): readonly TextBlock[] | undefined => {
    const maxBytes = outputLimits.get(exec) ?? visibleOutputLimit(jobs, exec);
    outputLimits.delete(exec);
    if (maxBytes === undefined) return undefined;
    if (exec.name === "job_output" && !result.isError) {
      const text = rawSingleText(result.content);
      const value = result.value as { readonly job?: PublicJob } | undefined;
      if (text !== undefined && value?.job !== undefined) {
        const suffix = `\n${statusLine(value.job)}`;
        if (text.endsWith(suffix)) {
          const content = text.slice(0, -suffix.length);
          return [
            {
              type: "text",
              text: fitWithSuffix(content, suffix, maxBytes, "\n[output truncated]"),
            },
          ];
        }
      }
    }
    return boundSingleText(result.content, maxBytes);
  };

  const attachListeners = (): void => {
    if (typeof ctx.on === "function") {
      const eventsCtx = ctx as unknown as ExtendedEventContext;
      if (delivery === "wakeup" && wakeBudget !== undefined) {
        ctx.effect?.(
          () =>
            eventsCtx.on("agent/inbox/claimed", (rawPayload) => {
              const payload = rawPayload as {
                readonly agent?: object;
                readonly message?: { readonly source?: { readonly kind?: string } };
              };
              if (payload?.agent !== undefined && payload?.message?.source?.kind === "user") {
                spentWakes.delete(payload.agent);
              }
            }),
          "kagari-jobs.claimed",
        );
      }
      ctx.effect?.(
        () =>
          eventsCtx.on("session/event", (rawSession, rawEvent) => {
            const session = rawSession as { readonly id?: string } | undefined;
            const event = rawEvent as
              | {
                  readonly type?: string;
                  readonly data?: {
                    readonly id?: string;
                    readonly source?: { readonly kind?: string };
                  };
                }
              | undefined;
            if (event?.type !== "user/message" || event?.data?.source?.kind !== "tool-jobs") return;
            for (const [id, notice] of pending) {
              if (notice.messageId !== event.data.id || notice.owner !== session?.id) continue;
              if (notice.inline || notice.held === undefined) pending.delete(id);
            }
          }),
        "kagari-jobs.session-event",
      );
      ctx.effect?.(
        () =>
          eventsCtx.on(
            "tools/pre-execute",
            (rawExec, rawNext) => {
              const exec = rawExec as ToolExecLike;
              const next = rawNext as () => unknown;
              const maxBytes = visibleOutputLimit(jobs, exec);
              if (maxBytes !== undefined) outputLimits.set(exec, maxBytes);
              return next();
            },
            { prepend: true },
          ),
        "kagari-jobs.pre-execute",
      );
    }

    const jobEvents = jobs.events;
    if (typeof jobEvents?.subscribe === "function") {
      const subscribe = (): Disposer =>
        jobEvents.subscribe({ owners: "scope" }, (event) => {
          const jobId = event.job?.id;
          if (event.type === "removed") {
            if (jobId !== undefined) {
              killedByModel.delete(jobId);
              pending.delete(jobId);
              options.onRemoved?.(jobId);
            }
            return;
          }
          if (event.type !== "settled" || jobId === undefined) return;
          if (killedByModel.delete(jobId) || event.awaited) return;
          if (releasedReads.has(jobId)) {
            suppressedSettlements.set(jobId, event);
            return;
          }
          deliverSettlement(event);
        });
      if (typeof ctx.effect === "function") ctx.effect(subscribe, "kagari-jobs.events");
      else subscribe();
    }
  };

  return {
    beginReleasedRead,
    consumePendingNotice(id: string, body: JobReadBody): void {
      const notice = pending.get(id);
      if (notice === undefined) return;
      pending.delete(id);
      lookupOwnerAgent(ctx, notice.owner)?.inbox?.remove?.(notice.messageId);
      body.text = `${notice.held ?? ""}${body.text}`;
    },
    clearSuppressedSettlement(id: string): void {
      suppressedSettlements.delete(id);
    },
    markKilledByModel(id: string): void {
      killedByModel.add(id);
    },
    finalizeJobContent,
    attachListeners,
  };
}
