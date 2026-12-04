/**
 * Identity registry for Inspector Sidecar children (currently `kagari-goal-review`,
 * extensible to future read-only oversight sidecars).
 * @module plugins/lib/review-children
 */

export type ReviewAction = "pause" | "complete";

export interface InspectorRecord {
  readonly action: ReviewAction;
  toolCalls: number;
}

const reviewing = new Map<string, InspectorRecord>();

export function markReviewChild(childId: string, action: ReviewAction = "complete"): void {
  if (typeof childId === "string" && childId !== "") {
    reviewing.set(childId, { action, toolCalls: 0 });
  }
}

export function clearReviewChild(childId: string): void {
  reviewing.delete(childId);
}

export function isReviewChild(childId: unknown): boolean {
  return typeof childId === "string" && reviewing.has(childId);
}

export function reviewChildAction(childId: unknown): ReviewAction | undefined {
  return typeof childId === "string" ? reviewing.get(childId)?.action : undefined;
}

export function incrementReviewToolCalls(childId: unknown): number {
  if (typeof childId !== "string") return 0;
  const record = reviewing.get(childId);
  if (record === undefined) return 0;
  record.toolCalls += 1;
  return record.toolCalls;
}
