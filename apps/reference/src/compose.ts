/**
 * The composition root: builds the adapters from the parsed environment and says what to release at
 * shutdown. Source: free-planning-poker, `apps/api/src/app/compose.ts`.
 */
import { postgresNotes } from './adapters/postgres-notes.ts'
import type { AppDeps } from './app.ts'
import type { DrainStep } from './app/drain.ts'
import { createHealth } from './app/health.ts'
import { createDb } from './db/client.ts'
import type { Env } from './env.ts'
import { systemClock, systemIds } from './ports/clock.ts'

export type Composed = {
  readonly deps: AppDeps
  /** In the order to release them, after the listener has stopped. */
  readonly release: readonly DrainStep[]
}

export function compose(env: Env, report: (error: unknown) => void): Composed {
  const database = createDb(env.databaseUrl)
  return {
    deps: {
      health: createHealth(env.version),
      tokens: env.tokens,
      notes: { notes: postgresNotes(database.db), clock: systemClock, ids: systemIds },
      report,
    },
    release: [{ name: 'database', run: database.close }],
  }
}
