# Native Subagent Control Plane — Implementation Spec

## Status

Implemented contract. This document defines the current AgentPort control
plane for both external child runtimes and the host's in-process child tier.
It preserves the host's native spawn/fork semantics and the external runtimes'
own configuration.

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
- Every AgentPort-managed run participates in the host's managed-run lifecycle
  and appears in the host's durable child catalog.
- Native in-process children keep native semantics: fresh spawn, seeded fork,
  parent preset/tools/model inheritance, depth limits, and native continuation.
- External children keep their process/runtime isolation and AgentPort
  follow-up, resume, transcript, and interrupt behavior.
- Settlement reaches the parent through exactly one host notification path.
- Capability, cwd, prompt content, and per-call model behavior are explicit and
  fail loudly when unsupported.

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
- **Settlement**: the terminal result delivered after handle cleanup and
  capacity release.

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
  send(content: ContentBlock[], delivery: "queue" | "steer", signal: AbortSignal): Promise<MessageId>;
  wait(timeoutMs: number): Promise<{ settled: boolean; output: string; stopReason?: SubagentStopReason }>;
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
{ "childId": "…", "source": "native", "mode": "continuable", "label": "…", "cwd": "…", "status": "running" }
{ "childId": "…", "source": "external", "mode": "continuable", "adapter": "omp", "label": "…", "cwd": "…", "status": "idle" }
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

`agentport_delegate({ adapter: "dsh", mode: "spawn" | "fork", … })` calls
`ctx.subagents.startActivation` directly with the selected provider and
`delivery: "parent"`.

Do not implement a second spawn/fork provider. The host provider is the
authority for seed construction, preset inheritance, model merge, depth, and
lifetime.

The `NativeChildHandle` stores the returned activation. Tool mapping:

| Tool | Native child behavior |
| --- | --- |
| `agentport_send` | `ctx.subagents.sendMessage(parent, childId, content, { signal })` |
| `agentport_wait` | await the live Agent when present; otherwise use the stored activation result. Pending follow-up sends wait for the next turn rather than replaying the first result. |
| `agentport_interrupt` | `ctx.subagents.interrupt(childId, { kind: "ancestor", agent: parent })` |
| `agentport_list` | native catalog union |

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
`agentport_send` cold-resumes it and `agentport_list` reports it as `inactive`
while released.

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

| Provider | agentOptions | agentPreset | outputSchema | depthLimit | inheritsParentContext |
| --- | --- | --- | --- | --- | --- |
| `agentport:omp` | false | false | false | false | false |
| `agentport:codex` | false | false | false | false | false |
| `agentport:claude` | false | false | false | false | false |
| host `spawn` | true | true | true | true | false |
| host `fork` | true | false | true | true | true |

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

Added/changed arguments:

```jsonc
{
  "adapter": "omp | codex | claude | dsh",
  "task": "text task",
  "mode": "spawn | fork",        // dsh only; default spawn
  "cwd": "/absolute/path",       // optional; host resolves
  "description": "short label",
  "images": ["/absolute/image.png"], // optional; max 8
  "model": "provider model id",  // optional; adapter allowlist
  "reasoningEffort": "low | medium | high | xhigh" // optional
}
```

Output:

```jsonc
{ "childId": "…", "adapter": "…", "mode": "…", "remoteId": "…" }
```

- `mode` is rejected for non-`dsh` adapters.
- `cwd` is resolved before the provider call and must exist.
- `images` are read and converted to image `ContentBlock`s with the shared
  attachment resolver; reject unsupported media types, missing files, or
  over-budget payloads. Do not silently drop an image.
- `model` / `reasoningEffort` are per-run immutable overrides. Never mutate
  the shared provider configuration.
- External adapters accept overrides only when `providers.<id>.allowedModels`
  (or `allowedReasoningEfforts`) lists them. A request outside the allowlist
  fails before a process starts with `agentport/model-not-allowed`.
- `dsh` passes model/effort through native `agentOptions`; host validation is
  authoritative.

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
  assistant text.
- Native: await the stored activation result; if it is gone, wait on the live
  Agent. Return `settled`, `output`, and `stopReason` when known.
- Never inject a settlement message.

### `agentport_interrupt`

- External: cancel the bridge Agent's active turn.
- Native: host `interrupt` with ancestor authority.
- Unknown/inactive ids fail with the existing ownership error.

### `agentport_list`

- Union of external records and native catalog entries.
- Report `source`, `mode`, `adapter`, `label`, `cwd`, and `status`.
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

