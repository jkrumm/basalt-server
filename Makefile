.PHONY: check

# Bootstrap gate: the repo has no code yet. The first Issue replaces this with the real gate
# (frozen install, format, lint, types, tests with coverage, pack test, fragment gate).
check: ## The whole gate; CI runs this one command
	@test -f project.yaml && test -f AGENTS.md && test -f LICENSE && echo "bootstrap gate: ok"
