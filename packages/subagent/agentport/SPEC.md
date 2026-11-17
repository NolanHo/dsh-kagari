# Native Subagent Control Plane — Implementation Spec

> **Superseded model-visible surface (2026-10-27).** AgentPort now registers
> only `ctx.subagents` providers; it exposes no model-facing tools. The
> scheduler owns `spawn` / `send_message` / `read` / `interrupt` / `list`, and
> native children use the host's spawn/fork providers without AgentPort. The
> tool sections below are retained as design history for the external runtime,
> registry, and cold-resume mechanics; [`README.md`](README.md) is the current
> surface contract.

## Status

Implemented contract for the provider implementation. The model-visible tool
surface described in the historical sections is no longer registered; see the
note above and `README.md`. The external child-session, registry, capacity, and
cold-resume mechanics remain current. Codex dispatch hardening is specified in
the section below and owned by
[`../../../.specs/agentport-hardening/spec.md`](../../../.specs/agentport-hardening/spec.md);
that file tracks its implementation status.

## Documentation and provenance policy

This spec is self-contained. It does not quote, paraphrase, or link another
project's design notes, README, compatibility prose, or implementation
rationale. Names of external products appear only where they are adapter
identifiers. Host API symbols appear only where an implementer must call them;
they are integration facts, not design provenance.

## Problem

AgentPort currently has two unrelated child-control paths:

1. `agentport_delegate` creates a DSH Session plus a bridge Agent, records the
   child in AgentPort's own registry, and exposes follow-up through
   `agentport_send` / `agentport_wait` / `agentport_interrupt`.
2. Native `tool-subagent` rows using `provider: agentport:<adapter>` start a
   one-shot activation through the host subagent runtime, but that path does
   not expose the same follow-up semantics, and the delegate path does not
   participate in the host's managed-run lifecycle or native child listing.

The result is two control planes: native wait/list/exit-guard consumers cannot
reliably see delegate children, while delegate children cannot be addressed by
the native control surface. Native in-process children (`spawn` / `fork`) are
not reachable through AgentPort's tools at all.

## Goals

- One tool surface manages external and native children.
- The caller selects a model id, not a backend: the configuration pins adapter,
  harness, product model, and reasoning effort, and every result reports the
  resolved tuple.
- Every AgentPort-managed run participates in the host's managed-run lifecycle
  and appears in the host's durable child catalog.
- Native in-process children keep native semantics: fresh spawn, seeded fork,
  parent preset/tools/model inheritance, depth limits, and native continuation.
- External children keep their process/runtime isolation and AgentPort
  follow-up, resume, transcript, and interrupt behavior.
- Settlement reaches the parent through exactly one host notification path.
- A settled child never permanently consumes capacity: release is explicit,
  idle residents are reclaimed, and a capacity failure names the residents and
  how to free them.
- Capability, cwd, prompt content, and model routing are explicit and fail loudly
  when unsupported.

## Non-goals

- Reimplementing native spawn/fork performance or native tool composition.
- Forcing external runtimes to adopt host presets, tools, or model routing.
- Changing external runtimes' own configuration files.
- Making external children native-continuable. Their follow-up path is
  AgentPort's; the host lifecycle records one external activation per initial
  run.

## Terminology

- **Parent**: the live DSH Agent/Session that delegates.
- **Child**: a durable child Session managed by AgentPort or by the host.
- **External child**: a child backed by an OMP, Codex, or Claude process.
- **Native child**: an in-process child created by the host's spawn/fork
  provider.
- **Activation**: one host-managed run with a start event, a terminal result,
  and a paired end event.
- **Catalog**: the parent-scoped durable list of direct children used by native
  listing, wait, and exit-guard consumers.
- **Residency**: whether a child currently owns a resident product process
  (`live`) or only its durable record and terminal fact (`released`).
- **Settlement**: the terminal result delivered after handle cleanup and
  capacity release.

## Model catalog and backend resolution

The dispatch surface is a deployment-owned catalog:

```ts
interface Config {
  models: Record<
    string,
    {
      adapter: "omp" | "codex" | "claude" | "dsh";
      harness?: string;
      model: string;
      reasoningEffort?: string;
    }
  >;
  defaultModel?: string;
}
```

- `models` maps a caller-facing id to the backend facts. `adapter: "dsh"`
  selects the native in-process path; every other adapter starts an external
  product process.
- `harness` must name a configured harness that targets the same adapter. Native
  `dsh` entries must not name one.
- `model` is the product model id. When `providers.<adapter>.allowedModels` is
  set, it must contain that id.
- `defaultModel` must name a catalog entry; it supplies the id when a delegate
  call omits `model`.
- Validation runs at load. Unknown adapter, missing or mismatched harness,
  disallowed product model, a harness on a native entry, or a default outside
  the catalog fails before any tool is registered. A known but disabled adapter
  stays valid at load and fails at call time with the available adapter ids.
