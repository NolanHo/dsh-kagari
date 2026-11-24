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

/** Human label for an attention kind. */
export function attentionLabel(kind: string): string {
  switch (kind) {
    case "approval":
      return "等待审批";
    case "question":
      return "等待回答";
    case "plan-review":
      return "计划待审";
    case "completed":
      return "跑完了，还没看";
    default:
      return kind;
  }
}

/** The entry facts {@link filterAttention} reads. */
export interface LinkedEntryLike {
  readonly status: string;
  /** Host sequence: strictly increasing per stored entry, unlike a clock. */
  readonly seq?: number;
  readonly link?: { readonly sessionId?: string; readonly url?: string };
}

/**
 * Sessions that still carry an unread entry, with a token that changes whenever
 * another one arrives.
 *
 * A Session the human is reading keeps its entries settled; a turn that ends
 * while it is on screen must not raise a reminder for content already in front
 * of them. The caller restricts this to Sessions the main view actually holds —
 * being *listed* is not being read.
 *
 * The token is the highest host `seq` among that Session's unread entries. It
 * exists so a watcher that is already mounted and already acking can notice
 * that *another* entry turned up: a plain "has anything unread" flag would stay
 * true and the effect would never run again. `seq` and not `updatedAt`, because
 * a clock stamp can repeat within one millisecond and two entries landing then
 * would look like no change at all.
 * @param items - the mirrored entries.
 * @returns Session identity → highest unread sequence number.
 */
export function pendingSessions(items: Iterable<LinkedEntryLike>): Map<string, number> {
  const pending = new Map<string, number>();
  for (const item of items) {
    if (item.status !== "unread") continue;
    const sessionId = item.link?.sessionId;
    if (sessionId === undefined) continue;
    const stamp = item.seq ?? 0;
    const seen = pending.get(sessionId);
    if (seen === undefined || stamp > seen) pending.set(sessionId, stamp);
  }
  return pending;
}

/**
 * Drop the live attention rows a durable entry already speaks for.
 *
 * A finished turn is reported twice: once by the shell's native status
 * projection (transient) and once by the hub entry the session producer stores
 * (durable, with its own read state). Rendering both puts the same Session in
 * the inbox twice, so the durable row wins and the live row only fills in
 * Sessions the list does not carry.
 *
 * The rule differs by kind. A completion is covered by *any* entry: reading or
 * archiving the durable row is the human saying they saw it, while the shell's
 * `completionUnread` clears only when the Session is opened in the main view —
 * so keeping the live row would put the Session back in the unread tab right
 * after the human read it. An interaction (approval / question / plan review)
 * still demands attention on its own, so it is covered only by an entry that is
 * still unread.
 * @param rows - attention rows derived from the shell's status map.
 * @param items - the mirrored entries.
 * @returns the rows still worth rendering.
 */
export function filterAttention(
  rows: readonly AttentionRow[],
  items: Iterable<LinkedEntryLike>,
): AttentionRow[] {
  const linked = new Set<string>();
  const unread = new Set<string>();
  for (const item of items) {
    const sessionId = item.link?.sessionId;
    if (sessionId === undefined) continue;
    linked.add(sessionId);
    if (item.status === "unread") unread.add(sessionId);
  }
  return rows.filter((row) =>
    row.completion ? !linked.has(row.sessionId) : !unread.has(row.sessionId),
  );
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
