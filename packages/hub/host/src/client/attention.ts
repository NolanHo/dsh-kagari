/**
 * Session attention: what the shell already knows about Sessions that want the
 * human, derived from the native status projection rather than re-detected
 * here. The hub never settles these — it shows them and navigates.
 *
 * Only top-level Sessions count: a subagent child has its own Session, and the
 * human does not want its row in the inbox (the parent reports the outcome).
 *
 * @module dsh-hub/client/attention
 */

import { formatHubMessage, type HubTranslate } from "./i18n.ts";

/** One Session's status as the shell publishes it (structural subset). */
export interface SessionStatusLike {
  readonly running?: boolean | undefined;
  readonly pendingInteraction?:
    | { readonly key: string; readonly kind: string; readonly sessionId: string }
    | undefined;
  readonly completionUnread?: boolean | undefined;
}

/** One Session list row as the shell publishes it (structural subset of `SessionSummary`). */
export interface SessionRowLike {
  readonly sessionId?: string;
  readonly parentSessionId?: string;
  readonly origin?: "subagent";
  readonly cwd?: string;
}

/** The shell's Session list state (structural subset of `SessionListState`). */
export interface SessionListLike {
  readonly ids?: readonly string[];
  readonly byId?: Readonly<Record<string, SessionRowLike | undefined>>;
}

/** One row the hub renders in its attention section. */
export interface AttentionRow {
  /** Session the row belongs to. */
  readonly sessionId: string;
  /** `approval` / `question` / `plan-review` from the domain, or `completed`. */
  readonly kind: string;
  /** Workspace folder name, or a short id when the row carries no cwd. */
  readonly title: string;
  /** True for a finished-but-unviewed Session. */
  readonly completion: boolean;
}

/** Order of interaction kinds in the list; unknown kinds sort after them. */
const KIND_ORDER = ["approval", "question", "plan-review"] as const;

/**
 * Whether one Session row is a subagent child rather than a top-level Session.
 * @param row - the list row, when present.
 * @param sessionId - the identity the status map used.
 * @returns true when the row is a child Session.
 */
export function isChildSession(row: SessionRowLike | undefined, sessionId: string): boolean {
  if (row === undefined) return false;
  if (row.origin === "subagent") return true;
  if (row.parentSessionId !== undefined && row.parentSessionId !== sessionId) return true;
  return false;
}

/**
 * Derive the attention rows from the shell's status map.
 * @param statuses - Session status by id.
 * @param sessions - the shell's Session list, for titles and the child filter.
 * @returns pending interactions first (by kind precedence), then unread completions.
 */
export function deriveAttention(
  statuses: ReadonlyMap<string, SessionStatusLike> | undefined,
  sessions: SessionListLike | undefined,
): AttentionRow[] {
  if (statuses === undefined) return [];
  const rows: AttentionRow[] = [];
  for (const [sessionId, status] of statuses) {
    const row = sessions?.byId?.[sessionId];
    if (isChildSession(row, sessionId)) continue;
    const title = titleOf(sessionId, row);
    if (status.pendingInteraction !== undefined) {
      rows.push({ sessionId, kind: status.pendingInteraction.kind, title, completion: false });
      continue;
    }
    if (status.completionUnread === true) {
      rows.push({ sessionId, kind: "completed", title, completion: true });
    }
  }
  const rank = (row: AttentionRow): number => {
    const index = (KIND_ORDER as readonly string[]).indexOf(row.kind);
    return index === -1 ? KIND_ORDER.length : index;
  };
  rows.sort(
    (left, right) =>
      Number(left.completion) - Number(right.completion) ||
      rank(left) - rank(right) ||
      left.title.localeCompare(right.title),
  );
  return rows;
}

/**
 * Human label for an attention kind.
 * @param kind - domain interaction kind or `"completed"`.
 * @param t - optional translator; defaults to the built-in `zh` dictionary.
 * @returns localized label, or `kind` verbatim for unknown kinds.
 */
