# Process smoke helper

`basalt-server/test` runs a server's real entry file as a process, so a smoke test of boot, `/health` and the drain spawns nothing by hand. Recorded test spans carry their start and end times, and an observable gauge no longer repeats a series nothing observes.

Lifecycle drains now run after boot failures and can be started explicitly. Bound listener and step waits to leave time for database cleanup and telemetry flushes.