- The catalog is the only place the adapter is chosen. `defaultAdapter` is
  accepted for older configuration rows but no longer selects a backend.

## Host integration contract

The implementation depends on these host-facing facts. They are listed as
call sites, not as borrowed design:

- `ctx.subagents.startActivation({ provider, label, request, signal, delivery })`
  creates a managed child and returns `{ childId, result, dispose }`.
- A provider implements `start(request): Promise<SubagentRun>` for external
  execution, or `prepareContinuable(request)` for a host-materialized local
  child. A provider may implement both.
- `ctx.subagents.listChildren(parentSessionId)` returns the durable catalog.
- `ctx.subagents.sendMessage(parent, childId, content, { signal })` addresses a
  native continuable child.
- `ctx.subagents.interrupt(childId, { kind: "ancestor", agent: parent })`
  interrupts a live child.
- `ctx.subagents.waitForChildren(parent)` joins native activations.
- `ctx.agents.get(childId)` resolves a live child Agent; `agent.status` and
  `agent.whenIdle()` are observable.
- The host exposes `spawn` and `fork` providers with the usual fresh/seeded
  semantics. AgentPort consumes those providers; it does not duplicate them.

## Architecture

### 1. `ChildHandle`

Introduce one internal handle abstraction shared by tool routing:

```ts
type ChildSource = "native" | "external";

interface ChildHandle {
  readonly id: SessionId;
  readonly parentId: SessionId;
  readonly source: ChildSource;
  readonly mode: "continuable" | "one-shot" | "external";
  readonly label: string;
  readonly cwd: string;
  readonly adapter?: string;
  send(
    content: ContentBlock[],
    delivery: "queue" | "steer",
    signal: AbortSignal,
  ): Promise<MessageId>;
  wait(
    timeoutMs: number,
  ): Promise<{ settled: boolean; output: string; stopReason?: SubagentStopReason }>;
  interrupt(): void;
  dispose(): Promise<void>;
}
```

Two implementations:

- `ExternalChildHandle` wraps the existing bridge Agent and AgentPort registry
  record.
- `NativeChildHandle` wraps a host activation and its live Agent.

Tool code talks to handles, not to adapter internals.

### 2. `ChildDirectory`

`ChildDirectory` merges:

- AgentPort's external registry (persisted records plus live children), and
- `ctx.subagents.listChildren(parent.id)`.

Resolution order for `agentport_send`, `agentport_wait`,
`agentport_interrupt`, and `agentport_list`:

1. A live/persisted external AgentPort record for the id.
2. A native catalog entry for the id.
3. Otherwise fail with a child-not-owned error.

`agentport_list` deduplicates by child id and reports:

```jsonc
{ "childId": "…", "source": "native", "mode": "continuable", "adapter": "dsh", "residency": "live", "label": "…", "cwd": "…", "status": "running" }
{ "childId": "…", "source": "external", "mode": "continuable", "adapter": "omp", "residency": "released", "model": "gpt-6.1-sol", "reasoningEffort": "high", "label": "…", "cwd": "…", "status": "inactive" }
```

Native catalog entries are included even when they were started outside
AgentPort; that is the point of a unified control plane. External records not
present in the native catalog remain listable from the registry.

### 3. Native in-process adapter (`dsh`)

Add an adapter id `dsh` with two modes:

- `spawn`: use the host `spawn` provider. Fresh child; parent preset, tools,
  model policy, cwd, and depth rules apply.
- `fork`: use the host `fork` provider. Seeded with the parent's balanced
  completed-turn prefix; the child inherits the parent's conversation context.

`agentport_delegate` reaches this path when the selected model's catalog entry
has `adapter: "dsh"`; it calls `ctx.subagents.startActivation` directly with
the selected provider and `delivery: "parent"`.

Do not implement a second spawn/fork provider. The host provider is the
authority for seed construction, preset inheritance, model merge, depth, and
lifetime.

The `NativeChildHandle` stores the returned activation. Tool mapping:

