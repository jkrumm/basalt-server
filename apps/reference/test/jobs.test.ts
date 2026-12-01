/** The Jobs contract on the fake. */
import { memoryJobs, memoryTransactions } from '../src/ports/fakes.ts'
import { systemClock } from '../src/ports/clock.ts'
import { jobsContract } from './support/jobs-contract.ts'

jobsContract(async () => {
  const jobs = memoryJobs(systemClock)
  return {
    jobs,
    transactions: memoryTransactions(),
    async step() {
      jobs.tick()
      await jobs.run()
      await Bun.sleep(10)
    },
  }
})
