# Test database templates

A test run can now migrate its database once and give every test file a copy: `startTestDatabase({ template: { key, prepare } })` runs `prepare(url)` once per run (clones on PostgreSQL 18, plain copies on 16). To adopt it, move your test helper's migration call into `prepare`, which must close its connections before it resolves, pass the same `key` from every test file, and delete the per-file migration. Copies do not carry `ALTER DEFAULT PRIVILEGES` or grants on the database itself.
