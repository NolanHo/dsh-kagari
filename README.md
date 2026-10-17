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

| Adapter | Transport | Product session identity |
| --- | --- | --- |
| `omp` | `omp --mode rpc` (native JSONL RPC) | OMP session file; `--resume` |
| `codex` | official `codex app-server --stdio` | `threadId`; `thread/resume` |
| `claude` | official Claude Agent SDK | SDK `session_id`; SDK resume |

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

## Native UI

- Child appears in the native subagent catalog (`subagent/catalog`).
- Child conversation shows live assistant chunks, `turn/step` activity, tool
  cards, usage, and turn completion.
- The child is a real registered DSH Agent, so activity/status projections work.
- The DSH web composer sends follow-ups and Stop through the native
  `subagents/prompt` / `subagents/interruptByParent` surface; AgentPort
  intercepts only its own children and delegates every official child.
- Prompt images/files are not supported yet; text prompts are.

## Streaming

`ExternalEvent` deltas (`text_delta`, `thinking_delta`, tool calls, usage) feed
an `AssistantStreamBridge`. Each turn emits `agent/assistant-stream` frames and
embeds the same records in `assistant/message.stream`. OMP RPC supplies token
deltas; Codex supplies item deltas; Claude supplies complete assistant blocks
per SDK message (its SDK is configured without partial messages).

## Security

- `permission: reject` (default) declines product permission prompts; `allow`
  auto-selects the first allow option. Neither is a sandbox.
- Run untrusted work in a disposable workspace or container. `omp`/`codex`/
  `claude` execute with the host user's privileges.
- Product credentials stay in the product's own config (`~/.omp`, Codex config,
  Claude login) or in the process environment; AgentPort does not copy them.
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

1. Image/file prompt parts for the native composer.
2. Codex/Claude incremental tool-output rendering.
3. More adapters and a public package release.
