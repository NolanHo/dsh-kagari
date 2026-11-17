/**
 * The Session→entry mapping: which Session events deserve an inbox entry, what
 * it says, and what it should trigger. Pure so the policy is testable without
 * a host, a Session, or a hub instance.
 *
 * Only top-level Sessions produce entries: a subagent child has its own
 * Session, and the human follows the parent's outcome instead.
 *
 * @module dsh-hub-session/map
 */

/** How far an entry should reach when it is stored. */
export type Notify = "push" | "badge" | "none";

/** The Session facts an observer needs (structural subset of the Session face). */
export interface SessionLike {
  readonly id: string;
  readonly header?: {
    readonly cwd?: string;
    readonly origin?: "subagent";
  };
}

/** One appended Session event (structural subset). */
export interface SessionEventLike {
  readonly type: string;
  readonly seq?: number;
  readonly data?: unknown;
}

/** The entry this package would deliver. */
export interface EntryInput {
  kind: string;
  source: string;
  externalId: string;
  title: string;
  body?: string;
  payload?: unknown;
  severity: "info" | "warn" | "error";
  notify: Notify;
  link: { sessionId: string };
  /** Refresh the Session's existing entry instead of stacking a new one. */
  upsert: true;
}

/** Per-event notification policy. */
export interface NotifyPolicy {
  /** A turn that finished normally. */
  readonly completed: Notify;
  /** `error` / `blocked` / `max-tokens`. */
  readonly failures: Notify;
  /** An approval request waiting for the human. */
  readonly approvals: Notify;
}

/** Defaults: everything the human must act on rings; a plain completion also rings. */
export const DEFAULT_POLICY: NotifyPolicy = {
  completed: "push",
  failures: "push",
  approvals: "push",
};

/** Display name of a Session: its workspace folder. */
export function sessionLabel(session: SessionLike): string {
  const cwd = session.header?.cwd;
  if (cwd !== undefined && cwd !== "") {
    const parts = cwd.replace(/\/+$/, "").split("/");
    const last = parts[parts.length - 1];
    if (last !== undefined && last !== "") return last;
  }
  return session.id.length > 8 ? `${session.id.slice(0, 8)}…` : session.id;
}

/** Whether the Session is a subagent child. */
export function isChild(session: SessionLike): boolean {
  return session.header?.origin === "subagent";
}

/** One failure reason's human sentence. */
function failureText(kind: string, error: unknown): string {
  if (kind === "max-tokens") return "达到输出上限，回答被截断";
  if (kind === "blocked") return "被阻塞，需要你处理";
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return "这一轮失败了";
}

/**
 * Map one `session/event` to the entry it should produce.
 * @param session - the Session that appended the event.
 * @param event - the appended event.
 * @param policy - notification policy.
 * @returns the entry, or undefined when the event is not for the human.
 */
export function entryForEvent(
  session: SessionLike,
  event: SessionEventLike,
  policy: NotifyPolicy = DEFAULT_POLICY,
): EntryInput | undefined {
  if (isChild(session)) return undefined;
  const label = sessionLabel(session);
  const link = { sessionId: session.id };

  if (event.type === "turn/end") {
    const data = isRecord(event.data) ? event.data : {};
    const reason = isRecord(data.reason) ? data.reason : {};
    const kind = typeof reason.kind === "string" ? reason.kind : "completed";
    const turn = typeof data.turn === "number" ? data.turn : (event.seq ?? 0);
    if (kind === "completed") {
      return {
        kind: "session.completed",
        source: "dsh",
        externalId: session.id,
        title: `${label} 跑完了`,
        body: "这一轮已结束，没有待你处理的事项。",
        severity: "info",
        notify: policy.completed,
        link,
        upsert: true,
      };
    }
    if (kind === "error" || kind === "blocked" || kind === "max-tokens") {
      const message = failureText(kind, reason.error);
      return {
        kind: `session.${kind}`,
        source: "dsh",
        externalId: session.id,
        title: `${label} ${kind === "max-tokens" ? "被截断" : kind === "blocked" ? "卡住了" : "失败了"}`,
        body: message,
        severity: kind === "error" ? "error" : "warn",
        notify: policy.failures,
        link,
        upsert: true,
      };
    }
    // aborted (the human stopped it) / interrupted / forked are not for the inbox.
    return undefined;
  }

  if (event.type === "approval/asked") {
    const data = isRecord(event.data) ? event.data : {};
    const id = typeof data.id === "string" ? data.id : `${event.seq ?? 0}`;
    const tool = typeof data.toolName === "string" ? data.toolName : "工具调用";
    const reason = typeof data.reason === "string" && data.reason !== "" ? `：${data.reason}` : "";
    return {
      kind: "session.approval",
      source: "dsh",
      externalId: session.id,
      title: `${label} 等待审批`,
      body: `${tool}${reason}`,
      payload: {
        approvalId: id,
        toolName: tool,
        callId: typeof data.callId === "string" ? data.callId : undefined,
      },
      severity: "warn",
      notify: policy.approvals,
      link,
      upsert: true,
    };
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
