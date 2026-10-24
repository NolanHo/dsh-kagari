# AgentPort

**One control plane for DSH subagents.** External agents (Codex, Claude Code,
OMP) and native in-process children run as real DeepSeek Harness child sessions
— with live progress, follow-up turns, interrupt, and cold resume — instead of
one-shot black boxes or split control surfaces.

> Status: v0.1, private development. Native child sessions, live assistant
> chunks, the DSH subagent composer bridge, and cold resume are working.

## Why

DSH's subagent UI renders a child session's durable event log: turn/step
boundaries, assistant messages, tool calls and results, usage, and activity
state. An external agent that only returns final text is invisible in that UI.

AgentPort gives each external runtime a real DSH `Session` and a real DSH
`Agent` backed by the product process. Native children use the host's own
spawn/fork providers. Both tiers appear in the same catalog and are reachable
through the same AgentPort tools.

## Architecture

```text
DSH parent session
  ├─ native child (host spawn/fork provider)
  │    └─ in-process DSH Agent
  └─ external child (parentSession, origin=subagent)
       └─ BridgeAgent (implements the DSH Agent runtime)
            └─ adapter (omp / codex / claude)
                 └─ external process / SDK
```

- **No model-relay child.** The child's assistant text and tool calls are the
  product's own events, written into the child session.
- **No DSH core patch.** The plugin uses `ctx.sessions` plus
  `ctx.agents.register()` to publish a native Agent and Session.
- **Native composer bridge.** `subagents/prompt` and
  `subagents/interruptByParent` are wrapped per child: DSH's web composer and
  Stop control route AgentPort children to the same adapter, while official
  children keep the original continuation manager.
- **Global subagent controls.** `subagents.sendMessage` and
  `subagents.interrupt` are wrapped too, so the global continuable-child
  `send_message` / `interrupt_agent` / `list_agents` tools (from
  `@deepseek-ai/dsh-tool-subagent-control`, when the profile enables them)
  address AgentPort children through the same durable ids as in-process
  children. Agent Team profiles replace that global `send_message` with a
  team-scoped tool over `ctx.agentTeams`, which only addresses teammates; use
  `agentport_send` for AgentPort children there.
- **DSH process wrapper.** Every product process is spawned through
  `ctx.subprocess`: credential-scrubbed environment, managed process range,
  termination grace, and process-tree teardown. Claude Code additionally uses
  the SDK's custom-spawn hook with `ManagedClaudeCodeProcess`.
- **Host-managed lifecycle.** External starts go through
  `ctx.subagents.startActivation`, so the host owns the catalog entry,
  `subagent/start` / `subagent/end`, capacity, and settlement. When the
  activation closes, AgentPort stops the resident product process and keeps
  only the durable child; a later follow-up cold-resumes it.
- **Native starts.** `agentport_delegate` with a model whose catalog entry uses
  `adapter: dsh` consumes the host `spawn` / `fork` providers directly. Native
  children keep preset, tool, model, depth, and seed semantics; AgentPort does
  not reimplement them.
- **Live assistant stream.** Adapter deltas are published as
  `agent/assistant-stream` frames and embedded in the durable
  `assistant/message.stream`, so the child transcript grows while the turn
  runs and replay produces the same text.
- **Durable product identity.** A small registry under
  `$DSH_HOME/agentport/sessions.json` maps the DSH child id to the product
  session id; the child session log remains the conversation source of truth.
- **Cold resume.** `agentport_send` reopens the persisted child session and
  asks the adapter to reattach its product session (`session/load`,
  `thread/resume`, or Claude SDK resume).

## Residency and capacity

`maxConcurrent` bounds resident product processes, not durable children.
Admission is serialized and reserves a slot before a product process starts, so
concurrent starts and cold resumes cannot oversubscribe the pool; a process that
is still shutting down can briefly overlap its replacement. A child releases its
process in four cases:

- its host-managed activation closes (the host disposes the run after the turn
  settles);
- `agentport_release({ childId })` stops it now, or when its active turn
  settles;
- it has seen no turn for `idleTimeoutMs` (set `0` to disable);
- admission is full and the longest-idle resident child has to make room for a
  new start (LRU eviction).

