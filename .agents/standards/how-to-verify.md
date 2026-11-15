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

GitHub Actions checks out the public `deepseek-harness` tag for the settlement
contract test. The role-registry test needs the private `nolanho-harness`
checkout; CI intentionally skips that test. Run it locally with that sibling
present, or set `KAGARI_ROLES_ROOT` to its absolute path.

Production `dsh-web` checks are read-only unless the owner authorizes a
restart. Never bind or stop port 3080 during development.
