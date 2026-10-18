# AgentPort

**External agents as native DSH subagents.** Codex, Claude Code, and OMP run as
real DeepSeek Harness child sessions — with live progress, follow-up turns,
interrupt, and cold resume — instead of one-shot black boxes or model-relay
children.

> Status: v0.1, private development. Native child sessions, live assistant
> chunks, the DSH subagent composer bridge, and cold resume are working.

## Why

DSH's subagent UI renders a child session's durable event log: turn/step
boundaries, assistant messages, tool calls and results, usage, and activity
state. An external agent that only returns final text is invisible in that UI.

AgentPort gives each external runtime a real DSH `Session` and a real DSH
`Agent` backed by the product process. The adapter translates product events
into the child session, so the catalog, transcript, tool cards, timing, token
counts, and activity state work like an in-process subagent.

## Architecture

```text
DSH parent session
  └─ child session (parentSession, origin=subagent)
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
- **Native subagent controls.** `subagents.sendMessage` and
  `subagents.interrupt` are wrapped too, so DSH's `send_message`,
  `interrupt_agent`, and `list_agents` tools address AgentPort children through
  the same durable ids as in-process children.
- **DSH process wrapper.** Every product process is spawned through
  `ctx.subprocess`: credential-scrubbed environment, managed process range,
  termination grace, and process-tree teardown. Claude Code additionally uses
  the SDK's custom-spawn hook with `ManagedClaudeCodeProcess`.
- **Native start providers.** `agentport:omp`, `agentport:codex`, and
  `agentport:claude` are registered on `ctx.subagents`, so the native
  `subagent` tool can start an AgentPort child in one-shot mode. Use
  `backgroundMode: one-shot` in that tool row; AgentPort's own
  `agentport_delegate` remains the continuable path.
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
    idleTimeoutMs: 600000
    maxConcurrent: 8
    permission: reject          # default; set allow to auto-approve product prompts
    providers:
      omp:
        command: omp
        args: ['--mode', 'rpc']
      codex:
        command: codex
        args: ['app-server', '--stdio']
      claude: {}
```

Provider entries are optional. An adapter is offered only when its executable
is found on `PATH`; a configured missing executable is reported at load.
Each provider also accepts `disposeGraceMs` for the subprocess termination
grace (default `3000`). `codexPath` (or `CODEX_BIN`) pins the official Codex
wrapper binary; otherwise `command` on `PATH` is used.

`permission` is the fallback for adapters that support auto-answering product
permission requests. Keep `reject` unless you run the child in a disposable
workspace/container.

## Tools

| Tool | Purpose |
| --- | --- |
| `agentport_delegate` | Start an external agent as a native child session. Returns `{ childId, adapter, remoteId }`. |
| `agentport_send` | Send a follow-up turn to a live or persisted child. |
| `agentport_wait` | Wait for queued turns to settle and return the child's last assistant text. |
| `agentport_interrupt` | Interrupt the child's active turn. |
| `agentport_list` | List children owned by the current session. |

`agentport_delegate` opens the child in the background. Use
`agentport_wait` to collect the answer:

```jsonc
{ "adapter": "omp", "task": "Fix the failing test", "description": "fix test" }
{ "childId": "…", "timeoutMs": 600000 }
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

- **Catalog and transcript:** real child Session and Agent.
- **Composer / Stop:** `subagents/prompt` and `subagents/interruptByParent`.
- **Agent controls:** `send_message`, `interrupt_agent`, and `list_agents` use
  `subagents.sendMessage`, `subagents.interrupt`, and the parent catalog.
- **Native starts:** `ctx.subagents` gets `agentport:omp`, `agentport:codex`,
  and `agentport:claude` one-shot providers. A `subagent` tool row can select
  one of them; the native service owns the one-shot catalog entry and AgentPort
  still writes the full child transcript/progress.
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
