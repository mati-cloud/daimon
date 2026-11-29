.PHONY: dev build bootstrap \
        test test-backend test-cli test-ui test-wraithterm \
        install

CARGO_FLAGS ?=
# win-backdrop is Windows-only and can't be tested on other platforms
CARGO_NEXTEST_FLAGS := --workspace --exclude win-backdrop $(CARGO_FLAGS)

# ── Dev + build ───────────────────────────────────────────────────────────────

dev:
	./dev.sh

build:
	./build.sh

# ── Tests ─────────────────────────────────────────────────────────────────────

# Point git at the versioned hooks dir. Idempotent; run as a test prereq so a
# fresh clone self-wires on its first `make test` (and thus before any push).
bootstrap:
	@git config core.hooksPath .githooks

test-backend: bootstrap
	cargo build -p pty-daemon $(CARGO_FLAGS)
	cargo nextest run $(CARGO_NEXTEST_FLAGS)

test-cli:
	cargo nextest run -p daimon $(CARGO_FLAGS)

test-ui:
	cd ui && bun test

test-wraithterm:
	cd wraithterm && bun run test 2>/dev/null || (cd wraithterm && npx vitest run)

test: test-backend test-ui

# ── Deps ──────────────────────────────────────────────────────────────────────

install:
	cd ui && bun install
	cd app && bun install
