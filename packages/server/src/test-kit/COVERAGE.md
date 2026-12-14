# Coverage gate

A floor is a server's own choice: `basalt-server init` sets none, and no doctor flag asks for one.

In the server's `bunfig.toml`, under `[test]`: `coverage = true`, `coverageReporter = ["text", "lcov"]`, `coverageSkipTestFiles = true`, `coverageThreshold = { lines = <floor>, functions = <floor> }`.

- Keep `text` (`lcov` alone skips the threshold on Bun 1.3.0) and write both keys: an omitted one is 0.9.
- The threshold holds per file; a source file no test loads is missing from the report.
- A threshold is a fraction of 1 (`0.9` is 90 %). First floor: each column's lowest percent / 100, rounded down to two decimals; it only rises. A loaded, never-called file makes it 0: list it in `coveragePathIgnorePatterns`. A miss exits 1 with no message.
- In a workspace, Bun reads only the `bunfig.toml` of the directory a suite runs in. Running from the root, omit `coverage` there and pass `--coverage`.
