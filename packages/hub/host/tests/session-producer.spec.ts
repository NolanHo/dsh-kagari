/**
 * The producer's wiring: which Session events arm a completion, which cancel
 * one, which merely restart the window, and what a live background job does.
 *
 * The plugin is mounted on a fake cordis context and driven through its own
 * `session/event` listener, so the test covers the path the host runs — the
 * queue alone is tested in `settle.spec.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apply } from "../src/session/index.ts";
import type { SessionEventLike, SessionLike } from "../src/session/map.ts";

const SESSION: SessionLike = { id: "session-1", header: { cwd: "/workspace/mint" } };
const CHILD: SessionLike = {
  id: "session-2",
  header: { cwd: "/workspace/mint", origin: "subagent" },
};

/** One turn that finished with the given reason. */
function turnEnd(kind = "completed", turn = 1): SessionEventLike {
  return { type: "turn/end", data: { turn, reason: { kind } } };
}

/** One job record the fake registry answers with. */
interface FakeJob {
  status: string;
  owner?: string;
}

/** Mount the producer and hand back what it pushed and how to drive it. */
function mount(
  options: { jobs?: readonly FakeJob[]; settleSeconds?: number; title?: string } = {},
): {
  pushed: Array<{ kind: string; title: string; body?: string }>;
  emit: (session: SessionLike, event: SessionEventLike) => void;
  stop: () => void;
  setJobs: (jobs: readonly FakeJob[]) => void;
  reads: () => number;
  breakJobs: () => void;
} {
  const pushed: Array<{ kind: string; title: string; body?: string }> = [];
  let listener: ((session: SessionLike, event: SessionEventLike) => void) | undefined;
  const cleanups: Array<() => unknown> = [];
  let jobs: readonly FakeJob[] = options.jobs ?? [];
  let broken = false;
  let reads = 0;

  const scoped = {
    inject: (_names: string[], run: (ctx: unknown) => void): void => run(scoped),
    effect: (scope: () => (() => unknown) | void): void => {
      const off = scope();
      if (typeof off === "function") cleanups.push(off);
    },
    on: (
      eventName: string,
      next: (session: SessionLike, event: SessionEventLike) => void,
    ): (() => void) => {
      if (eventName === "session/event") {
        listener = next;
        return () => {
          listener = undefined;
        };
      }
      return () => {};
    },
    get: (name: string): unknown => {
      if (name === "hub")
        return {
          push: async (entry: { kind: string; title: string; body?: string }) => {
            pushed.push(entry);
            return { ok: true };
          },
        };
      if (name === "sessionTitle" && options.title !== undefined)
        return {
          get: () => ({ title: options.title }),
        };
      if (name === "jobs")
        return {
          list: () => {
            reads += 1;
            if (broken) throw new Error("registry unavailable");
            return jobs;
          },
        };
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
    setJobs: (next) => {
      jobs = next;
    },
    reads: () => reads,
    breakJobs: () => {
      broken = true;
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

  it("drops the completion when a new turn starts", () => {
    const producer = mount();
    producer.emit(SESSION, turnEnd());
    producer.emit(SESSION, { type: "turn/start", data: { turn: 2 } });

    vi.advanceTimersByTime(20_000);
    expect(producer.pushed).toHaveLength(0);

    // That turn's own end arms again.
    producer.emit(SESSION, turnEnd("completed", 2));
    vi.advanceTimersByTime(10_000);
    expect(producer.pushed).toHaveLength(1);
    producer.stop();
  });

  it("restarts the window for a message that may never wake the Session", () => {
    const producer = mount();
    producer.emit(SESSION, turnEnd());
    vi.advanceTimersByTime(9_000);
    // An injected message that does not start a turn: still a true completion,
    // so it waits another window instead of being lost.
    producer.emit(SESSION, { type: "agent/inbox/spliced", data: {} });

    vi.advanceTimersByTime(9_999);
    expect(producer.pushed).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(producer.pushed).toHaveLength(1);
    producer.stop();
  });

  it("restarts the window for a message from the human that starts nothing", () => {
    const producer = mount();
    producer.emit(SESSION, turnEnd());
    producer.emit(SESSION, { type: "user/message", data: {} });

    vi.advanceTimersByTime(10_000);
    expect(producer.pushed).toHaveLength(1);
    producer.stop();
  });

  it("delivers an interruption at once", () => {
    const producer = mount();
    producer.emit(SESSION, turnEnd("error"));
    expect(producer.pushed).toHaveLength(1);
    expect(producer.pushed[0]?.kind).toBe("session.error");
    producer.stop();
  });

  it("waits another window while this Session's job is still running", () => {
    const producer = mount({ jobs: [{ status: "running", owner: "session-1" }] });
    producer.emit(SESSION, turnEnd());

    vi.advanceTimersByTime(10_000);
    expect(producer.pushed).toHaveLength(0);

    producer.setJobs([{ status: "completed", owner: "session-1" }]);
    vi.advanceTimersByTime(10_000);
    expect(producer.pushed).toHaveLength(1);
    producer.stop();
  });

  it("is not silenced by a job another Session owns or by an unowned one", () => {
    const producer = mount({
      jobs: [{ status: "running", owner: "session-other" }, { status: "running" }],
    });
    producer.emit(SESSION, turnEnd());
    vi.advanceTimersByTime(10_000);
    expect(producer.pushed).toHaveLength(1);
    producer.stop();
  });

  it("still delivers when the job registry cannot answer", () => {
    const producer = mount();
    producer.breakJobs();
    producer.emit(SESSION, turnEnd());
    vi.advanceTimersByTime(10_000);
    expect(producer.pushed).toHaveLength(1);
    expect(producer.reads()).toBeGreaterThan(0);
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
    producer.emit(SESSION, turnEnd("completed", 1));
    producer.emit(SESSION, turnEnd("completed", 2));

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

  it("captures the turn's assistant reply snippet and real session title", () => {
    const producer = mount({ settleSeconds: 0, title: "2026-12-24 08:00 - 每日日报·早版" });
    producer.emit(SESSION, {
      type: "assistant/message",
      data: { message: { content: "**早报完成**：入选 22 条，主线是算力重定价。" } },
    });
    producer.emit(SESSION, turnEnd());
    expect(producer.pushed).toHaveLength(1);
    expect(producer.pushed[0]?.title).toBe("每日日报·早版");
    expect(producer.pushed[0]?.body).toBe("早报完成：入选 22 条，主线是算力重定价。");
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
