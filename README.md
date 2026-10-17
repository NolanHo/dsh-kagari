# AgentPort

**External agents as native DSH subagents.** Codex, Claude Code, and OMP run as
real DeepSeek Harness child sessions — with live progress, follow-up turns,
interrupt, and cold resume — instead of one-shot black boxes or model-relay
children.

> Status: v0.1, private development. The transports and the native child-session
> projection are working; the native DSH subagent composer is not wired to
> AgentPort children yet (use `agentport_send`).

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
- **Durable product identity.** A small registry under
  `$DSH_HOME/agentport/sessions.json` maps the DSH child id to the product
  session id; the child session log remains the conversation source of truth.
- **Cold resume.** `agentport_send` reopens the persisted child session and
  asks the adapter to reattach its product session (`session/load`,
  `thread/resume`, or Claude SDK resume).

## Adapters

| Adapter | Transport | Product session identity |
| --- | --- | --- |
| `omp` | `omp acp` (Agent Client Protocol) | ACP `sessionId`; `session/load` |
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
        args: ['acp']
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

## Native UI status

Working:

- child appears in the native subagent catalog (`subagent/catalog`);
- child conversation shows `turn/step` activity, assistant text, tool cards,
  usage, and turn completion;
- the child is a real registered DSH Agent, so activity/status projections work.

Not yet wired:

- the native DSH subagent composer routes through the official
  `subagents/prompt` continuation manager. AgentPort children are outside that
  manager, so the composer cannot send follow-ups yet. Use `agentport_send`
  (model-facing) in the meantime. A host-side adapter for `subagents/prompt`
  is on the roadmap.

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

The adapter smoke tests exercised real `omp acp`, `codex app-server`, and the
Claude Agent SDK, including a prompt/follow-up and cross-process resume.

## Roadmap

1. Native composer integration for AgentPort children.
2. Streaming assistant chunks (current adapters append complete assistant
   messages per turn; OMP ACP already supplies token deltas internally).
3. Tool-progress rendering for Codex/Claude incremental output.
4. More adapters and a public package release.
