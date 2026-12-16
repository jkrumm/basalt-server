.DEFAULT_GOAL := help
.PHONY: help check check-fast deploy verify version

# A step prints its name, and on failure the step that failed, then stops the target.
step = echo "==> $(1)"; $(2) || { echo "==> FAILED: $(1)"; exit 1; }

help: ## List available targets
	@grep -hE '^[a-zA-Z0-9_-]+:.*## .*$$' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*## "}; {printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2}'

check-fast: ## Static checks: format, lint, Effect lint, types, pin compare, doctor
	@$(call step,format (oxfmt --check),bunx --no-install oxfmt --check)
	@$(call step,lint (oxlint),bunx --no-install oxlint --type-aware --deny-warnings)
	@$(call step,Effect lint (effect-tsgo oxlint),bunx --no-install effect-tsgo oxlint --type-aware --deny-warnings -c oxlint.effect.json src)
	@$(call step,types (tsc),bunx --no-install tsc -p tsconfig.json)
	@$(call step,pin compare (basalt-config),bun node_modules/basalt-config/src/pins.ts package.json)
	@$(call step,doctor (basalt-server),bunx --no-install basalt-server doctor . --entry src/main.ts)

check: ## The whole gate: the static checks, then the tests
	@$(MAKE) --no-print-directory check-fast
	@$(call step,tests (bun test),bun test)
	@echo "==> check passed"

# A stub: the host this server runs on decides how. It must release origin/master (never the working tree), return
# once the new version answers /health, and go back to the release before it when it does not.
deploy: ## Stub: release origin/master and wait for /health to report it
	@echo "deploy is not wired: it must release origin/master, wait for /health to report the new version, and go back on failure" >&2; exit 1

# A stub: read-only, so a deploy and the Watch can call it.
verify: ## Stub: a read-only probe that exits 0 only when the live server is healthy on the deployed version
	@echo "verify is not wired: it must probe the live /health read-only and exit 0 only when it serves the deployed version" >&2; exit 1

# A stub: the Watch reads the live sha with it.
version: ## Stub: print the commit sha that is live
	@echo "version is not wired: it must print the live commit sha and nothing else" >&2; exit 1
