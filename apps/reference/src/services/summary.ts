/**
 * The summary service the app asks while it answers a request, over Effect's HttpClient: a bearer token, a rate limit,
 * transient retries and a circuit breaker (`basalt-server/effect`). A request that cannot be answered ends in one
 * tagged error that says why, which the edge shows as a 503; the reason stays on the span and out of the body.
 */
import { HttpClientLive, ResilientHttpClient } from 'basalt-server/effect'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import * as CircuitBreaker from 'effect/persistence/CircuitBreaker'
import * as Schema from 'effect/Schema'
import { getNote } from './notes.ts'

/** Why no summary came: the one thing a caller can act on, never shown to a client. */
export type SummaryFailure =
  | 'not_configured'
  | 'rate_limited'
  | 'upstream_error'
  | 'circuit_open'
  | 'timeout'
  | 'bad_answer'

export class SummaryUnavailable extends Data.TaggedError('SummaryUnavailable')<{
  readonly reason: SummaryFailure
}> {}

export type SummaryRequest = { readonly text: string; readonly maxWords?: number }

export class Summaries extends Context.Service<
  Summaries,
  { summarize(request: SummaryRequest): Effect.Effect<string, SummaryUnavailable> }
>()('basalt-reference/services/summary/Summaries') {}

export type SummaryConfig = {
  /** the service's base URL; `/summarize` is appended to it */
  readonly url: string
  readonly token: string
}

/** One summary's limit, its retries included. */
const REQUEST_TIMEOUT = '8 seconds'

const Answer = Schema.Struct({ summary: Schema.String })
const decodeAnswer = Schema.decodeUnknownEffect(Answer)

/** Without a service configured every request is refused the same way: nothing is tried. */
export const summariesOff = Layer.succeed(
  Summaries,
  Summaries.of({
    summarize: () => Effect.fail(new SummaryUnavailable({ reason: 'not_configured' })),
  }),
)

/** What the client's own failure says: the breaker refusing, or anything else the transport raised. */
const failureOf = (error: unknown): SummaryFailure =>
  error instanceof CircuitBreaker.CircuitBreakerError ? 'circuit_open' : 'upstream_error'

/** The summaries on `HttpClientLive`: a 429 waits for its `Retry-After` up to twice, a 5xx is tried twice more. */
export const httpSummaries = (config: SummaryConfig) =>
  Layer.effect(
    Summaries,
    Effect.gen(function* () {
      const client = yield* ResilientHttpClient
      const base = config.url.replace(/\/+$/, '')
      return Summaries.of({
        summarize: (request) =>
          client
            .execute(
              HttpClientRequest.post(`${base}/summarize`).pipe(
                HttpClientRequest.bearerToken(config.token),
                HttpClientRequest.bodyJsonUnsafe(request),
              ),
            )
            .pipe(
              Effect.flatMap((response) => {
                if (response.status === 200) {
                  return response.json.pipe(
                    Effect.flatMap(decodeAnswer),
                    Effect.map((answer) => answer.summary),
                    Effect.mapError(() => new SummaryUnavailable({ reason: 'bad_answer' })),
                  )
                }
                // The body is read whatever the status, so the connection is released.
                const reason: SummaryFailure =
                  response.status === 429 ? 'rate_limited' : 'upstream_error'
                return Effect.ignore(response.arrayBuffer).pipe(
                  Effect.andThen(Effect.fail(new SummaryUnavailable({ reason }))),
                )
              }),
              Effect.timeoutOrElse({
                duration: REQUEST_TIMEOUT,
                orElse: () => Effect.fail(new SummaryUnavailable({ reason: 'timeout' })),
              }),
              Effect.catchIf(
                (error) => !(error instanceof SummaryUnavailable),
                (error) => Effect.fail(new SummaryUnavailable({ reason: failureOf(error) })),
              ),
              Effect.tapError((error) =>
                Effect.annotateCurrentSpan('summary.failure', error.reason),
              ),
              Effect.withSpan('summary.request'),
            ),
      })
    }),
  ).pipe(
    // The summary POST writes nothing, so a repeated request is safe.
    Layer.provide(HttpClientLive({ key: 'summary', retryNonIdempotent: true })),
  )

/** How many summaries of one request are asked at once. */
export const SUMMARY_CONCURRENCY = 4

/** `GET` the note and ask for its summary: the note's own failure (no such note) or the summary's. */
export const summarizeNote = Effect.fn('notes.summarize')(function* (
  id: string,
  options: { readonly maxWords?: number | undefined },
) {
  const note = yield* getNote(id)
  const summaries = yield* Summaries
  const summary = yield* summaries.summarize({
    text: note.body,
    ...(options.maxWords === undefined ? {} : { maxWords: options.maxWords }),
  })
  return { id, summary }
})

/**
 * Every note's summary, a few at a time. The first failure, whichever kind, interrupts the requests still running: a
 * rate-limited upstream is not asked again by the siblings of the one that was refused.
 */
export const summarizeNotes = Effect.fn('notes.summarize_many')(function* (
  ids: readonly string[],
  options: { readonly maxWords?: number | undefined },
) {
  return yield* Effect.forEach(ids, (id) => summarizeNote(id, options), {
    concurrency: SUMMARY_CONCURRENCY,
  })
})
