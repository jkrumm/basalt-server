/** The job adapter on a test cluster, with every wait at its shortest. */
import { fileURLToPath } from 'node:url'
import { startPgBossJobs, type JobsTiming } from '../../src/adapters/pgboss-jobs.ts'
import { migrateOnStart } from '../../src/db/client.ts'

export const TEST_TIMING: JobsTiming = {
  pollSeconds: 0.5,
  heartbeatSeconds: 10,
  superviseSeconds: 5,
  retryDelaySeconds: 0,
  cronSeconds: 1,
}

export const migrate = (url: string) =>
  migrateOnStart(url, fileURLToPath(new URL('../../drizzle', import.meta.url)))

export function testJobs(url: string, report: (error: unknown) => void = () => {}) {
  return startPgBossJobs({ url, schema: 'reference', poolMax: 2, report, timing: TEST_TIMING })
}
