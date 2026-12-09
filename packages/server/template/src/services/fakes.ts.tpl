/** A fake is a layer of the same service: a test needs no mocking call. */
import { ResilientHttpClient } from 'basalt-server/effect'
import * as Effect from 'effect/Effect'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import type { HttpClientError } from 'effect/http/HttpClientError'
import type * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import type { CircuitBreakerError } from 'effect/persistence/CircuitBreaker'
import type { RateLimiterError } from 'effect/persistence/RateLimiter'
import { Upstream, UpstreamUnavailable, type UpstreamStatus } from './upstream.ts'

/** An upstream that answers `status`. */
export const upstreamAnswering = (status: number) =>
  Layer.succeed(Upstream, Upstream.of({ check: Effect.succeed<UpstreamStatus>({ status }) }))

/** An upstream that cannot be reached. */
export const upstreamDown = (reason: string) =>
  Layer.succeed(Upstream, Upstream.of({ check: Effect.fail(new UpstreamUnavailable({ reason })) }))

/** What the resilient client can fail with, which a plain `HttpClient` cannot. */
type ClientError = HttpClientError | CircuitBreakerError | RateLimiterError

/** The resilient client with the network cut out: `answer` is what the remote does with each request. */
export const clientAnswering = (
  answer: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<Response>,
) =>
  Layer.succeed(
    ResilientHttpClient,
    HttpClient.makeWith<ClientError, never, ClientError, never>(
      (pending) =>
        Effect.flatMap(pending, (request) =>
          Effect.map(answer(request), (web) => HttpClientResponse.fromWeb(request, web)),
        ),
      Effect.succeed,
    ),
  )
