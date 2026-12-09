import { AgentPortError } from "./error.ts";
import type { LiveChild } from "./service-types.ts";

/**
 * Serialized concurrency admission, reservation tracking, and LRU eviction
 * for resident AgentPort children across global and per-adapter ceilings.
 */
export class ResidentAdmissionPool {
  readonly #maxConcurrent: number;
  readonly #adapterLimits: ReadonlyMap<string, number>;
  readonly #capacityHint: () => string;
  /** Slots held by starts and cold resumes, keyed by the adapter they serve. */
  readonly #reservations = new Map<number, string>();
  /** Serializes admission so concurrent starts cannot oversubscribe the pool. */
  #admission: Promise<void> = Promise.resolve();
  #nextReservation = 0;

  constructor(
    maxConcurrent: number,
    adapterLimits: ReadonlyMap<string, number>,
    capacityHint: () => string,
  ) {
    this.#maxConcurrent = maxConcurrent;
    this.#adapterLimits = adapterLimits;
    this.#capacityHint = capacityHint;
  }

  /**
   * Serialize admission and reserve one slot for the adapter. Starting a
   * product process awaits I/O, so the slot must be held before the child
   * exists; otherwise two concurrent starts both observe the same free slot.
   */
  async admit(
    adapterId: string,
    children: ReadonlyMap<string, LiveChild>,
    pendingSends: ReadonlyMap<string, number>,
    releaseChild: (child: LiveChild) => Promise<boolean>,
  ): Promise<number> {
    const previous = this.#admission;
    const gate = Promise.withResolvers<void>();
    this.#admission = gate.promise;
    await previous;
    try {
      if (!(await this.#ensureCapacity(adapterId, children, pendingSends, releaseChild))) {
        throw this.#capacityError(adapterId, children);
      }
      const reservation = ++this.#nextReservation;
      this.#reservations.set(reservation, adapterId);
      return reservation;
    } finally {
      gate.resolve();
    }
  }

  /** Drop one admission slot; safe to call twice and after registration. */
  releaseReservation(reservation: number): void {
    this.#reservations.delete(reservation);
  }

  /** Resident processes plus slots reserved by starts and cold resumes. */
  #residentCount(children: ReadonlyMap<string, LiveChild>): number {
    return children.size + this.#reservations.size;
  }

