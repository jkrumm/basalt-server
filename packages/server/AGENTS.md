# basalt-server

What a server author needs to use this package.

## Coverage

Bun measures coverage itself. In the server's `bunfig.toml`:

```toml
[test]
coverage = true
coverageReporter = ["text", "lcov"]
coverageThreshold = { lines = <floor>, functions = <floor> }
```

- Keep `text`: it names the file under the floor, and with `lcov` alone Bun 1.3.0 skips the threshold (1.4.2 and 1.4.5 apply it).
- Write both keys. An omitted one is 0.9, and a table with only misspelled keys enforces nothing.
- The threshold holds for each file, not for the `All files` row, which is the plain mean of the files.
- First floor: run `bun test` with the Bun that `packageManager` pins (releases count lines differently), take the lowest file of each column and round down to two decimals. Write your own measure, not another repo's.
- The floor only rises: after adding tests, raise it to the new lowest file.
- Known limit: a source file that no test loads is missing from the report, so the floor does not see it.
- `coverageSkipTestFiles = true` leaves test files out of the figures.
- The report for tools is `coverage/lcov.info`. The `check.yml` workflow of the `basalt-server` repo uploads it as the artifact `coverage-lcov`, kept 7 days.
