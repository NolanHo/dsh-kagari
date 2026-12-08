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

Optional cross-repo contract tests that require a sibling `deepseek-harness`
checkout are skipped automatically when absent; set `KAGARI_ROLES_ROOT` to test
an external role directory. Profile install and live instance checks are
deployment checks, not CI checks.

Checks against any live DSH instance are read-only unless the operator
explicitly authorizes a restart.