| Code | When |
| --- | --- |
| `agentport/unknown-child` | id is not owned by the calling parent |
| `agentport/not-continuable` | follow-up to a one-shot external record |
| `agentport/unsupported-adapter` | adapter or mode unavailable |
| `agentport/model-not-allowed` | per-call model/effort outside allowlist |
| `agentport/attachment-invalid` | image path/type/size rejected |
| `agentport/cwd-invalid` | cwd missing or not a directory |
| `agentport/native-provider-unavailable` | spawn/fork provider not registered |

All failures happen before a process or child session is published unless the
host has already accepted the activation; rollback remains the host's
responsibility.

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
8. Add per-call model/effort plus allowlists.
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
- Model/effort allowlist: accepted, rejected, absent allowlist, native pass
  through.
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

- Web composer: `agentport_delegate` with `adapter: "dsh", mode: "spawn"`
  appears in the native child panel and can be sent a follow-up.
- Web composer: external delegate shows live transcript, settlement notice,
  and accepts `agentport_send` after the first turn.
- Failure surfaces: disallowed model, invalid image, missing cwd, unsupported
  adapter, one-shot follow-up.

## Acceptance criteria

- A session can start a `dsh` spawn child through `agentport_delegate`; it
  appears in native child listing, is visible to the exit guard, and supports
  send/wait/interrupt.
- A `dsh` fork child is seeded from the parent's completed-turn prefix.
- An external child started by `agentport_delegate` appears in the native
  catalog, emits one lifecycle pair, and receives one settlement notice.
- `agentport_delegate` honors per-call cwd and text+image prompts.
- Per-call model/effort maps to the adapter and is rejected when disallowed.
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
- **Model policy.** Per-call `model` is implemented for adapters that declare
  `supportsModel` and for `dsh` via native `agentOptions`; an external adapter
  without an allowlist rejects the override. Per-call `reasoningEffort` is
  passed only to native `dsh`; external adapters reject it rather than ignoring
  it.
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

`agentport_delegate({ adapter, harness, ... })` selects the harness. The
harness is resolved before any process starts and the adapter's capability
table is authoritative:

| Field | omp | codex | claude |
| --- | --- | --- | --- |
| `systemPrompt` | `--system-prompt` | `baseInstructions` | custom system prompt |
| `appendSystemPrompt` / `persona` | `--append-system-prompt` | `developerInstructions` | appended preset prompt |
| `skills` | `--skills` | unsupported | SDK skills |
| `tools` | `--tools` | unsupported | allowed tools |
| `model` | `--model` | thread model | query model |
| `reasoningEffort` | `--thinking` | unsupported | SDK effort |

Rules:

- Unknown harness, adapter mismatch, empty system prompt, or a field the
  adapter does not support is an error. No field is silently ignored.
- Harness values are immutable per run; follow-up restore reuses the same
  harness id from the durable child record.
- `dsh` is not a harness target. Native DSH children use their own preset;
  AgentPort rejects a harness on `adapter: "dsh"`.

## Per-call prompt envelope

`agentport_delegate` carries an explicit, role-agnostic envelope:

```ts
prompt: {
  system?: string
  appendSystem?: string
  user: string | ContentBlock[]
}
skills?: string[]
tools?: string[]
model?: string
reasoningEffort?: string
```

- Inline channels override the named harness; the caller, not AgentPort,
  decides which role text is system/developer vs user content.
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
  "label": "…",
  "status": "running | idle | inactive",
  "terminal": { "…": "same fact as agentport_wait" }
}
```

Native rows remain host-owned and gain `source: "native"` plus `status`.
`agentport_list` returns the same union. No external child requires a DSH
session log for catalog discovery.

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

`agentOptions.agentport.harness` resolves the configured harness before the
provider starts a process. Per-call `systemPrompt`, `appendSystemPrompt`,
`skills`, `tools`, `model`, and `reasoningEffort` are validated against the
adapter capability table. The resolved harness id is stored in the child record
and reused on cold resume.

## External adapter enablement and default

External adapters are an explicit deployment surface:

- OMP is enabled by default.
- Codex and Claude Code are opt-in via `providers.codex.enabled: true` and
  `providers.claude.enabled: true`; an installed but disabled CLI is omitted
  from the `agentport_delegate` enum and is not registered as a host provider.
- `providers.omp.enabled: false` disables the default backend.
- `defaultAdapter` defaults to `omp`. Omitting `adapter` on
  `agentport_delegate` selects it; the provider's configured `model` is the
  run default. If the selected default is disabled or unavailable, the call
  fails with `agentport/adapter-unavailable`.
- `providers.<id>.allowedModels` still gates per-call model and harness
  overrides. The configured default model is passed to the adapter (for OMP,
  `--model`).
- Harness adapter/model/system-prompt behavior is unchanged; harnesses can
  only select an enabled adapter.
