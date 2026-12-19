# basalt-config 2, and error messages stay home

basalt-server 4.0.0 takes basalt-config 2.0.0 as its peer: a server moves to Bun 1.5.0 and declares `basalt-config` in every folder that lints with a basalt-server preset. `init` writes the gate on `bun fmt`, `bun lint` and `bun check`. `MIGRATING.md` has the order.

A server can keep error messages off its collector: pass `dropLogErrorMessages` in `logRecordProcessors`, and a log record leaves with its error's type and stack frames, never its message. The lifecycle's records now name the failed step or crash in the body and carry the message in `exception.message` alone. A trace or metric export that fails now reaches the log store as a WARN record.
