import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Headers from 'effect/http/Headers'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientError from 'effect/http/HttpClientError'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as TraceContext from 'effect/http/HttpTraceContext'
import * as Url from 'effect/http/Url'
import * as UrlParams from 'effect/http/UrlParams'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as CircuitBreaker from 'effect/persistence/CircuitBreaker'
import * as RateLimiter from 'effect/persistence/RateLimiter'
import * as Predicate from 'effect/Predicate'
import * as References from 'effect/References'
import * as Result from 'effect/Result'
import * as Schedule from 'effect/Schedule'
import * as Tracer from 'effect/Tracer'

export type HttpClientOptions = {
  /** What the rate limiter counts under: one key per remote service */
  readonly key: string
  /**
   * Retries of a transient failure (408, 429, 5xx, a network error). Default 2. Only a request that is safe to send
   * twice is retried: GET, HEAD, OPTIONS, PUT, DELETE, or a POST or PATCH that carries an `idempotency-key` header.
   * Any other request runs once, whatever `retries` says; `retryNonIdempotent` lifts that. A 429 is the rate limiter's for every method: it waits and sends again, at most `rate.times` times. One
   * without a `Retry-After` is a transient failure too, so a retryable request backs off between such rounds.
   */
  readonly retries?: number
  /**
   * Retry a POST or PATCH without an `idempotency-key` too, as every request was before. A transport error or a 5xx
   * can follow a write the upstream committed, so only set it where a repeated request writes nothing twice.
   * Default false.
   */
  readonly retryNonIdempotent?: boolean
  /**
   * A `Retry-After` on a 5xx or 408 longer than this ends the attempt instead of waiting. Default 5 seconds. A 429 is
   * the rate limiter's: it waits what the server asks, at most `rate.times` times (without a `Retry-After` see
   * `retries`), so bound a call with
   * `Effect.timeout`.
   */
  readonly retryAfterAtMost?: Duration.Input
  /** Requests per window, and how often a 429 is tried again through the limiter (see `retries`). Default 10 a second, twice. */
  readonly rate?: {
    readonly limit: number
    readonly window: Duration.Input
    readonly times: number
  }
  /** Consecutive failed attempts that open the circuit, and how long it stays open. Default 5, one minute. */
  readonly breaker?: { readonly failures: number; readonly open: Duration.Input }
  /**
   * A 4xx or 5xx status that is expected (a 503 while an upstream syncs). The client span of such a response keeps
   * `http.response.status_code`, gets `basalt.http.status.tolerated: true` and no `error.type`, and ends with no
   * error. Retries and the breaker still see the status, so a tolerated 503 is retried and counts as a failure. Default
   * none: Effect marks every 4xx and 5xx a failed span.
   */
  readonly toleratedStatus?: (status: number) => boolean
  /**
   * Turns an error into the one a span records (its exception event and status message). A connection error names the
   * full request URL, query string included. The caller receives the original error. A throw here records
   * `request failed`. Default: the error as it is.
   */
  readonly sanitizeError?: (error: unknown) => Error
  /**
   * Aborts a response body that sends no byte for this long, once headers have arrived: a stall mid-stream, never a
   * total time, so a long steady stream is never cut. The reader sees an error named `TimeoutError`. The span stays
   * open until the body ends and gets `basalt.http.body.outcome`: `complete`, `cancelled` (the caller stopped
   * reading), `error` or `abandoned` (the watchdog fired). Time to headers is not covered. Default none.
   */
  readonly idleTimeout?: Duration.Input
}

/** How a watched response body ended. */
export type BodyOutcome = 'complete' | 'cancelled' | 'error' | 'abandoned'

type Outcome = { readonly kind: BodyOutcome; readonly error?: unknown }

const NO_REDIRECTS: RequestInit = { redirect: 'manual' }

const STATUS_TOLERATED = 'basalt.http.status.tolerated'
const BODY_OUTCOME = 'basalt.http.body.outcome'

class IdleTimeoutError extends Error {
  override name = 'TimeoutError'
}

/**
 * The response with its body read through a watchdog. The timer runs only while a read waits for the network, so a
 * consumer that pauses never trips it; each chunk re-arms it. It aborts the request through `abort`.
 */