A released child keeps its registry record and terminal fact. `agentport_send`
cold-resumes the product session, `agentport_wait` reports the recorded
terminal fact without starting a process, and `agentport_list` keeps showing
the child with `residency: "released"`. A cold resume starts a product process
too, so it competes for the same slots: when the pool is full, an idle child is
released first. A child with an active turn, an inbox with pending work, or a
send that has not reached it yet is never evicted; when every resident child is
busy, admission fails with an error that names the limit, every resident
(`childId`, `status`, `idleMs`, `label`, `adapter`), the release command, and
the configured adapters and harnesses:

```text
agentport: concurrency limit reached (1 live children)
resident children (1 of 1):
  - childId=… status=running idleMs=4 label="busy child" adapter=omp
call agentport_release({ childId }) to stop a resident process now; …
configured adapters: omp, dsh; harnesses: reviewer
```

`agentport_release` returns `{ childId, released, state }` where `state` is
`released` (no resident process remains), `running` (release armed; it happens
when the turn settles), `starting` (publication or a cold resume is still in
flight), or `native` (no AgentPort record — nothing to release). The request is
standing: it fires when the child's current work settles, and a release
requested while a cold resume is in flight applies once that resume's turn ends.

`idleTimeoutMs: 0` disables the idle timer. Managed runs still stop their
process when the activation closes, but direct `agentport_delegate` children
then stay resident until an explicit release or the next admission needs the
slot.

## Adapters

| Adapter | Transport | Product session identity | Controls |
| --- | --- | --- | --- |
| `omp` | `omp --mode rpc` (native JSONL RPC) | OMP session file; `--resume` | RPC `abort`; allow/reject UI requests |
| `codex` | official `codex app-server --stdio` | `threadId`; `thread/resume` | `never` / `approve-for-me` / `dangerously-bypass-approvals-and-sandbox`; app-server approvals |
| `claude` | official Claude Agent SDK | SDK `session_id`; SDK resume | `dontAsk` / `acceptEdits` / `auto` / `plan` / `bypassPermissions`; unattended dialog denial |

## Install

The repository is private. Install it by linking a checkout into a DSH profile:

```sh
dsh plugin --profile <profile> add link:/root/code/dsh-agentport
```

For a regular package install later, the bundle patch is declared in
`package.json` (`dsh.bundle.patch`), so `dsh plugin add` will compose the row.

## Configuration

```yaml
- id: agentport
  config:
    idleTimeoutMs: 600000       # release an idle resident process; 0 disables
    maxConcurrent: 8            # resident product processes; idle children are evicted first
    permission: reject          # default; set allow to auto-approve product prompts
    defaultModel: gpt-review    # used when agentport_delegate omits model
    models:                     # the caller-facing surface: id -> fixed backend
      gpt-review:
        adapter: omp
        harness: reviewer
        model: gpt-6.1-sol
        reasoningEffort: high
      native-worker:
        adapter: dsh
        model: deepseek-flash
    providers:
      omp:
        enabled: true
        command: omp
        args: ['--mode', 'rpc']
        model: gpt-6.1-sol
        allowedModels: [deepseek-flash, gpt-6.1-sol, claude-opus-5.5]
      codex:
        enabled: true          # opt-in; omitted/false hides an installed Codex
        command: codex
        args: ['app-server', '--stdio']
      claude:
        enabled: true          # opt-in; omitted/false hides an installed Claude
        permissionMode: auto
    harnesses:
      reviewer:
        adapter: omp
        systemPrompt: "You are a strict reviewer."
        persona: "Report findings only; never edit files."
        skills: ["git-review"]
        tools: ["read", "grep"]
```

`models` is the dispatch surface. A caller selects a model id; the catalog entry
pins the adapter, its harness, the product model, and the reasoning effort.
There is no caller-facing adapter, harness, or effort argument, so a call cannot
silently land on a backend other than the one the deployment configured.
`defaultModel` supplies the id when a call omits `model`.

The catalog is validated at load and fails loudly: an unknown adapter id, a
harness that is missing or targets another adapter, a product model outside that
adapter's `allowedModels`, a native `dsh` entry that names a harness, or a
`defaultModel` outside the catalog is an error. A known but disabled adapter
stays loadable; the delegate then fails with the available adapter ids.

