/**
 * The service the outbox delivers to, over Effect's HttpClient: a bearer token and the message id as the
 * Idempotency-Key. Transient failures are retried inside one attempt; the row's own ladder covers the rest.
 */
import { HttpClientLive, ResilientHttpClient } from 'basalt-server/effect'
import { errorLine } from 'basalt-server/lifecycle'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import type { Delivery, OutboxMessage } from '../core/outbox.ts'

/** It never fails: an unreachable service is a failed delivery. */
export class Gateway extends Context.Service<
  Gateway,
  { post(message: OutboxMessage): Effect.Effect<Delivery> }
>()('basalt-reference/services/gateway/Gateway') {}

export type GatewayConfig = {
  /** the service's base URL; a message's path is appended to it */
  readonly url: string
  readonly token: string
}

/** One attempt's limit, its retries included: under the time a stop waits for a running job. */
const ATTEMPT_TIMEOUT = '8 seconds'
const DELIVERED: Delivery = { ok: true }

/** The gateway on `HttpClientLive`: its retries, rate limit and circuit breaker, and no redirect followed. */
export const httpGateway = (config: GatewayConfig) =>
  Layer.effect(
    Gateway,
    Effect.gen(function* () {
      const client = yield* ResilientHttpClient
      const base = config.url.replace(/\/+$/, '')
      return Gateway.of({
        post: (message) =>
          client
            .execute(
              HttpClientRequest.post(`${base}${message.path}`).pipe(
                HttpClientRequest.bearerToken(config.token),
                HttpClientRequest.setHeader('idempotency-key', message.id),
                HttpClientRequest.bodyJsonUnsafe(message.body),
              ),
            )
            .pipe(
              Effect.tap((response) => Effect.ignore(response.arrayBuffer)),
              Effect.map((response): Delivery =>
                response.status >= 200 && response.status < 300
                  ? DELIVERED
                  : { ok: false, reason: `status ${response.status}` },
              ),
              Effect.timeout(ATTEMPT_TIMEOUT),
              Effect.catch((error) =>
                Effect.succeed<Delivery>({ ok: false, reason: errorLine(error) }),
              ),
            ),
      })
    }),
  ).pipe(Layer.provide(HttpClientLive({ key: 'email-gateway' })))
