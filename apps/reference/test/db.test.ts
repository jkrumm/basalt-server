/**
 * The pool's address. The test cluster listens on TCP only, so a listener on a Unix socket stands in for the server
 * of a socket login: the deployed app logs in as a peer over `PGHOST`'s socket, which `@effect/sql-pg` does not read.
 */
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as SqlClient from 'effect/sql/SqlClient'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from '../src/core/env.ts'
import { poolLayer } from '../src/services/db.ts'

test('a URL without a host logs in over the socket PGHOST names', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reference-socket-'))
  let connections = 0
  const server = Bun.listen({
    unix: join(dir, '.s.PGSQL.5432'),
    socket: {
      open(socket) {
        connections++
        socket.end()
      },
      data() {},
    },
  })
  try {
    const env = parseEnv({
      API_TOKENS: `ci:${'a'.repeat(32)}`,
      DATABASE_URL: 'postgres:///app',
      PGHOST: dir,
      PGUSER: 'app',
    })
    const query = SqlClient.SqlClient.use((sql) => sql`SELECT 1`).pipe(
      Effect.provide(poolLayer({ url: env.databaseUrl, max: 1 })),
      Effect.timeout('2 seconds'),
    )
    await Effect.runPromiseExit(query)
    expect(connections).toBeGreaterThanOrEqual(1)
  } finally {
    server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
})
