# Strict level for servers

`basaltServer.strict` in `package.json` says how strict a server is. Absent asks for nothing; an object names the flags the server has on (`no-base-to-string`, `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `effect`, `no-unsafe-type-assertion`); `true` is every flag of the installed major, and a flag a minor adds joins it at the next major.

`basalt-server doctor` prints one `strict:` line after its summary, with the flags on and the ones missing. A declared flag that is not in effect is a `strict` finding; a flag an object leaves out is not. The one way down is an `allow` for the flag with a reason. The Strict section of `DOCTOR.md` and `FLAGS.md` beside it name each flag, its preset and the order to adopt them in.

`basalt-server init` now writes a strict server: `basaltServer.strict` is `true`, and its tsconfig and lint config extend `basalt-server/tsconfig-strict.json` and `basalt-server/oxlint-strict.json`.
