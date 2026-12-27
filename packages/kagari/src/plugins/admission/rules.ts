/**
 * Rule definitions and command evaluation for `kagari-admission`.
 * @module plugins/admission/rules
 */

import {
  type AdmissionVerdict,
  judgeShellStatements,
  parseShellStatements,
} from "dsh-shell-policy";

export interface AdmissionRuleConfig {
  readonly id: string;
  readonly pattern: string;
  readonly flags?: string;
  readonly unless?: string;
  readonly policy: "forbidden" | "held";
  readonly reason: string;
}

export interface AdmissionPluginConfig {
  readonly rules?: readonly AdmissionRuleConfig[];
  readonly heldTtlMs?: number;
  readonly blockDetachedProcess?: boolean;
  readonly closedBookMode?: boolean;
  readonly strictRlHygiene?: boolean;
}

export interface CommandEvaluateOptions {
  readonly remoteHost?: boolean;
  readonly blockDetachedProcess?: boolean;
  readonly closedBookMode?: boolean;
  readonly strictRlHygiene?: boolean;
}

interface CompiledRule extends AdmissionRuleConfig {
  readonly regex: RegExp;
  readonly unlessRegex?: RegExp;
}

export const DEFAULT_RULES: readonly AdmissionRuleConfig[] = [
  {
    id: "rm-rf-root",
    pattern: "\\brm\\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]+\\s+/(?:\\s|$)",
    policy: "forbidden",
    reason: "recursive force delete of the filesystem root",
  },
  {
    id: "chmod-777-root",
    pattern: "\\bchmod\\s+-R\\s+777\\s+/(?:\\s|$)",
    policy: "forbidden",
    reason: "recursive world-writable permissions on the root",
  },
  {
    id: "raw-device-write",
    pattern: "\\bdd\\b[^\\n]*\\bof=/dev/",
    policy: "forbidden",
    reason: "raw device write",
  },
  {
    id: "mkfs",
    pattern: "\\bmkfs(?:\\.[a-z0-9]+)?\\b",
    policy: "forbidden",
    reason: "filesystem format",
  },
  {
    id: "unbounded-scan",
    pattern: "\\b(?:find|rg|du)\\s+/(?:\\s|$)",
    policy: "held",
    reason: "unbounded disk scan",
  },
  {
    id: "recursive-rm",
    pattern: "\\brm\\s+-[a-z]*r",
    policy: "held",
    reason: "recursive delete",
  },
  {
    // A pattern kill can match processes the caller never considered; the rule
    // asks for an exact PID instead, which is also what a human would do.
    id: "pattern-kill",
    pattern: "\\b(?:pkill|killall)\\b",
    policy: "forbidden",
    reason: "pattern-based process kill; locate the PID with pgrep -a, verify it, then kill <PID>",
  },
  {
    // Detaching leaves a process nothing observes; a managed job settles, streams
    // and survives the turn — so a local detach is refused outright instead of
    // held. A held rule is only as strong as the model's willingness to release
    // it, and the release had become a reflex.
    //
    // `unless` keeps the rule honest about what it can actually manage: a detach
    // nested inside a remote invocation (ssh, a container exec, a scheduler CLI)
    // starts a process on another machine, where no DSH job can reach it and
    // run_in_background is not an alternative.
    //
    // The pattern only matches the word in COMMAND POSITION (start, after `;` `&`
    // `|`, or after shell keywords), because a forbidden rule has no escape: a
    // grep for the word, or a heredoc quoting it, must not be blocked forever.
    id: "detached-process",
    pattern:
      "(?:^|[;&|]|\\bthen\\b|\\bdo\\b|\\belse\\b|\\bexec\\b)\\s*(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)*\\b(?:nohup|disown)\\b",
    unless: "\\b(?:ssh|kubectl|oc|docker|podman|gcloud|srun|ray)\\b",
    policy: "forbidden",
    reason:
      "detaching a local background process; use run_in_background (a managed job) instead — a detach inside a remote command is exempt",
  },
  {
    // A long sleep prints nothing, so a live wait renders exactly like a dead
    // one: neither the owner nor the model can tell "still working" from
    // "hung" until it ends, and the owner's only recourse is to interrupt.
    // Held rather than forbidden: a deliberate wait can still be released.
    id: "silent-wait",
    pattern:
      "\\bsleep\\s+(?:0*(?:[6-9]\\d|[1-9]\\d{2,})(?:\\.\\d+)?s?|0*[1-9]\\d*(?:\\.\\d+)?[mhd]|0*\\.(?:[1-9]\\d*|0[2-9]\\d*)h|0*\\.(?:[1-9]\\d*|0[1-9]\\d*|00[1-9]\\d*)d)\\b",
    policy: "held",
    reason:
      "a long silent sleep is indistinguishable from a hung command; " +
      "start it as a background job when the wait itself must be watchable",
  },
  {
    // The pathology: a producer is started, then a poll loop is wrapped in its
    // own deadline. Nothing inside the loop can see the producer die, so it
    // burns the whole wrapper — an hour of turn spent on a fact already false.
    // `job_output({ job_id, match })` answers that question from the job's own settle event.
    id: "poll-loop",
    pattern: "\\btimeout\\s+\\d{3,}[^\\n]*\\b(?:while|until)\\b[^\\n]*\\bsleep\\b",
    policy: "held",
    reason:
      "a long timeout wrapper around a poll loop cannot see its producer die; " +
      "start the work as a background job and wait on it with job_output({ job_id, match })",
  },
  {
    id: "pipe-to-shell",
    pattern: "\\bcurl\\b[^\\n]*\\|\\s*(?:ba|z)?sh\\b",
    policy: "held",
    reason: "piping a download into a shell",
  },
];

