import type { AgentEventDispatch, Inbox, InboxTarget } from "@deepseek-ai/dsh-agent";
import type { MessageId, UserMessage } from "@deepseek-ai/dsh-llm";
import type { Session, SessionEventMap } from "@deepseek-ai/dsh-session";

/**
 * Durable pending-work store for one bridge agent. Mutations append the same
 * `agent/inbox/spliced` events as the native driver, so the host's `inbox`
 * projection, UI pending state, and cold-resume replay see AgentPort children
 * exactly like native children.
 */
export class AgentPortInbox implements Inbox {
  #nextTurn: UserMessage[] = [];
  #nextStep: UserMessage[] = [];

  /**
   * Replay pending work recorded by an earlier process.
   * @param session - child session whose committed inbox splices are folded.
   * @param dispatch - agent-scoped notifications for inbox mutations.
   */
  constructor(
    private readonly session: Session,
    private readonly dispatch: AgentEventDispatch,
  ) {
    for (const event of session.snapshotEvents()) {
      if (event.type !== "agent/inbox/spliced") continue;
      const splice = event.data;
      this.#apply(splice.target, splice.start, splice.removedCount ?? 0, splice.inserted);
    }
  }

  get nextTurn(): readonly UserMessage[] {
    return this.#nextTurn;
  }

  get nextStep(): readonly UserMessage[] {
    return this.#nextStep;
  }

  get hasPending(): boolean {
    return this.#nextTurn.length > 0 || this.#nextStep.length > 0;
  }

  /** Durably cancel all pending input, clearing next-step before next-turn. */
  clear(): void {
    this.splice("next-step", 0, this.nextStep.length, []);
    this.splice("next-turn", 0, this.nextTurn.length, []);
  }

  /**
   * Remove and return the batch proposed for one driver step.
   * @param target - whether this boundary also consumes one queued turn.
   * @param turn - turn that will own the claimed batch.
   * @returns next-step input followed by the queued turn, when requested.
   */
  claim(target: InboxTarget, turn: number): UserMessage[] {
    const claimed = this.#mutate("next-step", 0, this.nextStep.length, [], false);
    if (target === "next-turn") claimed.push(...this.#mutate("next-turn", 0, 1, [], false));
    for (const message of claimed) this.dispatch.emit("agent/inbox/claimed", { message, turn });
    return claimed;
  }

  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, this.#list(target).length, 0, [message]);
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message]);
  }

  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    const location = this.#locate(messageId);
    if (location === undefined) return false;
    this.splice(location.target, location.index, 1, [newMessage]);
    return true;
  }

  remove(messageId: MessageId): boolean {
    const location = this.#locate(messageId);
    if (location === undefined) return false;
    this.splice(location.target, location.index, 1, []);
    return true;
  }

  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[] {
    return this.#mutate(target, start, deleteCount, inserted, true);
  }

  #locate(messageId: MessageId): { target: InboxTarget; index: number } | undefined {
    for (const target of ["next-turn", "next-step"] as const) {
      const index = this.#list(target).findIndex((message) => message.id === messageId);
      if (index >= 0) return { target, index };
    }
    return undefined;
  }

  /**
   * Apply standard splice semantics, durably record the normalized result, and
   * publish the same inserted/discarded notifications as the native inbox.
   */
  #mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    discardRemoved: boolean,
  ): UserMessage[] {
    const inbox = this.#list(target);
    const truncatedStart = Math.trunc(start);
    const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart;
    const actualStart =
      offset < 0 ? Math.max(inbox.length + offset, 0) : Math.min(offset, inbox.length);
    const truncatedDeleteCount = Math.trunc(deleteCount);
    const actualDeleteCount = Math.min(
      Math.max(Number.isNaN(truncatedDeleteCount) ? 0 : truncatedDeleteCount, 0),
      inbox.length - actualStart,
    );
    if (actualDeleteCount === 0 && inserted.length === 0) return [];
    const candidate = inbox.toSpliced(actualStart, actualDeleteCount, ...inserted);
    this.#assertUnique(target, candidate);
    const removed = inbox.slice(actualStart, actualStart + actualDeleteCount);
    const splice: SessionEventMap["agent/inbox/spliced"] = {
      target,
      start: actualStart,
      ...(actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount }),
      inserted,
      ...(discardRemoved && actualDeleteCount > 0 ? { outcome: "canceled" as const } : {}),
    };
    const event = this.session.append("agent/inbox/spliced", splice);
    this.#apply(target, actualStart, actualDeleteCount, event.data.inserted);
    if (discardRemoved) {
      for (const message of removed) this.dispatch.emit("agent/inbox/discarded", { message });
    }
    for (const message of event.data.inserted) {
      this.dispatch.emit("agent/inbox/inserted", { message });
    }
    return removed;
  }

  #apply(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: readonly UserMessage[],
  ): void {
    const next = this.#list(target).toSpliced(start, deleteCount, ...inserted);
    if (target === "next-turn") this.#nextTurn = next;
    else this.#nextStep = next;
  }

  #assertUnique(target: InboxTarget, candidate: readonly UserMessage[]): void {
    const ids = new Set<string>();
    for (const message of target === "next-turn"
      ? [...candidate, ...this.#nextStep]
      : [...this.#nextTurn, ...candidate]) {
      if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`);
      ids.add(message.id);
    }
  }

  #list(target: InboxTarget): UserMessage[] {
    return target === "next-turn" ? this.#nextTurn : this.#nextStep;
  }
}
