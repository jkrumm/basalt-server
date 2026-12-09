/**
 * The service the outbox delivers to, over Effect's HttpClient: a bearer token and the message id as the
 * Idempotency-Key. Transient failures are retried inside one attempt; the row's own ladder covers the rest.
 */
import { errorLine } from 'basalt-server/lifecycle'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import * as CircuitBreaker from 'effect/persistence/CircuitBreaker'
import * as RateLimiter from 'effect/persistence/RateLimiter'
import * as Schedule from 'effect/Schedule'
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
/** Retries of a transient failure (408, 429, 5xx, a network error) inside one attempt. */
const RETRIES = 2
/** A `Retry-After` longer than this ends the attempt instead of waiting: the row's ladder takes over. */
const RETRY_AFTER_AT_MOST = '5 seconds'
/** Requests per window to the gateway, and how often a 429 is tried again through the limiter. */
const RATE = { limit: 10, window: '1 second', times: 2 } as const
/** Consecutive failed attempts that open the circuit, and how long it stays open. */
const BREAKER = { failures: 5, open: '1 minute' } as const

const DELIVERED: Delivery = { ok: true }

/** A redirect is no delivery, and the token does not follow one. */
const NO_REDIRECTS: RequestInit = { redirect: 'manual' }

/** Rate limit, retries, then the breaker: it sees one outcome per attempt, and an open circuit skips the retries. */
const resilientClient = (key: string) =>
  Effect.gen(function* () {
    const limiter = yield* RateLimiter.RateLimiter
    const breaker = yield* CircuitBreaker.make({
      tripPolicy: CircuitBreaker.consecutive(BREAKER.failures),
      openDuration: BREAKER.open,
    })
    return (yield* HttpClient.HttpClient).pipe(
      HttpClient.withRateLimiter({ limiter, key, ...RATE }),
      HttpClient.retryTransient({
        retryOn: 'errors-and-responses',
        times: RETRIES,
        schedule: Schedule.exponential('200 millis').pipe(
          Schedule.while(HttpClient.retryAfterAtMost(RETRY_AFTER_AT_MOST)),
        ),
      }),
      HttpClient.withCircuitBreaker({ breaker }),
    )
  })

/** The gateway on the platform's `fetch`. */
export const httpGateway = (config: GatewayConfig) =>
  Layer.effect(
    Gateway,
    Effect.gen(function* () {
      const client = yield* resilientClient('email-gateway')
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
              // Read per request from the fiber's services: `fetch` would follow a redirect itself.
              Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECTS),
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
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        RateLimiter.layer.pipe(Layer.provide(RateLimiter.layerStoreMemory)),
        CircuitBreaker.layerStoreMemory(),
      ),
    ),
  )