| Tool                  | Native child behavior                                                                                                                                                 |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentport_send`      | `ctx.subagents.sendMessage(parent, childId, content, { signal })`                                                                                                     |
| `agentport_wait`      | await the live Agent when present; otherwise use the stored activation result. Pending follow-up sends wait for the next turn rather than replaying the first result. |
| `agentport_interrupt` | `ctx.subagents.interrupt(childId, { kind: "ancestor", agent: parent })`                                                                                               |
| `agentport_list`      | native catalog union                                                                                                                                                  |

Native children remain addressable by the host's own send/wait tools as well;
both surfaces reach the same child.

### 4. External child activation bridge

All external starts go through `ctx.subagents.startActivation`:

- `agentport_delegate` external adapter → provider `agentport:<adapter>`,
  `delivery: "caller"` plus an AgentPort-authored settlement notice and a
  continuable catalog entry. External children own a real DSH child Session, so
  the native child view can open their transcript; `source: "external"` remains
  visible through the catalog/list bridge.
- Native `tool-subagent` row with `provider: agentport:<adapter>` → same
  provider and the row's normal delivery.

`AgentPortProvider.start`:

1. Receives `ResolvedSubagentStartRequest` with an absolute `cwd` and a
   `ContentBlock[]` prompt.
2. Calls `service.startManaged({ prompt, cwd, label, parent, signal })`.
3. Returns a `SubagentRun` whose:
   - `id` is the AgentPort child Session id;
   - `result` resolves with the child's first terminal result;
   - `dispose` cancels any active turn, stops the resident product process
     once that turn settles, and **does not delete** the durable child Session
     or its AgentPort registry record. A follow-up cold-resumes the product
     session; before the deferred publication lands, dispose records the release
     intent and the first settlement honours it.

The host owns lifecycle edges, admission, capacity, and the single settlement
notice. AgentPort does not emit duplicate lifecycle events. For direct
`agentport_delegate` starts, AgentPort appends a continuable catalog entry
because the child owns a real DSH Session; the catalog/list bridge keeps
`source: "external"`. Follow-up remains AgentPort's (`agentport_send`).

The external child's bridge Agent is resident only while its product process
is. A released child keeps its registry record, terminal fact, and catalog row;
`agentport_send` cold-resumes it and `agentport_list` reports it with
`residency: "released"`.

Release is explicit and reclaims capacity without destroying the child:

- `agentport_release` on an idle resident child persists the terminal fact,
  stops the product process, and keeps the registry record.
- On a running child it records the release intent; the shared settlement tail
  (first turn and every follow-up) stops the process once the turn settles.
- Idle timers and LRU admission call the same release path, so every route
  leaves the same durable state.
- Admission is serialized and reserves the slot before a product process
  starts, so concurrent starts and cold resumes cannot exceed `maxConcurrent`;
  the reservation becomes the resident entry once the child is registered.
- A release requested while a cold resume is in flight is recorded and applied
  when the resumed child's pending turn settles.
- A capacity failure is diagnostic: it names the limit, every resident
  (`childId`, `status`, `idleMs`, `label`, `adapter`), the release command, and
  the configured adapter and harness ids.

### 5. Settlement and duplicate notification rules

- Native `dsh` delegates use `delivery: "parent"`; the host emits the one
  settlement message. External delegates use `delivery: "caller"` so AgentPort
  can emit one accurate notice saying the durable child remains available for
  `agentport_send`.
- `agentport_wait` may also return the result as a tool value; it never injects
  a second notice.
- External `SubagentRun.dispose` cancels active work but preserves the durable
  child; host activation cleanup must not erase AgentPort follow-up state.
- Host activation teardown at plugin unload remains authoritative:
  `service.disposeAll()` disposes every external child exactly once.
- Native child settlement is host-owned; AgentPort never duplicates the
  native notice.

### 6. Capabilities

| Provider           | agentOptions | agentPreset | outputSchema | depthLimit | inheritsParentContext |
| ------------------ | ------------ | ----------- | ------------ | ---------- | --------------------- |
| `agentport:omp`    | false        | false       | false        | false      | false                 |
| `agentport:codex`  | false        | false       | false        | false      | false                 |
| `agentport:claude` | false        | false       | false        | false      | false                 |
| host `spawn`       | true         | true        | true         | true       | false                 |
| host `fork`        | true         | false       | true         | true       | true                  |

Rules:

- External providers reject `agentOptions`, `agentPreset`, and `outputSchema`
  through the host capability check; never accept and ignore.
- External providers use `request.cwd` (already absolute). They do not use
  `runtime.cwd` as a per-call override.
- `depthLimit` for external children is false because the external runtime's
  own delegation is outside the host's depth authority. The AgentPort-created
  child Session still records `delegationDepth + 1`.
- Native providers keep the host's advertised capabilities unchanged.

## Tool contracts

### `agentport_delegate`

Arguments:

```jsonc
{
  "model": "configured model id", // optional only when Config.defaultModel is set
  "task": "text task",
  "mode": "spawn | fork", // only for a model whose backend is dsh; default spawn
  "cwd": "/absolute/path", // optional; host resolves
  "description": "short label",
  "images": ["/absolute/image.png"], // optional; max 8
  "skills": ["…"], // optional; external adapters that support it
  "tools": ["…"], // optional; external adapters that support it
}
```

Output:

```jsonc
{
  "childId": "…",
  "model": "configured id",
  "backend": "omp | codex | claude | dsh",
  "resolvedModel": "product model id",
  "reasoningEffort": "…",
  "mode": "spawn | fork | external",
  "remoteId": "…",
}
```

- The caller selects a model id, never a backend. The catalog entry fixes the
  adapter, harness, product model, and reasoning effort; `adapter`, `harness`,
  and `reasoningEffort` are not arguments.
- `model` resolves through `Config.models`; an omitted id uses
  `Config.defaultModel`. An unknown id fails with
  `agentport/model-unknown: model "…" is not configured (available: …)`; an
  empty catalog fails with `agentport/model-unconfigured`, naming
  `Config.models`.
- `mode` is rejected unless the entry's adapter is `dsh`.
- `cwd` is resolved before the provider call and must exist.
- `images` are read and converted to image `ContentBlock`s with the shared
  attachment resolver; reject unsupported media types, missing files, or
  over-budget payloads. Do not silently drop an image.
- The resolved product model and effort are immutable per run; the child record,
  the prompt plugin record, and a cold resume carry the same values. Never
  mutate the shared provider configuration.
- A catalog entry whose adapter is disabled or whose executable is missing
  fails before a process starts with `agentport/adapter-unavailable`, listing
  the available adapter ids.
- `dsh` passes the product model and effort through native `agentOptions`; host
  validation is authoritative.

### `agentport_release`

```jsonc
{ "childId": "…" }
```

Output:

```jsonc
{ "childId": "…", "released": true, "state": "released | running | starting | native" }
```

- Always available; it is the explicit capacity escape hatch.
- No durable AgentPort record: `{ "released": false, "state": "native" }`.
- Record, but no resident process (already released): `state: "released"`.
- Resident, publication or a cold resume still in flight: record the release
  intent and return `state: "starting"`; the release happens when the process
  becomes resident and its turn settles.
- Resident with an active turn, pending inbox work, or an unreached send:
  record the release intent and return `state: "running"`; the settlement tail
  stops the process.
- Resident and idle: persist the terminal fact, stop the product process, keep
  the registry record, and return `released: true`.
- A record owned by another parent fails with the existing ownership error.

### `agentport_send`

```jsonc
{ "childId": "…", "message": "…", "delivery": "queue | steer" }
```

- External: resolve the external handle, queue/steer through the bridge Agent.
- Native: resolve via the host subagent continuation.
- One-shot external records that predate this change remain one-shot and
  reject follow-up with `agentport/not-continuable`.

### `agentport_wait`

```jsonc
{ "childId": "…", "timeoutMs": 600000 }
```

- External: wait for the bridge Agent to become idle; return the last
  assistant text. A released child returns its recorded terminal fact without
  starting a product process.
- Native: await the stored activation result; if it is gone, wait on the live
  Agent. Return `settled`, `output`, and `stopReason` when known.
- Never inject a settlement message.

### `agentport_interrupt`

- External: cancel the bridge Agent's active turn.
- Native: host `interrupt` with ancestor authority.
- Unknown/inactive ids fail with the existing ownership error.

### `agentport_list`

- Union of external records and native catalog entries.
- Report `source`, `mode`, `adapter`, `label`, `cwd`, `status`, `residency`,
  `model`, `reasoningEffort`, and the terminal fact.
- `residency` is `live` while a resident product process exists and `released`
  once AgentPort stopped it; native children are always `live`.
- `model` and `reasoningEffort` come from the child record, so the resolved
  backend selection is auditable after the fact.
- Deduplicate by child id; external wins only for fields not present on the
  native row (`remoteId`, adapter).

## Data and state changes

- `AgentPortStartRequest` gains `prompt: ContentBlock[]`, `cwd` (absolute), and
  `signal`; `task` remains the text label/prompt shorthand.
- `AgentPortChildRecord.mode` becomes authoritative for external follow-up:
  `continuable` for new delegate/provider children; old records without a mode
  load as `continuable`.
- `ExternalChildHandle` records the host activation (if any), the native
  provider name, and the generated catalog mode.
- No new persistent file format. The existing AgentPort registry JSON remains
  the external-session identity store.
- Native children are not written into the AgentPort registry; the host
  catalog is their durable source of truth.

## Error contract

| Code                                    | When                                                                                                                                    |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `agentport/unknown-child`               | id is not owned by the calling parent                                                                                                   |
| `agentport/not-continuable`             | follow-up to a one-shot external record                                                                                                 |
| `agentport/unsupported-adapter`         | `mode` passed for a model whose backend is not `dsh`                                                                                    |
| `agentport/adapter-unavailable`         | the entry's adapter is disabled or its executable is missing; the message lists the available adapter ids                               |
| `agentport/model-unknown`               | `model` or `defaultModel` is not in `Config.models`; the message lists the configured ids                                               |
| `agentport/model-unconfigured`          | no catalog is configured, or no model was given and there is no `defaultModel`; the message names `Config.models`/`Config.defaultModel` |
| `agentport/model-invalid`               | catalog entry has an unknown adapter, an empty product model, or a harness on the native backend                                        |
| `agentport/model-not-allowed`           | catalog product model outside `providers.<adapter>.allowedModels`                                                                       |
| `agentport/harness-unknown`             | harness id is not configured; the message lists the configured ids                                                                      |
| `agentport/harness-adapter-mismatch`    | harness targets another adapter                                                                                                         |
| `agentport/harness-unsupported`         | a channel the adapter does not support                                                                                                  |
| `agentport/attachment-invalid`          | image path/type/size rejected                                                                                                           |
| `agentport/cwd-invalid`                 | cwd missing or not a directory                                                                                                          |
| `agentport/native-provider-unavailable` | spawn/fork provider not registered                                                                                                      |

Codex dispatch failures use a typed `AgentPortError` (`src/error.ts`) in
addition to the user-facing messages above:

| `AgentPortErrorCode`        | When                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| `AGENTPORT_STARTUP_TIMEOUT` | process start or app-server initialization exceeded its deadline                            |
| `AGENTPORT_REQUEST_TIMEOUT` | a labeled JSON-RPC request exceeded its deadline                                            |
| `AGENTPORT_PROCESS_EXIT`    | the product process exited while a request or turn was active                               |
| `AGENTPORT_JSON_RPC_ERROR`  | the peer returned a JSON-RPC error frame                                                    |
| `AGENTPORT_TURN_FAILED`     | `turn/completed` reported `failed`, or a standalone `error` arrived with `willRetry: false` |
| `AGENTPORT_TURN_ABORTED`    | the turn ended as aborted                                                                   |
| `AGENTPORT_PROTOCOL_ERROR`  | the peer violated the expected message shape                                                |
| `AGENTPORT_CAPACITY`        | admission refused a start                                                                   |

`details` may carry `command`, `cwd`, `exitCode`, `stderrTail`, `threadId`,
`turnId`, `jsonRpcCode`, `jsonRpcData`, `codexErrorInfo`, and `httpStatusCode`;
`stage` and `adapter` are included when the failure has them. Credentials never
enter `details`.

A capacity failure is one error whose message names the limit, the resident
count, one line per resident (`childId`, `status`, `idleMs`, `label`,
`adapter`), the `agentport_release({ childId })` command, and the configured
adapter and harness ids. With per-adapter capacity, the limit names both the
adapter's configured ceiling and the global ceiling:

```text
agentport: concurrency limit reached (2 live children)
resident children (2 of 2):
  - childId=… status=running idleMs=0 label="fix test" adapter=omp
  - childId=… status=idle idleMs=1200 label="review" adapter=omp
