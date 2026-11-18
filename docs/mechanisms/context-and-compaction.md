# Context and compaction

Context is a separate plane from execution and delegation. The Session log is
the durable source of truth; compaction is a policy over that log.

## Durable context

- Session events record turns, steps, user messages, assistant messages, tool
  calls/results, inbox splices, and terminal reasons.
- Projections reconstruct the live read view without inventing a second log.
- Context assembly and prompt sections belong to the host seams; kagari adds
  the preset's persona and discipline sections.

## Compaction

kagari uses `dsh-better-compact` in `goal` mode for automatic and manual
compaction. The profile owns the model policy; the preset owns the goal context
that a compaction summary must preserve.

The deployment's current policy:

- 1M-window models trigger at 600,000 tokens;
- the 1,048,576-token Gemini window uses the exact ratio for 600,000;
- smaller windows keep their own policy;
- usage is measured against the routed request's context window, not a global
  ratio.

Longer context policy belongs in the profile companion row, not in a plugin
constant.

## Goal, plan, worklog

- `dsh-better-goal` owns the goal domain and the `/goal` command.
- `plan` mode is a scheduler state; the owner's `/go` exits and authorizes.
- `worklog` is append-only and is the owner's audit trail.
- compaction carries the durable goal, todos, jobs, and children into
  automatic and manual summaries in `goal` mode.

## Related

- [Architecture](../architecture.md)
- [Execution and jobs](execution-and-jobs.md)
- [Repository layout](../repo-layout.md)
