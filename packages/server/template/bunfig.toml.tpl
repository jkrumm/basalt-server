[install]
# Exact pins on `bun add`, and no version younger than seven days (seconds).
exact = true
minimumReleaseAge = 604800
# The two packages of the standard come from the same pipeline as this file.
minimumReleaseAgeExcludes = ["basalt-config", "basalt-server"]
