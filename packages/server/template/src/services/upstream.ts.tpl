/**
 * The service the server asks, over Effect's HttpClient: its retries, rate limit and circuit breaker. It never
 * returns the client's own error: an unreachable service is `UpstreamUnavailable`.
 */
import { HttpClientLive, ResilientHttpClient } from 'basalt-server/effect'
import { errorLine } from 'basalt-server/lifecycle'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'

export class UpstreamUnavailable extends Data.TaggedError('UpstreamUnavailable')<{
  readonly reason: string
}> {}

export type UpstreamStatus = { readonly status: number }

/** One attempt's limit, its retries included. */
const ATTEMPT_TIMEOUT = '8 seconds'

export class Upstream extends Context.Service<
  Upstream,
  { readonly check: Effect.Effect<UpstreamStatus, UpstreamUnavailable> }
>()('{{name}}/services/upstream/Upstream') {
  /** The status the service at `url` answers a GET with, whatever it is, through the resilient client. */
  static readonly layer = (url: string) =>
    Layer.effect(
      Upstream,
      Effect.gen(function* () {
        const client = yield* ResilientHttpClient
        return Upstream.of({
          check: client.execute(HttpClientRequest.get(url)).pipe(
            Effect.tap((response) => Effect.ignore(response.arrayBuffer)),
            Effect.map((response): UpstreamStatus => ({ status: response.status })),
            Effect.timeout(ATTEMPT_TIMEOUT),
            Effect.mapError((error) => new UpstreamUnavailable({ reason: errorLine(error) })),
          ),
        })
      }),
    )

  /** The layer on the real client: its rate limit, retries and circuit breaker. */
  static readonly live = (url: string) =>
    Upstream.layer(url).pipe(Layer.provide(HttpClientLive({ key: '{{name}}-upstream' })))
}

/** The use case a route runs: one span, so the request's trace shows the call. */
export const checkUpstream = Effect.fn('upstream.check')(function* () {
  const upstream = yield* Upstream
  return yield* upstream.check
})
