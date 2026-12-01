/**
 * Messages that leave the app, written beside the change that causes them. The row's id is the
 * Idempotency-Key of every attempt to deliver it.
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

export type OutboxStore<Tx> = {
  insert(tx: Tx, row: OutboxRow): Promise<void>
  find(id: string): Promise<OutboxRow | undefined>
  /**
   * Counts the attempt and marks a pending row delivered; a row that is not pending stays as it is.
   * Answers whether it did, so of two runs of one attempt only one is counted.
   */
  markDelivered(id: string, at: Date): Promise<boolean>
  /**
   * Records a failed attempt on a row that is still pending with `attempts - 1` attempts, and answers
   * whether it did: of two runs of one attempt only one plans the next.
   */
  recordFailure(
    tx: Tx,
    id: string,
    failure: {
      readonly attempts: number
      readonly status: 'pending' | 'failed'
      readonly nextAttemptAt: Date
    },
  ): Promise<boolean>
}
