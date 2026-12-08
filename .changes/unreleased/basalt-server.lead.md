# Scrub log records

`startTelemetry` takes `logRecordProcessors`, so a server removes tokens and addresses from log bodies and attributes before export without wrapping its logger. `recordingTelemetry` takes the same list to test it. Nothing redacts by default.
