/** The job queue on a test cluster, with every wait at its shortest, and the migrations it needs. */
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { fileURLToPath } from 'node:url'
import { databaseLayer, migrateOnStart } from '../../src/services/db.ts'
import { pgBossJobs, type JobsTiming } from '../../src/services/jobs.ts'

const TEST_TIMING: JobsTiming = {
  pollSeconds: 0.5,
  heartbeatSeconds: 10,
  superviseSeconds: 1,
  retryDelaySeconds: 0,
}

export const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url))

export const migrate = (url: string) => Effect.runPromise(migrateOnStart(url, MIGRATIONS))

/** The run migrates one database under this key, and each file that takes it gets a copy. */
export const MIGRATED = { key: 'reference', prepare: migrate }

/** The job queue beside a pool of two: the transactions its enqueue takes part in. */
export const testJobsLayer = (url: string) =>
  pgBossJobs({ url, schema: 'reference', poolMax: 2, timing: TEST_TIMING }).pipe(
    Layer.provideMerge(databaseLayer({ url, max: 2 })),
  )
