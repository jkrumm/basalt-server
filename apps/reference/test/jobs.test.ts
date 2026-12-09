/** The Jobs contract on the fake. */
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { memoryTransactions } from 'basalt-server/test/effect'
import { memoryJobs } from '../src/services/fakes.ts'
import { jobsContract } from './support/jobs-contract.ts'

jobsContract(async () => {
  const jobs = memoryJobs()
  const runtime = ManagedRuntime.make(Layer.mergeAll(jobs.layer, memoryTransactions))
  return {
    runtime,
    async step() {
      await runtime.runPromise(jobs.run)
      await Bun.sleep(10)
    },
  }
})
