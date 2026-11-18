# Architecture

This document is the map for the kagari repository. It separates what the
DeepSeek Harness (DSH) host owns from what this preset composes, and gives each
mechanism one home. Package details stay in package READMEs; decisions stay in
`.agents/`.

![Architecture](diagrams/architecture.png)

Editable source: [diagrams/architecture.drawio](diagrams/architecture.drawio)

## The short version

Agent behavior starts in the DSH **agent loop**. kagari does not fork or replace
it. kagari is a preset that composes host seams and adds policy around them:

- the same `agent-loop`, `Session`, tools, LLM, and system-prompt seams;
- the host `ctx.subagents`, `ctx.jobs`, and `ctx.schedule` services;
- kagari-owned admission, execution wrappers, scheduler operations, wake
  delivery, and watchdog policies.

That distinction is the main rule for reading the rest of the docs.

## Layers

| Layer              | Owner                      | What lives here                                                                |
| ------------------ | -------------------------- | ------------------------------------------------------------------------------ |
| Kernel             | DSH                        | agent loop, turn/step, LLM requests, tool batches, inbox, cancellation, status |
| Durable state      | DSH                        | Session log, projections, resume, settlement facts                             |
| Capability seams   | DSH                        | `ctx.tools`, `ctx.systemPrompt`, `ctx.subagents`, `ctx.jobs`, `ctx.schedule`   |
| Preset composition | kagari                     | host rows, prompt sections, model aliases, scheduler operations                |
| Execution policy   | kagari + optional packages | admission, python/node runner, shellout, rexec                                 |
| Delegation policy  | kagari + AgentPort         | spawn/read/control, settlement ledger, external providers                      |
| Observation policy | kagari                     | job, subagent, progress watchdogs; completion remains host-owned               |
| Context policy     | kagari + optional packages | compaction, goal, plan, worklog                                                |

## Runtime flow

```text
user message
  → agent-loop turn
  → tool call
      ├─ execution surface (bash / python / node / shellout / rexec)
      │    └─ long-running work becomes ctx.jobs
      ├─ delegation (spawn / send_message / interrupt)
      │    └─ native provider or AgentPort → child Agent + Session
      └─ scheduler-owned wait (wait_for / schedule)
  → session events
  → completion notice, or a kagari watchdog reminder
  → next turn / parent wake
```

The agent loop never reads kagari's watchdog state. kagari observes agent and
session events and delivers notices back through the normal Agent API
(`followup`, `inject`, or `subagent_read`).

## Ownership rules

- **No kernel fork.** kagari does not edit DSH's agent loop or package internals.
- **Package ids are public.** `dsh-kagari`, `dsh-agentport`, `dsh-hub`,
  `dsh-web-search`, and the `kagari` preset id stay stable across directory
  moves.
- **Completion is authoritative.** A watchdog is a reminder, not a terminal
  result.
- **Execution ≠ jobs.** Bash, python, node, shellout, and rexec are execution
  surfaces; `ctx.jobs` is the shared lifecycle for long-running execution.
- **Subagents use the host seam.** Native and AgentPort children publish the
  same durable Session events and settlement facts.
- **One observation core.** job, subagent, and progress policies live under
  `kagari-watchdog`; monitor is the explicit scheduler-backed exception.
- **Time has three tools.** `wait_for`, `schedule_*`, and watchdog timers solve
  different problems and must not be described as one mechanism.

## Read next

- [Execution and jobs](mechanisms/execution-and-jobs.md)
- [Subagents](mechanisms/subagents.md)
- [Watchdog](mechanisms/watchdog.md)
- [Waiting and scheduling](mechanisms/waiting-and-scheduling.md)
- [Context and compaction](mechanisms/context-and-compaction.md)
- [Repository layout](repo-layout.md)
