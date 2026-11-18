import type { ExternalEvent } from "./types.ts";

/** Push-to-pull bridge between a product callback stream and an async iterable. */
export class EventQueue {
  readonly #values: ExternalEvent[] = [];
  readonly #waiters: Array<{
    readonly resolve: (result: IteratorResult<ExternalEvent>) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  #done = false;
  #failure: unknown;

  push(event: ExternalEvent): void {
    if (this.#done) return;
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      waiter.resolve({ done: false, value: event });
      return;
    }
    this.#values.push(event);
  }

  end(): void {
    if (this.#done) return;
    this.#done = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter.resolve({ done: true, value: undefined as never });
    }
  }

  fail(error: unknown): void {
    if (this.#done) return;
    this.#failure = error;
    this.#done = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter.reject(error);
    }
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
    const { promise, resolve, reject } = Promise.withResolvers<IteratorResult<ExternalEvent>>();
    this.#waiters.push({ resolve, reject });
    return promise;
  }
}
