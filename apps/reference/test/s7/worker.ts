/**
 * Spike S7: one process of the app shape — the Drizzle pool (postgres-js, the app's own) plus pg-boss — driven by
 * S7_* variables. It prints one JSON line per event.
 */
import { createDb, migrateOnStart } from '../../src/db/client.ts'
import { notes } from '../../src/db/schema.ts'
import { createJobs, enqueueIn } from '../../src/adapters/pgboss-jobs.ts'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'

const env = process.env
const num = (name: string, fallback?: number) =>
  env[name] === undefined || env[name] === '' ? fallback : Number(env[name])
const id = env['S7_ID'] ?? 'p'
const log = (event: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ at: Date.now(), id, event, ...extra }))

const url = env['DATABASE_URL']!
const QUEUE = 's7-job'
const CRON_QUEUE = 's7-cron'

if (env['S7_MIGRATE'] !== '0') {
  await migrateOnStart(url, fileURLToPath(new URL('../../drizzle', import.meta.url)))
}
const db = createDb(url, { max: num('S7_APP_MAX', 10)! })

const tuning: Record<string, number | boolean> = {}
for (const [variable, key] of [
  ['S7_MONITOR', 'monitorIntervalSeconds'],
  ['S7_SUPERVISE', 'superviseIntervalSeconds'],
  ['S7_QUEUE_CACHE', 'queueCacheIntervalSeconds'],
  ['S7_MAINTENANCE', 'maintenanceIntervalSeconds'],
  ['S7_CRON_MONITOR', 'cronMonitorIntervalSeconds'],
  ['S7_INSTANCE_HEARTBEAT', 'instanceHeartbeatSeconds'],
] as const) {
  const value = num(variable)
  if (value !== undefined) tuning[key] = value
}
if (env['S7_LISTEN'] === '1') tuning['useListenNotify'] = true

const jobs = createJobs({
  url,
  driver: env['S7_DRIVER'] === 'pg' ? 'pg' : 'bun-sql',
  schema: env['S7_SCHEMA'] ?? 'reference',
  max: num('S7_BOSS_MAX', 10)!,
  applicationName: 'basalt-reference-jobs',
  options: {
    createSchema: env['S7_CREATE_SCHEMA'] !== '0',
    ...tuning,
  },
})
jobs.boss.on('error', (error: Error) => log('boss-error', { message: error.message }))

const startedAt = Date.now()
// pg-boss installs and migrates its schema in start(): run it under the app's advisory lock, on a session of its own
// (key 2 beside the Drizzle migration's key 1), so two processes starting together do it one after the other.
if (env['S7_LOCK'] === '0') {
  await jobs.start()
} else {
  const lock = postgres(url, { max: 1 })
  await lock`select pg_advisory_lock(1651536244, 2)`
  try {
    await jobs.start()
  } finally {
    await lock.end()
  }
}
log('boss-started', { ms: Date.now() - startedAt })

const queueOptions = {
  ...(num('S7_EXPIRE') !== undefined ? { expireInSeconds: num('S7_EXPIRE')! } : {}),
  ...(num('S7_HEARTBEAT') !== undefined ? { heartbeatSeconds: num('S7_HEARTBEAT')! } : {}),
  retryLimit: 3,
  ...(env['S7_LISTEN'] === '1' ? { notify: true } : {}),
}
await jobs.boss.createQueue(QUEUE, queueOptions)
await jobs.boss.createQueue(CRON_QUEUE)

if (env['S7_WORK'] !== '0') {
  const jobMs = num('S7_JOB_MS', 0)!
  await jobs.boss.work(
    QUEUE,
    {
      includeMetadata: true,
      localConcurrency: num('S7_CONCURRENCY', 1)!,
      pollingIntervalSeconds: num('S7_POLL', 2)!,
    },
    async ([job]) => {
      log('job-start', { job: job!.id, retryCount: job!.retryCount, data: job!.data })
      await Bun.sleep(jobMs)
      log('job-done', { job: job!.id })
    },
  )
  await jobs.boss.work(CRON_QUEUE, { includeMetadata: true }, async ([job]) => {
    log('cron-fire', {
      job: job!.id,
      createdOn: job!.createdOn,
      startAfter: (job as { startAfter?: unknown }).startAfter,
    })
  })
}
const cron = env['S7_CRON']
if (cron) {
  await jobs.boss.schedule(
    CRON_QUEUE,
    cron,
    { by: id },
    { precision: env['S7_CRON_PRECISION'] === 'second' ? 'second' : 'minute' },
  )
  log('scheduled', { cron })
}

async function enqueue(count: number) {
  const t0 = Date.now()
  await Promise.all(
    Array.from({ length: count }, async (_, n) => {
      await db.db.transaction(async (tx) => {
        const noteId = crypto.randomUUID()
        await tx.insert(notes).values({ id: noteId, body: 'note ' + n, createdAt: new Date() })
        await enqueueIn(jobs.boss, tx, QUEUE, { noteId, n })
      })
    }),
  )
  log('enqueued', { count, ms: Date.now() - t0 })
}
if (num('S7_ENQUEUE', 0)! > 0) await enqueue(num('S7_ENQUEUE')!)

log('ready')
// Commands on stdin: "enqueue <n>".
void (async () => {
  for await (const line of console) {
    const [command, arg] = String(line).trim().split(' ')
    if (command === 'enqueue') await enqueue(Number(arg))
  }
})()
process.on('SIGTERM', async () => {
  await jobs.stop()
  await db.close()
  log('stopped')
  process.exit(0)
})
