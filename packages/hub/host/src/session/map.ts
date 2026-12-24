/**
 * The Session→entry mapping: which Session events deserve an inbox entry, what
 * it says, and what it should trigger. Pure so the policy is testable without
 * a host, a Session, or a hub instance.
 *
 * Only top-level Sessions produce entries: a subagent child has its own
 * Session, and the human follows the parent's outcome instead.
 *
 * @module dsh-hub/session/map
 */

/** How far an entry should reach when it is stored. */
export type Notify = "push" | "badge" | "none";

/** The Session facts an observer needs (structural subset of the Session face). */
export interface SessionLike {
  readonly id: string;
  readonly header?: {
    readonly cwd?: string;
    readonly origin?: "subagent" | "side" | "rewind";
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

/** Optional enrichment resolved lazily from the live session and title service. */
export interface EntryRenderContext {
  /** Session title from `ctx.sessionTitle`, when available. */
  readonly title?: string;
  /** Compact plain-text snippet of the turn's latest assistant reply. */
  readonly summary?: string;
}

/** Maximum character budget for the headline portion of a notification title. */
const DEFAULT_HEADLINE_MAX_CHARS = 36;

/** Maximum character budget for the assistant reply snippet in the body. */
const DEFAULT_SNIPPET_MAX_CHARS = 110;

/** Leading automation timestamp stamp like `2026-12-24 08:00 - `. */
const LEADING_SCHEDULE_STAMP_RE = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s*[-–—·:]\s*/;

/** Truncate text cleanly by Unicode code points without cutting a surrogate pair. */
function truncateText(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars
    .slice(0, Math.max(1, maxChars - 1))
    .join("")
    .trimEnd()}…`;
}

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

/** Workspace folder basename when `cwd` is set, else empty string. */
function workspaceFolder(session: SessionLike): string {
  const cwd = session.header?.cwd;
  if (cwd === undefined || cwd === "") return "";
  const parts = cwd.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] ?? "";
}

/**
 * Format a clean, scannable headline: prefers the session's real title (with
 * redundant leading `YYYY-MM-DD HH:MM - ` automation timestamps stripped),
 * falling back to the workspace folder name.
 */
export function formatSessionHeadline(
  rawTitle: string | undefined,
  session: SessionLike,
  maxChars = DEFAULT_HEADLINE_MAX_CHARS,
): string {
  if (typeof rawTitle === "string") {
    const collapsed = rawTitle.replace(/\s+/g, " ").trim();
    if (collapsed !== "") {
      const stripped = collapsed.replace(LEADING_SCHEDULE_STAMP_RE, "").trim();
      const chosen = stripped !== "" ? stripped : collapsed;
      return truncateText(chosen, maxChars);
    }
  }
  return sessionLabel(session);
}

/** Strip common Markdown syntax so mobile notification banners read like clean prose. */
export function stripMarkdownForNotification(
  raw: string,
  maxChars = DEFAULT_SNIPPET_MAX_CHARS,
): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/\r?\n+/g, " · ")
    .replace(/\s*·\s*(?:·\s*)+/g, " · ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:·\s*)+|(?:\s*·)+$/g, "")
    .trim();
  if (cleaned === "") return "";
  return truncateText(cleaned, maxChars);
}

/**
 * Extract a concise plain-text reply snippet from an `assistant/message` event.
 * Returns `undefined` for non-assistant events or empty tool-only assistant turns.
 */
export function extractAssistantSnippet(
  event: SessionEventLike,
  maxChars = DEFAULT_SNIPPET_MAX_CHARS,
): string | undefined {
  if (event.type !== "assistant/message") return undefined;
  const data = isRecord(event.data) ? event.data : undefined;
  const message = data !== undefined && isRecord(data.message) ? data.message : undefined;
  if (message === undefined) return undefined;
  const content = message.content;
  let rawText = "";
  if (typeof content === "string") {
    rawText = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
    rawText = parts.join("\n");
  }
  const snippet = stripMarkdownForNotification(rawText, maxChars);
  return snippet === "" ? undefined : snippet;
}

/** Whether the Session is a subagent or sidechat child. */
export function isChild(session: SessionLike): boolean {
  return session.header?.origin === "subagent" || session.header?.origin === "side";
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
 * @param context - optional session title & reply summary enrichment.
 * @returns the entry, or undefined when the event is not for the human.
 */
export function entryForEvent(
  session: SessionLike,
  event: SessionEventLike,
  policy: NotifyPolicy = DEFAULT_POLICY,
  context?: EntryRenderContext,
): EntryInput | undefined {
  if (isChild(session)) return undefined;
  const headline = formatSessionHeadline(context?.title, session);
  const folder = workspaceFolder(session);
  const link = { sessionId: session.id };

  if (event.type === "turn/end") {
    const data = isRecord(event.data) ? event.data : {};
    const reason = isRecord(data.reason) ? data.reason : {};
    const kind = typeof reason.kind === "string" ? reason.kind : "completed";
    if (kind === "completed") {
      const summary = context?.summary?.trim() ?? "";
      const body =
        summary !== ""
          ? summary
          : folder !== "" && folder !== headline
            ? `已完成 · ${folder}`
            : "已完成";
      return {
        kind: "session.completed",
        source: "dsh",
        externalId: session.id,
        title: headline,
        body,
        severity: "info",
        notify: policy.completed,
        link,
        upsert: true,
      };
    }
    if (kind === "error" || kind === "blocked" || kind === "max-tokens") {
      const message = failureText(kind, reason.error);
      const prefix =
        kind === "max-tokens" ? "输出截断" : kind === "blocked" ? "等你输入" : "执行失败";
      return {
        kind: `session.${kind}`,
        source: "dsh",
        externalId: session.id,
        title: `${prefix} · ${headline}`,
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
      title: `等待审批 · ${headline}`,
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
