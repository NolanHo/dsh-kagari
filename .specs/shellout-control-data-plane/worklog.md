# Shellout control/data plane worklog

## 2026-11-23

### Trigger

Production dsh-web was responsive (HTTP 200, session/list 200, model gateway 200) while seven
kagari Sessions stayed at `step/end`/`turn/start` without a following `step/start`.

Observed evidence:

- dsh-web to runner Unix socket had about 39 KB queued;
- runner was executing `ssh ... sup read ... 180000` for run
  `4d82228a-f6bc-49a8-97a7-95c7bf4a7721` (`bash /root/cowork-work/waitlanes.sh`);
- `kagari-shell-adopt` called `listRuns()` on every `agent/pre-step`;
- the runner's frame loop dispatched requests serially;
- every read/list also spawned a fresh ssh process.

Sessions advanced once when a read window expired, then stopped again when the next read started.

### Implemented

- `.specs/shellout-control-data-plane/spec.md`: architecture and acceptance.
- Host:
  - `packages/shellout/host/src/core/client.ts`: per-request local deadlines; late replies are
    ignored and never close the connection.
  - `packages/shellout/host/src/dsh/host-service.ts`: control/watch/kill connection roles; 2s
    control deadlines, 30s start, read deadline = wait + 30s; `watchRun` async subscription;
    independent stdout/stderr reads; `stats()` counters; no data-plane fallback to control.
  - `packages/shellout/host/src/index.ts`: dedicated watch connection.
  - `packages/shellout/host/src/dsh/tool.ts`: background jobs consume `watchRun`; cancellation
    aborts the subscription and sends the existing kill.
- Runner:
  - `packages/shellout/runner-rs/src/server.rs`: concurrent request dispatch (64 in flight),
    ordered frame writes under one writer mutex, sequential hello, reaping and abort on EOF.
  - `packages/shellout/runner-rs/src/supclient.rs`: parallel stdout/stderr drain; OpenSSH control
    master reuse (`ControlMaster=auto`, `ControlPersist=60s`, `ControlPath=/tmp/dsh-shellout-%C`)
    unless the host supplies `ControlMaster`/`ControlPath`.
- Adoption:
  - `packages/kagari/presets/kagari/plugins/shell-adopt/index.js`: each agent at most one adoption
    pass, 500ms first-step bound, 30s retry backoff, no repeated per-step `listRuns`.
- Tests:
  - host request deadline test (`tests/client.spec.ts`);
  - host `watchRun` two-stream/offset test;
  - adoption once/bounded/backoff tests;
  - L2 `concurrent-control` scenario: `supList` returns while a 5s `supRead` is waiting.
- Docs:
  - shellout README, host README, execution-plane, rust-runner docs.
- Gate / CI prerequisites:
  - `tools/dsh-surface.json` records the pre-existing `kagariAdmission` service.
  - `sup/pty.rs` passes `null_mut()` for openpty's termios argument; darwin libc rejects the const pointer.
  - Host integration tests resolve release artifacts when debug is absent, so the CI check job does not skip them.

Branch: `shellout-control-data-plane`; PR: https://github.com/NolanHo/dsh-kagari/pull/75; merged as `eb08be6`.

### Verification

- `cargo test --manifest-path packages/shellout/runner-rs/Cargo.toml -- --test-threads=1`:
  34 + 16 + 6 + 28 + 13 tests pass.
- `cargo build --release ... --bins`: pass.
- `accept-l2.sh`: pass, including `concurrent-control` with `supList` in 1ms while the read was
  still pending.
- `pnpm test`: shellout host 20 pass / 1 skip (including watch cancellation); kagari 318 pass; all workspace packages pass.
- `pnpm build`: pass.
- `pnpm typecheck`: pass.
- `node tools/check-repo.mjs`: 7/7 gates pass (91 docs).
- `pnpm fmt:check`: pass.
- `pnpm lint`: warnings only; no errors (pre-existing warnings remain).

### Deviations / decisions

- `supWatch` is a **host subscription API**, not a new wire method. The wire stays protocol 2.0
  `supRead`; the data connection and concurrent runner dispatch remove the control-plane
  head-of-line blocking without a protocol version change.
- `supStart`'s local deadline is 30s, not 2s, because a first run may install the helper.
- A missing watch connection is a data-plane failure. It never falls back to the control
  connection, preserving the core invariant.
- No remote daemon was added; SSH reuse is OpenSSH control-master multiplexing.
- Production was not restarted or reconfigured. Deployment requires owner authorization because
  `AGENTS.md` forbids restarting production dsh-web without it.

### Deployment plan

1. Merge this branch after CI.
2. Build/install host `lib/` and runner release binaries in the production checkout.
3. With owner authorization, restart `dsh-runner` (commands survive; active reads reconnect) and
   `dsh-web` (active turns are interrupted).
4. Smoke: session/list, short background shell job, read-vs-list latency, and a running Session
   reaching its next `step/start`.
5. Roll back binaries/profile from the recorded backup path on failure.

### Production deployment (2026-11-23)

- Backed up the old runner binaries and host `lib/` to
  `/root/dsh-web/backups/shellout-control-data-plane-20261123/`.
- Built the merged main checkout (`pnpm build`, release runner binaries).
- Restarted only `dsh-runner`; it now runs pid 3705399 from the new binary.
- Old dsh-web remained running, as the repository requires explicit owner authorization for a
  dsh-web restart. The new runner's concurrent dispatch immediately unblocked the old host:
  `session-5425…`, `53c7…`, `2a6d…`, and `da15…` all wrote a fresh `step/start` after the
  restart; `9cf1…` reached `turn/end`. The runner had one live read and no control queueing.
- The new host code (watch connection, deadlines, one-pass adoption) is built into the checkout
  but is not loaded by the running dsh-web. Activating it requires a dsh-web restart, which
  interrupts active turns; awaiting explicit authorization.

### 2026-11-23 follow-up: stale controller socket

After the dsh-web restart, the plugin manager listed `shellout` active but the process had no
runner connection. `/root/.dsh/shellout/control.sock` existed, but its path inode differed from
the live listener inode: another runner had bound and then exited on the same path, leaving the
production listener reachable only to its already-connected peers.

- Restarted `dsh-runner` to restore the path (new pid 1047534), then hot-reloaded the shellout
  plugin with `pluginManager/setPluginEnabled` disable/enable. The runner then showed three
  connections (control/watch/kill).
- Added a `<socket>.lock` claim in the runner before unlinking/binding the socket. It prevents a
  different state directory from replacing a live controller path. Tests cover two claimants.
