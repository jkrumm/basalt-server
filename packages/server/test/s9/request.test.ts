/** S9 (a): an `Effect.withSpan` inside a request continues the request span. */
import { afterEach, expect, test } from 'bun:test'
import { SpanKind, trace } from '@opentelemetry/api'
import { Effect, Semaphore, type ManagedRuntime } from 'effect'
import { Elysia } from 'elysia'
import { requestSpan } from '../../src/elysia/index.ts'
import { recordingTelemetry, type RecordingTelemetry } from '../../src/test-kit/index.ts'
import { globalRuntime, underActiveSpan } from './bridge.ts'

const REQUESTS = 200
let telemetry: RecordingTelemetry | undefined
let runtime: ManagedRuntime.ManagedRuntime<never, never> | undefined
let server: Bun.Server<undefined> | undefined

afterEach(async () => {
  await server?.stop(true)
  await runtime?.dispose()
  telemetry?.stop()
})

/** One permit for all requests: a waiting fiber is resumed by another request's fiber, not by its own request. */
const shared = Semaphore.makeUnsafe(1)

/** Spans before and after suspensions, a forked child and a nested one: where a fiber could lose its request. */
const program = (id: string) =>
  Effect.gen(function* () {
    yield* Effect.void.pipe(Effect.withSpan('first', { attributes: { id } }))
    yield* shared.withPermits(1)(Effect.sleep('1 millis'))
    yield* Effect.void.pipe(Effect.withSpan('after-wait', { attributes: { id } }))
    yield* Effect.sleep(`${Math.floor(Math.random() * 5)} millis`)
    yield* Effect.yieldNow
    yield* Effect.all(
      [1, 2].map(() =>
        Effect.promise(() => Bun.sleep(1)).pipe(
          Effect.andThen(Effect.void.pipe(Effect.withSpan('inner', { attributes: { id } }))),
          Effect.withSpan('outer', { attributes: { id } }),
        ),
      ),
      { concurrency: 'unbounded' },
    )
    // A span an OpenTelemetry library starts inside an Effect span has to see it as the active one.
    yield* Effect.sync(() =>
      trace.getTracer('library').startSpan('library', { attributes: { id } }).end(),
    ).pipe(Effect.withSpan('around-library', { attributes: { id } }))
    return 'ok'
  })

async function drive(boundary: 'ambient' | 'explicit') {
  telemetry = recordingTelemetry()
  runtime = globalRuntime()
  await runtime.runPromise(Effect.void) // the layer is built outside a request
  const run = runtime
  const app = new Elysia()
    .use(requestSpan())
    .get('/work/:id', ({ params }) =>
      run.runPromise(
        boundary === 'explicit' ? underActiveSpan(program(params.id)) : program(params.id),
      ),
    )
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch })
  const url = server.url.href
  const answers = await Promise.all(
    Array.from({ length: REQUESTS }, (_, id) => fetch(`${url}work/${id}`).then((r) => r.text())),
  )
  expect(new Set(answers)).toEqual(new Set(['ok']))
  telemetry.stop()
  return telemetry.spans
}

/** How many spans of each name sit under the span they belong to, in one trace with their request. */
function misplaced(spans: RecordingTelemetry['spans']) {
  const byId = new Map(spans.map((span) => [span.spanId, span]))
  const servers = spans.filter((span) => span.kind === SpanKind.SERVER)
  const traces = new Set(servers.map((span) => span.traceId))
  const expected: Record<string, string> = {
    first: 'GET',
    'after-wait': 'GET',
    outer: 'GET',
    inner: 'outer',
    'around-library': 'GET',
    library: 'around-library',
  }
  const children = spans.filter((span) => span.kind !== SpanKind.SERVER)
  const wrong = children.filter((span) => {
    const parent = span.parentSpanId ? byId.get(span.parentSpanId) : undefined
    if (!parent || parent.traceId !== span.traceId) return true
    if (!parent.name.startsWith(expected[span.name] ?? '?')) return true
    let root = parent
    while (root.parentSpanId)
      root = byId.get(root.parentSpanId) ?? { ...root, parentSpanId: undefined }
    return root.attributes['http.route'] !== '/work/:id' || !traces.has(span.traceId)
  })
  // Each request's trace must hold that request's id only.
  const ids = new Map<string, Set<unknown>>()
  for (const span of children)
    ids.set(span.traceId, (ids.get(span.traceId) ?? new Set()).add(span.attributes['id']))
  const mixed = [...ids.values()].filter((set) => set.size > 1).length
  return {
    servers: servers.length,
    traces: traces.size,
    children: children.length,
    wrong: wrong.length,
    mixed,
  }
}

for (const boundary of ['ambient', 'explicit'] as const) {
  test(`${boundary} parent: ${REQUESTS} concurrent requests on one runtime`, async () => {
    const result = misplaced(await drive(boundary))
    console.log(boundary, JSON.stringify(result))
    expect(result).toEqual({
      servers: REQUESTS,
      traces: REQUESTS,
      children: REQUESTS * 8,
      wrong: 0,
      mixed: 0,
    })
  })
}