OMP is enabled by default. Codex and Claude Code are opt-in: set
`providers.<id>.enabled: true` to expose them. An adapter that is disabled or
whose executable is missing is reported with the available ids when a model
targets it. `defaultAdapter` is retained for configuration compatibility only;
dispatch resolves the backend from `models`.

Per-call model gating still exists on the native provider path: add
`allowedModels: [...]` under a provider entry to permit a `subagent` tool row's
bare model override. A deployment model — an AgentPort catalog entry or a role
alias passed through `agentOptions.agentport.model` — must also stay inside a
configured `allowedModels` list; when a provider declares no list, deployment
models are trusted while a bare caller-selected model is rejected.
`allowedReasoningEfforts` is reserved for adapters that support per-call effort;
`dsh` passes effort through the host's native `agentOptions`.

`harnesses` are named external execution profiles. A catalog entry selects one
with `harness`; the native `subagent` provider path can still pass
`agentOptions.agentport.harness`. They are validated at load: an unknown
harness, adapter mismatch, unsupported field, or empty system prompt is an
error, never a silently ignored option.

| Harness field | omp | codex | claude |
| --- | --- | --- | --- |
| `systemPrompt` | yes | `baseInstructions` | custom system prompt |
| `appendSystemPrompt` / `persona` | appended system prompt | developer instructions | appended system prompt |
| `skills` | `--skills` filter | no | SDK skills filter |
| `tools` | `--tools` allowlist | no | allowed tools |
| `model` | yes | yes | yes |
| `reasoningEffort` | `--thinking` | no | SDK effort |

`dsh` is not a harness target. A catalog entry with `adapter: dsh` names only a
product model; the child keeps the host's preset, tool, and depth composition.

## Prompt envelope

`agentport_delegate` accepts a role-agnostic prompt envelope:

```jsonc
{
  "model": "gpt-review",
  "prompt": {
    "system": "You are a strict reviewer.",
    "appendSystem": "Report findings only.",
    "user": "Review this change."
  },
  "skills": ["git-review"],
  "tools": ["read", "grep"],
  "cwd": "/workspace"
}
```

- `prompt.system` replaces the runtime base system prompt where the adapter
  supports it.
- `prompt.appendSystem` appends to the system/developer instructions.
- `prompt.user` is the task text or an ordered array of `{ "type": "text", "text": … }` blocks; it takes precedence over `task`. Image paths remain in `images`.
- Inline `skills` and `tools` override the entry's harness for this run. The
  product model and reasoning effort come from the selected catalog entry and
  are not per-call arguments. `send` / `wait` / `interrupt` / `list` stay
  role-neutral.
- AgentPort has no role registry, role id, or opaque `instructions` field. The
  caller decides the channel.
- Native `dsh` rejects `system` / `appendSystem` / `skills` / `tools`; use its
  preset or put the context in the task.
- The rendered prompt and runtime are stored in the child registry and as an
  ignorable `plugin:agentport/prompt` log record, so a cold resume after a
  process restart applies the same system/append/runtime channels.
- The plain `agentport:<adapter>` provider is used for every run; per-role
  provider names are not created.

`mode: "fork"` requires at least one completed parent turn. If the parent is
still inside its first turn, the host fork provider has no balanced prefix to
seed; AgentPort rejects the call with `agentport/fork-no-completed-turn`
instead of silently behaving like spawn. Use `mode: "spawn"` or put the needed
context in the task prompt.

Provider entries are optional. An adapter is offered only when it is enabled
and its executable is found on `PATH`; a configured missing executable is
reported at load. OMP is enabled by default; Codex and Claude require
`enabled: true`.
Each provider also accepts `disposeGraceMs` for the subprocess termination
grace (default `3000`). `codexPath` (or `CODEX_BIN`) pins the official Codex
wrapper binary; otherwise `command` on `PATH` is used.

`permission` is the fallback for adapters that support auto-answering product
permission requests. Keep `reject` unless you run the child in a disposable
workspace/container.

