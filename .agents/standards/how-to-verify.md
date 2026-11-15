# How to verify

Run the narrowest checks that cover the changed surface; do not substitute a
smaller check for a required one.

| Surface                                     | Required checks                                                                                                  |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Any dependency or workspace layout change   | `pnpm install --frozen-lockfile`, `pnpm peers check`                                                             |
| kagari bundle source, preset YAML, or tests | `pnpm --filter dsh-kagari test`                                                                                  |
| AgentPort source, tests, or types           | `pnpm --filter dsh-agentport test`, `pnpm --filter dsh-agentport typecheck`, `pnpm --filter dsh-agentport build` |
| Repository-wide change                      | `just check`                                                                                                     |
| Documentation-only change                   | `git diff --check`; verify changed relative links and commands                                                   |

The settlement-contract and role-registry tests require sibling checkouts
(`deepseek-harness` and the private `nolanho-harness`). GitHub Actions skips
them; run them locally with those checkouts present, or set
`KAGARI_ROLES_ROOT` to the absolute role root. Production profile install and
peer checks are deployment checks, not CI checks.

Production `dsh-web` checks are read-only unless the owner authorizes a
restart. Never bind or stop port 3080 during development.
