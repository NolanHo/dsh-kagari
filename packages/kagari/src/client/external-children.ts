/**
 * Decorators for external (AgentPort) child rows in the Host's subagent panel:
 * live "running" state badges and click-to-open Session navigation.
 * @module client/external-children
 */

import type {
  ClientContext,
  ClientDisposer,
  ClientUiSessionService,
  ClientUiWorkspaceService,
  TranslateFn,
} from "./types.ts";

export type ExternalChildState = "running" | "idle" | "unknown";

const BADGE_ATTR = "data-kagari-child-state";

function resolveUiSession(context: ClientContext): ClientUiSessionService | undefined {
  return context.uiSession ?? (context.get?.("uiSession") as ClientUiSessionService | undefined);
}

function resolveUiWorkspace(context: ClientContext): ClientUiWorkspaceService | undefined {
  return (
    context.uiWorkspace ?? (context.get?.("uiWorkspace") as ClientUiWorkspaceService | undefined)
  );
}

/**
 * Whether an external child is running right now, or `unknown`.
 *
 * Mirrors upstream `SubagentHeaderLineage`: check the live `uiSession.sessionStatus`
 * map first (fed directly by `api-session/status` for all Sessions, including
 * subagents excluded from `sessions.list` when `includeSubagents: false`), then
 * fall back to `sessions.list.byId[childId]?.running`.
 */
export function externalChildRunning(context: ClientContext, childId: string): ExternalChildState {
  try {
    const liveStatus = resolveUiSession(context)?.sessionStatus?.getSnapshot?.()?.get(childId);
    if (typeof liveStatus?.running === "boolean") {
      return liveStatus.running ? "running" : "idle";
    }
    const summary = (context.sessions?.list?.getSnapshot?.()?.byId ?? {})[childId];
    if (summary === undefined) return "unknown";
    return summary.running === true ? "running" : "idle";
  } catch {
    return "unknown";
  }
}

/**
 * Badge the running external children in the Host's subagent list.
 *
 * Watches both DOM mutations (the list is a mounted portal) and live status
 * stores (`uiSession.sessionStatus` + `sessions.list`) so badges appear and
 * disappear dynamically as external children start and settle.
 */
export function installExternalChildStates(
  doc: Document,
  context: ClientContext,
  t: TranslateFn,
): ClientDisposer {
  if (typeof doc?.querySelectorAll !== "function") return () => {};
  const reported = new Set<string>();

  function syncBadge(row: Element, running: boolean): void {
    const existing = row.querySelector?.(`[${BADGE_ATTR}]`) ?? null;
    if (!running) {
      existing?.remove?.();
      return;
    }
    const text = `● ${t("running")}`;
    if (existing !== null) {
      if (existing.textContent !== text) existing.textContent = text;
      return;
    }
    const badge = doc.createElement("span");
    badge.setAttribute(BADGE_ATTR, "running");
    badge.textContent = text;
    row.appendChild(badge);
  }

  function paint(): void {
    if (disposed) return;
    const rows = doc.querySelectorAll('[data-subagent-panel] [role="treeitem"]');
    if (rows.length === 0) return;
    const projections = context.sessions?.list?.getSnapshot?.()?.projectionsBySession ?? {};
    for (const row of rows) {
      const label = row.getAttribute("aria-label") ?? "";
      if (label === "") continue;
      for (const projection of Object.values(projections)) {
        const entry = (projection?.values?.subagentCatalog ?? []).find(
          (candidate) =>
            candidate.mode === "external" &&
            typeof candidate.label === "string" &&
            label.includes(candidate.label) &&
            (candidate.name === undefined || label.includes(candidate.name)),
        );
        if (entry === undefined) continue;
        const state = externalChildRunning(context, entry.id);
        if (state !== "running") {
          syncBadge(row, false);
          if (state === "unknown" && !reported.has(entry.id)) {
            reported.add(entry.id);
            console.debug(
              `kagari child state: ${entry.id} (${entry.label ?? ""}) is ${state}; no badge`,
            );
          }
          break;
        }
        syncBadge(row, true);
        break;
      }
    }
  }

  let disposed = false;
  const scheduled = { pending: false };
  const schedule = (): void => {
    if (scheduled.pending || disposed) return;
    scheduled.pending = true;
    const run = (): void => {
      scheduled.pending = false;
      if (disposed) return;
      try {
        paint();
      } catch (error) {
        console.warn(`kagari child state: ${String(error)}`);
      }
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 0);
  };

  const observer = new MutationObserver(schedule);
  observer.observe(doc.body, { childList: true, subtree: true });
  const disposeStatus = resolveUiSession(context)?.sessionStatus?.subscribe?.(schedule);
  const disposeList = context.sessions?.list?.subscribe?.(schedule);
  schedule();
  return () => {
    disposed = true;
    observer.disconnect();
    disposeStatus?.();
    disposeList?.();
    try {
      for (const badge of doc.querySelectorAll(`[${BADGE_ATTR}]`)) {
        badge.remove?.();
      }
    } catch {
      // Document may already be tearing down.
    }
  };
}

/**
 * Open an external child's Session from the Host's subagent list.
 *
 * AgentPort children are recorded as `mode: "external"` in the parent's
 * catalog, and the Host's row refuses the click for that mode. Their
 * Session is real and persisted (the bridge appends every turn to it), so
 * the only missing piece is a way in: this decorator opens the child when a
 * disabled row names one of them.
 */
export function installExternalChildLinks(doc: Document, context: ClientContext): ClientDisposer {
  // A Host without a real document (tests, headless shells) keeps the list
  // exactly as it renders today.
  if (typeof doc?.addEventListener !== "function") return () => {};
  const open = (event: Event): void => {
    try {
      const target = event.target as { closest?: (selector: string) => Element | null } | null;
      const row = target?.closest?.('[role="treeitem"][aria-disabled="true"]');
      if (row === null || row === undefined) return;
      const label = row.getAttribute("aria-label") ?? "";
      if (label === "") return;
      const snapshot = context.sessions?.list?.getSnapshot?.();
      const projections = snapshot?.projectionsBySession ?? {};
      for (const projection of Object.values(projections)) {
        for (const entry of projection?.values?.subagentCatalog ?? []) {
          if (entry.mode !== "external") continue;
          const text = entry.label ?? "";
          if (text === "" || !label.includes(text)) continue;
          if (entry.name !== undefined && !label.includes(entry.name)) continue;
          event.preventDefault();
          event.stopPropagation();
          resolveUiWorkspace(context)?.openSession?.(entry.id);
          return;
        }
      }
    } catch (error) {
      console.warn(`kagari external child link: ${String(error)}`);
    }
  };
  doc.addEventListener("click", open, true);
  return () => doc.removeEventListener("click", open, true);
}
