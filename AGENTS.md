# AGENTS.md

## Read first

- Package layout and acceptance: [`docs/repo-layout.md`](docs/repo-layout.md)
- Commands and tool versions: [`justfile`](justfile), [`mise.toml`](mise.toml)
- Repository index: [`README.md`](README.md)
- Record-tree layout: [`.agents/README.md`](.agents/README.md)

## Boundaries

- The root `package.json` is a private workspace; it is not a DSH bundle.
- `packages/kagari` is the preset bundle; `packages/agentport` and the family
  directories under `packages/*/*` are capability packages. Do not make the
  root resolve as a package or bundle.
- Package names, preset ids, and bundle order are public contracts. Renaming a
  package or changing its bundle patch requires updating the production profile
  and the package README in the same change.
- `lib/` is generated, ignored, and never committed. Build the workspace before
  linking packages into a profile; `main`/`exports` and `dsh.client` resolve to
  `lib/`, not to `src/`.
- Per-package lockfiles and `pnpm-workspace.yaml` files are retired; the root
  workspace lockfile owns every package.
- Do not edit generated `lib/`, `node_modules/`, or worktree state.
- Do not restart the production `dsh-web` process or touch port 3080 without
  explicit owner authorization. Verification against production is read-only.

## One fact, one home

- A package's purpose and usage live in its `README.md`.
- Repository-wide layout and acceptance live in `docs/repo-layout.md`.
- Decisions, standards, and accepted debt live under `.agents/`.
- Do not copy a rule into two files; link to its home.

## Commands

```sh
just install      # pnpm install
just check        # frozen install, peers, lint, fmt:check, test, build, repo gates, typecheck
just test         # all package tests
just lint         # oxlint .
just fmt          # oxfmt .
```

`pnpm test` fans out to package scripts. The kagari suite uses `node:test`;
the TypeScript capability packages use Vitest. Build outputs are generated under
each package's `lib/` and are not committed.

## Change discipline

- **MUST leave no local-only changes.** Finish every task by committing the
  change and pushing its branch. A handoff with modified files, staged files,
  or commits ahead of `origin` is incomplete. If pushing is impossible (no
  remote, credentials, or owner authorization), stop and report the exact
  blocker instead of leaving the work local.
- Keep changes inside the package that owns the behavior.
- **Feature work runs in a worktree, merges through a PR, then cleans up.**
  A new feature or a cross-cutting change gets its own worktree and branch
  instead of the main checkout:

  ```sh
  git worktree add .agents/worktrees/<slug> -b <slug>
  ```

  Do the work there, open a pull request, and squash-merge it. Keeping the main
  checkout free of uncommitted edits is not tidiness: a dirty tree blocks
  `git merge`, forces stashes that then conflict, and makes every change hard to
  attribute. Small fixes that stay inside one file may be made and committed in
  place. After the merge, remove the worktree and the branch:

  ```sh
  git worktree remove .agents/worktrees/<slug>
  git branch -d <slug>
  ```

- **Prompt surfaces carry Chinese comments.** When adding or changing a
  model-visible prompt source in this repository — the `kagari-constitution`
  or `kagari-discipline` text, plan-mode `section:` overlays, or tool
  descriptions — add or update adjacent Chinese comments that translate or
  explain each block. Keep the prompt text itself English, update the comments
  with the prompt text, and never let comments enter the assembled prompt. The
  discipline plugin is the reference implementation.
- Update the package README and the repository spec when a package boundary or
  command changes.
- When a package directory moves, update every profile `link:` path, bundle
  entry, and deployment script that names the old path in the same change.
- After changing a package that a profile links, rebuild its `lib/` before the
  DSH restart.
- For a dependency change, run frozen install, tests, build, typecheck, and
  `pnpm peers check`; report any remaining host-provided peer boundary.
- Commit English messages. Do not commit generated output.
