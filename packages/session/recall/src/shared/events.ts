/**
 * Structural shapes shared by every consumer of the recall projection: the
 * browser view, the host tool, and the tests. They mirror the Session event
 * contract without importing it, because this package ships zero shell value
 * imports and must survive a shell upgrade that only changes type placement.
 */

/** One Session event as the projection reads it. */
export interface RecallEventLike {
  /** Durable event type discriminator (for example `user/message`). */
  readonly type: string;
  /** Monotonic Session sequence number. */
  readonly seq: number;
  /**
   * Surface placement for message-producing events: `'append'` when the event
   * extended the model-visible tail, `{ op: 'replace', ... }` when it shadowed
   * an existing range. Log-only events omit it.
   */
  readonly surfaceOp?: unknown;
  /** Event payload; read defensively because it crosses a durable-log boundary. */
  readonly data: unknown;
}

/** One entry of a Session's contiguous client event window. */
export interface RecallEntryLike {
  /** Transport discriminator: durable `event` or client-only `transient`. */
  readonly type: string;
  /** The Session event (or live chunk) carried by this entry. */
  readonly event: RecallEventLike;
}
