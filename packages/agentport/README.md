# AgentPort

**External-provider implementation for DSH subagents.** AgentPort runs Codex,
Claude Code, and OMP as real DeepSeek Harness child sessions — with live
progress, follow-up turns, interrupt, and cold resume — and exposes them
through `ctx.subagents` providers. It registers **no model-facing tools**: the
scheduler owns the tool surface, and AgentPort supplies the external execution
behind it.

> Status: v0.1, private development. Native children belong to the host's own
> spawn/fork providers; AgentPort does not implement a second native path.

## Why

DSH's subagent UI renders a child session's durable event log: turn/step
boundaries, assistant messages, tool calls and results, usage, and activity
state. An external agent that only returns final text is invisible in that UI.

AgentPort gives each external runtime a real DSH `Session` and a real DSH
`Agent` backed by the product process. The host's native children keep using
the host's spawn/fork providers. Both tiers appear in the same catalog, and a
scheduler can address both through one durable id surface.

## Architecture

```text
scheduler tool surface (subagent / send_message / wait_agent / interrupt_agent / list_agents)
  │
  ▼ ctx.subagents.startActivation({ provider })
  ├─ native provider (host spawn / fork)     ← AgentPort does not participate
  └─ agentport:<adapter> provider            ← AgentPort
       └─ BridgeAgent (implements the DSH Agent runtime)
            └─ adapter (omp / codex / claude)
                 └─ external process / SDK
```

- **Provider-only registration.** `apply()` registers one
  `agentport:<adapter>` provider per available adapter. No `ctx.tools.register`
  happens here, so `agentport_*` tools never appear in a model's tool list.
- **No model-relay child.** The child's assistant text and tool calls are the
  product's own events, written into the child session.
- **No DSH core patch.** The plugin uses `ctx.sessions` plus
  `ctx.agents.register()` to publish a native Agent and Session.
- **Native composer bridge.** `subagents/prompt` and
  `subagents/interruptByParent` are wrapped per child: DSH's web composer and
  Stop control route AgentPort children to the same adapter, while official
  children keep the original continuation manager.
- **Global subagent controls.** `subagents.sendMessage` and
  `subagents.interrupt` are wrapped too, so a scheduler's
  `send_message` / `interrupt_agent` operations address AgentPort children through
  the same durable ids as in-process children.
- **DSH process wrapper.** Every product process is spawned through
  `ctx.subprocess`: credential-scrubbed environment, managed process range,
  termination grace, and process-tree teardown. Claude Code additionally uses
  the SDK's custom-spawn hook with `ManagedClaudeCodeProcess`.
