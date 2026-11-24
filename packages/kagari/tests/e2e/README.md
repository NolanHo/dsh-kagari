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

What it does not cover is stated per case rather than in prose: a case that
cannot pass yet declares `expectedFailure`, the runner reports it as `KNOWN` and
keeps it out of the pass/fail totals. Today that is `job-watchdog`'s job arm —
the plugin's tool-result hook never runs in a live kagari session, so neither the
overrun nor the silence notice is raised (see the upgrade record beside the run).

## Two traps worth knowing before changing the fixture

- **Do not exclude `lib` when copying the bundle.** `presets/kagari/plugins/lib`
  is what the preset rows import; a copy without it makes every row report
  `never started` and `session/create` fail with `agent-preset/invalid`, which
  looks exactly like a browser that will not mount a composer.
- **`rolesRoot` in the preset is relative, and the role text ships with the
  package.** The root resolves against the preset that actually loads, so the
  package can live anywhere without a sibling checkout; a fixture that points
  the profile at a different package needs that package's
  `presets/kagari/roles/`. `setup-isolated.sh up` prints the roles root of the
  package the profile links (`DSH_E2E_KAGARI` when set, otherwise
  `DSH_SRC_KAGARI`), so a failure names the tree it tried.

## Two things the matrix needs from the environment

**An isolated shellout controller.** `dsh-shellout` and `shell-adopt` only exist
when the execution-plane socket answers, so the run needs a controller of its
own — never the production one:

```sh
SH=$DSH_E2E_ROOT/shellout
mkdir -p "$SH/bin"
cp packages/shellout/runner-rs/target/release/dsh-runner-sup "$SH/bin/sup"
packages/shellout/runner-rs/target/release/dsh-shellout-runner \
  --socket "$SH/control.sock" --history "$SH/history.sqlite" \
  --state "$SH/state" --cwd "$DSH_E2E_ROOT/work" --timeout-ms 60000
```

`setup-isolated.sh` rewrites the profile's `shellout/control.sock` to exactly
that path, so the host connects to it and nothing else.

**A fixture bundle for the timer cases.** `setup-isolated.sh fixture` copies
`packages/kagari` and shortens four watchdog constants — `quietMs` 180000→15000,
`deadlineMs` 600000→40000, `stallMs` 900000→20000, `escalateMs` 60000→5000 —
then symlinks the copy's `node_modules` back to the real package so dependency
resolution is unchanged. Nothing else differs from the shipped preset; without
it a single case would wait three to fifteen minutes for a notice. Point the
host at it with `DSH_E2E_KAGARI=<fixture>/kagari`.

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
