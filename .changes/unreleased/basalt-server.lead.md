# basalt-config 2, and error messages stay home

basalt-server 4.0.0 takes basalt-config 2.0.0 as its peer: a server moves to Bun 1.5.0 and declares `basalt-config` in every folder that lints with a basalt-server preset, and `init` writes the gate on `bun fmt`, `bun lint` and `bun check`. A server can keep error messages off its collector by passing `dropLogErrorMessages` in `logRecordProcessors`. `MIGRATING.md` has the order.
