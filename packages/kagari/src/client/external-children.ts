/**
 * Decorators for external (AgentPort) child rows in the Host's subagent panel:
 * live "running" state badges and click-to-open Session navigation.
 * @module client/external-children
 */

import type { ClientContext, ClientDisposer, TranslateFn } from "./types.ts";

export type ExternalChildState = "running" | "idle" | "unknown";

/**
 * Whether an external child is running right now, or `unknown`.
 *
 * The Host already computes this for every catalog row — `activity` reads
 * `running` from the child Session's summary — and then discards it for
 * `mode: "external"` at render time, so an AgentPort child at work looks
 * exactly like one that finished. `byId` is that same summary map, read
 * directly here.
 *
 * A child whose Session the client has not listed answers `unknown` and
 * gets no badge: a wrong "running" is worse than a missing one. The
 * lifecycle bus (`subagent/start`, `subagent/end`) is no help — it is
 * in-process and never reaches the session log the client reads.
 */
export function externalChildRunning(context: ClientContext, childId: string): ExternalChildState {
  try {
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
 * A MutationObserver, because the list is a portal the Host mounts and
 * unmounts: there is no stable element to hook and no event to subscribe
 * to. Rows are matched to catalog entries by `aria-label`, which the Host
 * builds from the label and the child name, so the same row keeps its
 * badge across re-renders and nothing else on the page is touched.
 */
export function installExternalChildStates(
  doc: Document,
  context: ClientContext,
  t: TranslateFn,
): ClientDisposer {
  if (typeof doc?.querySelectorAll !== "function") return () => {};
  const painted = new WeakSet<Element>();
  const reported = new Set<string>();

  function paint(): void {
    const rows = doc.querySelectorAll('[data-subagent-panel] [role="treeitem"]');
    for (const row of rows) {
      if (painted.has(row)) continue;
      const label = row.getAttribute("aria-label") ?? "";
      if (label === "") continue;
      const projections = context.sessions?.list?.getSnapshot?.()?.projectionsBySession ?? {};
      for (const projection of Object.values(projections)) {
        const entry = (projection?.values?.subagentCatalog ?? []).find(
          (candidate) =>
            candidate.mode === "external" &&
            typeof candidate.label === "string" &&
            label.includes(candidate.label) &&
            (candidate.name === undefined || label.includes(candidate.name)),
        );
        if (entry === undefined) continue;
        painted.add(row);
        const state = externalChildRunning(context, entry.id);
        if (state !== "running") {
          // 中文：client 还没列到这个子会话时只留一条 debug，方便一次问清
          // 「是没加载，还是宿主没给数据」，不污染控制台。
          if (!reported.has(entry.id)) {
            reported.add(entry.id);
            console.debug(
              `kagari child state: ${entry.id} (${entry.label ?? ""}) is ${state}; no badge`,
            );
          }
          break;
        }
        const badge = doc.createElement("span");
        badge.setAttribute("data-kagari-child-state", "running");
        badge.textContent = `● ${t("running")}`;
        row.appendChild(badge);
        break;
      }
    }
  }

  const scheduled = { pending: false };
  const schedule = (): void => {
    if (scheduled.pending) return;
    scheduled.pending = true;
    const run = (): void => {
      scheduled.pending = false;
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
  schedule();
  return () => observer.disconnect();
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
          context.uiWorkspace?.openSession?.(entry.id);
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
