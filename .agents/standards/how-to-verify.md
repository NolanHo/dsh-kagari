# How to verify

Run the narrowest checks that cover the changed surface; do not substitute a
smaller check for a required one.

| Surface                                     | Required checks                                                                                                  |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Any dependency or workspace layout change   | `pnpm install --frozen-lockfile`, `pnpm peers check`, `pnpm run check:versions`, `pnpm run check:deps`           |
| Host row, service, event, or client surface | `pnpm run check:surface`, `pnpm run check:assembly`                                                              |
| Bundle patch or preset composition          | `pnpm run check:assembly`, `pnpm --filter dsh-kagari test`                                                       |
| kagari bundle source, preset YAML, or tests | `pnpm --filter dsh-kagari test`                                                                                  |
| AgentPort source, tests, or types           | `pnpm --filter dsh-agentport test`, `pnpm --filter dsh-agentport typecheck`, `pnpm --filter dsh-agentport build` |
| Documentation-only change                   | `pnpm run check:docs`; `git diff --check`                                                                        |
| Repository-wide change                      | `just check`                                                                                                     |

The settlement-contract and role-registry tests require sibling checkouts
(`deepseek-harness` and the private `nolanho-harness`). GitHub Actions skips
them; run them locally with those checkouts present, or set
`KAGARI_ROLES_ROOT` to the absolute role root. Production profile install and
peer checks are deployment checks, not CI checks.

Production `dsh-web` checks are read-only unless the owner authorizes a
restart. Never bind or stop port 3080 during development.
