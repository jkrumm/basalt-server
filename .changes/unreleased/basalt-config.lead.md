# Bun 1.5.0

basalt-config 2.0.0 pins Bun 1.5.0 and compares a tool only where a repo declares it, so a repo may drop `oxfmt` or `oxlint-tsgolint`. The base switches `unicorn/no-invalid-fetch-options` off for Bun 1.5.0's false positive on a `GET` with an undefined body. A repo moves `packageManager` and `@types/bun` to 1.5.0 (`MIGRATING.md`, "basalt-config 2.0.0").
