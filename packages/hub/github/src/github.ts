/**
 * Minimal GitHub REST client for the watch poller: one thread, its issue
 * comments, and its review comments. It reads only; nothing here writes to
 * GitHub, so a watch can never change the state of the thing it watches.
 *
 * @module dsh-hub-github/github
 */
import type { GhComment, GhThread } from "./filter.ts";

/** Failure carrying the HTTP status, so the caller can tell rate limits from outages. */
export class GithubHttpError extends Error {
  /**
   * @param status - HTTP status.
   * @param message - response text or transport message.
   */
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`GitHub answered ${String(status)}: ${message}`);
    this.name = "GithubHttpError";
  }
}

/** The REST client. */
export class GithubClient {
  /**
   * @param token - a token with public-repo read access.
   * @param apiBase - API root; overridable for GitHub Enterprise or a test double.
   */
  constructor(
    private readonly token: string,
    private readonly apiBase = "https://api.github.com",
  ) {}

  /**
   * Read one issue or pull request.
   * @param repo - `owner/name`.
   * @param number - issue or PR number.
   * @returns the thread, or undefined when it does not exist.
   */
  async thread(repo: string, number: number): Promise<GhThread | undefined> {
    const raw = await this.request<{
      number: number;
      title: string;
      state: string;
      html_url: string;
      user?: { login?: string; type?: string };
      closed_at?: string | null;
      pull_request?: { merged_at?: string | null };
    }>(`/repos/${repo}/issues/${String(number)}`);
    if (raw === undefined) return undefined;
    return {
      number: raw.number,
      title: raw.title,
      state: raw.state,
      html_url: raw.html_url,
      ...(raw.user === undefined ? {} : { user: raw.user }),
      closed_at: raw.closed_at ?? null,
      merged_at: raw.pull_request?.merged_at ?? null,
    };
  }

  /**
   * Read the issue comments of a thread, newest last.
   * @param repo - `owner/name`.
   * @param number - issue or PR number.
   * @param since - ISO timestamp; comments created after it only.
   * @returns the comments.
   */
  async issueComments(repo: string, number: number, since: string): Promise<GhComment[]> {
    const query = since === "" ? "" : `?since=${encodeURIComponent(since)}&per_page=100`;
    return (
      (await this.request<GhComment[]>(
        `/repos/${repo}/issues/${String(number)}/comments${query}`,
      )) ?? []
    );
  }

  /**
   * Read the review comments of a pull request (inline review threads).
   * @param repo - `owner/name`.
   * @param number - PR number.
   * @param since - ISO timestamp; comments created after it only.
   * @returns the comments.
   */
  async reviewComments(repo: string, number: number, since: string): Promise<GhComment[]> {
    const query = since === "" ? "" : `?since=${encodeURIComponent(since)}&per_page=100`;
    return (
      (await this.request<GhComment[]>(
        `/repos/${repo}/pulls/${String(number)}/comments${query}`,
      )) ?? []
    );
  }

  /**
   * Whether `owner/name` is a public repository.
   * @param repo - `owner/name`.
   * @returns the repository fact, or undefined when it cannot be read.
   */
  async repository(repo: string): Promise<{ full_name: string; private: boolean } | undefined> {
    return await this.request<{ full_name: string; private: boolean }>(`/repos/${repo}`);
  }

  private async request<T>(path: string): Promise<T | undefined> {
    const response = await fetch(`${this.apiBase}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.token}`,
        "user-agent": "dsh-hub-github",
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) return undefined;
    if (!response.ok)
      throw new GithubHttpError(response.status, (await response.text()).slice(0, 200));
    return (await response.json()) as T;
  }
}
