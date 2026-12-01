/**
 * Spike S7, item 5: two processes call `start()` on a fresh schema at once. Run: `bun test/s7/concurrent-start.ts`.
 * Prints one `RESULT` line per driver pair: how many of the rounds had a start that threw, and the first message.
 */
import postgres from 'postgres'
import { createJobs } from '../../src/adapters/pgboss-jobs.ts'
import { SCHEMA, startS7Cluster } from './cluster.ts'

const ROUNDS = Number(process.argv[2] ?? 10)
const c = await startS7Cluster()
try {
  for (const [driverA, driverB, max, mode] of [
    ['bun-sql', 'bun-sql', 3, 'fresh'],
    ['bun-sql', 'bun-sql', 1, 'fresh'],
    ['pg', 'pg', 3, 'fresh'],
    ['pg', 'bun-sql', 3, 'fresh'],
    ['bun-sql', 'bun-sql', 3, 'installed'],
    ['bun-sql', 'bun-sql', 3, 'locked'],
  ] as const) {
    let failedRounds = 0
    let first = ''
    for (let round = 0; round < ROUNDS; round++) {
      await c.admin.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
      await c.admin.unsafe(`CREATE SCHEMA ${SCHEMA} AUTHORIZATION basalt_reference`)
      const a = createJobs({
        url: c.roleUrl,
        driver: driverA,
        schema: SCHEMA,
        max,
        applicationName: 'a',
        options: { createSchema: false },
      })
      const b = createJobs({
        url: c.roleUrl,
        driver: driverB,
        schema: SCHEMA,
        max,
        applicationName: 'b',
        options: { createSchema: false },
      })
      if (mode === 'installed') {
        const seed = createJobs({
          url: c.roleUrl,
          driver: 'pg',
          schema: SCHEMA,
          max: 1,
          applicationName: 'seed',
          options: { createSchema: false },
        })
        await seed.start()
        await seed.stop()
      }
      const emitted: string[] = []
      for (const jobs of [a, b])
        jobs.boss.on('error', (error: Error) => emitted.push(error.message))
      // 'locked': the starts run one after the other under a session advisory lock, as the app's migration does.
      const guarded = async (jobs: typeof a) => {
        if (mode !== 'locked') return jobs.start()
        // one connection per process: a session lock is re-entrant on its own session
        const lock = postgres(c.roleUrl, { max: 1 })
        await lock`select pg_advisory_lock(1651536244, 2)`
        try {
          await jobs.start()
        } finally {
          await lock`select pg_advisory_unlock(1651536244, 2)`
          await lock.end()
        }
      }
      const results = await Promise.allSettled([guarded(a), guarded(b)])
      await Bun.sleep(500)
      const rejected = results.filter((r) => r.status === 'rejected')
      if (rejected.length || emitted.length) {
        failedRounds++
        first ||= (
          rejected.length
            ? 'start() rejected: ' + String((rejected[0] as PromiseRejectedResult).reason?.message)
            : 'error event: ' + emitted[0]
        ).slice(0, 200)
      }
      await Promise.allSettled([a.stop(), b.stop()])
    }
    console.log(
      'RESULT ' +
        JSON.stringify({
          scenario: 'concurrent-start',
          mode,
          driverA,
          driverB,
          max,
          rounds: ROUNDS,
          failedRounds,
          first,
        }),
    )
  }
} finally {
  await c.stop()
}
process.exit(0)
