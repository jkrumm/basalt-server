import { SpanStatusCode } from '@opentelemetry/api'
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Stream from 'effect/Stream'
import {
  HttpClientLive,
  ResilientHttpClient,
  type HttpClientOptions,
} from '../../src/effect/index.ts'
import { tracingLayer } from '../../src/effect/tracing.ts'
import { freePort, recordingTelemetry, until } from '../../src/test-kit/index.ts'

const NO_RETRIES = {
  key: 'test',
  retries: 0,
  breaker: { failures: 100, open: '1 minute' },
} as const

/**
 * One program through the client under the given options, and the client spans it recorded: it waits for `spans` of
 * them, because a body's span ends after the program does.
 */
async function call<A>(
  options: HttpClientOptions,
  use: (client: ResilientHttpClient['Service']) => Effect.Effect<A, unknown>,
  spans = 1,
) {
  const telemetry = recordingTelemetry()
  const runtime = ManagedRuntime.make(
    HttpClientLive(options).pipe(Layer.provideMerge(tracingLayer)),
  )
  try {
    const exit = await runtime.runPromiseExit(ResilientHttpClient.use(use))
    const clients = () => telemetry.spans.filter((span) => span.name === 'GET')
    await until(() => clients().length >= spans, `${spans} client span(s) end`)
    return { exit, spans: clients() }
  } finally {
    telemetry.stop()
    await runtime.dispose()
  }
}

test('a tolerated 503 keeps its status code, leaves the span without an error and is still retried', async () => {
  let sent = 0
  let sentInRun = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response(null, { status: ++sentInRun === 1 ? 503 : 200 }),
  })
  try {
    const run = (options: HttpClientOptions) => {
      sent += sentInRun
      sentInRun = 0
      return call(options, (client) => client.execute(HttpClientRequest.get(server.url.origin)), 2)
    }
    const plain = await run({ ...NO_RETRIES, retries: 1 })
    const tolerated = await run({
      ...NO_RETRIES,
      retries: 1,
      toleratedStatus: (status) => status === 503,
    })
    expect(Exit.isSuccess(plain.exit)).toBe(true)
    expect(Exit.isSuccess(tolerated.exit)).toBe(true)
    expect(sent + sentInRun).toBe(4) // each client retried the 503 once

    const [failed] = plain.spans
    expect(failed?.attributes['error.type']).toBe('503')
    expect(failed?.status.code).toBe(SpanStatusCode.ERROR)

    const { spans } = tolerated
    expect(spans.map((span) => span.attributes['http.response.status_code'])).toEqual([503, 200])
    const [first] = spans
    expect(first?.attributes['basalt.http.status.tolerated']).toBe(true)
    expect(first?.attributes['error.type']).toBeUndefined()
    expect(first?.status.code).toBe(SpanStatusCode.UNSET)
    expect(first?.attributes['http.request.method']).toBe('GET')
    expect(first?.attributes['server.address']).toBe('127.0.0.1')
  } finally {
    await server.stop(true)
  }
})

test('a tolerated status leaves a status outside the predicate an error, and counts for the breaker', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response(null, { status: 500 }),
  })
  try {
    const {
      spans: [span],
    } = await call({ ...NO_RETRIES, toleratedStatus: (status) => status === 503 }, (client) =>
      client.execute(
        HttpClientRequest.get(server.url.origin).pipe(
          HttpClientRequest.setUrlParam('page', '2'),
          HttpClientRequest.setUrlParam(
            'key',
            Redacted.make(['api', 'credential', '0123'].join('-')),
          ),
        ),
      ),
    )
    // A `Redacted` URL parameter stays out of the span, as it does in Effect's own.
    expect(span?.attributes['url.query']).toContain('page=2')
    expect(JSON.stringify(span?.attributes)).not.toContain('api-credential')
    expect(span?.attributes['error.type']).toBe('500')
    expect(span?.attributes['basalt.http.status.tolerated']).toBeUndefined()
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
  } finally {
    await server.stop(true)
  }
})