- **Host-managed lifecycle.** External starts go through
  `ctx.subagents.startActivation`, so the host owns the activation lifecycle,
  capacity, and settlement. The catalog bridge merges AgentPort rows into
  `ctx.subagents.listDescendants`; see the durable-projection note in
  [DSH integration](#dsh-integration). When the activation closes, AgentPort
  stops the resident product process and keeps only the durable child; a later
  follow-up cold-resumes it.
- **Live assistant stream.** Adapter deltas are published as
  `agent/assistant-stream` frames and embedded in the durable
  `assistant/message.stream`, so the child transcript grows while the turn
  runs and replay produces the same text.
- **Native Agent and inbox semantics.** The bridge follows the native
  driver phases for send, cancel, `whenIdle`, and maintenance, and pending
  input is written as `agent/inbox/spliced` with inserted/claimed/discarded
  events. Pending work therefore survives cold resume and renders like a
  native child.
- **Durable product identity.** A small registry under
  `$DSH_HOME/agentport/sessions.json` maps the DSH child id to the product
  session id; the child session log remains the conversation source of truth.
- **Cold resume.** A follow-up reopens the persisted child session and asks the
  adapter to reattach its product session (`session/load`, `thread/resume`, or
  Claude SDK resume).

## Residency and capacity

`maxConcurrent` at the config root bounds resident product processes, not
durable children. `providers.<id>.maxConcurrent` adds a per-adapter ceiling: a
positive integer no greater than the global limit. Admission is serialized and
reserves a slot for the adapter before a product process starts, so concurrent
starts and cold resumes cannot oversubscribe either limit; a process that is
still shutting down can briefly overlap its replacement. A child releases its
process in three cases:

- its host-managed activation closes (the host disposes the run after the turn
  settles);
- it has seen no turn for `idleTimeoutMs` (set `0` to disable);
- admission is full and the longest-idle resident child has to make room for a
  new start (LRU eviction).

A released child keeps its registry record and terminal fact. The next
follow-up cold-resumes the product session, and a read of the child's durable
session log still reports the recorded terminal fact without starting a
process. A cold resume starts a product process too, so it competes for the
same slots: when the pool is full, an idle child is released first. A child
with an active turn, an inbox with pending work, or a send that has not reached
it yet is never evicted; when every resident child is busy, admission fails
immediately rather than queueing without bound. The error names the configured
limit (the adapter's limit and the global ceiling), every resident (`childId`,
`status`, `idleMs`, `label`, `adapter`), and the configured adapters and
harnesses:

```text
agentport: concurrency limit reached (1 live children)
resident children (1 of 1):
  - childId=… status=running idleMs=4 label="busy child" adapter=omp
interrupt a running child and retry; an idle child is released by its activation, the idle timeout, …
configured adapters: omp; harnesses: reviewer
```

`idleTimeoutMs: 0` disables the idle timer. Managed runs still stop their
process when the activation closes.

## Adapters

| Adapter  | Transport                           | Product session identity     | Controls                                                                                      |
| -------- | ----------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------- |
| `omp`    | `omp --mode rpc` (native JSONL RPC) | OMP session file; `--resume` | RPC `abort`; allow/reject UI requests                                                         |
| `codex`  | official `codex app-server --stdio` | `threadId`; `thread/resume`  | `never` / `approve-for-me` / `dangerously-bypass-approvals-and-sandbox`; app-server approvals |
| `claude` | official Claude Agent SDK           | SDK `session_id`; SDK resume | `dontAsk` / `acceptEdits` / `auto` / `plan` / `bypassPermissions`; unattended dialog denial   |

## Codex timeouts and turn failures

Every Codex app-server JSON-RPC request is bounded. `providers.codex.timeoutMs`
is the startup/request deadline for `initialize`, `thread/start`, and
`thread/resume`. `turnStartTimeoutMs` (default `60000`) bounds the `turn/start`
acknowledgement, and `turnIdleTimeoutMs` (default `900000`; `0` disables) bounds
inactivity after the turn starts, resetting on every Codex notification or
delta. There is deliberately no single total-turn deadline.

A successful spawn means the Codex thread was created. It does **not** mean the
first turn ran or succeeded; the turn outcome is reported separately:

- `turn/completed` with `status: "failed"` or `"interrupted"` is a terminal
  error that preserves the `turn.error` details.
- A standalone `error` notification with `willRetry: false` is a terminal
  error.
- A completed turn that produced no assistant output but carried an error is
  reported as a failure, never as a successful completion.
- A process exit after `turn/start` rejects the active prompt and records a
  failed turn; the stderr tail is retained only in `AgentPortError.details`, not
  in the model-visible turn message. A reader cannot wait forever for a
  `turn/end` that will not arrive.
- Aborting before the `turn/start` response still sends `turn/interrupt` once
  the turn id is known; aborting later cancels immediately.
- A consumer that stops consuming before the turn ends — `for await` + `break`
  returns the stream — makes the adapter send `turn/interrupt` for the turn it
  abandoned (once the `turn/start` response has named the turn); otherwise that
  turn keeps running on the wire with nobody listening.
- `turn/end` abort preserves the cancellation cause: `user`, `parent`, `hook`,
  or `disposed`.

Timeouts, startup errors, JSON-RPC error frames, process exits, and failed turns
are `AgentPortError` failures. The model-visible message names the adapter, stage
or request label, command, and cwd; `details` additionally carries thread/turn
ids, exit code, stderr tail, and JSON-RPC `code`/`data` where available. The
stderr tail is diagnostic metadata, not model-visible text, and must be treated
as sensitive when present. The error codes and fields are in
[SPEC.md](SPEC.md#error-contract); the design rules are owned by
[.specs/agentport-hardening/spec.md](../../.specs/agentport-hardening/spec.md).

## Turn watchdog

An adapter-side deadline is local to that adapter, so a removed event sink or a
silent stream can still leave a turn open forever. `BridgeAgent` therefore
supports one provider-agnostic deadline per open turn: `turnWatchdogMs`
(default `0`, disabled — set a positive millisecond duration to enable; KAGARI's
three-stage `kagari-watchdog` stalled policy handles default stall supervision),
refreshed by every event the adapter streams. When enabled and expired, the turn
ends itself with a `turn/end` failure that names the turn watchdog, the open
step closes before the turn, the agent returns to `idle`, and the normal
settlement path runs unchanged: `service.wait`, the terminal fact's `stopReason`
(`error`) and `failure.message`, and the parent's settlement all report an
ordinary failure.

The watchdog ends the turn; it does not stop a wedged product process.
Interrupt and release keep their existing behavior, and the Codex adapter's own
`turnIdleTimeoutMs` is unchanged.

## Activity records

While a turn is active and at least one event has arrived, `BridgeAgent`
appends at most one non-model-visible `plugin:agentport/activity` record per 10
seconds within that turn; the first activity of a new turn records immediately.
The child session log receives:

```ts
{ at: number, kind: "text" | "thinking" | "tool" }
```

It stops at turn end and never enters model history. These records give
KAGARI's event-time folds a durable signal during long Codex reasoning, so
`list_agents` and `kagari-watchdog` do not treat a healthy turn as stalled; the
consumer side is documented in the
[KAGARI README](../kagari/README.md). Throttling and idle-reset
rules live in
[.specs/agentport-hardening/spec.md](../../.specs/agentport-hardening/spec.md).

## Install

AgentPort ships inside the `dsh-kagari` repository as
`packages/agentport`. Build the subpackage from the repository root,
then link it into a DSH profile:

```sh
pnpm --filter dsh-agentport build
dsh plugin --profile <profile> add 'link:<repo>/packages/agentport'
```

For a regular package install later, the bundle patch is declared in
`package.json` (`dsh.bundle.patch`), so `dsh plugin add` will compose the row.

## Configuration

```yaml
- id: agentport
  config:
    idleTimeoutMs: 600000 # release an idle resident process; 0 disables
    turnWatchdogMs: 0 # optional: end a turn that streams no event (ms); default 0 (disabled)
    maxConcurrent: 8 # global resident product processes; idle children are evicted first
    permission: reject # default; set allow to auto-approve product prompts
    providers:
      omp:
        enabled: true
        command: omp
        args: ["--mode", "rpc"]
        model: gpt-6.1-sol
        allowedModels: [deepseek-flash, gpt-6.1-sol]
        maxConcurrent: 4 # per-adapter ceiling; must not exceed the global limit
      codex:
        enabled: true # opt-in; omitted/false hides an installed Codex
        command: codex
        args: ["app-server", "--stdio"]
        maxConcurrent: 2
        timeoutMs: 60000 # initialize / thread start / thread resume deadline
        turnStartTimeoutMs: 60000 # turn/start acknowledgement; default 60000
        turnIdleTimeoutMs: 900000 # turn inactivity before failure; default 900000, 0 disables
      claude:
        enabled: true # opt-in; omitted/false hides an installed Claude
        permissionMode: auto
    harnesses:
      reviewer:
        adapter: omp
        systemPrompt: "You are a strict reviewer."
        persona: "Report findings only; never edit files."
        skills: ["git-review"]
        tools: ["read", "grep"]
```

There is no model catalog in this plugin: a scheduler selects a configured
model alias and carries the resolved `agentOptions.agentport` envelope. The
provider validates every field before the external process starts.

OMP is enabled by default. Codex and Claude Code are opt-in: set
`providers.<id>.enabled: true` to expose them. An adapter that is disabled or
whose executable is missing is simply not registered; a scheduler that targets
it gets the missing-provider diagnostic from `ctx.subagents`.

Per-call model gating exists on the provider path: `allowedModels` under a
provider entry restricts both a bare `agentOptions.model` and a deployment
model carried inside `agentOptions.agentport.model`. When a provider declares
no list, deployment models are trusted while a bare caller-selected model is
rejected. `allowedReasoningEfforts` is reserved for adapters that support
per-call effort.

`harnesses` are named external execution profiles. A request selects one with
`agentOptions.agentport.harness`. They are validated at load: an unknown
harness, adapter mismatch, unsupported field, or empty system prompt is an
error, never a silently ignored option.

| Harness field                    | omp                    | codex                  | claude                 |
| -------------------------------- | ---------------------- | ---------------------- | ---------------------- |
| `systemPrompt`                   | yes                    | `baseInstructions`     | custom system prompt   |
| `appendSystemPrompt` / `persona` | appended system prompt | developer instructions | appended system prompt |
| `skills`                         | `--skills` filter      | no                     | SDK skills filter      |
| `tools`                          | `--tools` allowlist    | no                     | allowed tools          |
| `model`                          | yes                    | yes                    | yes                    |
| `reasoningEffort`                | `--thinking`           | no                     | SDK effort             |

Provider entries are optional. An adapter is offered only when it is enabled
and its executable is found on `PATH`. Each provider also accepts
`disposeGraceMs` for the subprocess termination grace (default `3000`) and
`maxConcurrent` for a per-adapter resident ceiling; the ceiling must be a
positive integer no greater than the global `maxConcurrent` (an invalid value
fails plugin load with `agentport/max-concurrent-invalid`). `timeoutMs` is the
startup/request deadline. Codex additionally reads `turnStartTimeoutMs` and
`turnIdleTimeoutMs`; see
[Codex timeouts and turn failures](#codex-timeouts-and-turn-failures).
`codexPath` (or `CODEX_BIN`) pins the official Codex wrapper binary; otherwise
`command` on `PATH` is used.

`turnWatchdogMs` at the config root is the provider-agnostic turn deadline; see
[Turn watchdog](#turn-watchdog).

`permission` is the fallback for adapters that support auto-answering product
permission requests. Keep `reject` unless you run the child in a disposable
workspace/container.

Claude Code's `dontAsk` mode denies Bash outright. For an executing Claude
child, set `providers.claude.permissionMode: auto`: harmless read-only
commands run, while `canUseTool` still denies escalation prompts. AgentPort
logs a warning when Claude is started under `dontAsk`.

## Request surface

A scheduler starts an external child with
`ctx.subagents.startActivation({ provider: "agentport:<adapter>", request })`.
The provider reads:

- `request.prompt` — the first user message, including image and file content
  blocks. Images already carried by prompt content are forwarded to the adapter;
  adapters send images natively where the product supports it and materialize
  other files to temporary paths for the child.
- `request.cwd` — the child working directory.
- `request.agentOptions.agentport` — the per-call runtime envelope:
  `systemPrompt`, `appendSystemPrompt`, `persona`, `skills`, `tools`, `model`,
  `reasoningEffort`, `harness`, and `label`.
- `request.agentOptions.model` — a bare caller-selected model, gated by
  `allowedModels`.
- `request.label` — the durable child label; a conflicting
  `agentOptions.agentport.label` is rejected.

The rendered prompt and runtime are stored in the child registry and as an
ignorable `plugin:agentport/prompt` log record, so a cold resume after a
process restart applies the same system/append/runtime channels.

Native children are **not** started through AgentPort. A `dsh`-backed model
alias uses the host's `spawn` / `fork` provider directly, so preset, tool,
model, depth, and seed semantics stay with DSH.

## DSH integration

AgentPort participates in the existing DSH subagent surfaces:

- **Catalog and transcript:** AgentPort wraps `ctx.subagents.listDescendants`
  so external children appear beside native rows with `source`, `adapter`,
  `activity`, `lastActivityAt`, `lastActivityKind`, and the terminal fact. The
  two activity facts are the live child's newest sign of work and its kind
  (`text`, `thinking`, or `tool`), taken from the `BridgeAgent` the service
  exposes; they are needed because the child session log is flushed only at
  settlement, release, or `wait`, so a durable fold of that log cannot see the
  turn in flight and would report a working child as long idle. A row carries
  neither field unless a live child has already streamed something, and
  otherwise the host's own durable values stand. A child the host cataloged
  itself (a row carrying `mode: "external"`) is enriched in place: the bridge
  adds `source: "external"`, the adapter, the terminal fact, the live-turn
  `activity`, and the live activity facts, so the child is never listed twice.
  A child the host did not catalog is appended as `continuable` because it owns
  a real DSH child Session, so a direct-listing reader can open its transcript;
  the `source: "external"` label still distinguishes them, and native rows keep
  the `source: "native"` label. The provider start path does not append a
  durable `subagent/catalog` event, so a reader that folds only the parent's
  durable `subagentCatalog` projection (for example web lineage) may omit an
  external child started with caller delivery. `ctx.agents.get(externalId)`
  exposes the BridgeAgent; its `terminalFact()` and `cancel()` map to the
  durable fact and interrupt operation.
- **Composer / Stop:** `subagents/prompt` and `subagents/interruptByParent`.
- **Agent controls:** the global continuable-child `send_message`,
  `interrupt_agent`, and `list_agents` (when enabled) use
  `subagents.sendMessage`, `subagents.interrupt`, and the parent catalog.
  Agent Team profiles replace `send_message` with a team-scoped tool; the
  scheduler's own delegate surface remains the address path there.
- **External providers:** `agentport:omp`, `agentport:codex`, and
  `agentport:claude` are registered on `ctx.subagents`. The host owns the
  activation, while AgentPort keeps the durable child for later follow-up.
- **Official providers:** DSH's official Codex/Claude providers remain
  available. AgentPort adds the continuable/progress path under namespaced
  provider names.
- **Prompt content:** native composer images are admitted through
  `ctx.attachments`; adapters send images natively where the product supports
  it and materialize other files to temporary paths for the child.

## Streaming

`ExternalEvent` deltas (`text_delta`, `thinking_delta`, tool calls, usage) feed
an `AssistantStreamBridge`. Each turn emits `agent/assistant-stream` frames and
embeds the same records in `assistant/message.stream`. OMP RPC supplies token
deltas; Codex supplies item deltas; Claude supplies complete assistant blocks
per SDK message (its SDK is configured without partial messages).

## Security

- `permission: reject` (default) declines product permission prompts; `allow`
  auto-selects the first allow option. Neither is a sandbox.
- Claude's unattended controls deny tool approval, decline MCP elicitation, and
  cancel blocking dialogs unless `bypassPermissions` is explicitly selected.
- Run untrusted work in a disposable workspace or container. `omp`/`codex`/
  `claude` execute with the host user's privileges.
- Claude `dontAsk` denies Bash; use `providers.claude.permissionMode: auto` for
  safe command execution or `bypassPermissions` only in an isolated sandbox.
- Product credentials stay in the product's own config (`~/.omp`, Codex config,
  Claude login) or in the process environment; the subprocess seam scrubs
  ambient credential-shaped variables before the explicit env overlay.
- The registry file is written atomically with mode `0600` under
  `$DSH_HOME/agentport/`.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

The adapter smoke tests exercised real `omp --mode rpc`, `codex app-server`, and the
Claude Agent SDK, including a prompt/follow-up and cross-process resume.

## Roadmap

1. Codex/Claude incremental tool-output rendering.
2. More adapters and a public package release.
