# ADR: the root is a workspace, packages own deployment

Status: accepted 2026-11-14.

## Context

The previous repository root was both the `dsh-kagari` bundle and the parent of
`packages/agentport`. The production profile linked the root, while `eng` and
`research` were preset directories with inconsistent package metadata. A
directory or package boundary could not be inferred from the tree.

## Decision

- Root `package.json` is the private `dsh-kagari-workspace`; it has no `main`,
  `exports`, `files`, or `dsh.bundle`.
- `packages/bundles/<name>` owns each preset bundle.
- `packages/subagent/agentport` owns the external-provider capability.
- Package names and preset ids remain unchanged.
- Production profile links point at package directories, with `dsh-agentport`
  before `dsh-kagari` in the bundle order.
- Tests and documentation move with their package.

## Consequences

- The layout is self-describing and a package can be linked independently.
- The production profile must be updated when a package directory moves; a
  restart is required before the new path is exercised.
- The repository keeps its existing JavaScript/`node:test` and
  Vitest/TypeScript split; it does not adopt the reference repository's build
  stack.
