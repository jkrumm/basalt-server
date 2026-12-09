/**
 * In-memory services, one per port, so a test needs no mocking framework. Each factory answers its layer and what a
 * test reads back. Writes made inside a transaction apply when it commits, and not at all when it fails.
 */
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Semaphore from 'effect/Semaphore'
import type { Note } from '../core/notes.ts'
import type { AttemptOutcome, Delivery, OutboxMessage, OutboxRow } from '../core/outbox.ts'
import { Transactions } from './db.ts'
import { Attempts } from './delivery.ts'
import { Gateway } from './gateway.ts'
import { Ids } from './ids.ts'
import { Jobs } from './jobs.ts'
import { NoteStore } from './notes.ts'
import { OutboxStore } from './outbox.ts'

/** The writes of the transaction the fiber is in. */
const Pending = Context.Reference<(() => void)[] | undefined>(
  'basalt-reference/services/fakes/Pending',
  { defaultValue: () => undefined },
)

/** Applies `write` when the fiber's transaction commits, or at once outside one. */
const onCommit = (write: () => void) =>
  Effect.gen(function* () {
    const pending = yield* Pending
    if (pending) pending.push(write)
    else write()
  })

/** One at a time, so a condition read inside one still holds when it commits, as under a row lock. */
export const memoryTransactions = Layer.effect(
  Transactions,
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1)
    return Transactions.of({
      run: (work) =>
        Effect.gen(function* () {
          // Inside a transaction the work joins it, as a savepoint would.
          if (yield* Pending) return yield* work
          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              const writes: (() => void)[] = []
              const value = yield* Effect.provideService(work, Pending, writes)
              for (const write of writes) write()
              return value
            }),
          )
        }),
    })
  }),
)

/** Empty at every build. */
export const memoryNotes = Layer.sync(NoteStore, () => {
  const notes: Note[] = []
  return NoteStore.of({
    insert: (note) => onCommit(() => notes.push(note)),
    find: (id) => Effect.sync(() => notes.find((note) => note.id === id)),
    list: (limit) =>
      Effect.sync(() =>
        notes.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit),
      ),
    deleteCreatedBefore: (cutoff) =>
      Effect.sync(() => {
        const kept = notes.filter((note) => note.createdAt >= cutoff)
        const deleted = notes.length - kept.length
        notes.splice(0, notes.length, ...kept)
        return deleted
      }),
  })
})

/** `rows` shows what is committed, in the order it was written. */
export function memoryOutbox() {
  const rows = new Map<string, OutboxRow>()
  const layer = Layer.succeed(
    OutboxStore,
    OutboxStore.of({
      insert: (row) => onCommit(() => rows.set(row.id, row)),
      find: (id) => Effect.sync(() => rows.get(id)),
      markDelivered: (id, at) =>
        Effect.sync(() => {
          const row = rows.get(id)
          if (row?.status !== 'pending') return false
          rows.set(id, { ...row, status: 'delivered', attempts: row.attempts + 1, deliveredAt: at })
          return true
        }),
      recordFailure: (id, failure) =>
        Effect.gen(function* () {
          const row = rows.get(id)
          if (row?.status !== 'pending' || row.attempts !== failure.attempts - 1) return false
          yield* onCommit(() => rows.set(id, { ...row, ...failure }))
          return true
        }),
    }),
  )
  return { layer, rows: () => [...rows.values()] }
}

type MemoryJob = { readonly queue: string; readonly data: string; readonly startAfter: number }

/** `run` works every due job that has a worker once; a job whose handler fails waits for the next `run`. */
export function memoryJobs() {
  let queued: MemoryJob[] = []
  /** Each answers whether the handler failed. */
  const handlers = new Map<string, (data: unknown) => Effect.Effect<boolean>>()
  const layer = Layer.succeed(
    Jobs,
    Jobs.of({
      enqueue: (queue, data, options) =>
        // Stored as text, as a database would: the handler never sees the caller's object.
        onCommit(() =>
          queued.push({
            queue,
            data: JSON.stringify(data),
            startAfter: options?.startAfter?.getTime() ?? 0,
          }),
        ),
      work: <E, R>(queue: string, handler: (data: unknown) => Effect.Effect<void, E, R>) =>
        Effect.map(Effect.context<R>(), (services) => {
          handlers.set(queue, (data) =>
            Effect.map(Effect.exit(Effect.provideContext(handler(data), services)), Exit.isFailure),
          )
        }),
    }),
  )
  const run = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const due = queued.filter((job) => handlers.has(job.queue) && job.startAfter <= now)
    queued = queued.filter((job) => !due.includes(job))
    for (const job of due) {
      const handler = handlers.get(job.queue)
      if (!handler) continue
      if (yield* handler(JSON.parse(job.data))) queued.push(job)
    }
  })
  return {
    layer,
    run,
    /** The committed jobs that have not ended, delayed ones included; `startAfter` in epoch milliseconds. */
    waiting: () =>
      queued.map((job) => ({
        queue: job.queue,
        data: JSON.parse(job.data) as unknown,
        startAfter: job.startAfter,
      })),
  }
}

/** Records every message and answers what `answer` says; success unless told otherwise. */
export function recordingGateway(answer: (attempt: number) => Delivery = () => ({ ok: true })) {
  const sent: OutboxMessage[] = []
  const layer = Layer.succeed(
    Gateway,
    Gateway.of({
      // Asynchronous, as a request is: two attempts in flight both reach it before either records its outcome.
      post: (message) =>
        Effect.andThen(
          Effect.sync(() => sent.push(message)),
          Effect.andThen(
            Effect.yieldNow,
            Effect.sync(() => answer(sent.length)),
          ),
        ),
    }),
  )
  return { layer, sent }
}

export function recordingAttempts() {
  const counted: AttemptOutcome[] = []
  const layer = Layer.succeed(
    Attempts,
    Attempts.of({ count: (outcome) => Effect.sync(() => counted.push(outcome)) }),
  )
  return { layer, counted }
}

/** UUIDs that count up from every build: `...-000000000001`, `...-000000000002`. */
export const sequentialIds = Layer.sync(Ids, () => {
  let count = 0
  return Ids.of({
    next: Effect.sync(() => `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`),
  })
})

/**
 * The stores, the transactions, the job queue and the ids on fakes: what the routes and use cases need below them.
 * `notes` replaces the note store, for a test that makes it fail.
 */
export function memoryServices(options: { readonly notes?: Layer.Layer<NoteStore> } = {}) {
  const outbox = memoryOutbox()
  const jobs = memoryJobs()
  const layer = Layer.mergeAll(
    options.notes ?? memoryNotes,
    outbox.layer,
    jobs.layer,
    memoryTransactions,
    sequentialIds,
  )
  return { layer, outbox, jobs }
}
