import { readFile } from "node:fs/promises";
import type { Context } from "@deepseek-ai/cordis";
import { SessionLogOffset } from "@deepseek-ai/dsh-session";
import type { SessionHeader, SessionId } from "@deepseek-ai/dsh-session";
import { checkpointRecord } from "@deepseek-ai/dsh-session-projection-cache";
import type { ProjectionCheckpoint } from "@deepseek-ai/dsh-session-projection";
import type { SessionProjectionBaseline } from "@deepseek-ai/dsh-api-session-controller/types";
import { z } from "zod";
import {
  CHECKPOINT_DOMAIN_VERSION,
  type CheckpointRead,
  type InMemoryProjectionCache,
  type TailRead,
  type WindowReporter,
} from "./window-types.ts";

/** The stored cache document envelope around one `checkpointRecord`. */
const cacheDocumentSchema = z.object({
  version: z.number().int(),
  record: z.unknown(),
});

export function readCachedProjections(
  ctx: Context,
  header: SessionHeader,
): SessionProjectionBaseline | undefined {
  const cache = ctx.get("sessionProjectionCache") as InMemoryProjectionCache | undefined;
  if (cache === undefined || typeof cache.cachedSnapshot !== "function") return undefined;
  try {
    const snapshot = cache.cachedSnapshot(header);
    if (snapshot === undefined) return undefined;
    return {
      asOfSeq: snapshot.asOfSeq,
      values: snapshot.values as SessionProjectionBaseline["values"],
    };
  } catch {
    return undefined;
  }
}

/**
 * View the durable checkpoint rows without touching event zero.
 * @param ctx - context carrying `sessionProjections`.
 * @param rows - stored checkpoint rows for one lifecycle.
 * @returns the wire block at the lowest served watermark, or undefined.
 */
export function viewCheckpointProjections(
  ctx: Context,
  rows: ProjectionCheckpoint,
): SessionProjectionBaseline | undefined {
  const registry = ctx.get("sessionProjections");
  if (registry === undefined) return undefined;
  const values = registry.viewCheckpoint(rows) as SessionProjectionBaseline["values"];
  let asOfSeq: number | undefined;
  for (const key of Object.keys(values)) {
    const row = rows[key];
    if (row !== undefined && (asOfSeq === undefined || row.seq < asOfSeq)) asOfSeq = row.seq;
  }
  return asOfSeq === undefined ? undefined : { asOfSeq, values };
}

export async function restoreWindowProjections(
  ctx: Context,
  sessionId: SessionId,
  checkpoint: CheckpointRead | undefined,
  read: TailRead,
  signal: AbortSignal,
  report: WindowReporter,
): Promise<SessionProjectionBaseline | undefined> {
  signal.throwIfAborted();
  const registry = ctx.get("sessionProjections");
  const cached = () =>
    checkpoint === undefined ? undefined : viewCheckpointProjections(ctx, checkpoint.rows);
  if (registry === undefined || checkpoint === undefined) return cached();
  // Only the suffix from the checkpoint floor is needed; events below it are
  // already folded into the stored rows.
  const fromFloor = read.events.filter((event) => event.seq >= checkpoint.floor);
  if (fromFloor[0]?.seq !== checkpoint.floor) return cached();
  try {
    const restored = registry.restore(
      checkpoint.rows,
      fromFloor,
      SessionLogOffset(checkpoint.floor),
      read.header,
      SessionLogOffset(checkpoint.inheritedEventCount),
    );
    return {
      asOfSeq: restored.snapshot.asOfSeq,
      values: restored.snapshot.values as SessionProjectionBaseline["values"],
    };
  } catch (error: unknown) {
    // A unit registered after this Session's last checkpoint has no row, so
    // an exact fold would have to start at event zero. Serve the durable
    // checkpoint block instead: its own watermark says how stale it is, and
    // the client lets later frames supersede it.
    report("projection restore fell back to the checkpoint block", sessionId, error);
    return cached();
  }
}

export async function readDiskCheckpoint(
  cacheRoot: string | undefined,
  sessionId: SessionId,
  header: SessionHeader,
  signal: AbortSignal,
): Promise<CheckpointRead | undefined> {
  if (cacheRoot === undefined) return undefined;
  signal.throwIfAborted();
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(`${cacheRoot}/${sessionId}.json`, "utf8"));
  } catch {
    return undefined;
  }
  const document = cacheDocumentSchema.safeParse(raw);
  if (!document.success || document.data.version !== CHECKPOINT_DOMAIN_VERSION) return undefined;
  const record = checkpointRecord.safeParse(document.data.record);
  if (!record.success) return undefined;
  const identity = record.data.identity;
  const inheritedEventCount = identity.inheritedEventCount ?? 0;
  if (
    identity.formatVersion !== header.version ||
    identity.createdAt !== header.createdAt ||
    identity.cwd !== header.cwd ||
    (identity.isSeeded ?? false) !== header.isSeeded ||
    (!header.isSeeded && inheritedEventCount !== 0)
  ) {
    return undefined;
  }
  const rows = record.data.rows as ProjectionCheckpoint;
  const floor = Math.min(...Object.values(rows).map((row) => row.seq));
  if (!Number.isSafeInteger(floor) || floor <= 0) return undefined;
  return { rows, floor, inheritedEventCount };
}
