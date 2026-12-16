import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { afterEach, expect, test } from 'bun:test'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { Elysia } from 'elysia'

import { bootRuntime, runner } from '../../src/effect/index.ts'
import {
  loggingLayer,
  providerTracingLayer,
  tracingLayer,
  underActiveSpan,
} from '../../src/effect/tracing.ts'
import { requestSpan } from '../../src/elysia/index.ts'
import { createLifecycle } from '../../src/lifecycle/index.ts'
import { createLog, dropLogErrorMessages, startTelemetry } from '../../src/telemetry/index.ts'
import { recordingTelemetry, type RecordingTelemetry } from '../../src/test-kit/telemetry.ts'

let telemetry: RecordingTelemetry | undefined
afterEach(() => {
  telemetry?.stop()
  telemetry = undefined
})

test('in a request, a span and a log record join the request span and its trace', async () => {
  telemetry = recordingTelemetry()
  const runtime = ManagedRuntime.make(Layer.mergeAll(tracingLayer, loggingLayer))
  const run = runner(runtime)
  const program = Effect.gen(function* () {
    yield* Effect.log('outside a step')
    yield* Effect.logWarning('inside a step').pipe(Effect.withSpan('step'))
  })
  const app = new Elysia()
    .use(requestSpan())
    .get('/work', ({ request }) => run(underActiveSpan(program), request).then(() => 'done'))

  const answer = await app.handle(new Request('http://localhost/work'))
  expect(await answer.text()).toBe('done')
  await runtime.dispose()

  const request = telemetry.spans.find((span) => span.kind === SpanKind.SERVER)
  const step = telemetry.spans.find((span) => span.name === 'step')
  expect(step).toMatchObject({ traceId: request?.traceId, parentSpanId: request?.spanId })
  expect(telemetry.logs).toMatchObject([
    { body: 'outside a step', traceId: request?.traceId, spanId: request?.spanId },
    {
      body: 'inside a step',
      severityText: 'Warn',
      traceId: request?.traceId,
      spanId: step?.spanId,
    },
  ])
})

test.each([
  ['an ignored route', '/health', []],
  ['a refused route', '/private', []],
  ['a traced route', '/open', ['GET /open', 'step']],
])('an Effect program of %s records the spans it should', async (_name, path, names) => {
  telemetry = recordingTelemetry()
  const runtime = ManagedRuntime.make(tracingLayer)
  const run = runner(runtime)
  const program = Effect.void.pipe(Effect.withSpan('step'))
  const route = ({ request }: { request: Request }) =>
    run(underActiveSpan(program), request).then(() => 'ok')
  const app = new Elysia()
    .use(
      requestSpan({
        ignorePaths: ['/health'],
        shouldTrace: (request) => !new URL(request.url).pathname.startsWith('/private'),
      }),
    )
    .get('/health', route)
    .get('/private', route)
    .get('/open', route)

  expect(await (await app.handle(new Request(`http://localhost${path}`))).text()).toBe('ok')
  await runtime.dispose()
  expect(telemetry.spans.map((span) => span.name).toSorted()).toEqual(names)
})

class Unreachable extends Data.TaggedError('Unreachable')<{}> {}

test('a failing Effect span carries error.type from its exception, and a set one is kept', async () => {
  telemetry = recordingTelemetry()
  const runtime = ManagedRuntime.make(tracingLayer)
  const fails = Effect.fail(new Unreachable()).pipe(Effect.withSpan('fails'))
  const keeps = Effect.fail(new Unreachable()).pipe(
    Effect.tapError(() => Effect.annotateCurrentSpan('error.type', '503')),
    Effect.withSpan('keeps'),
  )
  await runtime.runPromise(Effect.exit(fails))
  await runtime.runPromise(Effect.exit(keeps))
  await runtime.dispose()

  const spans = new Map(telemetry.spans.map((span) => [span.name, span]))
  expect(spans.get('fails')?.status.code).toBe(SpanStatusCode.ERROR)
  expect(spans.get('fails')?.attributes['error.type']).toBe('Unreachable')
  expect(spans.get('keeps')?.attributes['error.type']).toBe('503')
})

test('underActiveSpan keeps the parent of the call, wherever the program runs', async () => {
  telemetry = recordingTelemetry()
  const runtime = ManagedRuntime.make(tracingLayer)
  const program = Effect.void.pipe(Effect.withSpan('later'))
  const bound = trace.getTracer('test').startActiveSpan('route', (span) => {
    const wrapped = underActiveSpan(program)
    span.end()
    return wrapped
  })
  await runtime.runPromise(bound)
  // With no span to take, the program is the caller's own, and its span a root.
  expect(underActiveSpan(program)).toBe(program)
  await runtime.runPromise(underActiveSpan(program))
  await runtime.dispose()

  const [route, under, alone] = telemetry.spans
  expect(under).toMatchObject({ traceId: route?.traceId, parentSpanId: route?.spanId })
  expect(alone?.parentSpanId).toBeUndefined()
})

