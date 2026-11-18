# Subagents

Subagents are the durable delegation plane: a child is a Session plus an Agent,
not a short-lived process return value.

## Host seam

`ctx.subagents` provides the provider registry, activation, catalog, and
settlement lifecycle. kagari uses that seam; it does not own a second subagent
registry.

Two provider families share the same child-visible contract:

| Provider  | Execution                                                                          |
| --------- | ---------------------------------------------------------------------------------- |
| native    | host spawn/fork, in-process child Agent                                            |
| AgentPort | external OMP / Codex / Claude process, bridged into a real child Agent and Session |

The child Session log, inbox semantics, assistant/tool events, turn/step
boundaries, cancellation causes, and terminal facts are the contract. AgentPort
adapts the external product to that contract; it does not invent a parallel one.

## Scheduler operations

| Operation       | Role                                                               |
| --------------- | ------------------------------------------------------------------ |
| `spawn`         | create a child Session and deliver its first message               |
| `send_message`  | address an existing child by durable id                            |
| `subagent_read` | return terminal facts and closing text; may block for a settlement |
| `interrupt`     | cancel the active turn, optionally preserving queued input         |
| `list`          | enumerate children and pending settlements                         |

`spawn` returns immediately. The settlement notice is pushed to the parent; a
parent that needs the child's own closing text calls `subagent_read`. The wake
ledger makes delivery recoverable when the parent is not materialized.

## Roles and dispatch

A role supplies prompt text, a model alias, and channel. A role-less `spawn`
selects a configured model alias. The backend is configuration-owned, not a
model-facing parameter: an internal alias uses the host native provider, an
`agentport:<adapter>` alias uses the external provider.

## Observation

- completion notice: host settlement path, terminal fact;
- `watchdog:subagent`: parent turn ends while a direct child is still running,
  then one aggregated reminder after 60 seconds to call blocking
  `subagent_read`;
- `watchdog:progress`: low-frequency facts for a long-running child, at most
  every 10 minutes;
- no scheduler is created for the turn-end reminder.

The turn-end policy is an idle-epoch policy: one reminder per parent idle
period, cancelled by read, settlement, or the next parent turn.

## External products

OMP, Codex, and Claude keep their own native background work. That work is not
a DSH job and does not receive a DSH completion notice. Use an explicit
scheduled monitor if external state must be checked over time.

## Related

- [Watchdog](watchdog.md)
- [AgentPort README](../../packages/agentport/README.md)
- [Architecture](../architecture.md)
