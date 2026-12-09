/**
 * Wire vocabulary shared by the hub host half, the hub client half, and every
 * adapter package: the item shape, the ingest request, the query shape, and
 * the size limits both sides enforce.
 *
 * @module dsh-hub/shared
 */
import { z } from "zod";

/** Lifecycle of one inbox entry. Only the host writes this field. */
export const hubStatusSchema = z.enum(["unread", "read", "done", "archived"]);
/** Inferred lifecycle union. */
export type HubStatus = z.infer<typeof hubStatusSchema>;

/** How far an entry should reach the human when it is first stored. */
export const hubNotifySchema = z.enum(["push", "badge", "none"]);
/** Inferred notification policy. */
export type HubNotify = z.infer<typeof hubNotifySchema>;

/** Visual weight an adapter may request; the client decides how to render it. */
export const hubSeveritySchema = z.enum(["info", "warn", "error"]);
/** Inferred severity union. */
export type HubSeverity = z.infer<typeof hubSeveritySchema>;

/** Upper bound of `title`, in characters. */
export const HUB_TITLE_MAX = 200;
/** Upper bound of `body`, in characters. */
export const HUB_BODY_MAX = 8192;
/** Upper bound of `payload` once serialized, in bytes. */
export const HUB_PAYLOAD_MAX = 32 * 1024;
/** Upper bound of one ingest request body, in bytes. */
export const HUB_REQUEST_MAX = 256 * 1024;
/** Default page size of `GET /items`. */
export const HUB_PAGE_DEFAULT = 100;
/** Maximum page size of `GET /items`. */
export const HUB_PAGE_MAX = 500;

/** Where an entry points, when it points anywhere. */
export const hubLinkSchema = z.object({
  sessionId: z.string().min(1).max(200).optional(),
  url: z
    .string()
    .url()
    .refine((value) => {
      try {
        const protocol = new URL(value).protocol;
        return protocol === "http:" || protocol === "https:";
      } catch {
        return false;
      }
    }, "url must use http or https")
    .optional(),
});
/** Inferred link union. */
export type HubLink = z.infer<typeof hubLinkSchema>;

/** One stored entry, exactly as the host persists it and serves it. */
export const hubItemSchema = z.object({
  id: z.string().min(1).max(64),
  seq: z.number().int().nonnegative(),
  // Optional on legacy persisted rows; absent falls back to `seq` for `?since=` catch-up.
  updatedSeq: z.number().int().nonnegative().optional(),
  kind: z.string().min(1).max(64),
  source: z.string().min(1).max(64),
  externalId: z.string().min(1).max(200).optional(),
  title: z.string().min(1).max(HUB_TITLE_MAX),
  body: z.string().max(HUB_BODY_MAX).optional(),
  payload: z.unknown().optional(),
  severity: hubSeveritySchema,
  // Defaulted rather than required: records stored before the policy existed
  // must still parse, and a reader that predates it treats them as badge-only.
  notify: hubNotifySchema.default("badge"),
  status: hubStatusSchema,
  link: hubLinkSchema.optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
/** Inferred stored-entry type. */
export type HubItem = z.infer<typeof hubItemSchema>;

/** What an adapter may send: identity, status, and timestamps belong to the host. */
export const hubIngestSchema = z.object({
  kind: z.string().min(1).max(64),
  source: z.string().min(1).max(64),
  externalId: z.string().min(1).max(200).optional(),
  title: z.string().min(1).max(HUB_TITLE_MAX),
  body: z.string().max(HUB_BODY_MAX).optional(),
  payload: z.unknown().optional(),
  severity: hubSeveritySchema.optional(),
  notify: hubNotifySchema.optional(),
  link: hubLinkSchema.optional(),
  /**
   * Replace the entry a duplicate `(source, externalId)` already produced
   * instead of absorbing the call: same identity, refreshed content, back to
   * unread, and a new sequence so it returns to the top of the list.
   */
  upsert: z.boolean().optional(),
});
/** Inferred ingest request. */
export type HubIngest = z.infer<typeof hubIngestSchema>;

/** Filter of `GET /items`; every field is optional and they combine with AND. */
export const hubQuerySchema = z.object({
  status: hubStatusSchema.optional(),
  kind: z.string().min(1).max(64).optional(),
  source: z.string().min(1).max(64).optional(),
  since: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(HUB_PAGE_MAX).optional(),
  /**
   * Include archived entries. Absent keeps the default list uncluttered (the
   * panel asks for them explicitly to fill its archived tab, which otherwise
   * empties itself on every reload).
   */
  includeArchived: z.preprocess(
    (value) =>
      value === "1" || value === "true" ? true : value === "0" || value === "false" ? false : value,
    z.boolean().optional(),
  ),
});
/** Inferred query type. */
export type HubQuery = z.infer<typeof hubQuerySchema>;

/** Request of `POST /mark`. */
export const hubMarkSchema = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(HUB_PAGE_MAX),
  status: hubStatusSchema,
});
/** Inferred mark request. */
export type HubMark = z.infer<typeof hubMarkSchema>;

/** Success envelope of every route. */
export interface HubOk<T> {
  readonly ok: true;
  readonly value: T;
}

/** Failure envelope of every route. */
export interface HubFailure {
  readonly ok: false;
  readonly error: { readonly code: HubErrorCode; readonly message: string };
}

/** Stable wire error codes. */
export type HubErrorCode =
  | "bad-request"
  | "unauthorized"
  | "forbidden"
  | "not-found"
  | "unavailable"
  | "internal";

/** Result of one ingest: the stored entry plus whether deduplication absorbed it. */
export interface HubIngestResult {
  readonly item: HubItem;
  readonly deduped: boolean;
}

/** One change broadcast to subscribers (SSE in the client half). */
export type HubChange =
  | { readonly type: "item"; readonly item: HubItem }
  | { readonly type: "update"; readonly item: HubItem }
  | { readonly type: "removed"; readonly id: string };
