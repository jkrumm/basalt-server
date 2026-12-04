# The OTLP sender reports its cause

A timeout or unreachable result from `createOtlpSender` now carries the error message of the failed send, so a relay can log the cause.
