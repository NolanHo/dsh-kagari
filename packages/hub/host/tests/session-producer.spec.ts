/**
 * The producer's wiring: which Session events arm a completion, which cancel
 * one, and what a live background job does to the window.
 *
 * The plugin is mounted on a fake cordis context and driven through its own
 * `session/event` listener, so the test covers the path the host runs — the
 * queue alone is tested in `settle.spec.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apply } from "../src/session/index.ts";
import type { SessionEventLike, SessionLike } from "../src/session/map.ts";

const SESSION: SessionLike = { id: "session-1", header: { cwd: "/root/code/mint" } };
const CHILD: SessionLike = {
  id: "session-2",
  header: { cwd: "/root/code/mint", origin: "subagent" },
};

/** One turn that finished normally. */
function turnEnd(turn = 1): SessionEventLike {
  return { type: "turn/end", data: { turn, reason: { kind: "completed" } } };
}

/** Mount the producer and hand back what it pushed and how to drive it. */
function mount(options: { jobs?: readonly string[]; settleSeconds?: number } = {}): {
  pushed: Array<{ kind: string; title: string }>;
  emit: (session: SessionLike, event: SessionEventLike) => void;
  stop: () => void;
  setJobs: (statuses: readonly string[]) => void;
} {
  const pushed: Array<{ kind: string; title: string }> = [];
  let listener: ((session: SessionLike, event: SessionEventLike) => void) | undefined;
  const cleanups: Array<() => unknown> = [];
  let jobs: readonly string[] = options.jobs ?? [];

  const scoped = {
    inject: (_names: string[], run: (ctx: unknown) => void): void => run(scoped),
    effect: (scope: () => (() => unknown) | void): void => {
      const off = scope();
      if (typeof off === "function") cleanups.push(off);
    },
    on: (
      _name: string,
      next: (session: SessionLike, event: SessionEventLike) => void,
    ): (() => void) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
    get: (name: string): unknown => {
      if (name === "hub")
        return {
          push: async (entry: { kind: string; title: string }) => {
            pushed.push(entry);
            return { ok: true };
          },
        };
      if (name === "jobs") return { list: () => jobs.map((status) => ({ status })) };
      return undefined;
    },
  };

  apply(scoped as never, { settleSeconds: options.settleSeconds ?? 10 });

  return {
    pushed,
    emit: (session, event) => {
      listener?.(session, event);
    },
    stop: () => {
      for (const cleanup of cleanups) void cleanup();
    },
    setJobs: (statuses) => {
      jobs = statuses;
    },
  };
}

describe("dsh-hub/session producer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds a completion for the whole window before delivering it", () => {
    const producer = mount();
    producer.emit(SESSION, turnEnd());

    vi.advanceTimersByTime(9_999);
    expect(producer.pushed).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(producer.pushed).toHaveLength(1);
    expect(producer.pushed[0]?.kind).toBe("session.completed");
    producer.stop();
  });

  it("drops the completion when the Session gets another turn or message", () => {
    const producer = mount();
    producer.emit(SESSION, turnEnd());
    producer.emit(SESSION, { type: "turn/start", data: { turn: 2 } });
    vi.advanceTimersByTime(20_000);
    expect(producer.pushed).toHaveLength(0);

    producer.emit(SESSION, turnEnd(2));
    producer.emit(SESSION, { type: "user/message", data: {} });
    vi.advanceTimersByTime(20_000);
    expect(producer.pushed).toHaveLength(0);
    producer.stop();
  });

  it("waits another window while a background job is still running", () => {
    const producer = mount({ jobs: ["running"] });
    producer.emit(SESSION, turnEnd());

    vi.advanceTimersByTime(10_000);
    expect(producer.pushed).toHaveLength(0);

    producer.setJobs([]);
    vi.advanceTimersByTime(10_000);
    expect(producer.pushed).toHaveLength(1);
    producer.stop();
  });

  it("delivers an approval without waiting", () => {
    const producer = mount();
    producer.emit(SESSION, { type: "approval/asked", data: { id: "a1", toolName: "bash" } });
    expect(producer.pushed).toHaveLength(1);
    expect(producer.pushed[0]?.kind).toBe("session.approval");
    producer.stop();
  });

  it("keeps one completion per Session while the window is open", () => {
    const producer = mount();
    producer.emit(SESSION, turnEnd(1));
    producer.emit(SESSION, turnEnd(2));

    vi.advanceTimersByTime(10_000);
    expect(producer.pushed).toHaveLength(1);
    producer.stop();
  });

  it("delivers at once when the window is disabled", () => {
    const producer = mount({ settleSeconds: 0 });
    producer.emit(SESSION, turnEnd());
    expect(producer.pushed).toHaveLength(1);
    producer.stop();
  });

  it("ignores a subagent child", () => {
    const producer = mount();
    producer.emit(CHILD, turnEnd());
    vi.advanceTimersByTime(20_000);
    expect(producer.pushed).toHaveLength(0);
    producer.stop();
  });

  it("drops a waiting completion when the plugin is torn down", () => {
    const producer = mount();
    producer.emit(SESSION, turnEnd());
    producer.stop();
    vi.advanceTimersByTime(20_000);
    expect(producer.pushed).toHaveLength(0);
  });
});
