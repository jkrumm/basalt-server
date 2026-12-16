# Error messages stay home

A server can keep error messages off its collector: pass `dropLogErrorMessages` in `logRecordProcessors`, and a log record leaves with its error's type and stack frames, never its message. Nothing changes for a server that does not pass it, except that the lifecycle's records now name the failed step or crash in the body and carry the message in `exception.message` alone. A trace or metric export that fails now reaches the log store as a WARN record.