export function attentionLabel(kind: string, t?: HubTranslate): string {
  const resolve: HubTranslate = t ?? ((key, params) => formatHubMessage("zh", key, params));
  switch (kind) {
    case "approval":
      return resolve("attentionApproval");
    case "question":
      return resolve("attentionQuestion");
    case "plan-review":
      return resolve("attentionPlanReview");
    case "completed":
      return resolve("attentionCompleted");
    default:
      return kind;
  }
}

/** The entry facts {@link filterAttention} reads. */
export interface LinkedEntryLike {
  readonly status: string;
  /** Host sequence: strictly increasing per stored entry, unlike a clock. */
  readonly seq?: number;
  /** Host mutation sequence: advances when an existing entry is updated (e.g. re-marked unread). */
  readonly updatedSeq?: number;
  readonly link?: { readonly sessionId?: string; readonly url?: string };
}

/**
 * Sessions that still carry an unread entry, with a token that changes whenever
 * another one arrives or an existing entry is re-marked unread.
 *
 * A Session the human is reading keeps its entries settled; a turn that ends
 * while it is on screen must not raise a reminder for content already in front
 * of them. The caller restricts this to Sessions the main view actually holds —
 * being *listed* is not being read.
 *
 * The token is the highest host `updatedSeq` (falling back to `seq`) among that
 * Session's unread entries. It exists so a watcher that is already mounted and
 * already acking can notice that *another* entry turned up or an older entry
 * became unread again: a plain "has anything unread" flag would stay true and
 * the effect would never run again. Sequence numbers and not `updatedAt`,
 * because a clock stamp can repeat within one millisecond and two entries
 * landing then would look like no change at all.
 * @param items - the mirrored entries.
 * @returns Session identity → highest unread sequence number.
 */
export function pendingSessions(items: Iterable<LinkedEntryLike>): Map<string, number> {
  const pending = new Map<string, number>();
  for (const item of items) {
    if (item.status !== "unread") continue;
    const sessionId = item.link?.sessionId;
    if (sessionId === undefined) continue;
    const stamp = item.updatedSeq ?? item.seq ?? 0;
    const seen = pending.get(sessionId);
    if (seen === undefined || stamp > seen) pending.set(sessionId, stamp);
  }
  return pending;
}

/**
 * Drop the live attention rows the durable list already speaks for.
 *
 * A finished turn is reported twice: once by the shell's native status
 * projection (immediate, transient) and once by the hub entry the session
 * producer stores (durable, with its own read state). The durable row is the
 * one that waits for the Session to be idle, so it is the only completion
 * signal the panel shows — rendering the native row as well would put a
 * "跑完了" line in front of the human the moment a turn ends, which is exactly
 * the reminder the settle window exists to avoid.
 *
 * An interaction (approval / question / plan review) is different: it is a
 * question waiting right now, so it is shown as soon as the shell reports it,
 * and only hidden once an entry that is still unread carries the same Session.
 * @param rows - attention rows derived from the shell's status map.
 * @param items - the mirrored entries.
 * @returns the rows still worth rendering.
 */
export function filterAttention(
  rows: readonly AttentionRow[],
  items: Iterable<LinkedEntryLike>,
): AttentionRow[] {
  const unread = new Set<string>();
  for (const item of items) {
    if (item.status !== "unread") continue;
    const sessionId = item.link?.sessionId;
    if (sessionId !== undefined) unread.add(sessionId);
  }
  return rows.filter((row) => !row.completion && !unread.has(row.sessionId));
}

function titleOf(sessionId: string, row: SessionRowLike | undefined): string {
  const cwd = row?.cwd;
  if (cwd !== undefined && cwd !== "") {
    const parts = cwd.replace(/\/+$/, "").split("/");
    const last = parts[parts.length - 1];
    if (last !== undefined && last !== "") return last;
  }
  return sessionId.length > 8 ? `${sessionId.slice(0, 8)}…` : sessionId;
}
