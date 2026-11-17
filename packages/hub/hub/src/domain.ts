/**
 * The hub's storage domain declaration and the structural view of the storage
 * domain facility this package consumes.
 *
 * The declaration is a plain spec object rather than a `defineDomain()` call:
 * the domain facility is reached through `ctx.storageDomain` at runtime, and
 * this package deliberately carries no dependency on the framework packages
 * (an out-of-tree plugin resolves only its own dependencies). The spec keeps
 * the documented field names the facility validates against.
 *
 * @module dsh-hub/domain
 */
import { z } from "zod";
import { hubItemSchema, type HubItem } from "./shared.ts";

/**
 * Domain name; also the backend unit name. The storage backends require
 * `^[a-z][a-z0-9_]*$` (no hyphens), so the unit is `dsh_hub` even though the
 * plugin and its route prefix use the package name.
 */
export const HUB_DOMAIN_NAME = "dsh_hub";
/** Domain format version. Bump only with a migration story. */
export const HUB_DOMAIN_VERSION = 1;

/** One stored entry. Same shape the wire exposes. */
export const hubEntryRecordSchema = hubItemSchema;
/** Inferred stored-entry record. */
export type HubEntryRecord = HubItem;

/** Idempotency receipt: which entry one `(source, externalId)` produced. */
export const hubReceiptRecordSchema = z.object({
  id: z.string().min(1),
  firstSeenAt: z.number().int().nonnegative(),
});
/** Inferred receipt record. */
export type HubReceiptRecord = z.infer<typeof hubReceiptRecordSchema>;

/** Domain-wide counter record. */
export const hubMetaRecordSchema = z.object({
  newestSeq: z.number().int().nonnegative(),
});
/** Inferred meta record. */
export type HubMetaRecord = z.infer<typeof hubMetaRecordSchema>;

/** The domain spec handed to `ctx.storageDomain.open`. */
export const hubDomainSpec = {
  name: HUB_DOMAIN_NAME,
  version: HUB_DOMAIN_VERSION,
  tables: {
    entries: { valueSchema: hubEntryRecordSchema },
    receipts: { valueSchema: hubReceiptRecordSchema },
    meta: { valueSchema: hubMetaRecordSchema },
  },
} as const;

/** One table handle as this package uses it (structural subset of the facility's). */
export interface HubTable<V> {
  /** Read one record synchronously; `undefined` when absent. */
  get(key: string): V | undefined;
  /** Snapshot iterator over stored pairs. */
  entries(): IterableIterator<[string, V]>;
  /** Snapshot iterator over keys. */
  keys(): IterableIterator<string>;
  /** Durably replace one record. */
  put(key: string, value: V): Promise<void>;
  /** Durably transform one present record. */
  update(key: string, next: (value: V) => V): Promise<V>;
  /** Durably remove one record. */
  delete(key: string): Promise<void>;
}

/** One open domain handle as this package uses it. */
export interface HubDomainHandle {
  /** Address one declared table by name. */
  table<V>(name: string): HubTable<V>;
  /** Release the handle. */
  close(): Promise<void>;
}

/** The storage-domain facility this package consumes (structural subset). */
export interface HubStorageDomain {
  /** Open the declared domain, or reject when another owner holds it. */
  open(spec: unknown): Promise<HubDomainHandle>;
}
