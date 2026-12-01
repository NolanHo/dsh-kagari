/**
 * `kagari-job-condition` — wait on a job's output for a condition, in the harness.
 *
 * The pathology this exists for: a model starts a producer, points it at a log,
 * then wraps its own poll loop in a deadline —
 * `timeout 3600 bash -c 'while ! grep -q ready run.log; do sleep 10; done'`.
 * Nothing inside that command can know the producer died, so the loop sleeps
 * until its own deadline: an hour of the turn spent waiting for a fact that was
 * already false. The harness knows, because the producer is its job — the
 * settle event arrives whether or not a log line was ever written.
 *
 * So the wait becomes a tool instead of a shell loop:
 * - `match` returns as soon as the job's output contains the pattern;
 * - a job that settles without matching answers **immediately** with
 *   `state: "settled"` — the fail-fast a shell loop cannot have;
 * - `timeout_ms` keeps the cost of waiting visible in the transcript instead of
 *   hiding it inside a long `timeout` wrapper.
 *
 * A job that settled before the call answers from its ring: matching output
 * still matches, and a settled non-match is the same immediate answer.
 */

export const name = "kagari-job-condition";

export const inject = ["jobs", "tools"];

/**
 * Longest single wait.
 *
 * Three minutes: a conditional wait is a rendezvous with a producer, not an
 * observation window, and the job keeps running either way — the caller can
 * wait again. A longer single wait only hides a producer that is never coming.
 */
const MAX_TIMEOUT_MS = 180_000;
/** Floor keeps a typo from becoming a busy loop against the ring. */
const MIN_TIMEOUT_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 120_000;
/** Internal poll while waiting: the ring lives in this process, so this is cheap. */
const TICK_MS = 250;
/** Matched context one answer carries. */
const TAIL_CHARS = 2_000;
/** Pattern scanning window, so a chatty job cannot grow this call's memory. */
const SCAN_CHARS = 64_000;

/**
 * Resolve the caller's timeout, refusing a value outside the supported window.
 *
 * Clamping used to be silent, which let a caller believe it had waited five
 * minutes when the tool had quietly waited three. A wrong number is a mistake
 * worth naming: the answer says which bound was crossed and what the window is,
 * so the next call is right instead of merely harmless.
 * @param {unknown} requested - `timeout_ms` from the call.
 * @returns {number} milliseconds within [MIN_TIMEOUT_MS, MAX_TIMEOUT_MS].
 */
export function resolveTimeout(requested) {
  if (requested === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    throw new Error(
      `job_wait: "timeout_ms" must be a number of milliseconds, got ${String(requested)}`,
    );
  }
  const value = Math.trunc(requested);
  if (value < MIN_TIMEOUT_MS) {
    throw new Error(
      `job_wait: "timeout_ms" ${value} is below the ${MIN_TIMEOUT_MS}ms floor; pass at least ${MIN_TIMEOUT_MS}`,
    );
  }
  if (value > MAX_TIMEOUT_MS) {
    throw new Error(
      `job_wait: "timeout_ms" ${value} exceeds the ${MAX_TIMEOUT_MS}ms cap (three minutes); wait again instead of waiting longer`,
    );
  }
  return value;
}

/**
 * Compile the caller's `match` into a predicate.
 *
 * A plain string is a literal substring: the common case is a readiness word,
 * and a regex would make `ready.` silently mean something else.
 * @param {unknown} match - optional literal, or `{ pattern }` for a regex.
 * @returns {{ test: (text: string) => boolean } | undefined} the predicate.
 */
export function compileMatch(match, regex = false) {
  if (match === undefined) return undefined;
  if (typeof match === "string" && match !== "") {
    if (!regex) return { test: (text) => text.includes(match) };
    try {
      const compiled = new RegExp(match, "u");
      return { test: (text) => compiled.test(text) };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`job_wait: invalid pattern (${detail})`);
    }
  }
  if (typeof match === "object" && match !== null && typeof match.pattern === "string") {
    let regex;
    try {
      regex = new RegExp(match.pattern, "u");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`job_wait: invalid pattern (${detail})`);
    }
    return { test: (text) => regex.test(text) };
  }
  throw new Error('job_wait: "match" must be a non-empty string or { pattern }');
}

/**
 * Keep the tail of a growing buffer.
 * @param {string} text - accumulated output.
 * @param {number} max - maximum retained characters.
 * @returns {string} the retained tail.
 */
function keepTail(text, max) {
  return text.length <= max ? text : text.slice(text.length - max);
}

