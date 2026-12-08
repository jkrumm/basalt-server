/**
 * S9 (c): a span ended during a drain step reaches the exporter before `telemetry.shutdown()` ends it. The
 * recording kit exports each span as it ends, so the batching case runs on `startTelemetry` against a receiver.
 */
import { expect, test } from 'bun:test'
import { Effect, Fiber } from 'effect'
import { createLifecycle } from '../../src/lifecycle/index.ts'
import { startTelemetry } from '../../src/telemetry/index.ts'
import { recordingTelemetry } from '../../src/test-kit/index.ts'
import { globalRuntime } from './bridge.ts'

const lifecycle = () => {
  const done = Promise.withResolvers<number>()
  return {
    done: done.promise,
    process: createLifecycle({
      version: 'spike',
      process: { on: () => {} },
      exit: (code) => done.resolve(code),
      console: { log: () => {}, error: () => {} },
    }),
  }
}

test('recording: the span of a drain step is exported when the next step runs', async () => {
  const telemetry = recordingTelemetry()
  const runtime = globalRuntime()
  const app = lifecycle()
  let atLastStep: string[] = []
  app.process.onDrain('work', () =>
    runtime.runPromise(Effect.void.pipe(Effect.withSpan('drain.work'))),
  )
  app.process.onDrain('read', () => (atLastStep = telemetry.spans.map((span) => span.name)), {
    last: true,
  })
  await app.process.stop('test')
  expect(await app.done).toBe(0)
  telemetry.stop()
  await runtime.dispose()
  expect(atLastStep).toEqual(['drain.work'])
})

/** An OTLP receiver; protobuf carries span names as they are. */
function receiver() {
  const bodies: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/traces') bodies.push(await request.text())
      return new Response()
    },
  })
  return { server, has: (name: string) => bodies.some((body) => body.includes(name)) }
}

test('startTelemetry: the batch holds drain spans until shutdown sends them', async () => {
  const sink = receiver()
  const telemetry = startTelemetry({
    serviceName: 'example-server',
    namespace: 'example',
    appEnv: 'dev',
    hostName: 'example-host',
    endpoint: sink.server.url.href,
  })
  const runtime = globalRuntime()
  const app = lifecycle()
  // Work still running when the drain starts: disposing the runtime interrupts it, so its span ends in the drain.
  const inFlight = runtime.runFork(Effect.never.pipe(Effect.withSpan('drain.interrupted')))
  app.process.onDrain('work', async () => {
    await runtime.runPromise(Effect.sleep('5 millis').pipe(Effect.withSpan('drain.work')))
    await runtime.dispose()
  })
  app.process.onDrain('telemetry', () => telemetry.shutdown(), { last: true })
  await app.process.stop('test')
  expect(await app.done).toBe(0)
  expect(inFlight.pollUnsafe()).toBeDefined()
  expect(sink.has('drain.work')).toBe(true)
  expect(sink.has('drain.interrupted')).toBe(true)
  await sink.server.stop(true)
})

test('dispose interrupts what the runtime forked, so those spans end inside the disposing step', async () => {
  const telemetry = recordingTelemetry()
  const runtime = globalRuntime()
  await runtime.runPromise(Effect.void)
  const forked = runtime.runFork(Effect.never.pipe(Effect.withSpan('left.forked')))
  const awaited = runtime.runPromiseExit(Effect.never.pipe(Effect.withSpan('left.awaited')))
  await Bun.sleep(5)
  await runtime.dispose()
  const atDispose = telemetry.spans.map((span) => span.name).toSorted()
  await Bun.sleep(5)
  console.log(
    'at dispose:',
    JSON.stringify(atDispose),
    'later:',
    JSON.stringify(telemetry.spans.map((span) => span.name).toSorted()),
  )
  telemetry.stop()
  await awaited
  expect(forked.pollUnsafe()).toBeDefined()
  expect(atDispose).toEqual(['left.awaited', 'left.forked'])
})
