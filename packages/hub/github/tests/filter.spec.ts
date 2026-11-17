/**
 * What deserves a ring: human replies and terminal state changes in public,
 * non-denylisted repositories — and nothing else.
 */
import { describe, expect, it } from "vitest";
import {
  attentionFromComment,
  attentionFromState,
  isAllowedRepo,
  isBot,
  type FilterPolicy,
  type GhComment,
  type GhRepoRef,
  type GhThread,
} from "../src/filter.ts";

const policy: FilterPolicy = { orgDenylist: ["MindLab-Research"], botDenylist: ["my-helper"] };
const publicRepo: GhRepoRef = { full_name: "vllm-project/vllm", private: false };
const privateRepo: GhRepoRef = { full_name: "NolanHo/secret", private: true };
const deniedRepo: GhRepoRef = { full_name: "MindLab-Research/mint-bench", private: false };
const thread: GhThread = {
  number: 42,
  title: "Fix the scheduler",
  state: "open",
  html_url: "https://github.com/vllm-project/vllm/pull/42",
  closed_at: null,
  merged_at: null,
};

function comment(
  overrides: Partial<GhComment> & { user?: { login?: string; type?: string } },
): GhComment {
  return {
    id: 1,
    body: "looks good to me",
    user: { login: "maintainer", type: "User" },
    created_at: "2026-11-09T01:00:00Z",
    html_url: "https://github.com/vllm-project/vllm/pull/42#issuecomment-1",
    ...overrides,
  };
}

describe("isBot", () => {
  it("recognises the machine accounts GitHub uses", () => {
    expect(isBot({ login: "github-actions[bot]", type: "Bot" }, policy)).toBe(true);
    expect(isBot({ login: "some-app", type: "App" }, policy)).toBe(true);
    expect(isBot({ login: "my-helper", type: "User" }, policy)).toBe(true);
    expect(isBot(undefined, policy)).toBe(true);
  });

  it("treats a human account as human", () => {
    expect(isBot({ login: "maintainer", type: "User" }, policy)).toBe(false);
  });
});

describe("isAllowedRepo", () => {
  it("allows public repositories", () => {
    expect(isAllowedRepo(publicRepo, policy)).toBe(true);
  });

  it("refuses private repositories and the organization denylist", () => {
    expect(isAllowedRepo(privateRepo, policy)).toBe(false);
    expect(isAllowedRepo(deniedRepo, policy)).toBe(false);
  });
});

describe("attentionFromComment", () => {
  it("delivers a human reply with a stable dedupe key", () => {
    const attention = attentionFromComment(publicRepo, thread, comment({}), policy);
    expect(attention).toMatchObject({
      kind: "github.comment",
      dedupeKey: "vllm-project/vllm#42:comment:1",
      notify: "push",
    });
    expect(attention?.title).toBe("vllm-project/vllm#42 maintainer 回复了");
    expect(attention?.body).toContain("looks good to me");
  });

  it("never delivers a bot reply, a private repository, or a denylisted one", () => {
    expect(
      attentionFromComment(
        publicRepo,
        thread,
        comment({ user: { login: "github-actions[bot]", type: "Bot" } }),
        policy,
      ),
    ).toBeUndefined();
    expect(attentionFromComment(privateRepo, thread, comment({}), policy)).toBeUndefined();
    expect(attentionFromComment(deniedRepo, thread, comment({}), policy)).toBeUndefined();
  });
});

describe("attentionFromState", () => {
  it("reports a merge once", () => {
    const merged: GhThread = { ...thread, state: "closed", merged_at: "2026-11-09T02:00:00Z" };
    const first = attentionFromState(publicRepo, merged, { state: "open", merged: false }, policy);
    expect(first).toMatchObject({
      kind: "github.state",
      dedupeKey: "vllm-project/vllm#42:state:closed:merged",
      notify: "push",
    });
    expect(first?.title).toContain("被合并了");
    expect(
      attentionFromState(publicRepo, merged, { state: "closed", merged: true }, policy),
    ).toBeUndefined();
  });

  it("reports a close and ignores a still-open thread", () => {
    const closed: GhThread = { ...thread, state: "closed", closed_at: "2026-11-09T02:00:00Z" };
    expect(
      attentionFromState(publicRepo, closed, { state: "open", merged: false }, policy)?.title,
    ).toContain("被关闭了");
    expect(
      attentionFromState(publicRepo, thread, { state: "open", merged: false }, policy),
    ).toBeUndefined();
  });

  it("ignores repositories out of scope", () => {
    const closed: GhThread = { ...thread, state: "closed" };
    expect(attentionFromState(privateRepo, closed, undefined, policy)).toBeUndefined();
    expect(attentionFromState(deniedRepo, closed, undefined, policy)).toBeUndefined();
  });
});