export function apply(ctx) {
  ctx.tools.register({
    name: "job_wait",
    // 中文：用工具等条件，不要在 shell 里写轮询循环。job 是 harness 的对象：
    // 它结算了而没匹配上，这个调用立刻返回；shell 里的 `while … sleep` 永远
    // 不知道生产者已经死了，只会把自己的 timeout 睡满。
    description:
      'Wait for a background job\'s output to contain a string (or match a regular expression when `regex` is true), or for the job to finish. A job that settles without a match returns at once with state "settled" — the fail-fast a `timeout … while … sleep` loop cannot have, because a shell loop cannot see that the producer died. `timeout_ms` bounds the wait (default 120000, max 180000); a value outside that window is refused rather than clamped.',
    parameters: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job id returned by the tool that started the background work.",
        },
        // 中文：不要嵌套对象。模型写 `{ pattern: "…" }` 时会漏引号，宿主按严格 JSON
        // 解析参数，于是整个调用在到达工具之前就失败（实测：`{ pattern: "cases passed" }`）。
        // 扁平两个字段——字面量 + 是否当正则——把这一类语法错误从根上去掉。
        match: {
          type: "string",
          description:
            "Text to find in the job output. Omit to wait for the job to finish. Set `regex: true` to treat it as a regular expression.",
        },
        regex: {
          type: "boolean",
          description: "Treat `match` as a regular expression instead of a literal substring.",
        },
        timeout_ms: {
          type: "integer",
          description:
            "Bound on the wait in milliseconds: 120000 is two minutes and the default. The window is 1000 to 180000 (three minutes); a value outside it is refused, so wait again rather than waiting longer.",
        },
      },
      required: ["job_id"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["state", "jobId", "status"],
        properties: {
          state: { type: "string" },
          jobId: { type: "string" },
          status: { type: "string" },
          elapsedMs: { type: "number" },
          output: { type: "string" },
        },
      },
      render: (_args, value) => {
        const head =
          value.state === "matched"
            ? `job ${value.jobId} matched (${value.status}) after ${value.elapsedMs}ms`
            : value.state === "settled"
              ? `job ${value.jobId} settled (${value.status}) after ${value.elapsedMs}ms without a match`
              : `job ${value.jobId} still ${value.status} after ${value.elapsedMs}ms`;
        return [{ type: "text", text: value.output ? `${head}\n${value.output}` : head }];
      },
      presentationMeta: (_args, value) => ({ jobId: value.jobId, state: value.state }),
    },
    presentCall(args) {
      const jobId = typeof args?.job_id === "string" ? args.job_id : "job";
      const match = typeof args?.match === "string" ? ` for ${args.match}` : "";
      return { card: "generic", title: `Wait on ${jobId}${match}` };
    },
    presentResult(_args, result) {
      const text = (result.content ?? []).map((block) => block.text ?? "").join("");
      return { card: "generic", title: "Job wait", content: [{ type: "text", text }] };
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const owner = exec.agent?.id;
      if (owner === undefined) throw new Error("job_wait requires a calling agent");
      const jobId = typeof args.job_id === "string" ? args.job_id : "";
      if (jobId === "") throw new Error('job_wait: "job_id" must be a non-empty string');
      const matcher = compileMatch(args.match, args.regex === true);
      const timeoutMs = resolveTimeout(args.timeout_ms);
      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;

      let cursor = 0;
      let seen = "";
      const drain = () => {
        const read = ctx.jobs.readAt(jobId, cursor, owner);
        cursor = read.next;
        seen = keepTail(seen + read.chunks.map((chunk) => chunk.text).join(""), SCAN_CHARS);
      };
      const answer = (state, job) => ({
        state,
        jobId,
        status: job.status,
        elapsedMs: Date.now() - startedAt,
        ...(seen === "" ? {} : { output: keepTail(seen, TAIL_CHARS) }),
      });

      for (;;) {
        const job = ctx.jobs.get(jobId, owner);
        drain();
        // Cancellation belongs to the operator, not to the caller: an interrupted
        // turn must stop waiting now instead of at its deadline. The host hands
        // every tool the turn's signal and the wait below is already sliced to
        // TICK_MS, so observing it costs at most one tick.
        if (exec.signal?.aborted === true) return answer("cancelled", job);
        if (matcher !== undefined && matcher.test(seen)) return answer("matched", job);
        const live = job.status === "running" || job.status === "stopping";
        // The whole point: a dead producer answers now, not at the deadline.
        if (!live) return answer("settled", job);
        const remaining = deadline - Date.now();
        if (remaining <= 0) return answer("timeout", job);
        // The host's wait is event-driven and already accepts the caller's
        // signal: passing it cancels the sleep the moment the turn is aborted,
        // with no polling. The tick check above stays as the portable path for a
        // host that ignores the argument.
        try {
          await ctx.jobs.wait(jobId, Math.min(TICK_MS, remaining), owner, exec.signal);
        } catch (error) {
          if (exec.signal?.aborted === true) return answer("cancelled", job);
          throw error;
        }
      }
    },
  });
}
