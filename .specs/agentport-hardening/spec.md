# AgentPort Codex dispatch hardening

Status: implemented (2026-11-17)

> Verification (2026-11-17): full `pnpm test`, workspace `pnpm typecheck`,
> `fmt:check`, `pnpm lint`, `check:repo`, and the AgentPort build pass. AgentPort
> has 92 passing tests; KAGARI's suite has 355, including the concurrent
> job-wait addition. An isolated web instance actually launched a Codex child
> that returned `ISOLATED_OK`; it also exposed two KAGARI `subagent_read` races
> (a lossless-JSON Symbol escape and treating a just-spawned non-running child
> as a settled failure), both fixed with regression tests. The integration fix
> in `EventQueue.fail` rejects waiting readers instead of resolving them with
> `done`, which is required for the process-exit and failed-turn paths to reach
> `BridgeAgent`.

## Goal

Make external Codex dispatch failures observable, bounded, and recoverable instead of
returning a successful child id that later stalls, silently completes, or holds a
resident process indefinitely.

The change covers the concrete failure classes found in the local session corpus:

- `spawn` returned a child id, then the child stopped after `turn/start` / `step/start`
  with no `turn/end`.
- Codex emitted a failed or interrupted turn, but AgentPort dropped `turn.error` and the
  standalone `error` notification, so the child could appear completed with no output.
- A Codex app-server process could exit after `turn/start`; the prompt queue had no
  process-exit path and could wait forever.
- `initialize`, `thread/start`, `thread/resume`, and `turn/start` had no request deadline;
  the configured `timeoutMs` was unused by the Codex adapter.
- Long Codex reasoning produced no durable activity, so KAGARI's 300s stall heuristic
  interrupted healthy work and reported an ambiguous `aborted` turn.
- Role-channel and model-alias errors were common but were reported as generic spawn
  failures; native roles using `channel: system` could fail before a provider ran.
- Capacity was global and immediate-reject, with one resident Codex app-server per child.

## Acceptance criteria

1. Every Codex JSON-RPC request made by the adapter has a bounded deadline. A timeout is
   an `AgentPortError` naming the request, adapter, cwd, command, and any stderr tail.
2. A process exit after `turn/start` rejects the active prompt iterator; the child records
   a failed turn and the parent can collect it. It never waits indefinitely in
   `EventQueue.next()`.
3. `turn/completed` with `status: failed` or `interrupted` is mapped to a terminal error
   with `turn.error` details. A standalone `error` notification with `willRetry: false`
   does the same. A completed turn with no assistant output is not reported as success
   when Codex supplied an error.
4. Aborting before the `turn/start` response still sends `turn/interrupt` once the turn id
   is known; aborting after it cancels immediately.
5. The child session records a throttled, non-model-visible activity event while Codex is
   reasoning, streaming text, or executing tools. KAGARI's read/idle path sees that
   activity and does not interrupt a healthy long reasoning turn.
6. Native role rendering falls back to a user-message prompt when the provider does not
   advertise `systemPrompt` or `appendSystemPrompt`; the fallback is tested and documented.
7. `turn/end aborted` preserves the cancellation cause (`user`, `parent`, `hook`, or
   `disposed`) instead of always recording `user`.
8. Per-adapter capacity is configurable; capacity failures still name every resident and
   the configured limit. A global resident limit remains enforced.
9. Existing adapter/provider boundaries, session events, and model-visible tool schemas
   stay compatible. No generated `lib/` is committed.
10. Focused tests cover timeout, process exit, failed/interrupted turn, abort-before-turn,
    activity emission, role fallback, and capacity admission.

## Current state

Baseline observed before this change; retained as the problem statement. The
contract below is the target, not a claim about the current tree.

The relevant implementation lives in `packages/subagent/agentport`:

- `src/adapters/codex.ts`: app-server JSON-RPC adapter. `#permission` is adapter-global;
  `prompt()` opens an `EventQueue` and waits for notifications. `#onNotification()`
  handles a subset of methods and queues `turn_end` for `turn/completed`.
- `src/json-rpc.ts`: request correlation and transport framing; no timeout option and
  JSON-RPC error `code` / `data` are discarded.
- `src/process.ts`: managed process launch and stderr tail. The tail is captured but is not
  attached to startup errors.