const watchBody = (
  response: Response,
  watch: {
    readonly idleMs: number
    readonly abort: AbortController
    readonly caller: AbortSignal | null | undefined
    readonly settle: (outcome: Outcome) => void
  },
): Response => {
  const source = response.body
  if (source === null) return response
  const reader = source.getReader()
  const idle = new IdleTimeoutError(`response body idle for ${watch.idleMs} ms`)
  const state: { outcome: Outcome | undefined; timer: ReturnType<typeof setTimeout> | undefined } =
    {
      outcome: undefined,
      timer: undefined,
    }
  const disarm = () => {
    clearTimeout(state.timer)
    state.timer = undefined
  }
  const settle = (outcome: Outcome) => {
    if (state.outcome) return
    state.outcome = outcome
    disarm()
    watch.settle(outcome)
  }
  const arm = () => {
    disarm()
    state.timer = setTimeout(() => {
      settle({ kind: 'abandoned', error: idle })
      watch.abort.abort(idle)
    }, watch.idleMs)
    state.timer.unref()
  }
  watch.caller?.addEventListener('abort', () => settle({ kind: 'cancelled' }), { once: true })
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        arm()
        try {
          const chunk = await reader.read()
          disarm()
          if (chunk.done) {
            settle({ kind: 'complete' })
            controller.close()
            return
          }
          controller.enqueue(chunk.value)
        } catch (error) {
          disarm()
          settle(watch.caller?.aborted ? { kind: 'cancelled' } : { kind: 'error', error })
          controller.error(state.outcome?.kind === 'abandoned' ? idle : error)
        }
      },
      cancel(reason) {
        settle({ kind: 'cancelled' })
        return reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
  const watched = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    // Entries, not the object: with @types/bun 1.5.0 `response.headers` is typed apart from the `Headers` a `Response` takes.
    headers: [...response.headers],
  })
  Object.defineProperty(watched, 'url', { value: response.url })
  return watched
}

const addUrlAttributes = (
  span: Tracer.Span,
  url: URL,
  redacted: ReadonlyArray<string | RegExp>,
) => {
  const query = UrlParams.redactUrl(url.search, redacted).slice(1)
  span.attribute('url.full', UrlParams.redactUrl(url.href, redacted))
  span.attribute('url.path', url.pathname)
  if (query !== '') span.attribute('url.query', query)
  span.attribute('url.scheme', url.protocol.slice(0, -1))
  if (url.hostname === '') return
  span.attribute(
    'server.address',
    url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname,
  )
  const port = url.port === '' ? { 'http:': 80, 'https:': 443 }[url.protocol] : Number(url.port)
  if (port !== undefined) span.attribute('server.port', port)
}

/**
 * The client span of the package's own, in place of Effect's: Effect marks every 4xx and 5xx response a failed span
 * before anything can tell it otherwise, and ends the span when the headers arrive, before a body is read. It carries
 * what Effect's carries (method, URL, status code, propagation headers) and runs once per attempt, below the retries.
 */
const withClientSpan = (
  client: HttpClient.HttpClient,
  options: Pick<HttpClientOptions, 'toleratedStatus' | 'sanitizeError' | 'idleTimeout'>,
): HttpClient.HttpClient => {
  const idleMs =
    options.idleTimeout === undefined
      ? undefined
      : Duration.toMillis(Duration.fromInputUnsafe(options.idleTimeout))
  const recorded = (error: unknown): unknown => {
    if (!options.sanitizeError) return error
    try {
      return options.sanitizeError(error)
    } catch {
      return new Error('request failed')
    }
  }
  const tolerated = (status: number) => {
    try {
      return options.toleratedStatus?.(status) === true
    } catch {
      return false
    }
  }

  const execute = (request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
      const run = (sent: HttpClientRequest.HttpClientRequest) =>
        Effect.provideService(
          client.postprocess(Effect.succeed(sent)),
          HttpClient.TracerDisabledWhen,
          () => true,
        )
      const urlResult = Url.make(
        request.url,
        request.urlParams,
        Option.getOrUndefined(request.hash),
      )
      if (Result.isFailure(urlResult)) return yield* run(request)

      const traced =
        (yield* References.TracerEnabled) &&
        !(yield* Tracer.DisablePropagation) &&
        !(yield* HttpClient.TracerDisabledWhen)(request)
      const clock = yield* Clock.Clock
      const state: {
        ended: boolean
        watching: boolean
        headersSeen: boolean
        body: Outcome | undefined
      } = { ended: false, watching: false, headersSeen: false, body: undefined }

      const span = traced
        ? yield* Effect.makeSpan(
            (yield* HttpClient.SpanNameGenerator)(request, { template: undefined }),
            {
              kind: 'client',
            },
          )
        : undefined
      const end = (exit: Exit.Exit<unknown, unknown>) => {
        if (state.ended) return
        state.ended = true
        span?.end(clock.currentTimeNanosUnsafe(), exit)
      }
      const endBody = (outcome: Outcome) => {
        span?.attribute(BODY_OUTCOME, outcome.kind)
        end(
          outcome.kind === 'complete' || outcome.kind === 'cancelled'
            ? Exit.void
            : Exit.fail(recorded(outcome.error)),
        )
      }
      const onBody = (outcome: Outcome) => {
        state.body = outcome
        if (state.headersSeen) endBody(outcome)
      }

      let sent = request
      if (span) {
        span.attribute('http.request.method', request.method)
        const redacted = [
          ...(yield* UrlParams.CurrentRedactedNames),
          ...request.urlParams.params
            .filter(([, value]) => typeof value !== 'string')
            .map(([key]) => key),
        ]
        addUrlAttributes(span, urlResult.success, redacted)
        if (yield* HttpClient.TracerPropagationEnabled) {
          sent = HttpClientRequest.setHeaders(request, TraceContext.toHeaders(span))
        }
      }

      let running = run(sent)
      if (idleMs !== undefined) {
        const baseFetch = yield* FetchHttpClient.Fetch
        const watchedFetch = Object.assign(
          async (input: Parameters<typeof baseFetch>[0], init?: RequestInit) => {
            const abort = new AbortController()
            const caller = init?.signal
            const response = await baseFetch(input, {
              ...init,
              signal: caller ? AbortSignal.any([caller, abort.signal]) : abort.signal,
            })
            if (response.body === null) return response
            state.watching = true
            return watchBody(response, { idleMs, abort, caller, settle: onBody })
          },
          baseFetch,
        )
        running = Effect.provideService(running, FetchHttpClient.Fetch, watchedFetch)
      }
      if (span) running = Effect.withParentSpan(running, span, { captureStackTrace: false })

      return yield* Effect.onExit(running, (exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit)) {
            end(
              options.sanitizeError && !Cause.hasInterruptsOnly(exit.cause)
                ? Exit.fail(recorded(Cause.squash(exit.cause)))
                : exit,
            )
            return
          }
          const response = exit.value
          span?.attribute('http.response.status_code', response.status)
          if (response.status >= 400 && response.status < 600) {
            if (tolerated(response.status)) {
              span?.attribute(STATUS_TOLERATED, true)
              end(Exit.void)
              return
            }
            span?.attribute('error.type', String(response.status))
            end(
              span
                ? Exit.fail(
                    recorded(
                      new HttpClientError.HttpClientError({
                        reason: new HttpClientError.StatusCodeError({ request: sent, response }),
                      }),
                    ),
                  )
                : Exit.void,
            )
            return
          }
          if (!state.watching) {
            end(Exit.void)
            return
          }
          state.headersSeen = true
          if (state.body) endBody(state.body)
        }),
      )
    })

  return HttpClient.makeWith(
    (requestEffect) => Effect.flatMap(requestEffect, execute),
    client.preprocess,
  )
}

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'])

