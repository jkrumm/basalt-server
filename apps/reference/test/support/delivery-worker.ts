/**
 * A delivery worker as a process of its own, so a test can kill it. Arguments: the database URL, then
 * `hang` (the gateway takes the message and never answers) or `ok`. It prints `post <id>` per message.
 */
import { postgresOutbox } from '../../src/adapters/postgres-outbox.ts'
import { startDelivery } from '../../src/app/delivery.ts'
import { createDb, dbTransactions } from '../../src/db/client.ts'
import { systemClock } from '../../src/ports/clock.ts'
import { testJobs } from './jobs.ts'

const [url = '', mode] = process.argv.slice(2)
const database = createDb(url, { max: 2 })

await startDelivery({
  outbox: postgresOutbox(database.db),
  transactions: dbTransactions(database.db),
  jobs: await testJobs(url, (error) => process.stderr.write(`${Bun.inspect(error)}\n`)),
  clock: systemClock,
  log: (line) => process.stdout.write(`${line}\n`),
  count: () => {},
  gateway: {
    async post(message) {
      process.stdout.write(`post ${message.id}\n`)
      if (mode === 'hang') await new Promise(() => {})
      return { ok: true }
    },
  },
})
