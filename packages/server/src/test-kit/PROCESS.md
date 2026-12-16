# Process smoke

`startServerProcess` and `runServerProcess` of `basalt-server/test`. The server's `AGENTS.md` (Test kit) points here.

- `startServerProcess({ entry, env, cwd?, preload?, healthPath? })` runs the entry on a free port (as `PORT`, or `portVariable`), resolves once `healthPath` (default `/health`) answers 2xx and gives `base`, `health()`, `output()`, `stop()` (SIGTERM, then `{ code, stdout, stderr }`), `kill()` for `afterAll`.
- `runServerProcess` runs a failing boot to its end.
- `env` is the whole environment. Give the test a timeout above `timeoutMs` (30 s).
