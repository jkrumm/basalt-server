/** S9 (b): `Effect.log` lands as OpenTelemetry log records that carry the trace id. */
import { afterEach, expect, test } from 'bun:test'
import { SpanKind } from '@opentelemetry/api'
import { Effect, type ManagedRuntime } from 'effect'
import { Elysia } from 'elysia'
import { requestSpan } from '../../src/elysia/index.ts'
import { startTelemetry } from '../../src/telemetry/index.ts'
import { recordingTelemetry, type RecordingTelemetry } from '../../src/test-kit/index.ts'
import { globalRuntime, underActiveSpan } from './bridge.ts'

let telemetry: RecordingTelemetry | undefined
let runtime: ManagedRuntime.ManagedRuntime<never, never> | undefined
let server: Bun.Server<undefined> | undefined

afterEach(async () => {
  await server?.stop(true)
  await runtime?.dispose()
  telemetry?.stop()
})

const program = Effect.gen(function* () {
  yield* Effect.log('outside any effect span')
  yield* Effect.logWarning('inside', { n: 1 }).pipe(
    Effect.annotateLogs({ route: 'work' }),
    Effect.withLogSpan('phase'),
    Effect.withSpan('step'),
  )
  yield* Effect.logError('failing').pipe(Effect.withSpan('step'))
})

async function drive(boundary: 'ambient' | 'explicit') {
  telemetry = recordingTelemetry()
  runtime = globalRuntime()
  await runtime.runPromise(Effect.void)
  const run = runtime
  const app = new Elysia()
    .use(requestSpan())
    .get('/work', () =>
      run.runPromise(boundary === 'explicit' ? underActiveSpan(program) : program).then(() => 'ok'),
    )
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch })
  expect(await fetch(`${server.url.href}work`).then((r) => r.text())).toBe('ok')
  telemetry.stop()
  return telemetry
}

for (const boundary of ['ambient', 'explicit'] as const) {
  test(`${boundary} parent: records carry the request's trace id and their span's id`, async () => {
    const { logs, spans } = await drive(boundary)
    console.log(
      boundary,
      JSON.stringify(
        logs.map((l) => ({
          body: l.body,
          sev: l.severityText,
          num: l.severityNumber,
          scope: l.scope,
          attrs: l.attributes,
        })),
      ),
    )
    const request = spans.find((span) => span.kind === SpanKind.SERVER)!
    const steps = spans.filter((span) => span.name === 'step')
    // A second argument of `Effect.log` is not an attribute: it joins the body as a pretty-printed string.
    expect(logs.map((record) => record.body)).toEqual([
      'outside any effect span',
      ['inside', '{\n  "n": 1\n}'],
      'failing',
    ])
    expect(logs.map((record) => record.severityText)).toEqual(['Info', 'Warn', 'Error'])
    expect(logs.map((record) => Number(record.severityNumber))).toEqual([9, 13, 17])
    expect(new Set(logs.map((record) => record.traceId))).toEqual(new Set([request.traceId]))
    expect(logs[0]!.spanId).toBe(request.spanId)
    expect(logs[1]!.spanId).toBe(steps[0]!.spanId)
    expect(logs[2]!.spanId).toBe(steps[1]!.spanId)
    expect(logs[1]!.attributes).toMatchObject({ route: 'work' })
    expect(logs[1]!.scope).toBe('effect')
  })
}

test('startTelemetry: the log record leaves with the trace id on the wire, after shutdown', async () => {
  const bodies: Uint8Array[] = []
  const sink = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/logs')
        bodies.push(new Uint8Array(await request.arrayBuffer()))
      return new Response()
    },
  })
  const started = startTelemetry({
    serviceName: 'example-server',
    namespace: 'example',
    appEnv: 'dev',
    hostName: 'example-host',
    endpoint: sink.url.href,
  })
  const rt = globalRuntime()
  const traceId = await rt.runPromise(
    Effect.gen(function* () {
      yield* Effect.log('shipped line')
      return (yield* Effect.currentSpan).traceId
    }).pipe(Effect.withSpan('root')),
  )
  await rt.dispose()
  await started.shutdown()
  await sink.stop(true)
  const wire = Buffer.concat(bodies)
  expect(wire.includes(Buffer.from('shipped line'))).toBe(true)
  expect(wire.includes(Buffer.from(traceId, 'hex'))).toBe(true)
})
