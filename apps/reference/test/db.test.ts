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
import { poolLayer } from 'basalt-server/effect/db'

/** The parameters of a startup message: a length, the protocol version, then `name\0value\0` pairs. */
function startupParameters(message: Buffer): Record<string, string> {
  const fields = message.subarray(8).toString('utf8').split('\0')
  const parameters: Record<string, string> = {}
  for (let index = 0; index + 1 < fields.length && fields[index] !== ''; index += 2) {
    parameters[fields[index] ?? ''] = fields[index + 1] ?? ''
  }
  return parameters
}

test('a URL without a host, port or user logs in over the socket and as the user the PG variables name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reference-socket-'))
  const startups: Record<string, string>[] = []
  // The socket file carries the port, as libpq names it.
  const server = Bun.listen({
    unix: join(dir, '.s.PGSQL.6543'),
    socket: {
      open() {},
      data(socket, data) {
        startups.push(startupParameters(Buffer.from(data)))
        socket.end()
      },
    },
  })
  try {
    const env = parseEnv({
      API_TOKENS: `ci:${'a'.repeat(32)}`,
      DATABASE_URL: 'postgres:///reference',
      PGHOST: dir,
      PGPORT: '6543',
      PGUSER: 'app',
    })
    const query = SqlClient.SqlClient.use((sql) => sql`SELECT 1`).pipe(
      Effect.provide(
        poolLayer({ url: env.databaseUrl, max: 1, applicationName: 'reference-test' }),
      ),
      Effect.timeout('2 seconds'),
    )
    // The listener ends every connection: what counts is where the driver went and who it said it was.
    await Effect.runPromiseExit(query)
    expect(startups[0]).toMatchObject({ user: 'app', database: 'reference' })
  } finally {
    server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
})
