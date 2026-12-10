# Await every rejects and resolves assertion

`basalt-server/await-matcher` joins the lint preset for test files: an `expect(…).rejects` or `.resolves` assertion that nobody awaits or returns is now an error, a case `no-floating-promises` misses because bun types the matcher as `void`. A server that has one fails its lint after the update: add the `await`. Also fixed: `basalt-server/elysia` bundles in a server that does not install the optional peer `@elysia/openapi`, so drop `--external @elysia/openapi` from its build.
