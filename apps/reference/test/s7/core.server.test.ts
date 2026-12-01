/** Spike S7, items 1 and 5: enqueue in a Drizzle transaction, and where pg-boss lives and what it needs. */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { createJobs, enqueueIn } from '../../src/adapters/pgboss-jobs.ts'
import { createDb, migrateOnStart, type DbClient } from '../../src/db/client.ts'
import { notes } from '../../src/db/schema.ts'
import { startS7Cluster, SCHEMA, type S7Cluster } from './cluster.ts'

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url))
const QUEUE = 's7-job'

let c: S7Cluster
let db: DbClient

beforeAll(async () => {
  c = await startS7Cluster()
  await migrateOnStart(c.roleUrl, MIGRATIONS)
  db = createDb(c.roleUrl, { max: 3 })
}, 60_000)
afterAll(async () => {
  await db?.close()
  await c?.stop()
})

for (const driver of ['bun-sql', 'pg'] as const) {
  test(`item 1 + 5 (${driver}): enqueue commits and rolls back with the transaction`, async () => {
    const jobs = createJobs({
      url: c.roleUrl,
      driver,
      schema: SCHEMA,
      max: 2,
      applicationName: 's7-core',
      options: { createSchema: false },
    })
    const started = performance.now()
    await jobs.start()
    console.log(driver, 'start() on a fresh schema, ms', Math.round(performance.now() - started))
    await jobs.boss.createQueue(QUEUE)

    const committed = crypto.randomUUID()
    let jobId: string | null = null
    await db.db.transaction(async (tx) => {
      await tx.insert(notes).values({ id: committed, body: 'kept', createdAt: new Date() })
      jobId = await enqueueIn(jobs.boss, tx, QUEUE, { noteId: committed })
    })
    expect(jobId).not.toBeNull()

    const rolledBack = crypto.randomUUID()
    let rolledJob: string | null = null
    await expect(
      db.db.transaction(async (tx) => {
        await tx.insert(notes).values({ id: rolledBack, body: 'lost', createdAt: new Date() })
        rolledJob = await enqueueIn(jobs.boss, tx, QUEUE, { noteId: rolledBack })
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(rolledJob).not.toBeNull() // the id came back inside the transaction

    const rows = await c.admin.unsafe(
      `select data->>'noteId' as note from ${SCHEMA}.job where name = $1`,
      [QUEUE],
    )
    const noteIds = rows.map((r) => r['note'])
    expect(noteIds).toContain(committed)
    expect(noteIds).not.toContain(rolledBack)
    const gone = await c.admin.unsafe(
      `select count(*)::int as n from ${SCHEMA}.notes where id = $1`,
      [rolledBack],
    )
    expect(gone[0]?.['n']).toBe(0)
    await jobs.boss.deleteAllJobs(QUEUE)
    await jobs.stop()
  }, 60_000)
}

test('item 5: what pg-boss installs in the app schema', async () => {
  const tables = await c.admin.unsafe(
    `select c.relname as name, c.relkind as kind, c.relispartition as part from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and c.relkind in ('r','p') order by 1`,
    [SCHEMA],
  )
  const fns = await c.admin.unsafe(
    `select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = $1 order by 1`,
    [SCHEMA],
  )
  const types = await c.admin.unsafe(
    `select t.typname as name from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = $1 and t.typtype = 'e'`,
    [SCHEMA],
  )
  const ver = await c.admin.unsafe(`select * from ${SCHEMA}.version`)
  const schemas = await c.admin.unsafe(
    `select nspname from pg_namespace where nspname not like 'pg_%' and nspname <> 'information_schema' order by 1`,
  )
  console.log(
    'TABLES',
    JSON.stringify(tables.map((t) => t['name'] + ':' + t['kind'] + (t['part'] ? '(part)' : ''))),
  )
  console.log('FUNCTIONS', JSON.stringify(fns.map((t) => t['name'])))
  console.log('TYPES', JSON.stringify(types.map((t) => t['name'])), 'VERSION', JSON.stringify(ver))
  console.log('SCHEMAS', JSON.stringify(schemas.map((t) => t['nspname'])))
})

test('item 5: the default schema pgboss installs when the role may create schemas', async () => {
  const jobs = createJobs({
    url: c.roleUrl,
    driver: 'bun-sql',
    schema: 'pgboss',
    max: 2,
    applicationName: 's7-core',
  })
  await jobs.start()
  const rows = await c.admin.unsafe(
    `select nspname, pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'pgboss'`,
  )
  console.log('DEFAULT-SCHEMA OWNER', JSON.stringify(rows))
  await jobs.stop()
}, 30_000)

test('item 5: migrate false on an empty schema throws', async () => {
  await c.admin.unsafe(`CREATE SCHEMA ${SCHEMA}_x AUTHORIZATION basalt_reference`)
  const jobs = createJobs({
    url: c.roleUrl,
    driver: 'bun-sql',
    schema: SCHEMA + '_x',
    max: 2,
    applicationName: 's7-core',
    options: { migrate: false, createSchema: false },
  })
  const error = await jobs.start().then(
    () => null,
    (e: Error) => e,
  )
  console.log('MIGRATE-FALSE ERROR', error?.message)
  expect(error).not.toBeNull()
  await jobs.stop().catch(() => {})
}, 30_000)

test('item 5: no CREATE on the database, schema made for the role: boss starts with createSchema false only', async () => {
  const strict = await startS7Cluster({ createOnDatabase: false })
  try {
    const noFlag = createJobs({
      url: strict.roleUrl,
      driver: 'bun-sql',
      schema: SCHEMA,
      max: 2,
      applicationName: 's7-core',
    })
    const e1 = await noFlag.start().then(
      () => null,
      (e: Error) => e,
    )
    console.log('STRICT createSchema default ERROR', e1?.message)
    await noFlag.stop().catch(() => {})
    const flag = createJobs({
      url: strict.roleUrl,
      driver: 'bun-sql',
      schema: SCHEMA,
      max: 2,
      applicationName: 's7-core',
      options: { createSchema: false },
    })
    await flag.start()
    await flag.boss.createQueue(QUEUE)
    const id = await flag.boss.send(QUEUE, { x: 1 })
    console.log('STRICT createSchema false OK, job', id)
    await flag.stop()
    // Drizzle's own migration on this role
    const drizzleErr = await migrateOnStart(strict.roleUrl, MIGRATIONS).then(
      () => null,
      (e: Error) => e,
    )
    console.log('STRICT drizzle migrate ERROR', drizzleErr?.message?.slice(0, 120))
  } finally {
    await strict.stop()
  }
}, 60_000)

test('item 5: two processes start() on a fresh schema together', async () => {
  const fresh = await startS7Cluster()
  try {
    const a = createJobs({
      url: fresh.roleUrl,
      driver: 'bun-sql',
      schema: SCHEMA,
      max: 2,
      applicationName: 's7-a',
      options: { createSchema: false },
    })
    const b = createJobs({
      url: fresh.roleUrl,
      driver: 'pg',
      schema: SCHEMA,
      max: 2,
      applicationName: 's7-b',
      options: { createSchema: false },
    })
    const t0 = performance.now()
    await Promise.all([a.start(), b.start()])
    console.log('CONCURRENT START OK ms', Math.round(performance.now() - t0))
    await Promise.all([a.stop(), b.stop()])
  } finally {
    await fresh.stop()
  }
}, 60_000)
