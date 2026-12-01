/** The Jobs contract on the adapter, in a private cluster. */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createDb, dbTransactions, type DbClient } from '../src/db/client.ts'
import { jobsContract } from './support/jobs-contract.ts'
import { migrate, testJobs } from './support/jobs.ts'
import { startPostgres, type PostgresCluster } from './support/postgres.ts'

let cluster: PostgresCluster
let client: DbClient

beforeAll(async () => {
  cluster = await startPostgres()
  await migrate(cluster.url)
  client = createDb(cluster.url, { max: 2 })
}, 60_000)

afterAll(async () => {
  await client?.close()
  await cluster?.stop()
})

test('a queue that cannot be created fails every enqueue, none from a cache', async () => {
  const jobs = await testJobs(cluster.url)
  const enqueue = () =>
    dbTransactions(client.db).run((tx) => jobs.enqueue(tx, 'not a queue name', {}))
  const refused = () => enqueue().catch((error: unknown) => String(error))
  try {
    expect(await refused()).toMatch(/name/i)
    expect(await refused()).toMatch(/name/i)
  } finally {
    await jobs.stop()
  }
}, 30_000)

jobsContract(async () => ({
  jobs: await testJobs(cluster.url),
  transactions: dbTransactions(client.db),
  step: () => Bun.sleep(100),
}))
