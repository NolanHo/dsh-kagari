/**
 * Turning one turn-end into the notification text a phone shows.
 *
 * The headline is the Session's own title, because that is the one string that
 * tells the reader *which* conversation finished; the body still carries what
 * happened and where. Both come from facts already at hand — the append feed
 * (session id, header cwd, turn-end reason) plus the title the caller resolves
 * from the host's title service — so notifying needs no second read of the log.
 * @module dsh-pwa-push/notify
 */

import { basename } from "node:path";
import type { NotifiableReason, PwaPushSettings } from "./config.ts";
import type { PushMessage } from "./push.ts";
import type { SessionEventLike, SessionLike } from "./shims.d.ts";

/** The reason kinds whose wording is defined, with the line each renders. */
const REASON_COPY: Record<NotifiableReason, { title: string; body: string }> = {
  completed: { title: "回合完成", body: "助手已结束这一轮" },
  blocked: { title: "等你输入", body: "助手停下来等你的回答" },
  error: { title: "回合失败", body: "这一轮以错误结束" },
  "max-tokens": { title: "长度用尽", body: "这一轮触到输出上限后结束" },
};

/**
 * Shorten one line to the headline budget, collapsing whitespace first so a
 * multi-line title cannot push the ellipsis out of the visible row.
 * @param text - the raw title or fallback.
 * @param max - the longest allowed length, in characters.
 * @returns the text, ellipsized when it had to be shortened.
 */
export function truncateTitle(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed === "") return "";
  const characters = Array.from(collapsed);
  if (characters.length <= max) return collapsed;
  return `${characters
    .slice(0, Math.max(1, max - 1))
    .join("")
    .trimEnd()}…`;
}

/**
 * Read a turn-end payload without trusting its shape.
 * @param event - the appended session event.
 * @returns the turn number and reason kind, or undefined for any other event.
 */
export function readTurnEnd(
  event: SessionEventLike,
): { turn?: number; reason: string } | undefined {
  if (event.type !== "turn/end") return undefined;
  if (typeof event.data !== "object" || event.data === null) return undefined;
  const data = event.data as { turn?: unknown; reason?: unknown };
  const reason = data.reason;
  if (typeof reason !== "object" || reason === null) return undefined;
  const kind = (reason as { kind?: unknown }).kind;
  if (typeof kind !== "string") return undefined;
  return { turn: typeof data.turn === "number" ? data.turn : undefined, reason: kind };
}

/**
 * Build the notification for one turn end, or decline it.
 * @param session - the session whose log grew.
 * @param event - the appended event.
 * @param settings - the resolved configuration (reason set, subagent policy, title budget).
 * @param titleOf - resolves the session's own title; called only for a notifiable turn end.
 * @returns the message to push, or undefined when this turn end is not notifiable.
 */
export function buildTurnEndMessage(
  session: SessionLike,
  event: SessionEventLike,
  settings: Pick<PwaPushSettings, "notifyOn" | "includeSubagents" | "titleMaxLength">,
  titleOf?: (session: SessionLike) => string | undefined,
): PushMessage | undefined {
  const ended = readTurnEnd(event);
  if (ended === undefined) return undefined;
  if (!(settings.notifyOn as readonly string[]).includes(ended.reason)) return undefined;
  if (session.header.origin === "subagent" && !settings.includeSubagents) return undefined;
  const copy = REASON_COPY[ended.reason as NotifiableReason];
  if (copy === undefined) return undefined;

  const rawTitle = titleOf?.(session);
  const headline = rawTitle === undefined ? "" : truncateTitle(rawTitle, settings.titleMaxLength);
  const place = session.header.cwd === undefined ? "" : basename(session.header.cwd);
  const detail = place === "" ? copy.body : `${copy.body} · ${place}`;
  return {
    // Without a title the reason still has to be the headline, or the reader
    // learns nothing from the notification.
    title: headline === "" ? `DSH · ${copy.title}` : headline,
    body: detail,
    url: "/",
    tag: `dsh-${session.id}`,
  };
}
