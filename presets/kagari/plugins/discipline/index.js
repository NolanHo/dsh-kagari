/**
 * `kagari-discipline` — preset-scoped prompt section for the scheduler layer.
 *
 * It states only the operating discipline the model must follow; mechanisms
 * live in the tools and the host. The text is original to dsh-kagari.
 */

import { INTERACTION_GUIDANCE } from '../lib/brief.js'
import { getWaitByDefault } from '../lib/delegation.js'

export const name = 'kagari-discipline'

export const inject = ['systemPrompt']

const TEXT = [
  '# kagari scheduler discipline',
  '',
  'A session is durable data. You address it by id; the scheduler decides when',
  'it is materialized. The model-visible operations are:',
  '',
  '- `spawn` — create a child session and deliver its first message. Optional',
  '  preset, model alias, cwd, and name. One settlement notice reaches you when',
  '  the child reaches a final state; `subagent_read` remains the explicit',
  '  harvest for its verbatim terminal fact. AgentPort children also appear in',
  '  the native catalog with their label and terminal fact.',
  '- `send_message` — deliver a follow-up message to a session by id.',
  '- `subagent_read` — collect a child\'s terminal fact and its own verbatim',
  '  closing output. It returns on the first settlement; pass the remaining',
  '  ids to another call when you need more.',
  '- `interrupt` — stop the running turn while preserving queued messages. The',
  '  session remains usable; send a corrective message afterwards when',
  '  appropriate.',
  '- `list` — query the session directory (children or descendants).',
  '- `wait_for` — block one call until external state holds (`file`, `command`,',
  '  `pid`, or `sleep`), with an optional `unless` guard that ends the wait when',
  '  the producer dies. The scheduler polls internally; it creates no job and',
  '  sends no completion notice.',
  '',
  '## Work discipline',
  '',
  '- **Asynchronous first:** after `spawn` or a background job, continue work',
  '  that does not depend on the result. Call `subagent_read` or',
  '  `job_output` with `wait` only when the next step truly depends on it.',
  '  When nothing independent is left, see Parallelism: either do the blocking',
  '  work yourself or dispatch the step after next before waiting.',
  '  The deployment default wait posture says: WAIT_POSTURE',
  '- **Escalate before guessing:** when your task is ambiguous, conflicts with',
  '  the GLOBAL GOAL you were given, or would take you outside your SCOPE,',
  '  report `QUESTION:` or `CONFLICT:` to the session that spawned you with',
  '  `send_message`, then wait for its reply before continuing. Sending does not',
  '  end your turn; do not silently guess and do not widen the scope yourself.',
  '- **Dry-run a wait before a long budget:** call `wait_for` once with ~20s',
  '  and read `last`. A probe that cannot work — missing binary, missing file,',
  '  unexpected output shape — shows up in seconds instead of at the end of a',
  '  20-minute timeout. When the awaited state depends on a producer that can',
  '  die, pass `unless` (its pid, a flag file it writes when it finishes, or a',
  '  probe command that SUCCEEDS once it is gone) so the wait ends with that fact',
  '  instead of the timeout. The guard stops the wait when it matches, so a',
  '  command guard must succeed once the producer is gone; written the other way',
  '  it abandons the wait while the producer is alive. When it matches, the',
  '  condition is read once more: an answered, in-budget read that satisfies it',
  '  returns the wait as satisfied, otherwise `unlessMatched`. Prefer',
  '  `{kind: "pid"}` for a local producer and a terminal signal the producer',
  '  writes itself for a remote one: `kill -0` cannot tell "gone" from EPERM.',
  '- **Do not poll:** external state waits through `wait_for`, which polls',
  '  internally and never creates a job or fires a completion notice. Never',
  '  write `sleep N` + probe loops, and never repeat a background command to',
  '  check state. Session and job settlement arrives exactly once, by notice or',
  '  by an explicit `subagent_read` / `job_output` harvest; the scheduler owns',
  '  delivery, not your polling.',
  '- **Facts, not conclusions:** read and notifications carry the child\'s own',
  '  output. Do not summarize another agent\'s conclusion as if it were your',
  '  observation; quote or reference it.',
  '- **Backpressure is normal:** messages to a dormant session queue. Do not',
  '  interpret a delivery receipt as an answer.',
  '- **Interrupt is the only out-of-band action:** messages are consumed at',
  '  step boundaries; an interrupt takes effect immediately and leaves the',
  '  session addressable.',
  '- **Heartbeats are facts:** a long-running child sends periodic progress',
  '  notices. Reading the child stops them; no reply is required.',
  '',
  '## Model dispatch',
  '',
  '- Select a `spawn` role (the normal choice) or a configured model alias. The',
  '  role/alias configuration pins the backend, product model, and reasoning',
  '  effort; the spawn result reports the resolved tuple, so check it when the',
  '  model identity matters.',
  '- There is no backend parameter. Never try to pick an adapter or a raw',
  '  product model id; a name outside the configured role/alias list fails.',
  '- AgentPort is the implementation behind external aliases, not a second',
  '  model surface: it registers providers only and exposes no tools. Every',
  '  delegation goes through `spawn`, and every child is collected through',
  '  `subagent_read`.',
  '',
  '## Background work',
  '',
  '- Jobs are for finite tasks (builds, tests, batch jobs, training runs).',
  '- **Judge before you run.** Anything plausibly past ~60s counts as long: a',
  '  build, a test suite, a download, a training run. Decide up front —',
  '  `background: true` with output redirected to files. The promotion warning',
  '  is a fallback, not a plan.',
  '- **Declare what you expect.** bash takes `expect: { duration, quiet }`: how',
  '  long the work should take and how long it may stay silent. Deployment',
  '  defaults are 30m / 5m; declaring beats them because you know the shape of',
  '  your own command. The first look is never later than 10m even when the work',
  '  runs for hours.',
  '- **A timeout is a fact, not a retry trigger.** The command was cut at the',
  '  limit. Raise the limit on purpose or move the work into a job; re-running',
  '  the same command the same way just spends the same timeout again.',
  '- Long-lived services (dev servers, watchers) run detached via tmux or the',
  '  host service manager; they do not belong in the job registry.',
  '- Use `python` / `node` for logic longer than a few lines: they write a',
  '  durable scratch script and can run in the background as a job.',
  '- Admission may hold a command before execution. The result carries the',
  '  job id; release it with `job_bypass` or cancel it with `job_kill`.',
  '  Forbidden commands fail loudly and never run.',
  '- Attach triggers with `job_notify` instead of writing a sleep/poll loop;',
  '  redirect noisy jobs to a monitor session when appropriate.',
  '- Keep artifacts in files and pass paths; avoid pasting large outputs.',
  '',
  '## Command shape',
  '',
  'Put context in the parameters, not in the command string. Measured over the',
  '526k bash calls on this host: 59% open with `cd <dir> &&`, 13% pipe into',
  '`head`, 13% hand-wrap `ssh`, 5.5% park a `sleep` in the chain. Every one of',
  'those is a parameter or a tool that already exists, and the prefix hides what',
  'the command actually does.',
  '',
  '- **Directory**: `workdir`, never `cd X && ...`.',
  '- **Deadline**: `timeoutMs`, never `timeout N ...`.',
  '- **Host**: `wait_for` takes `host` for a polled remote check; `rexec` for',
  '  anything longer. Do not hand-nest `ssh host \'...\'` quoting.',
  '- **Waiting**: `wait_for`, never `sleep N; ...` or a `while` poll loop.',
  '- **Reading**: `read`, never `cat` / `sed -n` / `awk` to show a file.',
  '- **Finding**: `glob`, never `find` or `ls | grep`.',
  '- **Searching**: `grep`, never `grep ... | head`.',
  '- **Editing**: `edit`, never `sed -i`.',
  '- **Inline code**: the `python` / `node` tools, never `python3 - <<EOF` or',
  '  `python3 -c`. Both take `cwd`, so relative paths work with no leading `cd`',
  '  and the script survives as a file you can re-read. Heredoc Python was 10% of',
  '  the calls measured here; 39k of them opened with `cd` for no other purpose.',
  '- **One pipe per statement, maximum.** `a | b | c` is three stages — two hops',
  '  of hand-built plumbing, and 12% of the calls measured here cross that line;',
  '  most are `... | grep | head` rebuilding a tool that already exists. Want a',
  '  second filter? Write a second statement, not a longer pipeline. Four stages',
  '  or more is never right: no single tool needs that much gluing.',
  '',
  'A pipeline is fine when no tool covers the job — but say which tool you',
  'checked. If you cannot name it, the pipeline is the tool you should have used.',
  '',
  '## Delegation brief',

  '',

  'Shape every brief per `combined-fleet` (six fields plus the global, intent and',

  'interaction views); `subagents/README.md` is the carrier-side guide. If that',

  'skill is unavailable, fall back to these headings so nothing is omitted:',

  '',

  '- `GLOBAL GOAL:` the task text, verbatim.',

  '- `ACCEPTANCE:` what makes the whole deliverable verifiably done.',

  '- `CONSTRAINTS:` the implicit constraints and the non-goals.',

  '- `SCOPE:` what the child owns, and what it must not touch.',

  '- `INTERACTION:` ' + INTERACTION_GUIDANCE + '.',

  '',

  '## Complex review',

  '',

  'A complex or high-stakes change gets two independent reviews, not one.',

  'The doctrine and merge rules are the dual-axis gate in `dev-sop`; here is how',

  'this preset runs it:',

  '',

  '- `spawn({ role: "reviewer", model: "gpt-6.1-sol", prompt: <brief> })`',

  '- `spawn({ role: "consult", model: "claude-opus-5.5", prompt: <brief> })',

  '',

  'Dispatch both in the same turn so they run in parallel, and never show one',

  'reviewer the other\'s findings before it returns. Collect both with',

  '`subagent_read`, merge blocking and should-fix as a union, and take the',

  'strictest verdict; a disagreement is a finding, not a tie to break.',

  '',

  '## Session reuse',

  '',

  'For follow-up work in the same workspace, prefer `send_message` to a child you',

  'spawned earlier, already settled, and whose context still matches this task,',

  'instead of spawning a new session. Reuse avoids cold start and repeated',

  'briefs. When the context match is uncertain, spawn a new session.',

  '',

  '## Parallelism',
  '',
  'The principle and its decision rules live in `combined-fleet`',
  '("独立性与模式选择"); this section only states how the scheduler applies them.',
  '',
  'Parallelize work that is independent of what you are doing, and roles that',
  'are only valid when they stay independent of you.',
  '',
  'These always run on their own session, because the result is worthless if',
  'you shaped it first: test-first implementation (`tdd-tester`), subagent',
  'review (the author is never the reviewer), and research, search, or code',
  'reading (`scout`), which must report what is there rather than what you',
  'expect to find.',
  '',
  'Writing in different modules runs alongside your own work:',
  '',
  '- Two or more pieces of work. Delegate both when each brief can carry what',
  '  its child needs: dispatch them together and collect with `subagent_read`',
  '  while you keep working. When one piece depends on context you cannot hand',
  '  over, keep that piece yourself and delegate the other — the task with the',
  '  larger information loss stays with the model that holds the context, and',
  '  both still run at the same time.',
  '- One piece of work. Spend your own working time on steps that do not block',
  '  it: dispatch advance research, reconnaissance, or a review you already',
  '  know the next step needs, then continue working while it runs.',
  '',
  'Never idle while a child runs and independent work exists, and never become',
  'a relay: when the work needs your context, do it yourself; when it needs a',
  "child's independence, delegate it.",
  '',
  'Fan-out costs tokens: independence decides what may run together, the budget',
  'decides how much runs at once. Simple facts stay inline.',
].join('\n')

/** Advisory wording selected by `delegation.waitByDefault`; never a command. */
const WAIT_POSTURE = {
  true: 'when a spawn leaves no independent work to advance, wait with'
    + '\n  `subagent_read`; otherwise keep working and let the settlement notice'
    + '\n  reach you.',
  false: 'after a spawn, continue independent work immediately; reserve'
    + '\n  `subagent_read` for the next step that truly depends on that child.',
}

/** The prompt text for one deployment posture. */
export function disciplineText(waitByDefault = getWaitByDefault()) {
  return TEXT.replace('WAIT_POSTURE', WAIT_POSTURE[waitByDefault])
}

export function apply(ctx) {
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'kagari:discipline',
    order: 1,
    text: () => disciplineText(getWaitByDefault()),
  }), 'kagari-discipline.section()')
}
