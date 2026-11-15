import type { ExternalEvent } from "./types.ts";

/** Push-to-pull bridge between a product callback stream and an async iterable. */
export class EventQueue {
  readonly #values: ExternalEvent[] = [];
  readonly #waiters: Array<(result: IteratorResult<ExternalEvent>) => void> = [];
  #done = false;
  #failure: unknown;

  push(event: ExternalEvent): void {
    if (this.#done) return;
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      waiter({ done: false, value: event });
      return;
    }
    this.#values.push(event);
  }

  end(): void {
    if (this.#done) return;
    this.#done = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter({ done: true, value: undefined as never });
    }
  }

  fail(error: unknown): void {
    this.#failure = error;
    this.end();
  }

  next(): Promise<IteratorResult<ExternalEvent>> {
    const value = this.#values.shift();
    if (value !== undefined) {
      return Promise.resolve({ done: false, value });
    }
    if (this.#done) {
      if (this.#failure !== undefined) return Promise.reject(this.#failure);
      return Promise.resolve({ done: true, value: undefined as never });
    }
    const { promise, resolve } = Promise.withResolvers<IteratorResult<ExternalEvent>>();
    this.#waiters.push(resolve);
    return promise;
  }
}