- `src/bridge-agent.ts`: turns normalized adapter events into session events. It ignores
  `turn_end`; a failed Codex turn can therefore become a completed turn. Its cancellation
  path records `{ kind: 'aborted', reason: { kind: 'user' } }` unconditionally.
- `src/service.ts`: admission, resident lifecycle, release, and settlement. Capacity is a
  single global `maxConcurrent`; a start beyond it fails immediately.
- `src/config.ts`: has `timeoutMs` and `disposeGraceMs` per provider, but the Codex adapter
  does not read `timeoutMs`; it also has no per-provider capacity field.
- KAGARI `presets/kagari/plugins/read/index.js` folds the last session event time and
  tool-call count. Codex thinking deltas do not create a durable event today.
- KAGARI `presets/kagari/plugins/spawn/index.js` only falls back for the native `fork`
  mode; native roles with a `system` or `appendSystem` channel can fail before spawn.

## Interfaces

### AgentPortError

Add `src/error.ts` with a typed error carrying:

```ts
type AgentPortErrorCode =
  | "AGENTPORT_STARTUP_TIMEOUT"
  | "AGENTPORT_REQUEST_TIMEOUT"
  | "AGENTPORT_PROCESS_EXIT"
  | "AGENTPORT_JSON_RPC_ERROR"
  | "AGENTPORT_TURN_FAILED"
  | "AGENTPORT_TURN_ABORTED"
  | "AGENTPORT_PROTOCOL_ERROR"
  | "AGENTPORT_CAPACITY";

interface AgentPortErrorOptions {
  readonly stage?: string;
  readonly adapter?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}
```

`details` may include `command`, `cwd`, `exitCode`, `stderrTail`, `threadId`, `turnId`,
`jsonRpcCode`, `jsonRpcData`, `codexErrorInfo`, and `httpStatusCode`. Do not put
credentials in details.

### JSON-RPC request options

Extend `JsonRpcPeer.request` to accept:

```ts
interface JsonRpcRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly label?: string;
}

request(method: string, params: unknown, options?: JsonRpcRequestOptions): Promise<unknown>;
```

Keep the existing behavior for callers that omit options. A timeout rejects with
`AgentPortError("AGENTPORT_REQUEST_TIMEOUT", ..., { stage: label })`; the Codex startup
requests (`initialize`, `thread/start`, `thread/resume`) map that deadline to
`AGENTPORT_STARTUP_TIMEOUT`. A JSON-RPC error frame rejects with
`AgentPortError("AGENTPORT_JSON_RPC_ERROR", ...)` and preserves `code` / `data`.

### Codex timing fields

Keep `timeoutMs` as the startup/request deadline. Add optional runtime/config fields:

```ts
readonly turnStartTimeoutMs?: number; // default 60_000
readonly turnIdleTimeoutMs?: number;  // default 900_000; 0 disables
```

The provider config and README must document them. Do not use a single total-turn timeout.

### Activity record

Add a non-model-visible plugin record:

```ts
interface AgentPortActivityRecord {
  readonly at: number;
  readonly kind: "text" | "thinking" | "tool";
}

declare module "@deepseek-ai/dsh-session/types" {
  interface PluginRecordMap {
    "plugin:agentport/activity": AgentPortActivityRecord;
  }
}
```

`BridgeAgent` appends at most one record per active turn per 10 seconds and at
least one event has arrived; the first activity of a new turn records
immediately. It must not append after the turn ends. KAGARI's existing
event-time fold will consume it; do not add a parallel liveness service.

### Capacity config

Add `providers.<id>.maxConcurrent?: number` (positive integer, no greater than the global
limit). The global `maxConcurrent` remains the process-wide ceiling. A start reserves a
slot for its adapter before launching; capacity errors name the adapter limit and the
residents. Do not add unbounded queueing in this change.

## Workstreams and file ownership

### A. Codex lifecycle and errors

Files: `src/error.ts` (new), `src/json-rpc.ts`, `src/process.ts`, `src/types.ts`,
`src/config.ts`, `src/adapters/codex.ts`, `test/codex.test.ts`,
`test/codex-lifecycle.test.ts` (new), `test/json-rpc.test.ts` (new).

