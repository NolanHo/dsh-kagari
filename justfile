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

typecheck:
    pnpm typecheck

lint:
    pnpm lint

fmt:
    pnpm fmt

check:
    pnpm install --frozen-lockfile
    pnpm peers check
    node tools/check-repo.mjs
    pnpm lint
    pnpm fmt:check
    pnpm test
    pnpm build
    pnpm typecheck
