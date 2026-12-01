/** The service the outbox delivers to. It never throws: an unreachable service is a failed delivery. */
import type { OutboxMessage } from './outbox.ts'

export type Delivery = { readonly ok: true } | { readonly ok: false; readonly reason: string }

export type Gateway = {
  /** Sends the message under its id as the Idempotency-Key. */
  post(message: OutboxMessage): Promise<Delivery>
}