/** Test one compiled rule; a stateful `g`/`y` flag must not skip the next check. */
function matches(rule: CompiledRule, command: string): boolean {
  rule.regex.lastIndex = 0;
  if (!rule.regex.test(command)) return false;
  // `unless` is the escape hatch the rule itself defines: a rule about local
  // detachment must not fire on a command that detaches inside another machine,
  // where the job registry cannot reach the process at all.
  if (rule.unlessRegex === undefined) return true;
  rule.unlessRegex.lastIndex = 0;
  return !rule.unlessRegex.test(command);
}

/**
 * Create a shell command evaluator: uses POSIX command-position lexing for
 * built-in rules, or custom regex rules when explicitly configured via `config.rules`.
 */
export function createCommandEvaluator(
  config: AdmissionPluginConfig,
): (command: string, options?: CommandEvaluateOptions) => AdmissionVerdict | undefined {
  const configuredRules =
    Array.isArray(config.rules) && config.rules.length > 0 ? config.rules : undefined;
  const customRules = configuredRules !== undefined;
  const defaultBlockDetached = config.blockDetachedProcess === true;
  const defaultClosedBookMode = config.closedBookMode === true;
  const defaultStrictRlHygiene = config.strictRlHygiene === true;
  const rules = configuredRules ?? DEFAULT_RULES;
  const compiled: CompiledRule[] = rules.map((rule) => ({
    ...rule,
    regex: new RegExp(rule.pattern, rule.flags ?? ""),
    ...(typeof rule.unless === "string"
      ? { unlessRegex: new RegExp(rule.unless, rule.flags ?? "") }
      : {}),
  }));

  return function evaluateCommand(
    command: string,
    options: CommandEvaluateOptions = {},
  ): AdmissionVerdict | undefined {
    if (typeof command !== "string" || command === "") return undefined;
    const blockDetached = options.blockDetachedProcess ?? defaultBlockDetached;
    if (customRules) {
      const remoteHost = options.remoteHost === true;
      const rule = compiled.find((candidate) => {
        if ((remoteHost || !blockDetached) && candidate.id === "detached-process") return false;
        return matches(candidate, command);
      });
      return rule === undefined
        ? undefined
        : { policy: rule.policy, id: rule.id, reason: rule.reason };
    }
    const verdict = judgeShellStatements(parseShellStatements(command), {
      remoteHost: options.remoteHost === true || !blockDetached,
      closedBookMode: options.closedBookMode ?? defaultClosedBookMode,
      strictRlHygiene: options.strictRlHygiene ?? defaultStrictRlHygiene,
    });
    return verdict;
  };
}