test('a failing request records the sanitized error and the caller gets the original', async () => {
  const credential = ['api', 'credential', '0123'].join('-')
  const port = await freePort()
  const url = `http://127.0.0.1:${port}/data?token=${credential}`
  const {
    exit,
    spans: [span],
  } = await call(
    { ...NO_RETRIES, sanitizeError: () => new Error('upstream unreachable') },
    (client) => client.execute(HttpClientRequest.get(url)),
  )
  expect(Exit.isFailure(exit)).toBe(true)
  const caller = Exit.isFailure(exit) ? JSON.stringify(exit.cause) + String(exit.cause) : ''
  expect(caller).toContain('TransportError')

  expect(span?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'upstream unreachable' })
  expect(span?.events.map((event) => event.attributes['exception.message'])).toEqual([
    'upstream unreachable',
  ])
  // The URL attributes follow Effect's `UrlParams.CurrentRedactedNames`; the error record is what the option owns.
  expect(JSON.stringify([span?.status, span?.events])).not.toContain(credential)
})

test('a sanitizer that throws records a fixed line, never the error', async () => {
  const port = await freePort()
  const {
    spans: [span],
  } = await call(
    {
      ...NO_RETRIES,
      sanitizeError: () => {
        throw new Error('sanitizer broke')
      },
    },
    (client) => client.execute(HttpClientRequest.get(`http://127.0.0.1:${port}/`)),
  )
  expect(span?.status.message).toBe('request failed')
})

/** How many requests reach a server that answers 503 when one `method` request is sent. */
async function sentCount(input: {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  options?: Partial<HttpClientOptions>
  headers?: Record<string, string>
}) {
  let sent = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => {
      sent++
      return new Response(null, { status: 503 })
    },
  })
  try {
    const origin = server.url.origin
    const { exit } = await call(
      { key: 'test', retries: 2, breaker: { failures: 100, open: '1 minute' }, ...input.options },
      (client) =>
        client.execute(
          HttpClientRequest.make(input.method)(origin).pipe(
            HttpClientRequest.setHeaders(input.headers ?? {}),
          ),
        ),
      0,
    )
    return { sent, exit }
  } finally {
    await server.stop(true)
  }
}

test('a POST or PATCH answered 503 is sent once, a PUT, DELETE and GET three times', async () => {
  expect((await sentCount({ method: 'POST' })).sent).toBe(1)
  expect((await sentCount({ method: 'PATCH' })).sent).toBe(1)
  expect((await sentCount({ method: 'PUT' })).sent).toBe(3)
  expect((await sentCount({ method: 'DELETE' })).sent).toBe(3)
  expect((await sentCount({ method: 'GET' })).sent).toBe(3)
})

test('a POST or PATCH with an idempotency-key is sent three times', async () => {
  const headers = { 'Idempotency-Key': 'message-1' }
  expect((await sentCount({ method: 'POST', headers })).sent).toBe(3)
  expect((await sentCount({ method: 'PATCH', headers })).sent).toBe(3)
})

test('a POST answered 429 is tried again by the rate limiter, whatever the method', async () => {
  let sent = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      ++sent === 1
        ? new Response(null, { status: 429, headers: { 'retry-after': '0' } })
        : new Response(null, { status: 200 }),
  })
  try {
    const { exit } = await call(
      { key: 'test', retries: 2, breaker: { failures: 100, open: '1 minute' } },
      (client) => client.execute(HttpClientRequest.post(server.url.origin)),
      0,
    )
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(sent).toBe(2)
  } finally {
    await server.stop(true)
  }
})

/** How many requests reach a server that always answers 429 to one GET. */
async function sentWhenLimited(headers: Record<string, string>) {
  let sent = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => {
      sent++
      return new Response(null, { status: 429, headers })
    },
  })
  try {
    await call(
      { key: 'test', retries: 2, breaker: { failures: 100, open: '1 minute' } },
      (client) => client.execute(HttpClientRequest.get(server.url.origin)),
      0,
    )
    return sent
  } finally {
    await server.stop(true)
  }
}

test('a GET that stays 429 with a Retry-After is sent once and rate.times again', async () => {
  expect(await sentWhenLimited({ 'retry-after': '0' })).toBe(3)
})

test('a GET that stays 429 without a Retry-After is also retried with backoff', async () => {
  expect(await sentWhenLimited({})).toBe(9)
})