Required behavior:

- Honor `timeoutMs` for `initialize`, `thread/start`, `thread/resume`; use
  `turnStartTimeoutMs` for `turn/start` acknowledgement.
- Add `turnIdleTimeoutMs` inactivity handling; reset on any Codex notification or delta.
  On expiry, fail the sink and send `turn/interrupt` when a turn id is known.
- On process exit, fail active sinks with `AGENTPORT_PROCESS_EXIT`; include stderr tail.
- Handle `error` and `turn/completed` failure/interruption; preserve `turn.error`,
  `codexErrorInfo`, and HTTP status. Do not close a failed turn as completed.
- Abort before the turn-id response: remember the abort and issue `turn/interrupt` after
  the response arrives. Ensure the process is not left running unprompted.
- Store permission mode per thread (or per live child), not on the adapter instance; use
  the approval request's `threadId` when present. Keep the existing default.
- Attach stderr tail and stage/command/cwd details to startup errors.
- Preserve existing exported projection helpers and their tests.

### B. Bridge, admission, and diagnostics

Files: `src/service.ts`, `src/provider.ts`, `src/index.ts`, `src/bridge-agent.ts`,
`test/lifecycle.test.ts`, `test/service.test.ts`.

Required behavior:

- `BridgeAgent` emits the throttled activity record from workstream A and uses the
  controller's cancellation reason for `turn/end`.
- `BridgeAgent` treats adapter `turn_end` failure/interruption consistently with
  workstream A; do not duplicate notification handling.
- Add per-adapter `maxConcurrent` admission. Keep the global ceiling, reservation
  serialization, idle eviction, release, and existing capacity diagnostics.
- Include adapter limit and resident adapter in capacity errors.
- Keep public service methods and `AgentPortStartRequest` compatible; extend optional
  config only.

### C. KAGARI liveness and role dispatch

Files: `packages/bundles/kagari/presets/kagari/plugins/spawn/index.js`,
`packages/bundles/kagari/presets/kagari/plugins/read/index.js`,
`packages/bundles/kagari/presets/kagari/plugins/heartbeat/index.js`,
`packages/bundles/kagari/tests/{spawn,read,heartbeat,discipline}.test.mjs` as applicable.

Required behavior:

- Fall back native role channels to the user prompt when the provider lacks the requested
  system/append slot, not only for `fork`. Keep external role rendering unchanged.
- Make `subagent_read` activity facts reflect AgentPort activity records automatically.
  Do not add polling or a new model-facing tool.
- Preserve the existing 300s default but ensure activity records reset the idle clock;
  tests pin the behavior.
- If `turn/end` includes an abort cause, surface it in read/heartbeat facts where the
  existing schema allows it; do not change model-visible wording unnecessarily.

### D. Documentation and integration

Files: `packages/subagent/agentport/README.md`,
`packages/subagent/agentport/SPEC.md`, `packages/bundles/kagari/README.md`, and this spec.

Required behavior:

- Document timeout fields, failure semantics, activity visibility, per-adapter capacity,
  and the role fallback.
- Update the spec status when implementation lands.
- Do not duplicate facts already owned by another package README; link instead.

## Non-goals for this change

- Shared app-server process pooling or a daemon. It changes isolation, approval routing,
  and crash domains; evaluate separately with startup/memory measurements.
- Automatic retry after `turn/start`; it can duplicate side effects. Only startup
  timeouts may get an explicit retry policy in a follow-up.
- Durable remote-thread migration or a public `agentport doctor` CLI.
- Changing model-visible `spawn` schemas or the KAGARI five-operation surface.

## Verification

Run after all workstreams land:

```sh
pnpm --filter dsh-agentport typecheck
pnpm --filter dsh-agentport test
pnpm --filter dsh-kagari typecheck
pnpm --filter dsh-kagari test
pnpm fmt:check
pnpm lint
```

The focused AgentPort tests must cover:

- initialize / thread-start / turn-start timeout and process-exit paths;
- `turn/completed` failed/interrupted and standalone `error` notifications;
- abort before turn id and after turn id;
- per-thread permission decisions under concurrent starts;
- activity emission throttling and KAGARI idle reset;
- native role fallback and per-adapter capacity refusal.
