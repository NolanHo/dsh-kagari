/**
 * Soft brief audit shared by spawn, read, and list.
 * @module plugins/lib/brief
 */
import { unwrapService } from "./cordis-identity.ts";

export type BriefSectionKey = "goal" | "acceptance" | "constraints" | "scope" | "interaction";
export type BriefAudit = Record<BriefSectionKey, boolean>;

const SECTIONS: readonly (readonly [BriefSectionKey, RegExp])[] = [
  ["goal", /\bGLOBAL\s+GOAL\s*:/i],
  ["acceptance", /\bACCEPTANCE\s*:/i],
  ["constraints", /\bCONSTRAINTS?\s*:/i],
  ["scope", /\bSCOPE\s*:/i],
  ["interaction", /\bINTERACTION\s*:/i],
];

/** Maximum entries retained per bucket to avoid unbounded memory growth. */
const MAX_BRIEFS_PER_BUCKET = 2_000;

export const INTERACTION_GUIDANCE =
  "on ambiguity, a conflict with the GLOBAL GOAL, or a needed scope expansion," +
  "\n  report `QUESTION:` or `CONFLICT:` to the parent with `send_message` and wait for its reply;" +
  "\n  never guess silently or widen the scope";

const scopedBriefs = new WeakMap<object, Map<string, BriefAudit>>();
const fallbackBriefs = new Map<string, BriefAudit>();

function bucketFor(scope?: unknown): Map<string, BriefAudit> {
  const key = unwrapService(scope);
  if (key === undefined) return fallbackBriefs;
  let map = scopedBriefs.get(key);
  if (map === undefined) {
    map = new Map();
    scopedBriefs.set(key, map);
  }
  return map;
}

/** Extract heading presence from a spawn message. */
export function briefAudit(text: unknown): BriefAudit {
  const source = typeof text === "string" ? text : "";
  const audit: BriefAudit = {
    goal: false,
    acceptance: false,
    constraints: false,
    scope: false,
    interaction: false,
  };
  for (const [key, pattern] of SECTIONS) audit[key] = pattern.test(source);
  return audit;
}

/** Remember the audit for a child's first message. */
export function setBrief(childId: string, audit: BriefAudit | undefined, scope?: unknown): void {
  if (typeof childId !== "string" || audit === undefined) return;
  const map = bucketFor(scope);
  if (map.size >= MAX_BRIEFS_PER_BUCKET && !map.has(childId)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(childId, audit);
}

/** Latest audit for a child, if any. */
export function getBrief(childId: string, scope?: unknown): BriefAudit | undefined {
  return bucketFor(scope).get(childId);
}

/** Forget a child's audit on disposal. */
export function clearBrief(childId: string, scope?: unknown): void {
  bucketFor(scope).delete(childId);
}
