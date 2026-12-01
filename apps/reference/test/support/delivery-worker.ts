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
  jobs: await testJobs(url, (error) => console.error(error)),
  clock: systemClock,
  log: (line) => console.log(line),
  gateway: {
    async post(message) {
      console.log(`post ${message.id}`)
      if (mode === 'hang') await new Promise(() => {})
      return { ok: true }
    },
  },
})
