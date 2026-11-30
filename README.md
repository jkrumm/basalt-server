# basalt-server

Shared standards for Bun and Elysia servers, as code a server installs.

Two packages are built here:

- `basalt-config`: an oxlint base, format keys, a tsconfig base and the exact tool versions they were tested with.
- `basalt-server`: a telemetry bootstrap, a lifecycle module with one health body, a test kit, Elysia plugins and a backend lint preset.

`apps/reference` is a small server that uses every part. Each part is taken from a server that already runs it.

**Status: bootstrap.** Nothing is published yet.

Sibling: [basalt-ui](https://github.com/jkrumm/basalt-ui), the same idea for frontends.

## License

Apache-2.0
