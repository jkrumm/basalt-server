.DEFAULT_GOAL := help
.PHONY: help check fmt spec node-kit test pack-test template-check consumer-check check-fragment image dev-db dev-db-down bun-version deploy verify version logs

# A step prints its name, and on failure the step that failed, then stops the target.
step = echo "==> $(1)"; $(2) || { echo "==> FAILED: $(1)"; exit 1; }

# JUnit, only when the factory asks for it: $(1) names the file after the step. Read by `test`, which runs inside the
# slot that sets the variable.
JUNIT = $(if $(FACTORY_JUNIT_DIR),--reporter=junit --reporter-outfile=$(FACTORY_JUNIT_DIR)/$(1).xml)

# The test files run in 1 worker process, each file in a fresh global. The count is set by memory (project.yaml
# budgets.peak, 640MiB for a step's process tree): with 2 workers the step's peak was whatever two files' servers summed
# to, 727 and 810 MiB on a loaded host on 2026-12-23. At load 30 the files after the solo ones peaked at 468 to 606 MiB
# with 2 workers and 329 to 401 with 1, in 156 to 202 s instead of 99. CI passes its own count. The test kit starts one
# Postgres cluster per run, whatever the number of workers.
TEST_WORKERS = 1
# bunfig.toml has no key for it. Tests that spawn git, Bun or oxlint run past bun's 5 s default on a loaded host; a test
# that needs longer takes its own timeout.
TEST_TIMEOUT_MS = 30000

# JavaScriptCore sizes its heap by the host's RAM, so a test worker on the 32 GiB mini lets garbage pile up (317 to 368 MiB
# a worker). Told the host has 1 GiB it collects sooner: on 2026-12-16 the test step peaked at 593 to 652 MiB without it
# (six runs) and 545 to 558 with it (three), in the same 47 to 50 s. Bun's own --smol did nothing to the workers.
JSC_LEAN = BUN_JSC_forceRAMSize=1073741824

# The Go type checkers behind the type-aware lint (tsgolint, effect-tsgo) hold a heap per thread: on 2026-12-10 the lint
# step peaked at 755 to 1016 MiB and the lint test at about 500 MiB beside the workers. One Go thread and a soft heap
# limit take the heap down and the lint takes about 4 s instead of 2. It changes no finding.
GO_LEAN = GOMAXPROCS=1 GOMEMLIMIT=300MiB
# The test files whose child processes hold about 200 MiB: the type-aware lint (the Effect lint over the reference app,
# both presets over their fixtures, the pack test's lint cases) and the ones that run a `bun test --parallel` of their
# own (the coverage gate, the test kit's shared cluster). They run alone, before the workers; beside two workers the test
# step passed budgets.peak. consumer-check.test.ts runs with pack-test.test.ts for the coverage floor: it loads
# pack-test.ts, and each of the two runs is gated on its own.
SOLO_TESTS = apps/reference/test/lint.test.ts packages/server/test/oxlint/preset.test.ts \
	packages/basalt-config/test/presets.test.ts scripts/coverage-gate.test.ts \
	packages/server/test/test-kit/shared-cluster.server.test.ts scripts/pack-test.test.ts scripts/consumer-check.test.ts

# The test files that read a few documents and take well under a second. They run first, alone: on 2026-12-19 to 20 an
# over-budget AGENTS.md failed the test step five times, each only after the 1.5 to 2.6 minutes of the files below.
QUICK_TESTS = scripts/doc-budget.test.ts

# The test step runs in a factory test slot where there is one (project.yaml steps.test); in CI directly.
slot = $(if $(shell command -v factory 2>/dev/null),factory slot run --name "basalt-server $(1)" --,)

help: ## List available targets
	@grep -hE '^[a-zA-Z0-9_-]+:.*## .*$$' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

