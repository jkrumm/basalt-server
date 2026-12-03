/**
 * The outbox and its delivery job. The row owns the retry schedule: a failed attempt records itself and
 * enqueues the next one in one transaction, and the job queue's own retries only cover a handler that threw
 * or a process that died. Delivery is at least once, always under the row's id. Every attempt is a root span on a
 * trace made of that id, so the attempts of one message are one trace that joins its row.
 */
import { context, SpanStatusCode, startRootSpan, trace } from 'basalt-server/telemetry'
import { z } from 'zod'
import type { Clock, Ids } from '../ports/clock.ts'
import type { Gateway } from '../ports/gateway.ts'
import type { Jobs } from '../ports/jobs.ts'
import type { OutboxRow, OutboxStore } from '../ports/outbox.ts'
import type { Transactions } from '../ports/transactions.ts'

export const DELIVERY_QUEUE = 'outbox-delivery'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

/** The wait after the Nth failed attempt (index N-1); the attempt after the last wait is the final one. */
export const BACKOFF_MS = [
  MINUTE_MS,
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  HOUR_MS,
  3 * HOUR_MS,
  6 * HOUR_MS,
  12 * HOUR_MS,
  24 * HOUR_MS,
] as const

export type OutboxPorts<Tx> = {
  readonly outbox: OutboxStore<Tx>
  readonly jobs: Jobs<Tx>
  readonly clock: Clock
  readonly ids: Ids
}

export type DeliveryPorts<Tx> = Omit<OutboxPorts<Tx>, 'ids'> & {
  readonly transactions: Transactions<Tx>
  readonly gateway: Gateway
  log(line: string): void
  /** one for each attempt the row records */
  count(outcome: AttemptOutcome): void
}

export type AttemptOutcome = 'delivered' | 'retried' | 'given_up'

/** The row as it was when the job was made: a job the row has moved past does nothing. */
const deliveryJob = z.object({ outboxId: z.uuid(), attempt: z.int().min(0) })

/** Writes a message and its delivery job into the caller's transaction. */
export async function queueMessage<Tx>(
  ports: OutboxPorts<Tx>,
  tx: Tx,
  message: { readonly path: string; readonly body: Readonly<Record<string, unknown>> },
): Promise<void> {
  const id = ports.ids.next()
  await ports.outbox.insert(tx, {
    id,
    path: message.path,
    body: message.body,
    status: 'pending',
    attempts: 0,
    nextAttemptAt: ports.clock.now(),
    deliveredAt: null,
  })
  await ports.jobs.enqueue(tx, DELIVERY_QUEUE, { outboxId: id, attempt: 0 })
}

/** One attempt. Any 2xx ends the row; anything else plans the next attempt, or gives up after the last. */
export async function deliver<Tx>(ports: DeliveryPorts<Tx>, data: unknown): Promise<void> {
  const job = deliveryJob.safeParse(data)
  if (!job.success) {
    // Running it again cannot change what it holds, so it ends here.
    ports.log('outbox: dropped a delivery job with a payload it cannot read')
    return
  }
  const row = await ports.outbox.find(job.data.outboxId)
  if (!row || row.status !== 'pending' || row.attempts !== job.data.attempt) return

  const span = startRootSpan(trace.getTracer('basalt-reference'), 'outbox.deliver', {
    traceId: row.id.replaceAll('-', '').toLowerCase(),
    attributes: { 'outbox.attempt': row.attempts + 1 },
  })
  try {
    const sent = await context.with(trace.setSpan(context.active(), span), () => send(ports, row))
    if (!sent) span.setStatus({ code: SpanStatusCode.ERROR })
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR })
    throw error
  } finally {
    span.end()
  }
}

/** Posts the row and records what came of it; whether the gateway took it. */
async function send<Tx>(ports: DeliveryPorts<Tx>, row: OutboxRow): Promise<boolean> {
  const result = await ports.gateway.post({ id: row.id, path: row.path, body: row.body })
  if (result.ok) {
    if (await ports.outbox.markDelivered(row.id, ports.clock.now())) ports.count('delivered')
    return true
  }

  const attempts = row.attempts + 1
  const wait = BACKOFF_MS[attempts - 1]
  const nextAttemptAt =
    wait === undefined ? row.nextAttemptAt : new Date(ports.clock.now().getTime() + wait)
  const counted = await ports.transactions.run(async (tx) => {
    const status = wait === undefined ? 'failed' : 'pending'
    const recorded = await ports.outbox.recordFailure(tx, row.id, {
      attempts,
      status,
      nextAttemptAt,
    })
    if (recorded && status === 'pending') {
      const next = { outboxId: row.id, attempt: attempts }
      await ports.jobs.enqueue(tx, DELIVERY_QUEUE, next, { startAfter: nextAttemptAt })
    }
    return recorded
  })
  if (counted) ports.count(wait === undefined ? 'given_up' : 'retried')
  const then = wait === undefined ? 'given up' : `next at ${nextAttemptAt.toISOString()}`
  ports.log(`outbox ${row.id}: attempt ${attempts} failed (${result.reason}), ${then}`)
  return false
}

/** Starts the delivery worker. */
export async function startDelivery<Tx>(ports: DeliveryPorts<Tx>): Promise<void> {
  await ports.jobs.work(DELIVERY_QUEUE, (data) => deliver(ports, data))
}
