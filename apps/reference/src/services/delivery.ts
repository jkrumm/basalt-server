/**
 * The outbox's delivery job. The row owns the retry schedule: a failed attempt records itself and enqueues the next
 * one in one transaction, and the job queue's own retries only cover a handler that failed or a process that died.
 * Delivery is at least once, always under the row's id. Every attempt is a root span on a trace made of that id, so
 * the attempts of one message are one trace that joins its row; the HTTP requests of an attempt nest under it.
 */
import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import {
  logs,
  metrics,
  SeverityNumber,
  SpanKind,
  SpanStatusCode,
  startRootSpan,
  trace,
} from 'basalt-server/telemetry'
import * as Context from 'effect/Context'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { DELIVERY_QUEUE, failureOf, type AttemptOutcome, type OutboxRow } from '../core/outbox.ts'
import { Transactions } from 'basalt-server/effect'
import { Gateway, httpGateway, type GatewayConfig } from './gateway.ts'
import { Jobs } from './jobs.ts'
import { OutboxStore } from './outbox.ts'

/**
 * One per attempt the row records, as the counter `outbox.attempts`. A row given up also leaves a log record at
 * ERROR level: the one signal an alert on a lost message reads.
 */
export class Attempts extends Context.Service<
  Attempts,
  { count(outcome: AttemptOutcome): Effect.Effect<void> }
>()('basalt-reference/services/delivery/Attempts') {
  // Made when the layer is built, after telemetry has started: an instrument made earlier stays silent.
  static readonly layer = Layer.effect(
    Attempts,
    Effect.sync(() => {
      const counter = metrics.getMeter('basalt-reference').createCounter('outbox.attempts')
      const logger = logs.getLogger('basalt-reference')
      return Attempts.of({
        count: (outcome) =>
          Effect.sync(() => {
            counter.add(1, { outcome })
            if (outcome === 'given_up') {
              logger.emit({
                severityNumber: SeverityNumber.ERROR,
                severityText: 'ERROR',
                body: 'outbox message given up',
              })
            }
          }),
      })
    }),
  )
}

/** The row as it was when the job was made: a job the row has moved past does nothing. */
const DeliveryJob = Schema.Struct({
  outboxId: Schema.String.check(Schema.isUUID()),
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

/** Posts the row and records what came of it; whether the gateway took it. */
const send = Effect.fnUntraced(function* (row: OutboxRow) {
  const gateway = yield* Gateway
  const rows = yield* OutboxStore
  const attempts = yield* Attempts
  const result = yield* gateway.post({ id: row.id, path: row.path, body: row.body })
  if (result.ok) {
    if (yield* rows.markDelivered(row.id, yield* DateTime.nowAsDate))
      yield* attempts.count('delivered')
    return true
  }

  const failure = failureOf(row, yield* DateTime.nowAsDate)
  const jobs = yield* Jobs
  const transactions = yield* Transactions
  const counted = yield* transactions.run(
    Effect.gen(function* () {
      const recorded = yield* rows.recordFailure(row.id, failure)
      if (recorded && failure.status === 'pending') {
        const next = { outboxId: row.id, attempt: failure.attempts }
        yield* jobs.enqueue(DELIVERY_QUEUE, next, { startAfter: failure.nextAttemptAt })
      }
      return recorded
    }),
  )
  if (counted) yield* attempts.count(failure.status === 'failed' ? 'given_up' : 'retried')
  const then =
    failure.status === 'failed' ? 'given up' : `next at ${failure.nextAttemptAt.toISOString()}`
  yield* Effect.log(
    `outbox ${row.id}: attempt ${failure.attempts} failed (${result.reason}), ${then}`,
  )
  return false
})

/** One attempt, as a root span on the row's trace. */
const attempt = (row: OutboxRow) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      startRootSpan(trace.getTracer('basalt-reference'), 'outbox.deliver', {
        traceId: row.id.replaceAll('-', '').toLowerCase(),
        // A job is work taken from a queue, as a request is work taken from a socket.
        kind: SpanKind.CONSUMER,
        attributes: { 'outbox.attempt': row.attempts + 1 },
      }),
    ),
    (span) =>
      send(row).pipe(
        OtelTracer.withSpanContext(span.spanContext()),
        Effect.tap((sent) =>
          sent ? Effect.void : Effect.sync(() => span.setStatus({ code: SpanStatusCode.ERROR })),
        ),
      ),
    (span, exit) =>
      Effect.sync(() => {
        if (Exit.isFailure(exit)) span.setStatus({ code: SpanStatusCode.ERROR })
        span.end()
      }),
  )

/** The job's handler: one attempt. Any 2xx ends the row; anything else plans the next attempt, or gives up. */
export const deliver = Effect.fnUntraced(function* (data: unknown) {
  const job = Schema.decodeUnknownOption(DeliveryJob)(data)
  if (Option.isNone(job)) {
    // Running it again cannot change what it holds, so it ends here.
    yield* Effect.log('outbox: dropped a delivery job with a payload it cannot read')
    return
  }
  const rows = yield* OutboxStore
  const row = yield* rows.find(job.value.outboxId)
  if (!row || row.status !== 'pending' || row.attempts !== job.value.attempt) return
  yield* attempt(row)
})

/** Registers the delivery worker; without a gateway no worker runs and the rows stay pending. */
export const deliveryLayer = (gateway: GatewayConfig | undefined) =>
  gateway === undefined
    ? Layer.effectDiscard(
        Effect.log('delivery is off: EMAIL_GATEWAY_URL is unset, outbox rows stay pending'),
      )
    : Layer.effectDiscard(Jobs.use((jobs) => jobs.work(DELIVERY_QUEUE, deliver))).pipe(
        Layer.provide(Layer.mergeAll(httpGateway(gateway), Attempts.layer)),
      )
