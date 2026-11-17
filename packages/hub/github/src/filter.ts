/**
 * Which GitHub activity deserves a human's attention, and which does not.
 *
 * The rules are deliberately narrow, because a notification feed that fires on
 * everything stops being read:
 * - only public repositories (a private repo's activity is already visible in
 *   the places the human works in),
 * - a configurable organization denylist,
 * - only human authors: bots, apps and `[bot]` logins never ring,
 * - a reply (issue comment / PR review comment) or a terminal state change
 *   (issue closed, PR merged or closed) — nothing else.
 *
 * @module dsh-hub-github/filter
 */

/** One GitHub user reference as the REST API returns it. */
export interface GhUser {
  readonly login?: string;
  readonly type?: string;
}

/** One repository reference. */
export interface GhRepoRef {
  readonly full_name: string;
  readonly private?: boolean;
}

/** One comment (issue comment or PR review comment). */
export interface GhComment {
  readonly id: number;
  readonly body?: string;
  readonly user?: GhUser;
  readonly created_at: string;
  readonly html_url: string;
}

/** The thread facts this package reads. */
export interface GhThread {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly html_url: string;
  readonly user?: GhUser;
  readonly closed_at?: string | null;
  readonly merged_at?: string | null;
}

/** What one poll decided to deliver. */
export interface Attention {
  /** Stable identity for idempotency. */
  readonly dedupeKey: string;
  /** `github.comment` or `github.state`. */
  readonly kind: "github.comment" | "github.state";
  /** Entry title. */
  readonly title: string;
  /** Entry body. */
  readonly body: string;
  /** Link to the thread (or the comment). */
  readonly url: string;
  /** Notification policy for this entry. */
  readonly notify: "push" | "badge";
}

/** Filter configuration. */
export interface FilterPolicy {
  /** Organizations whose repositories never notify. */
  readonly orgDenylist: readonly string[];
  /** Extra bot logins, beyond the generic rules. */
  readonly botDenylist: readonly string[];
}

/** Defaults: no organization excluded, the usual bots recognized by shape. */
export const DEFAULT_POLICY: FilterPolicy = { orgDenylist: [], botDenylist: [] };

/**
 * Whether a comment author is a machine account.
 * @param user - the author reference.
 * @param policy - configured extra bot logins.
 * @returns true for bots, apps, `[bot]` logins and configured additions.
 */
export function isBot(user: GhUser | undefined, policy: FilterPolicy): boolean {
  const login = user?.login ?? "";
  const type = user?.type ?? "";
  if (type === "Bot" || type === "App") return true;
  if (/\[bot\]$/i.test(login)) return true;
  if (login === "") return true;
  return policy.botDenylist.some((entry) => entry.toLowerCase() === login.toLowerCase());
}

/**
 * Whether a repository is in scope: public and outside the denylist.
 * @param repo - the repository reference.
 * @param policy - configured organization denylist.
 * @returns true when its activity may notify.
 */
export function isAllowedRepo(repo: GhRepoRef, policy: FilterPolicy): boolean {
  if (repo.private === true) return false;
  const owner = repo.full_name.split("/")[0] ?? "";
  return !policy.orgDenylist.some((entry) => entry.toLowerCase() === owner.toLowerCase());
}

/**
 * Classify one comment into an entry, or decline it.
 * @param repo - the repository.
 * @param thread - the issue or pull request.
 * @param comment - the comment.
 * @param policy - filter policy.
 * @returns the attention record, or undefined when the comment does not qualify.
 */
export function attentionFromComment(
  repo: GhRepoRef,
  thread: GhThread,
  comment: GhComment,
  policy: FilterPolicy,
): Attention | undefined {
  if (!isAllowedRepo(repo, policy)) return undefined;
  if (isBot(comment.user, policy)) return undefined;
  const author = comment.user?.login ?? "someone";
  return {
    dedupeKey: `${repo.full_name}#${thread.number}:comment:${comment.id}`,
    kind: "github.comment",
    title: `${repo.full_name}#${thread.number} ${author} 回复了`,
    body: `《${thread.title}》\n\n${truncate(comment.body ?? "", 1200)}`,
    url: comment.html_url,
    notify: "push",
  };
}

/**
 * Classify a terminal state change (issue closed, PR merged/closed).
 * @param repo - the repository.
 * @param thread - the thread as it now is.
 * @param previous - the state this watch last observed.
 * @param policy - filter policy.
 * @returns the attention record, or undefined when nothing terminal happened.
 */
export function attentionFromState(
  repo: GhRepoRef,
  thread: GhThread,
  previous: { state?: string; merged?: boolean } | undefined,
  policy: FilterPolicy,
): Attention | undefined {
  if (!isAllowedRepo(repo, policy)) return undefined;
  const merged = thread.merged_at !== null && thread.merged_at !== undefined;
  const state = thread.state;
  const changed =
    previous === undefined
      ? state !== "open" || merged
      : previous.state !== state || (previous.merged ?? false) !== merged;
  if (!changed) return undefined;
  if (state !== "closed" && !merged) return undefined;
  const what = merged ? "被合并了" : state === "closed" ? "被关闭了" : "状态变了";
  return {
    dedupeKey: `${repo.full_name}#${thread.number}:state:${state}:${merged ? "merged" : "closed"}`,
    kind: "github.state",
    title: `${repo.full_name}#${thread.number} ${what}`,
    body: `《${thread.title}》`,
    url: thread.html_url,
    notify: "push",
  };
}

function truncate(text: string, max: number): string {
  const collapsed = text.trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}
