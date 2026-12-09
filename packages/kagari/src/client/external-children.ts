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
  SessionProjectionLike,
  SubagentCatalogEntry,
  TranslateFn,
} from "./types.ts";

export type ExternalChildState = "running" | "idle" | "unknown";

const BADGE_ATTR = "data-kagari-child-state";
const REPORTED_MAX = 500;
const SUBAGENT_SELECTOR = '[data-subagent-panel], [role="treeitem"]';

function normalizeLabel(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function activeUiSessionId(context: ClientContext): string | undefined {
  const snapshot = resolveUiSession(context)?.adapter?.current?.getSnapshot?.();
  if (typeof snapshot?.key === "string" && snapshot.key.length > 0) {
    return snapshot.key;
  }
  const propId = snapshot?.props?.sessionId;
  return typeof propId === "string" && propId.length > 0 ? propId : undefined;
}

function uniqueDocumentSessionId(doc: Document | undefined): string | undefined {
  if (typeof doc?.querySelectorAll !== "function") return undefined;
  const containers = doc.querySelectorAll("[data-conversation-session]");
  const ids = new Set<string>();
  for (const container of containers) {
    const id = container.getAttribute?.("data-conversation-session");
    if (typeof id === "string" && id.length > 0) ids.add(id);
    if (ids.size > 1) return undefined;
  }
  if (ids.size === 1) {
    const [only] = ids;
    return only;
  }
  return undefined;
}

function owningSessionId(
  doc: Document | undefined,
  context: ClientContext,
  row: Element,
): string | undefined {
  if (typeof row.closest === "function") {
    const id = row
      .closest("[data-conversation-session]")
      ?.getAttribute?.("data-conversation-session");
    if (typeof id === "string" && id.length > 0) return id;
  }
  // DSH renders `[data-subagent-panel]` in a `document.body` portal, outside
  // `[data-conversation-session]`. Resolve via `uiSession`'s active binding
  // first, then fall back to a unique `[data-conversation-session]` on the page.
  const uiActive = activeUiSessionId(context);
  if (uiActive !== undefined) return uiActive;
  return uniqueDocumentSessionId(doc);
}

function collectScopedProjections(
  doc: Document | undefined,
  context: ClientContext,
  row: Element,
  projections: Readonly<Record<string, SessionProjectionLike | undefined>>,
): readonly SessionProjectionLike[] {
  const sessionId = owningSessionId(doc, context, row);
  if (sessionId === undefined) {
    return Object.values(projections).filter(
      (entry): entry is SessionProjectionLike => entry !== undefined,
    );
  }
  const scoped: SessionProjectionLike[] = [];
  const visited = new Set<string>();
  const queue = [sessionId];
  while (queue.length > 0) {
    const currentId = queue.shift();
    if (currentId === undefined || visited.has(currentId)) continue;
    visited.add(currentId);
    const projection = projections[currentId];
    if (projection === undefined) continue;
    scoped.push(projection);
    for (const child of projection.values?.subagentCatalog ?? []) {
      if (typeof child.id === "string" && !visited.has(child.id)) {
        queue.push(child.id);
      }
    }
  }
  return scoped;
}

/**
 * Match a treeitem's `aria-label` against external subagent entries using
 * exact or space-delimited normalized prefix matching (so trailing metrics like
 * `"3m"` still match while loose substrings like `"agent-1"` never collide with
 * `"agent-14"`).
 */
function findMatchingExternalChild(
  doc: Document | undefined,
  context: ClientContext,
  row: Element,
  rawLabel: string,
  projections: Readonly<Record<string, SessionProjectionLike | undefined>>,
): SubagentCatalogEntry | undefined {
  const label = normalizeLabel(rawLabel);
  if (label === "") return undefined;
  let best: SubagentCatalogEntry | undefined;
  let bestRank = 0;
  let bestLength = -1;

  for (const projection of collectScopedProjections(doc, context, row, projections)) {
    for (const candidate of projection.values?.subagentCatalog ?? []) {
      if (candidate.mode !== "external" || typeof candidate.label !== "string") continue;
      const candLabel = normalizeLabel(candidate.label);
      if (candLabel === "") continue;
      const candName = typeof candidate.name === "string" ? normalizeLabel(candidate.name) : "";
      const base =
        candName !== "" && candName !== candLabel ? `${candLabel} ${candName}` : candLabel;

      let rank = 0;
      if (label === base) {
        rank = 2;
      } else if (label.startsWith(`${base} `)) {
        rank = 1;
      } else {
        continue;
      }
      if (rank > bestRank || (rank === bestRank && base.length > bestLength)) {
        best = candidate;
        bestRank = rank;
        bestLength = base.length;
      }
    }
  }
  return best;
}

function isSelfBadgeNode(node: Node): boolean {
  return (
    node.nodeType === 1 &&
    typeof (node as Element).hasAttribute === "function" &&
    (node as Element).hasAttribute(BADGE_ATTR)
  );
}

function isRelevantSubagentMutation(mutation: MutationRecord): boolean {
  const target = mutation.target as Element | null;
  if (
    target !== null &&
    target.nodeType === 1 &&
    typeof target.hasAttribute === "function" &&
    target.hasAttribute(BADGE_ATTR)
  ) {
    return false;
  }
  const changedNodes: Node[] = [];
  for (const node of mutation.addedNodes) changedNodes.push(node);
  for (const node of mutation.removedNodes) changedNodes.push(node);
  if (changedNodes.length > 0 && changedNodes.every(isSelfBadgeNode)) {
    return false;
  }
  if (
    target !== null &&
    target.nodeType === 1 &&
    typeof target.closest === "function" &&
    target.closest("[data-subagent-panel]") !== null
  ) {
    return true;
  }
  return changedNodes.some((node) => {
    if (node.nodeType !== 1) return false;
    const el = node as Element;
    if (typeof el.hasAttribute === "function" && el.hasAttribute(BADGE_ATTR)) return false;
    return (
      (typeof el.matches === "function" && el.matches(SUBAGENT_SELECTOR)) ||
      (typeof el.querySelector === "function" && el.querySelector(SUBAGENT_SELECTOR) !== null)
    );
  });
}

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
  if (doc.body === null || doc.body === undefined) return () => {};
  const reported = new Set<string>();

  function recordReported(id: string): boolean {
    if (reported.has(id)) {
      reported.delete(id);
      reported.add(id);
      return false;
    }
    reported.add(id);
    while (reported.size > REPORTED_MAX) {
      const oldest = reported.values().next();
      if (oldest.done === true) break;
      reported.delete(oldest.value);
    }
    return true;
  }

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
      const entry = findMatchingExternalChild(doc, context, row, label, projections);
      if (entry === undefined) continue;
      const state = externalChildRunning(context, entry.id);
      if (state !== "running") {
        syncBadge(row, false);
        if (state === "unknown" && recordReported(entry.id)) {
          console.debug(
            `kagari child state: ${entry.id} (${entry.label ?? ""}) is ${state}; no badge`,
          );
        }
        continue;
      }
      syncBadge(row, true);
    }
  }

  let disposed = false;
  let scheduled = false;
  let rafId: number | undefined;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const schedule = (): void => {
    if (scheduled || disposed) return;
    scheduled = true;
    const run = (): void => {
      scheduled = false;
      rafId = undefined;
      timerId = undefined;
      if (disposed) return;
      try {
        paint();
      } catch (error) {
        console.warn(`kagari child state: ${String(error)}`);
      }
    };
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(run);
      if (scheduled) rafId = id;
    } else {
      const id = setTimeout(run, 0);
      if (scheduled) timerId = id;
    }
  };

  const observer = new MutationObserver((mutations) => {
    if (mutations.some(isRelevantSubagentMutation)) schedule();
  });
  observer.observe(doc.body, { childList: true, subtree: true });
  const uiSession = resolveUiSession(context);
  const disposeStatus = uiSession?.sessionStatus?.subscribe?.(schedule);
  const disposeCurrent = uiSession?.adapter?.current?.subscribe?.(schedule);
  const disposeList = context.sessions?.list?.subscribe?.(schedule);
  schedule();
  return () => {
    disposed = true;
    observer.disconnect();
    if (rafId !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = undefined;
    if (timerId !== undefined) {
      clearTimeout(timerId);
      timerId = undefined;
    }
    scheduled = false;
    disposeStatus?.();
    disposeCurrent?.();
    disposeList?.();
    reported.clear();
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
      const entry = findMatchingExternalChild(doc, context, row, label, projections);
      if (entry === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      resolveUiWorkspace(context)?.openSession?.(entry.id);
    } catch (error) {
      console.warn(`kagari external child link: ${String(error)}`);
    }
  };
  doc.addEventListener("click", open, true);
  return () => doc.removeEventListener("click", open, true);
}