test('retryNonIdempotent sends a POST three times, as before', async () => {
  const { sent } = await sentCount({ method: 'POST', options: { retryNonIdempotent: true } })
  expect(sent).toBe(3)
})

test('a POST that meets a transport error is sent once, a GET is tried three times', async () => {
  const failed = async (method: 'POST' | 'GET') => {
    let count = 0
    const listener = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          count++
          socket.terminate()
        },
        data() {},
      },
    })
    try {
      const { exit } = await call(
        { key: 'test', retries: 2, breaker: { failures: 100, open: '1 minute' } },
        (client) =>
          client.execute(HttpClientRequest.make(method)(`http://127.0.0.1:${listener.port}`)),
        0,
      )
      expect(Exit.isFailure(exit)).toBe(true)
      return count
    } finally {
      listener.stop(true)
    }
  }
  expect(await failed('POST')).toBe(1)
  expect(await failed('GET')).toBe(3)
})

/** A server whose body sends `chunks` pieces, `gap` ms apart, then stays silent when `hang` is set. */
function streaming(input: { chunks: number; gap: number; hang: boolean }) {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 30,
    fetch: () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            for (let n = 0; n < input.chunks; n++) {
              controller.enqueue(new TextEncoder().encode('x'))
              await Bun.sleep(input.gap)
            }
            if (!input.hang) controller.close()
          },
        }),
      ),
  })
}

test('a slow but steady body completes, a silent one is aborted and ends abandoned', async () => {
  const steady = streaming({ chunks: 8, gap: 40, hang: false })
  const silent = streaming({ chunks: 2, gap: 10, hang: true })
  try {
    const idleTimeout = 150
    const body = (origin: string) => (client: ResilientHttpClient['Service']) =>
      client
        .execute(HttpClientRequest.get(origin))
        .pipe(Effect.flatMap((response) => response.text))

    // 8 chunks over 320 ms is longer than the idle timeout: only a silence of 150 ms may trip it.
    const ok = await call({ ...NO_RETRIES, idleTimeout }, body(steady.url.origin))
    expect(Exit.isSuccess(ok.exit)).toBe(true)
    const [done] = ok.spans
    expect(done?.attributes['basalt.http.body.outcome']).toBe('complete')
    expect(done?.status.code).toBe(SpanStatusCode.UNSET)

    const started = performance.now()
    const stuck = await call({ ...NO_RETRIES, idleTimeout }, body(silent.url.origin))
    expect(Exit.isFailure(stuck.exit)).toBe(true)
    expect(performance.now() - started).toBeLessThan(2000)
    const [abandoned] = stuck.spans
    expect(abandoned?.attributes['basalt.http.body.outcome']).toBe('abandoned')
    expect(abandoned?.status.code).toBe(SpanStatusCode.ERROR)
    expect(abandoned?.status.message).toContain('idle')
  } finally {
    await steady.stop(true)
    await silent.stop(true)
  }
})

test('a reader that takes what it needs from the stream and leaves ends the span cancelled', async () => {
  const open = streaming({ chunks: 3, gap: 10, hang: true })
  try {
    const {
      spans: [span],
    } = await call({ ...NO_RETRIES, idleTimeout: '30 seconds' }, (client) =>
      client
        .execute(HttpClientRequest.get(open.url.origin))
        .pipe(Effect.flatMap((response) => Stream.runCollect(Stream.take(response.stream, 1)))),
    )
    expect(span?.attributes['basalt.http.body.outcome']).toBe('cancelled')
    expect(span?.status.code).toBe(SpanStatusCode.UNSET)
  } finally {
    await open.stop(true)
  }
})

test('a caller that stops reading ends the span cancelled, never abandoned', async () => {
  const silent = streaming({ chunks: 1, gap: 10, hang: true })
  try {
    const {
      spans: [span],
    } = await call({ ...NO_RETRIES, idleTimeout: '30 seconds' }, (client) =>
      client.execute(HttpClientRequest.get(silent.url.origin)).pipe(
        Effect.flatMap((response) => response.text),
        Effect.timeout('200 millis'),
        Effect.ignore,
      ),
    )
    expect(span?.attributes['basalt.http.body.outcome']).toBe('cancelled')
  } finally {
    await silent.stop(true)
  }
})
