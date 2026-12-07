# Upgrade walk, doctor copies, basalt-config as a peer

MIGRATING.md walks an existing server from 1.1.0 to this release one step at a time. The doctor names local copies of package parts and allows that suppress nothing, and basalt-config is a peer (`^1.1.1`), so a server on the newest base no longer nests an older copy. Process smoke tests can now use a prefixed health route.