/** A 429 the limiter has already waited for, as long as it asked. One without a readable `Retry-After` it resends at once. */
const waitedByLimiter = (response: HttpClientResponse.HttpClientResponse) =>
  response.status === 429 &&
  Result.isSuccess(Headers.parseRetryAfter(response.headers['retry-after'] ?? ''))

/** A request that may be sent twice: a method that repeats safely, or a write that names itself with a key. */
const isRetryable = (request: HttpClientRequest.HttpClientRequest) =>
  IDEMPOTENT_METHODS.has(request.method) || Headers.has(request.headers, 'idempotency-key')

/**
 * Rate limit, retries, then the breaker: it sees one outcome per attempt, and an open circuit skips the retries.
 * Each stage shows on the span of the request that ran it. `FetchHttpClient.RequestInit` is read from the requesting
 * fiber, never from the layer, so it is provided on each request.
 */
const makeClient = (options: HttpClientOptions) =>
  Effect.gen(function* () {
    const { retries = 2, retryAfterAtMost = '5 seconds', retryNonIdempotent = false } = options
    const rate = options.rate ?? { limit: 10, window: '1 second', times: 2 }
    const breaker = options.breaker ?? { failures: 5, open: '1 minute' }
    const limiter = yield* RateLimiter.RateLimiter
    const circuit = yield* CircuitBreaker.make({
      tripPolicy: CircuitBreaker.consecutive(breaker.failures),
      openDuration: breaker.open,
    })
    const base = yield* HttpClient.HttpClient
    const ownSpan =
      options.toleratedStatus !== undefined ||
      options.sanitizeError !== undefined ||
      options.idleTimeout !== undefined
    // `HttpClient.retryTransient` retries every request: a `while` option can only add errors, never remove one. So the
    // request in hand picks, per request, whether its response effect runs under the retry stage or alone.
    const retrying = <E, R>(
      response: Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>,
      request: HttpClientRequest.HttpClientRequest,
    ) =>
      HttpClient.makeWith<never, never, E, R>(() => response, Effect.succeed)
        .pipe(
          HttpClient.retryTransient({
            retryOn: 'errors-and-responses',
            times: retries,
            schedule: Schedule.exponential('200 millis').pipe(
              Schedule.while(HttpClient.retryAfterAtMost(retryAfterAtMost)),
              // A second `while`: `retryTransient`'s own option only adds errors, it cannot remove a response.
              Schedule.while(
                ({ input }) =>
                  !(
                    Predicate.hasProperty(input, HttpClientResponse.TypeId) &&
                    waitedByLimiter(input as HttpClientResponse.HttpClientResponse)
                  ),
              ),
            ),
          }),
        )
        .execute(request)
    return (ownSpan ? withClientSpan(base, options) : base).pipe(
      HttpClient.transform((response) =>
        Effect.provideService(response, FetchHttpClient.RequestInit, NO_REDIRECTS),
      ),
      HttpClient.withRateLimiter({ limiter, key: options.key, ...rate }),
      HttpClient.transform((response, request) =>
        retryNonIdempotent || isRetryable(request) ? retrying(response, request) : response,
      ),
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