# The steps that take seconds and fail on a commit's own shape (a missing release-note fragment) run before the tests,
# which take two minutes: a red run of those ends in seconds.
check: ## The whole gate; CI runs it, then `make image`
	@$(MAKE) --no-print-directory bun-version
	@$(call step,frozen install,bun install --frozen-lockfile)
	@$(call step,format (bun fmt),bun fmt --no-script --check)
	@$(call step,lint (bun lint),bun lint --no-script --type-aware --deny-warnings)
	@$(call step,types (bun check),bun check --no-script -p tsconfig.json)
	@$(call step,types of the shipped source under ES2022,bun check --no-script -p tsconfig.es2022.json)
	@$(call step,types of the shipped source under the strict flags,bun check --no-script -p tsconfig.strict.json)
	@$(call step,types of the reference app under its strict flags,bun check --no-script -p apps/reference/tsconfig.json)
	@$(call step,doctor (basalt-server on apps/reference),bun packages/server/src/cli.ts doctor apps/reference)
	@$(call step,example parts (every export of basalt-server is used and documented),bun scripts/example-parts.ts)
	@$(call step,pin compare,bun packages/basalt-config/src/pins.ts package.json)
	@$(call step,public scan,bun scripts/public-scan.ts)
	@$(call step,openapi.json (make spec),bun scripts/openapi.ts)
	@$(call step,node test kit bundle (make node-kit),bun scripts/node-kit.ts)
	@$(call step,types of the node test kit without Bun's,bun check --no-script -p tsconfig.node.json)
	@$(call step,fragment gate,$(MAKE) --no-print-directory check-fragment)
	@$(call step,changie fragments parse,bash scripts/check-changie.sh origin/master)
	@$(call step,tests (bun test with coverage),$(call slot,test) $(MAKE) --no-print-directory test)
	@echo "==> check passed"

fmt: ## Format every file in place
	@bun fmt --no-script

spec: ## Rewrite apps/reference/openapi.json from the routes
	@bun scripts/openapi.ts --write

node-kit: ## Rewrite the bundle basalt-server/test/node from its TypeScript source
	@bun scripts/node-kit.ts --write

# In a step container the host's uid has no passwd entry, and the test kit's initdb needs one (scripts/step-image/Dockerfile).
test: ## bun test with coverage: the seconds-long document checks first, the memory-heavy files alone, then the others in 1 worker
	@if ! getent passwd $$(id -u) >/dev/null 2>&1 && [ -w /etc/passwd ]; then echo "step:x:$$(id -u):$$(id -g)::$${HOME:-/tmp}:/bin/sh" >> /etc/passwd; fi
	@bun test $(QUICK_TESTS:%=./%) --timeout=$(TEST_TIMEOUT_MS) $(call JUNIT,quick)
	@$(JSC_LEAN) $(GO_LEAN) bun test $(SOLO_TESTS:%=./%) --timeout=$(TEST_TIMEOUT_MS) $(call JUNIT,solo) || { rc=$$?; bun scripts/coverage-floor.ts; exit $$rc; }
	@rm -f coverage/lcov.info
	@$(JSC_LEAN) $(GO_LEAN) bun test --parallel=$(TEST_WORKERS) $(SOLO_TESTS:%=--path-ignore-patterns '%') $(QUICK_TESTS:%=--path-ignore-patterns '%') --timeout=$(TEST_TIMEOUT_MS) $(call JUNIT,unit) || { rc=$$?; bun scripts/coverage-floor.ts; exit $$rc; }

pack-test: ## Pack both packages, install the tarballs outside the workspace, import every export
	@bun scripts/pack-test.ts

# Not part of `check`, which installs nothing from the registry beyond the pack test's: CI runs it as a job of its own.
template-check: ## Generate a server with `basalt-server init` from the packed packages and run its own checks, boot and drain
	@bun scripts/template-check.ts

# Not part of `check`: it needs a server checked out under $$HOME/SourceRoot.
consumer-check: ## Run a server's own gate against the packed packages: REPO=<name> [PKG=<dir>] [TARGET=<target>]
	@bun scripts/consumer-check.ts "$(REPO)" "$(PKG)" "$(TARGET)"

check-fragment: ## A releasing commit on a package path needs a changie fragment (plus the gate's own test)
	@bash scripts/check-fragment.test.sh
	@bash scripts/check-fragment.sh origin/master

# PKG has no default here: a release names its package. The tool is basalt-config's basalt-release, called from the
# workspace source: a broken published bin cannot stop the release that repairs it.
RELEASE = bun packages/basalt-config/src/release/cli.ts
.PHONY: release release-dry
release-dry: ## Preview the next release of PKG=<package> from origin/master; changes nothing
	@bun install --frozen-lockfile >&2
	@$(RELEASE) dry "$(PKG)"

release: ## Release PKG=<package>: preview, confirm the version, publish from CI, wait for npm
	@bun install --frozen-lockfile >&2
	@$(RELEASE) release "$(PKG)" --check-workflow ci.yml

# Not part of `check`, which needs no Docker; CI runs it after. Without an environment the process must get as
# far as refusing it, which proves the modules resolve and the image's user can read them.
image: ## Build the reference app's image (nothing pushes it) and start it once
	@docker build --build-arg GIT_SHA=$$(git rev-parse --short HEAD) -f apps/reference/Dockerfile -t basalt-reference:local .
	@out=$$(docker run --rm basalt-reference:local 2>&1); \
	printf '%s\n' "$$out" | grep -q '^boot failed at "env": ' || { printf '==> FAILED: image start\n%s\n' "$$out"; exit 1; }
	@echo "==> image ok"

# A local Postgres for running the reference app by hand (apps/reference/compose.yaml); not part of `check`.
dev-db: ## Start the reference app's local Postgres and wait until it accepts connections
	@docker compose -f apps/reference/compose.yaml up -d --wait

dev-db-down: ## Stop the local Postgres (its data stays in the volume)
	@docker compose -f apps/reference/compose.yaml down

# The reference app on its host (scripts/deploy.sh). `version` prints the sha and nothing else: the factory reads it.
deploy: ## Release origin/master and switch the reference app to it (DRY_RUN=1 only prints the plan)
	@./scripts/deploy.sh

verify: ## Read-only probe: the reference app is loaded, healthy on the deployed sha and guards its notes
	@./scripts/deploy.sh verify

version: ## Print the deployed commit sha
	@./scripts/deploy.sh version

logs: ## The last lines of the reference app's two log files
	@tail -n 50 "$$HOME/Library/Logs/basalt-reference.out.log" "$$HOME/Library/Logs/basalt-reference.err.log"

# package.json's packageManager pins Bun for CI and the step image; a different local Bun is a warning.
bun-version:
	@want=$$(sed -n 's/.*"packageManager": "bun@\([^"]*\)".*/\1/p' package.json); have=$$(bun --version); \
	[ "$$want" = "$$have" ] || echo "==> warning: bun $$have runs here, package.json pins $$want"