test('loggingLayer adds to the loggers beneath it', async () => {
  telemetry = recordingTelemetry()
  const lines: unknown[] = []
  const console = Logger.make(({ message }) => void lines.push(message))
  const runtime = ManagedRuntime.make(
    loggingLayer.pipe(Layer.provideMerge(Logger.layer([console]))),
  )
  await runtime.runPromise(Effect.log('both'))
  await runtime.dispose()

  expect(lines).toEqual([['both']])
  expect(telemetry.logs.map((record) => record.body)).toEqual(['both'])
})

test('with dropLogErrorMessages a defect leaves no record that carries its message', async () => {
  telemetry = recordingTelemetry({ logRecordProcessors: [dropLogErrorMessages] })
  const runtime = ManagedRuntime.make(loggingLayer)
  // A second line written like a frame, a cause, a second defect and two that are no `Error`.
  const defect = new Error(
    'room secret-room\n    at secret-frame (/x.ts:1:1)\n    at secret-time 14:30:00',
    {
      cause: new Error('secret-cause\n    at secret-place'),
    },
  )
  for (const thrown of [defect, 'secret-string', { room: 'secret-object' }]) {
    await runtime.runPromise(
      Effect.die(thrown).pipe(Effect.catchCause((cause) => Effect.logError('failed', cause))),
    )
  }
  createLog({ scope: 'test', console: false }).error('failed', { error: defect })
  await runtime.dispose()

  expect(telemetry.logs).toHaveLength(4)
  expect(JSON.stringify(telemetry.logs)).not.toContain('secret')
  for (const record of [telemetry.logs[0], telemetry.logs[3]]) {
    expect(record?.attributes['exception.type']).toBe('Error')
    expect(record?.attributes['exception.message']).toBeUndefined()
    // The frames stay, this file's among them.
    expect(record?.attributes['exception.stacktrace']).toContain('tracing.test.ts:')
  }
})

test("a caller's provider: its own spans, no global read or written, left open on dispose", async () => {
  telemetry = recordingTelemetry()
  const exporter = new InMemorySpanExporter()
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
  const runtime = ManagedRuntime.make(providerTracingLayer(provider))
  const step = provider.getTracer('caller').startSpan('step')
  const active: (string | undefined)[] = []
  const see = Effect.sync(() => void active.push(trace.getActiveSpan()?.spanContext().spanId))
  const cut = see.pipe(Effect.withSpan('ffmpeg'), Effect.andThen(see), Effect.withSpan('cut'))

  // A span of the global provider is active all along, as a request's would be.
  const ambient = await trace.getTracer('test').startActiveSpan('ambient', async (span) => {
    await runtime.runPromise(OtelTracer.withSpanContext(cut, step.spanContext()))
    await runtime.runPromise(Effect.void.pipe(Effect.withSpan('alone')))
    expect(trace.getActiveSpan()).toBe(span)
    span.end()
    return span.spanContext()
  })
  step.end()
  await runtime.dispose()
  provider.getTracer('caller').startSpan('after').end()

  expect(active).toEqual([ambient.spanId, ambient.spanId])
  expect(telemetry.spans.map((span) => span.name)).toEqual(['ambient'])
  const spans = new Map(exporter.getFinishedSpans().map((span) => [span.name, span]))
  expect([...spans.keys()]).toEqual(['ffmpeg', 'cut', 'alone', 'step', 'after'])
  const parent = (name: string) => spans.get(name)?.parentSpanContext?.spanId
  expect(parent('ffmpeg')).toBe(spans.get('cut')?.spanContext().spanId)
  expect(parent('cut')).toBe(step.spanContext().spanId)
  expect(parent('alone')).toBeUndefined()
  await provider.shutdown()
})

test('a span ended in a drain step is sent before telemetry shuts down', async () => {
  const sent: Record<string, string> = {}
  const collector = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const path = new URL(request.url).pathname
      // Protobuf carries names and string bodies as they are.
      const body = await request.text()
      sent[path] = (sent[path] ?? '') + body
      return new Response()
    },
  })
  const started = startTelemetry({
    serviceName: 'example-server',
    namespace: 'example',
    appEnv: 'dev',
    hostName: 'example-host',
    endpoint: collector.url.href,
  })
  const done = Promise.withResolvers<number>()
  const lifecycle = createLifecycle({
    version: 'test',
    process: { on: () => {} },
    exit: (code) => done.resolve(code),
    console: { log: () => {}, error: () => {} },
  })
  lifecycle.onDrain('telemetry', () => started.shutdown(), { last: true })
  // An ordinary step before the runtime's dispose: it still runs its program on it.
  lifecycle.onDrain('flush', () =>
    runtime.runPromise(Effect.log('draining line').pipe(Effect.withSpan('drain.work'))),
  )
  const runtime = await bootRuntime(lifecycle, Layer.mergeAll(tracingLayer, loggingLayer))
  // Work still under way as the drain begins: disposing the runtime ends its span.
  const inFlight = runtime.runFork(Effect.never.pipe(Effect.withSpan('drain.interrupted')))

  await lifecycle.stop('test')

  expect(await done.promise).toBe(0)
  expect(inFlight.pollUnsafe()).toBeDefined()
  expect(sent['/v1/traces']).toContain('drain.work')
  expect(sent['/v1/traces']).toContain('drain.interrupted')
  expect(sent['/v1/logs']).toContain('draining line')
  await collector.stop(true)
})
