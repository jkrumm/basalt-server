/**
 * Background jobs that live beside the data. `Tx` is the transaction of the caller's own database client:
 * a job enqueued in it exists only if it commits. A job runs at least once, so a handler is idempotent.
 */
export type JobData = Readonly<Record<string, string | number | boolean>>

export type Jobs<Tx> = {
  enqueue(
    tx: Tx,
    queue: string,
    data: JobData,
    options?: { readonly startAfter?: Date },
  ): Promise<void>
  /**
   * Registers the worker of a queue. A handler that throws, or whose process dies, gets the job again.
   * `data` is what was stored, so the handler parses it.
   */
  work(queue: string, handler: (data: unknown) => Promise<void>): Promise<void>
  /**
   * Gives the queue's worker an empty job (`{}`) on every tick of a cron expression in UTC: five fields,
   * or six with seconds first. Scheduling a queue again replaces its expression.
   */
  schedule(queue: string, cron: string): Promise<void>
  /** Takes no further job and waits for the handlers that are running. */
  stop(): Promise<void>
}
