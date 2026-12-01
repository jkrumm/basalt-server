/**
 * In-memory fakes, one per port, so a test needs no mocking framework. Source: iris,
 * `server/src/ports/fakes.ts`.
 */
import type { Clock, Ids } from './clock.ts'
import type { Delivery, Gateway } from './gateway.ts'
import type { JobData, Jobs } from './jobs.ts'
import type { Note, NoteStore } from './notes.ts'
import type { OutboxMessage, OutboxRow, OutboxStore } from './outbox.ts'
import type { Transactions } from './transactions.ts'

/** The writes of one fake transaction, applied only when it commits. */
export type MemoryTx = { onCommit(write: () => void): void }

/** One at a time, so a condition read inside one still holds when it commits, as under a row lock. */
export function memoryTransactions(): Transactions<MemoryTx> {
  let previous: Promise<unknown> = Promise.resolve()
  return {
    run(work) {
      const result = previous.then(async () => {
        const writes: (() => void)[] = []
        const value = await work({ onCommit: (write) => writes.push(write) })
        for (const write of writes) write()
        return value
      })
      previous = result.catch(() => {})
      return result
    },
  }
}

export function memoryNotes(): NoteStore<MemoryTx> {
  const notes: Note[] = []
  return {
    async insert(tx, note) {
      tx.onCommit(() => notes.push(note))
    },
    async find(id) {
      return notes.find((note) => note.id === id)
    },
    async list(limit) {
      return notes.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit)
    },
  }
}

/** `rows` shows what is committed, in the order it was written. */
export function memoryOutbox(): OutboxStore<MemoryTx> & { rows(): readonly OutboxRow[] } {
  const rows = new Map<string, OutboxRow>()
  return {
    rows: () => [...rows.values()],
    async insert(tx, row) {
      tx.onCommit(() => rows.set(row.id, row))
    },
    async find(id) {
      return rows.get(id)
    },
    async markDelivered(id, at) {
      const row = rows.get(id)
      if (row?.status !== 'pending') return false
      rows.set(id, { ...row, status: 'delivered', attempts: row.attempts + 1, deliveredAt: at })
      return true
    },
    async recordFailure(tx, id, failure) {
      const row = rows.get(id)
      if (row?.status !== 'pending' || row.attempts !== failure.attempts - 1) return false
      tx.onCommit(() => rows.set(id, { ...row, ...failure }))
      return true
    },
  }
}

type MemoryJob = { readonly queue: string; readonly data: string; readonly startAfter: number }

export type MemoryJobs = Jobs<MemoryTx> & {
  /** The committed jobs that have not ended, delayed ones included. */
  waiting(): readonly { queue: string; data: unknown; startAfter: Date }[]
  /** Runs every due job that has a worker, once; a job whose handler throws waits for the next run. */
  run(): Promise<void>
  /** One tick of every schedule. */
  tick(): void
}

export function memoryJobs(clock: Clock): MemoryJobs {
  let queued: MemoryJob[] = []
  const handlers = new Map<string, (data: unknown) => Promise<void>>()
  const schedules = new Map<string, string>()
  const running = new Set<Promise<void>>()
  let stopped = false

  async function attempt(job: MemoryJob, handler: (data: unknown) => Promise<void>) {
    try {
      await handler(JSON.parse(job.data))
    } catch {
      queued.push(job)
    }
  }

  return {
    async enqueue(tx, queue, data: JobData, options) {
      // Stored as text, as a database would: the handler never sees the caller's object.
      const job = {
        queue,
        data: JSON.stringify(data),
        startAfter: options?.startAfter?.getTime() ?? 0,
      }
      tx.onCommit(() => queued.push(job))
    },
    async work(queue, handler) {
      handlers.set(queue, handler)
    },
    async schedule(queue, cron) {
      schedules.set(queue, cron)
    },
    async stop() {
      stopped = true
      await Promise.all(running)
    },
    waiting: () =>
      queued.map((job) => ({
        queue: job.queue,
        data: JSON.parse(job.data),
        startAfter: new Date(job.startAfter),
      })),
    async run() {
      if (stopped) return
      const due = queued.filter(
        (job) => handlers.has(job.queue) && job.startAfter <= clock.now().getTime(),
      )
      queued = queued.filter((job) => !due.includes(job))
      for (const job of due) {
        const handler = handlers.get(job.queue)
        if (stopped || !handler) {
          queued.push(job)
          continue
        }
        const run = attempt(job, handler)
        running.add(run)
        await run
        running.delete(run)
      }
    },
    tick() {
      if (stopped) return
      for (const queue of schedules.keys()) queued.push({ queue, data: '{}', startAfter: 0 })
    },
  }
}

/** Records every message and answers what `answer` says; success unless told otherwise. */
export function recordingGateway(
  answer: (attempt: number) => Delivery | Promise<Delivery> = () => ({ ok: true }),
): Gateway & { readonly sent: readonly OutboxMessage[] } {
  const sent: OutboxMessage[] = []
  return {
    sent,
    async post(message) {
      sent.push(message)
      return answer(sent.length)
    },
  }
}

/** Starts at `start` and moves only when a test calls `advance`. */
export function manualClock(start: string): Clock & { advance(ms: number): void } {
  let current = new Date(start).getTime()
  return {
    now: () => new Date(current),
    advance(ms) {
      current += ms
    },
  }
}

/** UUIDs that count up: `...-000000000001`, `...-000000000002`. */
export function sequentialIds(): Ids {
  let count = 0
  return {
    next: () => `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`,
  }
}
