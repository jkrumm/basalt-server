/** Spike S1: an in-memory exporter, the reference app with extra routes, and a real listener. */
import { context, SpanKind, trace } from '@opentelemetry/api'
import type { TracerProvider as ApiTracerProvider } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import type { ReadableSpan } from '@opentelemetry/sdk-trace'
import { opentelemetry } from '@elysia/opentelemetry'
import { Elysia, sse, status } from 'elysia'
import { createApp } from '../../src/app.ts'
import { createHealth } from '../../src/app/health.ts'
import { parseTokens } from '../../src/app/tokens.ts'
import { manualClock, memoryNotes, sequentialIds } from '../../src/ports/fakes.ts'

/** `own` is the prototype; `official` runs the same tests against `@elysia/opentelemetry`. */
export const adapter = process.env['SPAN_ADAPTER'] === 'official' ? 'official' : 'own'

export const exporter = new InMemorySpanExporter()
export const ended: number[] = []
const provider = new TracerProvider({
  spanProcessors: [
    new SimpleSpanProcessor({ exporter }),
    {
      onStart() {},
      onEnd: (span) => void (span.kind === SpanKind.SERVER && ended.push(performance.now())),
      forceFlush: async () => {},
      shutdown: async () => {},
    },
  ],
})
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
trace.setGlobalTracerProvider(provider as ApiTracerProvider)

export const token = 'a'.repeat(32)

export function child<T>(name: string, attributes: Record<string, string>, run: () => T): T {
  return trace.getTracer('test').startActiveSpan(name, { attributes }, (span) => {
    try {
      return run()
    } finally {
      span.end()
    }
  })
}

const routes = new Elysia()
  .get('/spans/:value', async ({ params }) => {
    await Bun.sleep(Math.random() * 40)
    const server = trace.getActiveSpan()?.spanContext()
    child('work', { 'test.value': params.value }, () => {})
    await Bun.sleep(Math.random() * 40)
    child('late', { 'test.value': params.value }, () => {})
    return { value: params.value, traceId: server?.traceId, spanId: server?.spanId }
  })
  .get('/slow', async () => {
    await Bun.sleep(4000)
    return 'late'
  })
  .get('/events', async function* () {
    yield sse({ data: 'one' })
    await Bun.sleep(300)
    child('inside-stream', {}, () => {})
    yield sse({ data: 'two' })
    await Bun.sleep(300)
    yield sse({ data: 'three' })
  })
  .get('/events/endless', async function* () {
    for (;;) {
      yield sse({ data: 'tick' })
      await Bun.sleep(50)
    }
  })
  .get('/events/breaks', async function* () {
    yield sse({ data: 'one' })
    await Bun.sleep(50)
    throw new Error('stream-secret')
  })
  .get('/boom', () => {
    throw new Error('error-secret')
  })
  .get('/unavailable', () => status(503, 'no'))

export function start() {
  const tracer = provider.getTracer('request-span')
  const base = createApp({
    health: createHealth('abc'),
    tokens: parseTokens(`ci:${token}`),
    notes: {
      notes: memoryNotes(),
      clock: manualClock('2026-03-01T10:00:00.000Z'),
      ids: sequentialIds(),
    },
    report: () => {},
    ...(adapter === 'own' ? { tracer: tracer as ReturnType<ApiTracerProvider['getTracer']> } : {}),
  })
  const app =
    adapter === 'own' ? base.use(routes) : new Elysia().use(opentelemetry()).use(base).use(routes)
  const server = app.listen({ port: 0, hostname: '127.0.0.1' }).server
  if (!server) throw new Error('no server')
  const url = server.url.origin
  const call = (path: string, init: RequestInit & { anonymous?: boolean } = {}) =>
    fetch(url + path, {
      ...init,
      headers: {
        ...(init.anonymous ? {} : { authorization: `Bearer ${token}` }),
        ...(init.headers as Record<string, string> | undefined),
      },
    })
  return { app, url, call, stop: () => server.stop(true) }
}

export const serverSpans = () =>
  exporter.getFinishedSpans().filter((span) => span.kind === SpanKind.SERVER)

export async function until(check: () => boolean, ms = 3000) {
  const deadline = performance.now() + ms
  while (!check()) {
    if (performance.now() > deadline) throw new Error('timed out')
    await Bun.sleep(5)
  }
}

/** Everything a span carries that a value could sit in. */
export const everything = (span: ReadableSpan) =>
  JSON.stringify([span.name, span.attributes, span.events, span.links, span.status])
