/** The Jobs contract on the adapter, in a database of this file. */
import { startTestDatabase, type TestDatabase } from 'basalt-server/test'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createDb, dbTransactions, type DbClient } from '../src/db/client.ts'
import { jobsContract } from './support/jobs-contract.ts'
import { migrate, testJobs } from './support/jobs.ts'

let database: TestDatabase
let client: DbClient

beforeAll(async () => {
  database = await startTestDatabase()
  await migrate(database.url)
  client = createDb(database.url, { max: 2 })
}, 60_000)

afterAll(async () => {
  await client?.close()
  await database?.stop()
})

test('a queue that cannot be created fails every enqueue, none from a cache', async () => {
  const jobs = await testJobs(database.url)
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
  jobs: await testJobs(database.url),
  transactions: dbTransactions(client.db),
  step: () => Bun.sleep(100),
}))
