/**
 * `kagari-shell-adopt` — turn a session's remote runs into jobs.
 *
 * A `shell` call with `background: true` registers a job in the session that
 * started it. The run itself lives on the target host and survives that
 * session, so the next session must be able to pick it up: without an adoption
 * pass, a run that outlived its session would never produce a completion
 * notice, and `job_output` would never see it.
 *
 * One pass runs per agent, before its first step:
 *
 * - a row still `running` becomes a job that polls `supRead` from offset zero,
 *   so the new job's ring starts with the output the old session saw;
 * - a row already finished but never delivered settles immediately from the
 *   controller's cached streams, which produces the completion notice;
 * - a row owned by nobody is left alone: another session's work is not this
 *   session's business, and neither is an operator's stray run.
 *
 * The pass is idempotent: a run already claimed by a live job of this session
 * is skipped, and replaying never clears a claim.
 */

export const name = "kagari-shell-adopt";

export const inject = ["jobs"];

/** Supervisor states that mean "still running" in the controller's index. */
const LIVE_STATES = new Set(["starting", "running"]);

/** States that mean the run is over. */
const DONE_STATES = new Set(["exited", "killed", "lost"]);

/**
 * Poll window for an adopted run.
 *
 * Long enough that a quiet build costs one round trip per window, short enough
 * that a completion surfaces while the model is still in its turn.
 */
const POLL_WAIT_MS = 15_000;

/** Byte budget per stream per poll. */
const READ_LIMIT = 64 * 1024;

/** Human byte size for the progress line. */
function bytes(value) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/** Elapsed time as `2m14s` / `41s`. */
function elapsed(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  return minutes === 0 ? `${total}s` : `${minutes}m${String(total % 60).padStart(2, "0")}s`;
}

/** Outcome facts for one finished run. */
function outcome(row) {
  return {
    status: row.state === "killed" ? "killed" : "completed",
    detail:
      row.exitCode === null || row.exitCode === undefined
        ? `signal ${row.signal ?? "unknown"}`
        : `exit code: ${row.exitCode}`,
  };
}

/**
 * Register one job that carries an adopted run.
 *
 * `seed` replays everything the run produced so far into the new ring, so a
 * model that was not there when the command started still sees its output.
 */
function adopt(ctx, hosts, owner, row) {
  const streams = { stdout: "", stderr: "" };
  const readStream = (from, channel) => ({
    text: streams[channel].slice(from),
    nextOffset: streams[channel].length,
    lossy: false,
  });

  if (DONE_STATES.has(row.state)) {
    // Already over: settle at once with the controller's cached streams.
    const startedAt = Date.now();
    return ctx.jobs.start({
      kind: "shell",
      label: `adopted ${row.host}: ${String(row.command).slice(0, 60)}`,
      ...(owner === undefined ? {} : { owner }),
      output: [
        { channel: "stdout", read: (from) => readStream(from, "stdout") },
        { channel: "stderr", read: (from) => readStream(from, "stderr") },
      ],
      run: (job) => {
        const done = (async () => {
          try {
            const read = await hosts.readRun({ runId: row.id, sinceOut: 0, sinceErr: 0 });
            streams.stdout = read.stdout;
            streams.stderr = read.stderr;
            job.updateProgress(
              `settled ${elapsed(Date.now() - startedAt)} · ${bytes(streams.stdout.length)}`,
            );
            return outcome({
              ...row,
              state: read.state,
              exitCode: read.exitCode,
              signal: read.signal,
            });
          } catch (error) {
            return {
              status: "failed",
              detail: error instanceof Error ? error.message : String(error),
            };
          }
        })();
        return { cancel: () => {}, done };
      },
    });
  }

  // Still running: keep polling from the first byte this session never saw.
  return ctx.jobs.start({
    kind: "shell",
    label: `adopted ${row.host}: ${String(row.command).slice(0, 60)}`,
    ...(owner === undefined ? {} : { owner }),
    output: [
      { channel: "stdout", read: (from) => readStream(from, "stdout") },
      { channel: "stderr", read: (from) => readStream(from, "stderr") },
    ],
    run: (job) => {
      let cancelled = false;
      const startedAt = Date.now();
      const done = (async () => {
        let sinceOut = 0;
        let sinceErr = 0;
        for (;;) {
          if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
          let step;
          try {
            step = await hosts.readRun({
              runId: row.id,
              sinceOut,
              sinceErr,
              limitBytes: READ_LIMIT,
              waitMs: POLL_WAIT_MS,
            });
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 2_000));
            continue;
          }
          const fresh = step.stdout !== "" || step.stderr !== "";
          streams.stdout += step.stdout;
          streams.stderr += step.stderr;
          sinceOut = step.nextOut;
          sinceErr = step.nextErr;
          if (!fresh) {
            // A read that returns no bytes and no terminal state would spin;
            // the controller normally blocks for `waitMs`, so this only fires
            // when it cannot.
            await new Promise((resolve) => setTimeout(resolve, 1_000));
          }
          const pid = step.pid === null ? "" : ` · pid ${step.pid}`;
          job.updateProgress(
            `adopted, running ${elapsed(Date.now() - startedAt)} · ${bytes(streams.stdout.length + streams.stderr.length)}${pid}`,
          );
          if (DONE_STATES.has(step.state)) {
            return outcome(
              step.state === "killed"
                ? { ...row, state: "killed" }
                : { ...row, state: step.state, ...step },
            );
          }
        }
      })();
      return {
        cancel: () => {
          cancelled = true;
          void hosts.killRun(row.id);
        },
        done,
      };
    },
  });
}

export function apply(ctx, config = {}) {
  const hosts = () => ctx.get(config.hostsService ?? "shelloutHosts");
  /** agentId -> run ids this session already took over. */
  const adopted = new Map();

  const pass = async (agent) => {
    const service = hosts();
    if (service === undefined) return;
    const owner = agent.id;
    const seen = adopted.get(owner) ?? new Set();
    adopted.set(owner, seen);
    let rows;
    try {
      rows = await service.listRuns({ owner, state: "all" });
    } catch {
      // A controller that is down or old must not break the turn.
      return;
    }
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      if (!LIVE_STATES.has(row.state) && !DONE_STATES.has(row.state)) continue;
      // Only this session's own work is adopted. An unclaimed run belongs to
      // nobody: adopting it would let any session seize an operator's command.
      if (row.owner !== owner) continue;
      const jobId = adopt(ctx, service, owner, row);
      seen.add(row.id);
      try {
        await service.claimRun({ runId: row.id, owner, jobRef: jobId });
      } catch {
        // The claim is bookkeeping; the job already exists either way.
      }
    }
  };

  ctx.effect(
    () =>
      ctx.on("agent/pre-step", async ({ agent }, next) => {
        // Adoption is a per-agent prologue, not a per-step cost: the second
        // step of the same agent finds every run already in `seen`.
        await pass(agent).catch(() => {});
        return next();
      }),
    "kagari-shell-adopt.pre-step",
  );

  return { pass };
}