call agentport_release({ childId }) to stop a resident process now; a released
child keeps its transcript and terminal fact, and agentport_send cold-resumes it.
configured adapters: omp, dsh; harnesses: reviewer
```

All failures happen before a process or child session is published unless the
host has already accepted the activation; rollback remains the host's
responsibility.

## Codex dispatch hardening

The rules below are the dispatch contract for the Codex adapter. The failure
catalog, rationale, and workstream ownership live in
[`../../../.specs/agentport-hardening/spec.md`](../../../.specs/agentport-hardening/spec.md);
this section records only the interfaces AgentPort owns.

### Timing

- `providers.<id>.timeoutMs` — startup and JSON-RPC request deadline, applied to
  `initialize`, `thread/start`, and `thread/resume`.
- `providers.codex.turnStartTimeoutMs` — deadline for the `turn/start`
  acknowledgement; default `60000`.
- `providers.codex.turnIdleTimeoutMs` — inactivity deadline after the turn
  starts; default `900000`, `0` disables. Any Codex notification or delta
  resets it; on expiry the sink fails and `turn/interrupt` is sent when a turn
  id is known.
- There is no single total-turn deadline.

`JsonRpcPeer.request(method, params, options)` accepts
`{ signal, timeoutMs, label }`; omitting options keeps the previous behavior. A
request deadline rejects with a typed `AgentPortError` whose `stage` is the
request label and whose `details` carry the adapter, command, cwd, and stderr
tail.

### Turn terminal semantics

- `turn/completed` with `status: "failed"` or `"interrupted"` is a terminal
  `AgentPortError`, not a completed turn; `turn.error`, `codexErrorInfo`, and
  the HTTP status are preserved.
- A standalone `error` notification with `willRetry: false` is the same
  terminal failure.
- A turn with no assistant output but a Codex-supplied error is a failure, never
  a success.
- A process exit during an active prompt rejects it with
  `AGENTPORT_PROCESS_EXIT`; the stderr tail is kept in `details` only and
  `BridgeAgent` records a failed turn without copying it into model-visible
  text, so the parent can collect it; the prompt queue never waits indefinitely
  in `EventQueue.next()`.
- A successful spawn means the Codex thread was created, not that the first
  turn ran or succeeded.
- Aborting before the `turn/start` response records the abort and sends
  `turn/interrupt` once the turn id is known; aborting later cancels
  immediately.
- `turn/end` aborted preserves the cancellation cause (`user`, `parent`,
  `hook`, or `disposed`).

### Activity record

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

`BridgeAgent` appends at most one record per 10 seconds within an active turn
and at least one event has arrived, and none after the turn ends. The first
activity of a new turn records immediately, so a follow-up start refreshes the
idle clock without waiting for the previous turn's throttle window. The record
is not model-visible. KAGARI's `subagent_read` and heartbeat fold session-event
times, so these records reset their idle clock; that consumer is documented in
[the KAGARI README](../../bundles/kagari/README.md#审查与模型) and no parallel
liveness service is added here.

### Per-adapter capacity

`providers.<id>.maxConcurrent` is an optional positive integer no greater than
the global `maxConcurrent`; an invalid value fails plugin load with
`agentport/max-concurrent-invalid`. A start reserves a slot for its adapter
before launching; the global limit remains the process-wide ceiling. Capacity
errors name the adapter limit, the global limit, and every resident. Admission
stays immediate-reject; there is no unbounded queue.

### Role channels

AgentPort receives a role envelope through `agentOptions.agentport`
(`systemPrompt`, `appendSystemPrompt`) and validates it against the adapter
capability table, unchanged. External role rendering is therefore unchanged;
KAGARI still rejects `channel: system` for an external child. The native-role
fallback — rendering into the user prompt when the native provider lacks the
requested system or append slot — belongs to KAGARI's `spawn` renderer and is
documented in
[the KAGARI README](../../bundles/kagari/README.md#审查与模型).

## Implementation slices

### P0 — one control plane

1. Add `ChildHandle` / `ChildDirectory` and route existing tools through it.
2. Add `dsh` adapter using host `spawn` / `fork` via `startActivation`.
3. Route external `agentport_delegate` through AgentPortProvider +
   `startActivation` with caller delivery, an AgentPort settlement notice, and
   a continuable catalog entry; make provider disposal non-destructive to the
   durable child.
4. Remove manual lifecycle emission/duplicate catalog paths from the delegate
   path; rely on the host for catalog/lifecycle.
5. Make `agentport_list` union native + external and `agentport_wait` handle
   both.

### P1 — parity

6. Read `ResolvedSubagentStartRequest.cwd` in the provider; remove
   `taskText()` text-only rejection.
7. Add image arguments and attachment validation.
8. Add the model catalog (backend resolution) plus provider allowlists.
9. Advertise the capability matrix and reject unsupported combinations before
   start.
10. Update README/tool descriptions with the one-follow-up-path rule:
    native children use native continuation; external children use AgentPort.

## Test plan

### Unit

- `ChildDirectory`: external/native resolution, dedupe, ownership mismatch,
  unknown id.
- Provider capabilities: external false flags; native spawn/fork flags.
- `request.cwd` wins over runtime cwd; missing cwd rejects before `start`.
- Prompt conversion: text, image, mixed, unsupported block, empty prompt.
- Model catalog validation: unknown adapter, missing/mismatched harness, harness
  on a native entry, product model outside the allowlist, default outside the
  catalog, and a disabled adapter staying loadable.
- Model resolution: catalog entry to backend tuple, `defaultModel` fallback,
  unknown id listing, missing catalog, and a native `dsh` entry.
- Release: idle stop, running arming with settlement, pending publication, a
  released child that keeps its terminal, native/unknown no-op, ownership error.
- Capacity failure: limit, resident lines, release command, configured
  adapters and harnesses.
- `agentport_list` rows: residency, model, reasoning effort, terminal
  passthrough, native rows.
- Harness resolution: unknown harness lists the configured ids; adapter
  mismatch.
- Model/effort allowlist on the provider path: accepted, rejected, absent
  allowlist, native pass through.
- `dispose` on an external run cancels active work but keeps the registry
  record and allows a later `agentport_send`.

### Integration (host subagent runtime fixture)

- **Native spawn**: delegate `dsh/spawn`; child appears in `listChildren` as
  continuable; `agentport_send` + `agentport_wait` return the marker;
  `subagent/start` and `subagent/end` each fire once.
- **Native fork**: child session contains the parent's completed-turn prefix
  and starts after the last balanced `turn/end`; no in-flight turn is copied.
- **External continuable**: delegate an external adapter; child appears as a
  continuable catalog row with `source: "external"`; settlement notice fires
  once; `agentport_send` starts a second turn; no second settlement notice.
- **External one-shot**: a native `tool-subagent` row with
  `provider: agentport:<id>` still returns one result; capability checks reject
  unsupported options.
- **Settlement dedupe**: count parent inbox notices after delegate + wait;
  exactly one notice.
- **Exit guard**: a running delegate child appears in `listChildren` and
  `ctx.agents.get(id).status` is `running`; after settlement it is idle while
  resident, and a released child reports `inactive` with no registered Agent.
- **Disposal**: host activation cleanup does not remove the durable external
  child; plugin unload disposes it once.

### End-to-end

- Web composer: `agentport_delegate` with a model whose backend is `dsh` and
  `mode: "spawn"` appears in the native child panel and can be sent a
  follow-up.
- Web composer: external delegate shows live transcript, settlement notice,
  and accepts `agentport_send` after the first turn.
- Failure surfaces: unknown model, missing catalog, disallowed product model,
  unavailable adapter, invalid image, missing cwd, one-shot follow-up.

## Acceptance criteria

- A session can start a `dsh` spawn child through `agentport_delegate`; it
  appears in native child listing, is visible to the exit guard, and supports
  send/wait/interrupt.
- A `dsh` fork child is seeded from the parent's completed-turn prefix.
- An external child started by `agentport_delegate` appears in the native
  catalog, emits one lifecycle pair, and receives one settlement notice.
- `agentport_delegate` honors per-call cwd and text+image prompts.
- A delegate selects a model id only; the catalog fixes adapter, harness,
  product model, and effort, and the result reports the resolved tuple.
- `agentport_release` frees a resident child's capacity without losing its
  record or terminal fact, and a capacity failure names the residents and the
  release command.
- Existing `provider: agentport:*` rows still start and settle; their follow-up
  path is documented as AgentPort-only.
- All new tests are full-suite safe and exercise the host lifecycle, not only
  internal helpers.

## Implementation notes

This section records the decisions that the implemented P0/P1 slices made
where the plan above left the host boundary implicit.

- **Deferred external publication.** The host rejects an external run whose
  id is already present in `ctx.sessions` or `ctx.agents`. The external child
  therefore prepares its persistence record and bridge Agent, returns the
  run handle to the host without entering either registry, and publishes into
  the Session/Agent registries on the next turn of the event loop. The run
  result and `agentport_wait` are gated on that publication; the host's
  admission check always runs first.
- **External follow-up path.** External children keep their durable AgentPort
  child after the host activation settles. Native `send_message` remains
  host-scoped and does not address them; `agentport_send` does. AgentPort sends
  the settlement notice for delegate starts, with wording that names the
  remaining follow-up path.
- **Fork preflight.** `mode: "fork"` requires a completed parent turn. The
  host fork provider silently contributes an empty seed when none exists;
  AgentPort checks the parent log first and rejects with
  `agentport/fork-no-completed-turn` so a fork cannot silently degrade to
  spawn.
- **Native follow-up path.** `dsh` children are host continuable children and
  are addressable by both the host continuation tools and AgentPort tools.
  `agentport_wait` tracks pending follow-up sends separately from the initial
  activation result, so it waits for the next turn instead of replaying the
  first settlement.
- **Model policy.** Deployment configuration selects the model; a call never
  selects an adapter. A catalog entry resolves to an adapter, an optional
  harness, a product model, and an optional reasoning effort, and every result
  reports `{ model, backend, resolvedModel, reasoningEffort?, mode }`. External
  adapters receive the product model through the runtime and reject a channel
  they do not support; `dsh` passes the product model and effort through native
  `agentOptions`. The provider path still gates a `subagent` row's model
  override with `allowedModels`.
- **Images.** Tool images are read from absolute paths, admitted through the
  attachment store, and passed as image blocks to both tiers. Unsupported or
  unreadable paths fail before a child is started.
- **Verification.** The unit suite covers native start/send/wait/interrupt,
  provider cwd/prompt forwarding, image admission, and tool routing. A live
  0.2.1 web smoke exercised `dsh` spawn, native wait, external OMP start,
  external follow-up, and host lifecycle. A fork child was inspected at the
  session-log level: its seed contains the parent's completed-turn prefix and
  no in-flight events.

## External execution harness profiles

External adapters accept a named harness configured under `harnesses`:

```yaml
harnesses:
  reviewer:
    adapter: omp
    systemPrompt: "..."
    appendSystemPrompt: "..."
    persona: "..."
    skills: ["git-review"]
    tools: ["read", "grep"]
    model: "..."
    reasoningEffort: "high"
