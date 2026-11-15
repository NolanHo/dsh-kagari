import type { Inbox, InboxTarget } from "@deepseek-ai/dsh-agent";
import type { MessageId, UserMessage } from "@deepseek-ai/dsh-llm";

/**
 * Process-local pending-work store for one bridge agent. Durable inbox
 * splices are not needed while the product runtime owns its own queue; the
 * session log remains the durable transcript.
 */
export class AgentPortInbox implements Inbox {
  #nextTurn: UserMessage[] = [];
  #nextStep: UserMessage[] = [];

  get nextTurn(): readonly UserMessage[] {
    return this.#nextTurn;
  }

  get nextStep(): readonly UserMessage[] {
    return this.#nextStep;
  }

  get hasPending(): boolean {
    return this.#nextTurn.length > 0 || this.#nextStep.length > 0;
  }

  clear(): void {
    this.#nextTurn = [];
    this.#nextStep = [];
  }

  append(target: InboxTarget, message: UserMessage): void {
    this.#list(target).push(message);
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    this.#list(target).unshift(message);
  }

  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    const list = this.#find(messageId);
    if (list === undefined) return false;
    const index = list.findIndex((message) => message.id === messageId);
    if (index < 0) return false;
    list.splice(index, 1, newMessage);
    return true;
  }

  remove(messageId: MessageId): boolean {
    const list = this.#find(messageId);
    if (list === undefined) return false;
    const index = list.findIndex((message) => message.id === messageId);
    if (index < 0) return false;
    list.splice(index, 1);
    return true;
  }

  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[] {
    return this.#list(target).splice(start, deleteCount, ...inserted);
  }

  shift(): UserMessage | undefined {
    return this.#nextTurn.shift() ?? this.#nextStep.shift();
  }

  #list(target: InboxTarget): UserMessage[] {
    return target === "next-turn" ? this.#nextTurn : this.#nextStep;
  }

  #find(messageId: MessageId): UserMessage[] | undefined {
    if (this.#nextTurn.some((message) => message.id === messageId)) {
      return this.#nextTurn;
    }
    if (this.#nextStep.some((message) => message.id === messageId)) {
      return this.#nextStep;
    }
    return undefined;
  }
}