Claude Code's `dontAsk` mode denies Bash outright. For an executing Claude
child, set `providers.claude.permissionMode: auto`: harmless read-only
commands run, while `canUseTool` still denies escalation prompts. AgentPort
logs a warning when Claude is started under `dontAsk`.

## Tools

| Tool | Purpose |
| --- | --- |
| `agentport_delegate` | Start an external or native child by **model id** (`model`, defaulting to `defaultModel`). The catalog entry fixes the adapter, harness, product model, and reasoning effort; there is no adapter or harness argument. `mode: "spawn" \| "fork"` applies only when the model's backend is `dsh`. Also supports `cwd`, `images`, `skills`, and `tools`. |
| `agentport_send` | Send a follow-up turn to a native or external child. |
| `agentport_wait` | Wait for queued turns to settle and return the child's last assistant text and stop reason. |
| `agentport_interrupt` | Interrupt the child's active turn. |
| `agentport_release` | Stop a child's resident product process now (or at settlement) and free its capacity slot; the durable child and its terminal fact stay. |
| `agentport_list` | List native and external children visible to the current session, including `residency` (`live` / `released`), `model`, `reasoningEffort`, and terminal facts. |

`agentport_send` works for both tiers. Native children can also be addressed by
the host's own continuation tools. External children are non-continuable from
the host's perspective: their native activation is one run, while
`agentport_send` resumes the durable external child. `agentport_delegate`
delivers its own settlement notice saying that the durable child remains
available for follow-up; native `subagent` rows may still receive the host's
generic notice for their one activation. DSH's `send_message` may also exist;
under Agent Team it is team-scoped and addresses teammates only.

`agentport_delegate` opens the child in the background. Use
`agentport_wait` to collect the answer; it returns the same terminal fact
exposed by the native catalog bridge (outcome, stop reason, verbatim output,
failure message, turn, usage, wall-clock). The delegate result reports the
resolved tuple, so a misrouted backend is visible after the fact:
`{ childId, model, backend, resolvedModel, reasoningEffort?, mode }`. `description`
is the durable child label; `agentOptions.agentport.label` is accepted on the
provider path and rejects empty, oversized, or conflicting labels.

```jsonc
{ "model": "gpt-review", "task": "Fix the failing test", "description": "fix test" }
{ "model": "native-worker", "mode": "fork", "task": "Review the parent context" }
{ "childId": "…" }
```

To start an AgentPort child through the native `subagent` tool, add a tool row:

```yaml
- insert:
    - id: agentport-native-tool
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: agentport:omp
        toolName: agentport_subagent
        backgroundMode: one-shot
        maxDepth: provider-managed
```

## DSH integration

AgentPort keeps its own delegation tool for the continuable/progress path, and
participates in the existing DSH subagent surfaces:

- **Catalog and transcript:** AgentPort wraps `ctx.subagents.listChildren` so
  external children appear beside native rows with `source`, `adapter`,
  `status`, and the terminal fact. AgentPort external children are cataloged as
  `continuable` because they own a real DSH child Session, so the native child
  view can open their transcript; `source: "external"` still distinguishes
  them. `ctx.agents.get(externalId)` exposes the BridgeAgent; its
  `terminalFact()` and `cancel()` map to the durable fact and interrupt
  operation.
- **Composer / Stop:** `subagents/prompt` and `subagents/interruptByParent`.
- **Agent controls:** the global continuable-child `send_message`,
  `interrupt_agent`, and `list_agents` (when enabled) use
  `subagents.sendMessage`, `subagents.interrupt`, and the parent catalog. In
  Agent Team profiles, `send_message` is team-scoped and does not route
  AgentPort children; use `agentport_send` instead.
- **Native starts:** `agentport_delegate` with a `dsh` catalog entry uses the
  host `spawn` / `fork` providers. External starts register `agentport:omp`,
  `agentport:codex`, and `agentport:claude` on `ctx.subagents`; a `subagent`
  tool row can select one. The host owns the external activation, while
  AgentPort keeps the durable child for later follow-up.
- **Official providers:** DSH's official Codex/Claude providers remain
  available. AgentPort adds the continuable/progress path and the native
  start providers under namespaced names.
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
