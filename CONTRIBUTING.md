# Contributing to dsh-kagari

Thanks for your interest in contributing. This repository is a pnpm workspace for DeepSeek Harness (DSH) plugins, presets, and the Rust shellout runner.

## Before You Start

1. Read [`README.md`](README.md) (or [`README.en.md`](README.en.md)) and [`docs/architecture.md`](docs/architecture.md) to locate the owning package.
2. Review [`AGENTS.md`](AGENTS.md) and [`.agents/standards/`](.agents/standards/README.md) for repository boundaries, writing standards, and verification rules.
3. Keep changes scoped to the package that owns the behavior. Do not introduce cross-package shortcuts or duplicate facts across multiple documents.

## Local Setup

Requirements: Node.js `^22.19.0 || >=24.0.0`, pnpm `11.x`, and Rust (optional, only for `packages/shellout/runner-rs`).

```sh
pnpm install
pnpm build
pnpm test
```

## Pull Request Workflow

1. Create a focused branch from `main` (one logical change per PR).
2. Add or update unit tests alongside every behavior change or bug fix.
3. Update the owning package's `README.md` if public configuration, exports, tools, or commands change.
4. Keep commit messages in English using Conventional Commits (`feat(...)`, `fix(...)`, `chore(...)`, `docs(...)`).
5. Never commit generated `lib/` outputs, nested lockfiles, scratch specs, or deployment-specific domains/paths/credentials.

## Required Checks

Run the workspace verification suite before opening a PR (CI runs the exact same checks on `ubuntu-latest`):

```sh
pnpm peers check
pnpm lint
pnpm fmt:check
pnpm build
pnpm test
pnpm typecheck
pnpm check:repo
```

`pnpm check:repo` runs 8 mechanical gates (`check-surface`, `check-tool-surface`, `check-versions`, `check-docs`, `check-deps`, `check-locale`, `check-assembly`, and `check-hygiene`). If you touch `packages/shellout/runner-rs`, also run:

```sh
cargo fmt --manifest-path packages/shellout/runner-rs/Cargo.toml -- --check
cargo test --manifest-path packages/shellout/runner-rs/Cargo.toml -- --test-threads=1
```

## Prompt & Documentation Rules

- Model-visible prompt text in `packages/kagari` stays in English with adjacent Chinese comments explaining each block (comments must never enter the assembled prompt).
- Bilingual client UI dictionaries must keep identical key sets between `zh` and `en` (enforced by `pnpm run check:locale`).
- Every Markdown link and inline file path is verified by `pnpm run check:docs`.
