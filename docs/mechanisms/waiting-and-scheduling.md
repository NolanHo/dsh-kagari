# Waiting and scheduling

Three time mechanisms solve different problems. Mixing them creates polling
loops or duplicate notices.

## `wait_for`

Scheduler-owned waiting for an external state:

- conditions such as file, command, process, or a bounded delay;
- the scheduler owns the wait and the internal polling;
- it does not create a job or a completion notice;
- a timeout is a result, not a retry trigger.

Use it when the agent is genuinely blocked on an external state and the wait is
worth showing as one tool call.

## `schedule_*`

Durable delivery of instructions at a time or recurrence:

- `schedule_create`, `schedule_edit`, `schedule_list`, `schedule_view`;
- survives a host restart;
- targets an existing Session, a reused new Session, or a fresh Session;
- recurring delivery has a minimum interval of 60 seconds.

A schedule is a real future turn. It must carry a stop condition; otherwise it
will keep checking after the target is gone.

## Watchdog

Anomaly and forgetting prevention, not a general scheduler:

- job stall/overdue/attention;
- parent turn end while a child is still running;
- low-frequency progress for a long child;
- bounded by the 10-minute horizon for job/subagent policies.

## Decision table

| Need                                             | Use                                           |
| ------------------------------------------------ | --------------------------------------------- |
| wait for a file/process/state for a bounded time | `wait_for`                                    |
| know when a job finishes                         | host completion notice                        |
| catch a stalled/forgotten job                    | `watchdog:job`                                |
| wait for a child to settle                       | `subagent_read`                               |
| remind a parent that a child is still running    | `watchdog:subagent`                           |
| check a long external task every 5 minutes       | `schedule_*` monitor                          |
| periodically poll a job                          | do not; use completion or a scheduled monitor |

## Related

- [Watchdog](watchdog.md)
- [Execution and jobs](execution-and-jobs.md)
- [Subagents](subagents.md)
