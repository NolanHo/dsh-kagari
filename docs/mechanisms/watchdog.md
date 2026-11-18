# Watchdog

Watchdog is kagari's observation policy layer. It is separate from the agent
loop and separate from terminal completion.

![Watchdog flow](../diagrams/watchdog-flow.png)

Editable source: [diagrams/watchdog-flow.drawio](../diagrams/watchdog-flow.drawio)

## Three authorities

| Authority  | Owns                                        | Must not do                                  |
| ---------- | ------------------------------------------- | -------------------------------------------- |
| completion | terminal fact and closing text              | be replaced by a reminder                    |
| watchdog   | short-horizon anomaly/forgetting prevention | decide that work failed                      |
| monitor    | explicit long observation                   | be created implicitly for every job/subagent |

## Policies

| Policy     | Trigger                                | Default                                |
| ---------- | -------------------------------------- | -------------------------------------- |
| `job`      | job output/stall/elapsed/attention     | 90s quiet, 10m overdue, 10m attention  |
| `subagent` | parent turn end + running direct child | 60s grace, one reminder per idle epoch |
| `progress` | long-running child                     | first/interval/quiet ≤10m              |
| `monitor`  | explicit scheduler request             | 60s minimum, may exceed 10m            |

The first three live under the `kagari-watchdog` preset row. Their timer is
owned by the watchdog core; the individual policy modules no longer run
independent timers. `monitor` remains the explicit scheduler-backed path.

## Delivery

A watchdog policy returns a notice; the owner receives it through the Agent
contract:

- owner idle → `followup`, opening a new turn;
- owner busy → `inject`, consumed at the next step;
- wake budget exhausted → injection only;
- a pending notice is not repeated until claimed;
- a read or settlement clears the policy state.

This is why a watchdog is a reminder, not a second scheduler.

## Hard horizon

Job and subagent notices may not be more than 10 minutes apart. This is a
deliberate boundary against a forgotten background process:

- job: 90s stall, 10m overdue, 10m attention;
- subagent: 60s turn-end reminder, ≤10m progress;
- monitor: the only policy allowed to exceed 10m.

## Notifications versus observation

- A job that keeps producing output still has an attention floor; it is not
  silently forgotten.
- A child that keeps running while the parent is idle gets the blocking-read
  reminder once per idle epoch; `subagent_read` is the action, not a polling
  loop.
- A long external observation uses an explicit scheduled monitor with a stop
  condition that deletes or pauses the schedule.

## Related

- [Execution and jobs](execution-and-jobs.md)
- [Subagents](subagents.md)
- [Waiting and scheduling](waiting-and-scheduling.md)
