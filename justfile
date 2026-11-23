default:
    just --list

install:
    pnpm install

frozen-install:
    pnpm install --frozen-lockfile

test:
    pnpm test

# End-to-end verification against an isolated instance of the built DSH
# checkout: boots its own home and port, drives real turns, asserts on the
# durable session log, then tears the instance down. See
# packages/kagari/tests/e2e/README.md for requirements and coverage.
e2e:
    packages/kagari/tests/e2e/setup-isolated.sh up
    sh -c 'node packages/kagari/tests/e2e/run-e2e.mjs; rc=$$?; packages/kagari/tests/e2e/setup-isolated.sh down; exit $$rc'

build:
    pnpm build

shellout-runner:
    PATH="/root/.cargo/bin:$PATH" cargo build --release --manifest-path packages/shellout/runner-rs/Cargo.toml

typecheck:
    pnpm typecheck

lint:
    pnpm lint

fmt:
    pnpm fmt

# Build must precede the repo gates; see .agents/designs/20261117-host-surface-and-repo-gates.md
check:
    pnpm install --frozen-lockfile
    pnpm peers check
    pnpm lint
    pnpm fmt:check
    pnpm test
    pnpm build
    node tools/check-repo.mjs
    pnpm typecheck

rust-test:
    cd packages/shellout/runner-rs && cargo test -- --test-threads=1

rust-build:
    cd packages/shellout/runner-rs && cargo build --release --bins

accept-l1:
    packages/shellout/scripts/accept-l1.sh

accept-l2:
    packages/shellout/scripts/accept-l2.sh

accept-l3:
    packages/shellout/scripts/accept-l3.sh --host $${L3_HOST:?set L3_HOST}
