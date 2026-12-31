# A named token and bounded migrations

`namedToken(name, token)` builds a `NamedToken` from one shared secret. `migrateOnStart` ends a migration statement that waits more than 10 s for a lock or runs longer than 10 min, naming the limit (`lockTimeoutMs`, `statementTimeoutMs`; 0 disables).