  /** Resident processes and reserved slots belonging to one adapter. */
  #adapterResidentCount(adapterId: string, children: ReadonlyMap<string, LiveChild>): number {
    let count = 0;
    for (const child of children.values()) {
      if (child.record.adapter === adapterId) count += 1;
    }
    for (const reserved of this.#reservations.values()) {
      if (reserved === adapterId) count += 1;
    }
    return count;
  }

  /** Configured per-adapter ceiling; the global ceiling still applies. */
  #adapterLimit(adapterId: string): number {
    return this.#adapterLimits.get(adapterId) ?? Number.POSITIVE_INFINITY;
  }

  #hasCapacity(adapterId: string, children: ReadonlyMap<string, LiveChild>): boolean {
    return (
      this.#residentCount(children) < this.#maxConcurrent &&
      this.#adapterResidentCount(adapterId, children) < this.#adapterLimit(adapterId)
    );
  }

  /** LRU admission: evict the longest-idle resident child before rejecting. */
  async #evictIdleChild(
    adapterId: string,
    allowOtherAdapters: boolean,
    children: ReadonlyMap<string, LiveChild>,
    pendingSends: ReadonlyMap<string, number>,
    releaseChild: (child: LiveChild) => Promise<boolean>,
  ): Promise<boolean> {
    let preferred: LiveChild | undefined;
    let fallback: LiveChild | undefined;
    for (const child of children.values()) {
      if (!child.published) continue;
      if (pendingSends.has(child.record.childId)) continue;
      if (child.agent.status !== "idle" || child.agent.inbox.hasPending) continue;
      if (child.record.adapter === adapterId) {
        if (preferred === undefined || child.lastActivityAt < preferred.lastActivityAt) {
          preferred = child;
        }
      } else if (allowOtherAdapters) {
        if (fallback === undefined || child.lastActivityAt < fallback.lastActivityAt) {
          fallback = child;
        }
      }
    }
    const candidate = preferred ?? fallback;
    if (candidate === undefined) return false;
    return await releaseChild(candidate);
  }

  /** Free one slot per attempt; a candidate may turn busy between scan and release. */
  async #ensureCapacity(
    adapterId: string,
    children: ReadonlyMap<string, LiveChild>,
    pendingSends: ReadonlyMap<string, number>,
    releaseChild: (child: LiveChild) => Promise<boolean>,
  ): Promise<boolean> {
    for (let attempt = 0; attempt <= children.size; attempt += 1) {
      if (this.#hasCapacity(adapterId, children)) return true;
      // A full adapter ceiling can only be relieved by freeing one of its own
      // children; the global ceiling may evict any idle resident.
      const adapterFull =
        this.#adapterResidentCount(adapterId, children) >= this.#adapterLimit(adapterId);
      const globalFull = this.#residentCount(children) >= this.#maxConcurrent;
      if (
        !(await this.#evictIdleChild(
          adapterId,
          globalFull && !adapterFull,
          children,
          pendingSends,
          releaseChild,
        ))
      ) {
        break;
      }
    }
    return this.#hasCapacity(adapterId, children);
  }

  /**
   * A capacity failure names every resident, because "limit reached" alone
   * leaves the caller unable to tell which child holds the slot or how to free
   * it without hunting through a long session. Both the per-adapter and global
   * ceilings are reported with the adapter that was refused.
   */
  #capacityError(adapterId: string, children: ReadonlyMap<string, LiveChild>): AgentPortError {
    const residents = [...children.values()];
    const starting = this.#reservations.size;
    const adapterResidents = this.#adapterResidentCount(adapterId, children);
    const adapterLimit = this.#adapterLimit(adapterId);
    const adapterCeiling = Number.isFinite(adapterLimit)
      ? `${adapterResidents} of ${adapterLimit}`
      : `${adapterResidents} of unbounded`;
    const globalResidents = this.#residentCount(children);
    const globalFull = globalResidents >= this.#maxConcurrent;
    const headline = globalFull
      ? `agentport: concurrency limit reached (${this.#maxConcurrent} live children)`
      : `agentport: concurrency limit reached for adapter "${adapterId}" (${adapterResidents} of ${adapterLimit} live children)`;
    const residentDetails = residents.map((child) => {
      const status = child.published ? child.agent.status : "starting";
      const idleMs = Math.max(0, Date.now() - child.lastActivityAt);
      return {
        childId: child.record.childId,
        status,
        idleMs,
        label: child.record.label,
        adapter: child.record.adapter,
      };
    });
    const lines =
      residentDetails.length === 0
        ? ["  (no resident children)"]
        : residentDetails.map(
            (child) =>
              `  - childId=${child.childId} status=${child.status} idleMs=${child.idleMs} label="${child.label}" adapter=${child.adapter}`,
          );
    const hint = this.#capacityHint().trim();
    return new AgentPortError(
      "AGENTPORT_CAPACITY",
      [
        headline,
        `adapter "${adapterId}" capacity: ${adapterCeiling} live children; global capacity: ${globalResidents} of ${this.#maxConcurrent}`,
        `resident children (${residents.length} of ${this.#maxConcurrent}${starting === 0 ? "" : `, ${starting} starting`}):`,
        ...lines,
        "interrupt a running child and retry; an idle child is released by its activation, the idle timeout, or the next admission's LRU eviction. A released child keeps its transcript and terminal fact and cold-resumes on its next message.",
        ...(hint === "" ? [] : [hint]),
      ].join("\n"),
      {
        stage: "admission",
        adapter: adapterId,
        details: {
          adapter: adapterId,
          adapterLimit: Number.isFinite(adapterLimit) ? adapterLimit : null,
          adapterResidents,
          globalLimit: this.#maxConcurrent,
          globalResidents,
          residents: residentDetails,
        },
      },
    );
  }
}
