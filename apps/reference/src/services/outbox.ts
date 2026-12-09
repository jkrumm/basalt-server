/** The outbox rows and how a message is queued beside the change that causes it. */
import { and, eq, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { DELIVERY_QUEUE, type Failure, type OutboxRow } from '../core/outbox.ts'
import { Db } from 'basalt-server/effect/db'
import { Ids } from './ids.ts'
import { Jobs } from './jobs.ts'
import { outbox } from './schema.ts'

export class OutboxStore extends Context.Service<
  OutboxStore,
  {
    insert(row: OutboxRow): Effect.Effect<void>
    find(id: string): Effect.Effect<OutboxRow | undefined>
    /**
     * Counts the attempt and marks a pending row delivered; a row that is not pending stays as it is. Answers
     * whether it did, so of two runs of one attempt only one is counted.
     */
    markDelivered(id: string, at: Date): Effect.Effect<boolean>
    /**
     * Records a failed attempt on a row that is still pending with `attempts - 1` attempts, and answers whether it
     * did: of two runs of one attempt only one plans the next.
     */
    recordFailure(id: string, failure: Failure): Effect.Effect<boolean>
  }
>()('basalt-reference/services/outbox/OutboxStore') {
  static readonly layer = Layer.effect(
    OutboxStore,
    Effect.gen(function* () {
      const db = yield* Db
      return OutboxStore.of({
        insert: (row) => Effect.orDie(Effect.asVoid(db.insert(outbox).values(row))),
        find: (id) =>
          Effect.orDie(
            Effect.map(db.select().from(outbox).where(eq(outbox.id, id)), ([row]) => row),
          ),
        markDelivered: (id, at) =>
          Effect.orDie(
            Effect.map(
              db
                .update(outbox)
                .set({
                  status: 'delivered',
                  attempts: sql`${outbox.attempts} + 1`,
                  deliveredAt: at,
                })
                .where(and(eq(outbox.id, id), eq(outbox.status, 'pending')))
                .returning({ id: outbox.id }),
              (updated) => updated.length > 0,
            ),
          ),
        recordFailure: (id, failure) =>
          Effect.orDie(
            Effect.map(
              db
                .update(outbox)
                .set(failure)
                .where(
                  and(
                    eq(outbox.id, id),
                    eq(outbox.status, 'pending'),
                    eq(outbox.attempts, failure.attempts - 1),
                  ),
                )
                .returning({ id: outbox.id }),
              (updated) => updated.length > 0,
            ),
          ),
      })
    }),
  )
}

/** Writes a message and its delivery job into the caller's transaction. */
export const queueMessage = Effect.fn('outbox.queue')(function* (message: {
  readonly path: string
  readonly body: Readonly<Record<string, unknown>>
}) {
  const rows = yield* OutboxStore
  const jobs = yield* Jobs
  const ids = yield* Ids
  const id = yield* ids.next
  yield* rows.insert({
    id,
    path: message.path,
    body: message.body,
    status: 'pending',
    attempts: 0,
    nextAttemptAt: yield* DateTime.nowAsDate,
    deliveredAt: null,
  })
  yield* jobs.enqueue(DELIVERY_QUEUE, { outboxId: id, attempt: 0 })
})
