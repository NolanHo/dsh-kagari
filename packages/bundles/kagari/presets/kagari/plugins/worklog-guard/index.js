/**
 * `kagari-worklog-guard` — enforce append-only worklogs.
 *
 * A worklog is the owner's retrospective and audit trail. A whole-file rewrite
 * silently drops entries the owner would read later, so every mutation of a
 * `worklog.md` must keep the existing text as an unchanged prefix. This guard
 * runs before the filesystem tool and refuses anything else; creation and
 * prefix-preserving appends pass.
 */
export const name = "kagari-worklog-guard";

const WORKLOG = /(^|\/)worklog\.md$/;
const PATCH_PATH = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm;

const REFUSED =
  "worklog.md is append-only: keep every existing entry and add a new one. " +
  "A write or edit that drops existing text is refused; a correction is a new entry.";

function isWorklog(path) {
  return typeof path === "string" && WORKLOG.test(path);
}

/** Whether a Codex patch names a worklog file. */
function patchTouchesWorklog(input) {
  if (typeof input !== "string") return false;
  for (const match of input.matchAll(PATCH_PATH)) {
    if (isWorklog((match[1] ?? match[2] ?? "").trim())) return true;
  }
  return false;
}

/** Append-only result of one literal replacement, or undefined when it drops text. */
function editResult(existing, args) {
  const oldString = args.old_string;
  const newString = args.new_string;
  if (typeof oldString !== "string" || oldString === "" || typeof newString !== "string")
    return undefined;
  if (args.replace_all === true) return existing.split(oldString).join(newString);
  const index = existing.indexOf(oldString);
  if (index < 0) return undefined;
  if (existing.indexOf(oldString, index + 1) >= 0) return undefined;
  return existing.slice(0, index) + newString + existing.slice(index + oldString.length);
}

export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.on("tools/pre-execute", async (exec, next) => {
        const decision = await next();
        if (decision.kind !== "allow") return decision;
        if (exec.name !== "write" && exec.name !== "edit" && exec.name !== "apply_patch")
          return decision;
        const fs = ctx.get("fs");
        const directory = ctx.get("workingDirectory");
        if (fs === undefined || directory === undefined || exec.agent === undefined)
          return decision;
        const args = exec.arguments ?? {};
        try {
          if (exec.name === "apply_patch") {
            return patchTouchesWorklog(args.input) ? { kind: "deny", reason: REFUSED } : decision;
          }
          if (!isWorklog(args.file_path)) return decision;
          const cwd = await directory.ensure(exec.agent, exec.signal);
          const target = await fs.resolve(args.file_path, { cwd, signal: exec.signal });
          if ((await fs.stat(target)) === undefined) return decision;
          const existing = await fs.readText(target);
          if (exec.name === "write") {
            return typeof args.content === "string" && args.content.startsWith(existing)
              ? decision
              : { kind: "deny", reason: REFUSED };
          }
          const result = editResult(existing, args);
          return result === undefined || !result.startsWith(existing)
            ? { kind: "deny", reason: REFUSED }
            : decision;
        } catch {
          // An unreadable target is the filesystem tool's failure to report.
          return decision;
        }
      }),
    "kagari-worklog-guard.append-only",
  );
}
