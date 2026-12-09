# One rule for a database outage

`basalt-server/effect/db` exports `isDatabaseUnavailable`, the rule by which `createErrorProblem` answers 503, so a db layer that retries its writes takes the same one without loading Elysia. A statement cancelled by `statement_timeout` and a host name that does not resolve now count as an outage: a slow Postgres is answered with a 503 and is no longer reported as a defect, so watch it on the request spans.
