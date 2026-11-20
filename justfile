default:
    just --list

install:
    pnpm install

frozen-install:
    pnpm install --frozen-lockfile

test:
    pnpm test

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
