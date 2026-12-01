.DEFAULT_GOAL := help
.PHONY: help check fmt test pack-test check-fragment bun-version

# A step prints its name, and on failure the step that failed, then stops the target.
step = echo "==> $(1)"; $(2) || { echo "==> FAILED: $(1)"; exit 1; }

# JUnit, only when the factory asks for it. Read by `test`, which runs inside the slot that sets it.
JUNIT = $(if $(FACTORY_JUNIT_DIR),--reporter=junit --reporter-outfile=$(FACTORY_JUNIT_DIR)/unit.xml)

# The test step runs in a factory test slot where there is one (project.yaml steps.test); in CI directly.
slot = $(if $(shell command -v factory 2>/dev/null),factory slot run --name "basalt-server $(1)" --,)

help: ## List available targets
	@grep -hE '^[a-zA-Z0-9_-]+:.*## .*$$' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

check: ## The whole gate; CI runs this one command
	@$(MAKE) --no-print-directory bun-version
	@$(call step,frozen install,bun install --frozen-lockfile)
	@$(call step,format (oxfmt --check),bunx --no-install oxfmt --check)
	@$(call step,lint (oxlint),bunx --no-install oxlint --type-aware --deny-warnings)
	@$(call step,types (tsc),bunx --no-install tsc -p tsconfig.json)
	@$(call step,tests (bun test with coverage),$(call slot,test) $(MAKE) --no-print-directory test)
	@$(call step,pack test,$(MAKE) --no-print-directory pack-test)
	@$(call step,fragment gate,$(MAKE) --no-print-directory check-fragment)
	@$(call step,changie fragments parse,bunx --no-install changie batch 999.0.0 --dry-run >/dev/null)
	@echo "==> check passed"

fmt: ## Format every file in place
	@bunx --no-install oxfmt

test: ## bun test with coverage
	@bun test $(JUNIT)

pack-test: ## Pack both packages, install the tarballs outside the workspace, import every export
	@bun scripts/pack-test.ts

check-fragment: ## A feat or fix commit on a package path needs a changie fragment (plus the gate's own test)
	@bash scripts/check-fragment.test.sh
	@bash scripts/check-fragment.sh origin/master

# package.json's packageManager pins Bun for CI and the step image; a different local Bun is a warning.
bun-version:
	@want=$$(sed -n 's/.*"packageManager": "bun@\([^"]*\)".*/\1/p' package.json); have=$$(bun --version); \
	[ "$$want" = "$$have" ] || echo "==> warning: bun $$have runs here, package.json pins $$want"
