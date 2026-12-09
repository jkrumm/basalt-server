import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type * as Duration from 'effect/Duration'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as Layer from 'effect/Layer'
import * as CircuitBreaker from 'effect/persistence/CircuitBreaker'
import * as RateLimiter from 'effect/persistence/RateLimiter'
import * as Schedule from 'effect/Schedule'

export type HttpClientOptions = {
  /** What the rate limiter counts under: one key per remote service */
  readonly key: string
  /** Retries of a transient failure (408, 429, 5xx, a network error). Default 2. */
  readonly retries?: number
  /**
   * A `Retry-After` on a 5xx or 408 longer than this ends the attempt instead of waiting. Default 5 seconds. A 429 is
   * the rate limiter's: it waits what the server asks, at most `rate.times` times, so bound a call with
   * `Effect.timeout`.
   */
  readonly retryAfterAtMost?: Duration.Input
  /** Requests per window, and how often a 429 is tried again through the limiter. Default 10 a second, twice. */
  readonly rate?: {
    readonly limit: number
    readonly window: Duration.Input
    readonly times: number
  }
  /** Consecutive failed attempts that open the circuit, and how long it stays open. Default 5, one minute. */
  readonly breaker?: { readonly failures: number; readonly open: Duration.Input }
}

const NO_REDIRECTS: RequestInit = { redirect: 'manual' }

/**
 * Rate limit, retries, then the breaker: it sees one outcome per attempt, and an open circuit skips the retries.
 * Each stage shows on the span of the request that ran it. `FetchHttpClient.RequestInit` is read from the requesting
 * fiber, never from the layer, so it is provided on each request.
 */
const makeClient = (options: HttpClientOptions) =>
  Effect.gen(function* () {
    const { retries = 2, retryAfterAtMost = '5 seconds' } = options
    const rate = options.rate ?? { limit: 10, window: '1 second', times: 2 }
    const breaker = options.breaker ?? { failures: 5, open: '1 minute' }
    const limiter = yield* RateLimiter.RateLimiter
    const circuit = yield* CircuitBreaker.make({
      tripPolicy: CircuitBreaker.consecutive(breaker.failures),
      openDuration: breaker.open,
    })
    return (yield* HttpClient.HttpClient).pipe(
      HttpClient.transform((response) =>
        Effect.provideService(response, FetchHttpClient.RequestInit, NO_REDIRECTS),
      ),
      HttpClient.withRateLimiter({ limiter, key: options.key, ...rate }),
      HttpClient.retryTransient({
        retryOn: 'errors-and-responses',
        times: retries,
        schedule: Schedule.exponential('200 millis').pipe(
          Schedule.while(HttpClient.retryAfterAtMost(retryAfterAtMost)),
        ),
      }),
      HttpClient.withCircuitBreaker({ breaker: circuit }),
    )
  })

/**
 * The client a service talks to another one with: Effect's `HttpClient` on the platform's `fetch`, with a rate limit,
 * retries of a transient failure and a circuit breaker. Its errors are wider than `HttpClient`'s (a limiter's, a
 * breaker's), so it has a service of its own.
 */
export class ResilientHttpClient extends Context.Service<
  ResilientHttpClient,
  Effect.Success<ReturnType<typeof makeClient>>
>()('basalt-server/effect/ResilientHttpClient') {}

export const HttpClientLive = (options: HttpClientOptions) =>
  Layer.effect(ResilientHttpClient, makeClient(options)).pipe(
    Layer.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        RateLimiter.layer.pipe(Layer.provide(RateLimiter.layerStoreMemory)),
        CircuitBreaker.layerStoreMemory(),
      ),
    ),
  )
