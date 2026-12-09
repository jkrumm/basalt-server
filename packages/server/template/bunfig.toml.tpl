[install]
# Exact pins on `bun add`, and no version younger than seven days (seconds).
exact = true
minimumReleaseAge = 604800
# The two packages of the standard come from the same pipeline as this file.
minimumReleaseAgeExcludes = ["basalt-config", "basalt-server"]

[test]
coverage = true
# Keep "text": it prints the table that names the file under the floor.
coverageReporter = ["text", "lcov"]
coverageSkipTestFiles = true
coveragePathIgnorePatterns = ["**/test/**"]
# The floor is per file and only rises (basalt-server's src/test-kit/COVERAGE.md): this template measures 100 % in both
# columns, so a new file is tested as it is written.
coverageThreshold = { lines = 1.0, functions = 1.0 }
