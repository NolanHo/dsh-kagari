# End-to-end verification against a running DSH release

This directory boots a **second** DSH instance with its own home, its own session
roots, and its own port, then drives real turns through the Web UI and asserts on
the durable session log. It exists because the unit suites hand plugins a plain
`ctx` object: they can prove shapes but not that the composition mounts and that
the tools work against a real host. The break in `#74` — two plugins reading
`ctx.tools` without declaring it, which made `agent-preset/invalid` refuse every
new session — passed every unit test and failed the first real boot.

## What it proves, and what it does not

| Layer     | Evidence                                                                                                                                |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Compose   | `--dump-config` on the isolated home composes every row the profile declares; a second instance boots with no `skippedBundles`          |
| Boot      | the port answers, the instance log carries no plugin load error, `harness-doctor --static` passes                                       |
| Behaviour | one real turn per case; the assertions read `tool/call`, `tool/result`, `turn/end`, and the session header from `session.v4.jsonl.zstd` |
| Client    | the turns are driven through a real browser, so the client bundles load and render or the run fails                                     |

It does **not** cover timer-driven plugins that need a fifteen-minute window
(`watchdog`'s stall policy, `job-watchdog`'s quiet/deadline notices) or anything
that needs a second machine (`shell-adopt`'s remote runs). Those keep their unit
coverage, and the upgrade record written beside the run states the layer each
plugin actually reached instead of claiming blanket coverage.

## Requirements

- a built DSH checkout (`DSH_APP`, default `/root/dsh-web/app`)
- a source profile to copy (`DSH_SRC_PROFILE`, default `/root/.dsh/profiles/web`)
- the provider credentials the profile needs (`~/.dsh/.credentials.yaml` is
  copied into the isolated home with mode 0600 and never printed)
- a local Chrome (`DSH_CHROME`, default `/usr/bin/google-chrome`) and
  `playwright-core` resolvable from `DSH_PLAYWRIGHT_REQUIRE` (default: the
  source profile's `package.json`)

## Run

```sh
# 1. build the isolated home + profile, install it, launch, prove isolation
packages/kagari/tests/e2e/setup-isolated.sh up

# 2. drive the cases
node packages/kagari/tests/e2e/run-e2e.mjs --out /tmp/dsh-rc5-e2e/e2e-report.json

# 3. tear down (SIGTERM to the recorded listener pid, then re-prove isolation)
packages/kagari/tests/e2e/setup-isolated.sh down
```

`just e2e` runs steps 1–3 in order.

## Isolation

The instance is refused if it would share state: the profile patch is copied with
its absolute storage paths rewritten into the test home, the home-level patch is
written fresh (only the `web`, `sandbox`, and `session-query-sqlite` rows the
preset needs), and `setup-isolated.sh isolation` lists every process holding a
file descriptor on the production session root — the production pid must be the
only one. The launch records the **listener** pid, not the `setsid` wrapper, and
`down` refuses to signal a pid that does not own the port.

`@playwright/mcp`, the LSP rows, and the Claude/Codex hook bridges are left out
of the isolated home on purpose: they reach shared services or the owner's own
configuration, which a verification run must not touch.

## Reading a failure

The report at `--out` holds one row per case with `ok`, `checks` (`label`,
`passed`, `detail`), the session id, and the duration. A case that never ends
records `timedOut`, which usually means the prompt never reached a turn — check
the instance log and the browser console errors captured in the same report
before reading anything into the assertions.
