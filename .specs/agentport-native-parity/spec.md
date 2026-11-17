# AgentPort native Agent parity

Status: implemented (2026-11-17)

## Goal

An AgentPort child must look and behave like a native subagent everywhere the host,
parent Agent, Web UI, and Session log can observe it. The external product supplies only
the execution transport; it MUST NOT alter the host-visible Agent contract.

The parity target is the native `ReactLoopAgent` / `ReactLoopInbox` pair:

- the same `Agent` lifecycle methods and phase transitions;
- the same durable inbox projection and inbox events;
- the same turn/step ordering, assistant settlement events, and error events;
- the same catalog row, terminal fact, `subagent_read`, and durable history after the
  resident product process is released.

## Non-goals

These are transport facts, not host-contract gaps:

- The external product owns its own system prompt and tool execution. AgentPort records
  its normalized transcript but does not invent a DSH `system/message` or DSH tool
  schemas for a request the host never made.
- The external product's login, network, and model availability are adapter
  environment concerns. A failed product turn is still a failed AgentPort turn.
- Text inside the adapter's native session is not copied into the DSH child Session
  except as normalized events.

## Checklist

### Agent lifecycle

- [x] `send()` uses the native inbox splice path and retargets waking input to
      `next-turn` after the driver or maintenance activity was aborted.
- [x] `cancel()` aborts the whole driver, honors `keepInbox`, clears a pending wake
      latch when the inbox is cleared, and does not arm later work.
- [x] `whenIdle()` follows replacement activity until `activityDone` is stable.
- [x] `runMaintenance()` claims the idle phase, keeps public status `idle`, latches
      waking input, and resolves the maintenance activity before releasing a latched
      wake.
- [x] Queued turns stay `running`; `idle` is entered only after the driver queue drains.
- [x] A disposed or cancelled driver never drains work that arrived without a new wake
      after a `keepInbox` cancellation.

### Inbox

- [x] All mutations append `agent/inbox/spliced` with native normalization and duplicate
      validation.
- [x] `clear`, `append`, `prepend`, `replace`, `remove`, and `splice` publish the native
      inserted/discarded notifications.
- [x] `claim()` takes all `next-step` input and, for a turn boundary, one `next-turn`
      item, then publishes `agent/inbox/claimed`.
- [x] A cold-resumed BridgeAgent reconstructs pending input from committed splices.

### Session event ordering

- [x] `turn/start` precedes `agent/inbox/claimed` and `step/start`.
- [x] `step/start` precedes every `user/message` for that step.
- [x] `request/header` is appended before the adapter prompt starts and before the
      assistant stream, matching native request ordering.
- [x] `request/header.config` contains the AgentPort provider, product model, and
      reasoning effort when known.
- [x] A successful or normally completed attempt writes `assistant/message` with its
      stream and usage.
- [x] An aborted attempt with visible content writes `assistant/message` with
      `interrupted: true`; an aborted or failed attempt without committed assistant
      content writes `assistant/attempt`.
- [x] Failed turns publish `agent/error` before `turn/end`.
- [x] Tool lifecycle events are written only when an earlier `assistant/message`
      advertised the call, and every advertised call is closed before `step/end`.
- [x] `step/end` precedes `turn/end`.

### Catalog and history

- [x] AgentPort children appear in `ctx.subagents.listDescendants` with label, activity,
      terminal fact, adapter, and `source: "external"`.
- [x] The child Session is a real durable Session with `origin: "subagent"` and its own
      parent Session id.
- [x] `subagent_read` can collect the terminal fact and closing text.
- [x] Releasing the resident product process preserves the Session log and terminal
      fact; a later follow-up cold-resumes the same child.
- [x] `session-query` keeps `includeSubagents: false`, matching native subagent search
      behavior.

### Verification

- [x] BridgeAgent unit tests cover inbox replay, claim ordering, queued status,
      cancellation retargeting, maintenance latching, and `agent/error`.
- [x] Service tests cover successful transcript output, failed-turn terminal facts, and
      interrupted turns.
- [x] An isolated DSH instance (`DSH_HOME` and storage paths under `/tmp`) successfully
      spawned an AgentPort Codex child that returned `AGENTPORT_E2E_OK`; its child
      Session log contains the native inbox and turn/step event sequence.
- [x] No restart of the production 3080 instance was used for validation.

## Acceptance commands

```sh
pnpm --filter dsh-agentport build
pnpm --filter dsh-agentport typecheck
pnpm --filter dsh-agentport test
node tools/check-repo.mjs
```

## Related

- [AgentPort hardening](../agentport-hardening/spec.md)
- [AgentPort README](../../packages/subagent/agentport/README.md)