```

`agentport_delegate` never names a harness. A catalog entry selects one with
`harness`; the native `subagent` provider path can pass
`agentOptions.agentport.harness`. The harness is resolved before any process
starts and the adapter's capability table is authoritative:

| Field                            | omp                      | codex                   | claude                 |
| -------------------------------- | ------------------------ | ----------------------- | ---------------------- |
| `systemPrompt`                   | `--system-prompt`        | `baseInstructions`      | custom system prompt   |
| `appendSystemPrompt` / `persona` | `--append-system-prompt` | `developerInstructions` | appended preset prompt |
| `skills`                         | `--skills`               | unsupported             | SDK skills             |
| `tools`                          | `--tools`                | unsupported             | allowed tools          |
| `model`                          | `--model`                | thread model            | query model            |
| `reasoningEffort`                | `--thinking`             | unsupported             | SDK effort             |

Rules:

- Unknown harness (the message lists the configured ids), adapter mismatch,
  empty system prompt, or a field the adapter does not support is an error. No
  field is silently ignored.
- Harness values are immutable per run; follow-up restore reuses the same
  harness id from the durable child record.
- `dsh` is not a harness target. Native DSH children use their own preset; a
  catalog entry with `adapter: "dsh"` must not name a harness.

## Prompt envelope

`agentport_delegate` carries an explicit, role-agnostic envelope:

```ts
prompt: {
  system?: string
  appendSystem?: string
  user: string | ContentBlock[]
}
skills?: string[]
tools?: string[]
```

- Inline channels override the entry's harness; the caller, not AgentPort,
  decides which role text is system/developer vs user content.
- The product model and reasoning effort are fixed by the catalog entry and are
  not caller arguments.
- `send` / `wait` / `interrupt` / `list` remain role-neutral.
- External providers receive the envelope through
  `agentOptions.agentport` on the plain `agentport:<adapter>` provider.
- Native `dsh` rejects `system`, `appendSystem`, `skills`, and `tools` with a
  clear error because its host start request has no such channel.
- The resolved prompt and runtime are stored in the child record and as an
  ignorable `plugin:agentport/prompt` plugin record. It never enters model
  history, survives cold resume, and older readers can skip it.
- No role registry, role id, role config, or opaque `instructions` field exists
  in AgentPort.

## Native catalog and terminal facts

This section is the current provider/catalog contract, not a proposal.

### Catalog union

`ctx.subagents.listChildren(parentId)` is wrapped by AgentPort and returns one
union of native and external children. External rows carry additive fields:

```json
{
  "id": "…",
  "source": "external",
  "mode": "continuable",
  "adapter": "omp",
  "residency": "live | released",
  "model": "gpt-6.1-sol",
  "reasoningEffort": "high",
  "label": "…",
  "status": "running | idle | inactive",
  "terminal": { "…": "same fact as agentport_wait" }
}
```

Native rows remain host-owned and gain `source: "native"`, `status`, and
`residency: "live"`. `agentport_list` returns the same union. No external child
requires a DSH session log for catalog discovery.

### Agent facade

`ctx.agents.get(externalId)` exposes the external child through its real
BridgeAgent:

- `status` follows the live turn (`running` / `idle`).
- `session` is the child session identity.
- `cancel(...)` returns `true` when an active turn was cancelled and `false`
  for an idle child. It maps to AgentPort's interrupt operation and preserves
  the `keepInbox` option.
- `terminalFact()` returns the durable terminal fact without reading the
  session store.

### Terminal fact

The AgentPort child registry stores exactly one terminal fact for the child's
latest settled turn:

```ts
{
  childId: string
  sessionId: string
  outcome: "success" | "failure"
  stopReason: "completed" | "aborted" | "error" | "max-tokens" | "refusal"
  output: string
  failure?: { message: string }
  turn?: number
  usage?: TokenUsage
  wallClockMs?: number
}
```

`success` requires a completed turn with non-empty closing text. Completed
turns without output, aborts, errors, max-token endings, and refusals are
`failure` and carry a message. `agentport_wait`, `agentport_list`, the catalog
bridge, and the Agent facade expose the same fact. A follow-up clears the
previous terminal fact until the next turn settles.

### Label

`agentOptions.agentport.label` supplies the external child's durable name.
The provider validates it (trimmed, non-empty, bounded), rejects a conflict
with the host start label, persists it in the child record, and returns it from
`agentport_wait` and the catalog. It cannot be silently dropped.

### Harness validation

A catalog entry's `harness` (or `agentOptions.agentport.harness` on the native
provider path) resolves the configured harness before the provider starts a
process. Per-call `systemPrompt`, `appendSystemPrompt`, `skills`, and `tools`
are validated against the adapter capability table. The resolved harness id is
stored in the child record and reused on cold resume.

## External adapter enablement and default

External adapters are an explicit deployment surface:

- OMP is enabled by default.
- Codex and Claude Code are opt-in via `providers.codex.enabled: true` and
  `providers.claude.enabled: true`; an installed but disabled CLI is not
  registered as a host provider.
- `providers.omp.enabled: false` disables the default backend.
- A model catalog entry targeting a disabled or missing adapter fails at call
  time with `agentport/adapter-unavailable`, which lists the available adapter
  ids. The entry itself is valid at load, so a deployment can prepare the
  catalog before enabling the adapter.
- `providers.<id>.allowedModels` gates the catalog's product model; a configured
  provider `model` is the launch default for that adapter (for OMP, `--model`).
- `defaultAdapter` is retained for older configuration rows. It no longer
  selects a backend; `Config.models` and `Config.defaultModel` do.
- Harness adapter/model/system-prompt behavior is unchanged; harnesses can
  only select an enabled adapter.
