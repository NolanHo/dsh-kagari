/**
 * Durable child names for kagari (`session/title` with `source: user`).
 * @module plugins/lib/name
 */
import type {
  CancellationSignal,
  KagariContext,
  SessionEventLike,
  SessionLike,
  SessionTitleServiceLike,
} from "../../types/dsh.ts";
import { withSessionRead } from "./session-read.ts";

/** Standard session event carrying the child's durable name/title. */
export const KAGARI_NAME_EVENT = "session/title";

const FALLBACK_MAX_TITLE_BYTES = 120;

function utf8CharBytes(character: string): number {
  const code = character.codePointAt(0) ?? 0;
  if (code <= 0x7f) return 1;
  if (code <= 0x7ff) return 2;
  if (code <= 0xffff) return 3;
  return 4;
}

function normalizeFallbackTitle(name: string): string {
  const text = name.replace(/\s+/gu, " ").trim();
  let used = 0;
  let output = "";
  let truncated = false;
  for (const character of text) {
    const bytes = utf8CharBytes(character);
    if (used + bytes > FALLBACK_MAX_TITLE_BYTES) {
      truncated = true;
      break;
    }
    output += character;
    used += bytes;
  }
  return truncated ? output.trimEnd() : text;
}

/** Persist one durable name through the host title service when available. */
export function appendChildName(
  ctx: Pick<KagariContext, "get"> | undefined,
  agent: { readonly session?: SessionLike } | undefined,
  name: string | undefined,
): string | undefined {
  if (agent === undefined || typeof name !== "string" || name.trim() === "") return undefined;
  const title = name.trim();
  const sessionTitle =
    typeof ctx?.get === "function"
      ? (ctx.get("sessionTitle") as SessionTitleServiceLike | undefined)
      : undefined;
  if (sessionTitle !== undefined && typeof sessionTitle.rename === "function") {
    try {
      return sessionTitle.rename(agent.session, title).title;
    } catch {
      // Fall through to raw title event append.
    }
  }
  const fallbackTitle = normalizeFallbackTitle(title);
  if (fallbackTitle === "") return undefined;
  try {
    agent.session?.append?.(KAGARI_NAME_EVENT, {
      title: fallbackTitle,
      messageSeqs: [],
      source: { kind: "user" },
    });
    return fallbackTitle;
  } catch {
    return undefined;
  }
}

/** Extract the latest durable name from an already-read session event slice. */
export function extractChildName(events: readonly SessionEventLike[]): string | undefined {
  let name: string | undefined;
  for (const event of events) {
    if (event.type === KAGARI_NAME_EVENT && typeof event.data?.title === "string") {
      name = event.data.title;
    }
  }
  return name;
}

/** Read the latest durable name from one child's persisted log. */
export async function readChildName(
  ctx: Pick<KagariContext, "sessionPersistence">,
  id: string,
  signal?: CancellationSignal,
): Promise<string | undefined> {
  return withSessionRead(ctx, id, signal, async (handle) => {
    const { events } = await handle.read(0, undefined, { signal });
    return extractChildName(events);
  });
}
