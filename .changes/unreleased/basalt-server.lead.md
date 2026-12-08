# Scrub log records

`startTelemetry` takes `logRecordProcessors`, so a server removes tokens and addresses from log bodies and attributes before export without wrapping its logger. `recordingTelemetry` takes the same list to test it. Nothing redacts by default. email-gateway is the first consumer: it can drop the wrapper it keeps around the log emitter in its telemetry module.
