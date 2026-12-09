/** One unit of work: the writes of an Effect program commit together. */
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as SqlClient from 'effect/sql/SqlClient'
import { isSqlError } from 'effect/sql/SqlError'

/**
 * What `work` writes commits together, and nothing of it when it fails. The transaction is ambient, so every
 * statement the work runs on this pool takes part, a job queue's insert on the same pool included.
 */
export class Transactions extends Context.Service<
  Transactions,
  { run<A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> }
>()('basalt-server/effect/Transactions') {
  static readonly layer = Layer.effect(
    Transactions,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      return Transactions.of({
        // A database error is a defect: the route answers 500 and reports it, except a lost connection, which
        // `createErrorProblem` answers as a 503.
        run: (work) => sql.withTransaction(work).pipe(Effect.catchIf(isSqlError, Effect.die)),
      })
    }),
  )
}
