/**
 * The outbox as plain data: a message that leaves the app is written beside the change that causes it, and the
 * row owns its retry schedule. The row's id is the Idempotency-Key of every attempt to deliver it.
 */

export type OutboxStatus = 'pending' | 'delivered' | 'failed'

export type OutboxMessage = {
  readonly id: string
  /** the path on the receiving service, with its leading slash */
  readonly path: string
  readonly body: Readonly<Record<string, unknown>>
}

export type OutboxRow = OutboxMessage & {
  readonly status: OutboxStatus
  /** deliveries tried and answered, successful or not */
  readonly attempts: number
  /** when the next attempt is due; it means nothing once the row is no longer pending */
  readonly nextAttemptAt: Date
  readonly deliveredAt: Date | null
}

/** What one attempt came to. The gateway never fails: an unreachable service is a failed delivery. */
export type Delivery = { readonly ok: true } | { readonly ok: false; readonly reason: string }

export type AttemptOutcome = 'delivered' | 'retried' | 'given_up'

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

export type Failure = {
  readonly attempts: number
  readonly status: 'pending' | 'failed'
  readonly nextAttemptAt: Date
}

/** What a failed attempt records: the next attempt after the ladder's wait, or `failed` after the last one. */
export function failureOf(row: OutboxRow, now: Date): Failure {
  const attempts = row.attempts + 1
  const wait = BACKOFF_MS[attempts - 1]
  return wait === undefined
    ? { attempts, status: 'failed', nextAttemptAt: row.nextAttemptAt }
    : { attempts, status: 'pending', nextAttemptAt: new Date(now.getTime() + wait) }
}
