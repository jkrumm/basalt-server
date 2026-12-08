/** S9 (a), the limit of the ambient parent: a fiber resumed by another request's fiber, before it has a span. */
import { expect, test } from 'bun:test'
import { context, trace } from '@opentelemetry/api'
import { Deferred, Effect, Fiber } from 'effect'
import { recordingTelemetry } from '../../src/test-kit/index.ts'
import { globalRuntime, underActiveSpan } from './bridge.ts'

async function wokenByAnother(boundary: 'ambient' | 'explicit') {
  const telemetry = recordingTelemetry()
  const runtime = globalRuntime()
  await runtime.runPromise(Effect.void)
  const gate = Deferred.makeUnsafe<void>()
  const within = <A>(name: string, run: () => Promise<A>) => {
    const span = trace.getTracer('test').startSpan(name)
    return context.with(trace.setSpan(context.active(), span), run).finally(() => span.end())
  }
  const waiting = Deferred.await(gate).pipe(
    Effect.andThen(Effect.void.pipe(Effect.withSpan('child'))),
  )
  const waiter = within('own-request', () =>
    runtime.runPromise(boundary === 'explicit' ? underActiveSpan(waiting) : waiting),
  )
  await Bun.sleep(5)
  await within('other-request', () => runtime.runPromise(Deferred.succeed(gate, undefined)))
  await waiter
  telemetry.stop()
  await runtime.dispose()
  const name = new Map(telemetry.spans.map((span) => [span.spanId, span.name]))
  const child = telemetry.spans.find((span) => span.name === 'child')
  return child?.parentSpanId ? name.get(child.parentSpanId) : undefined
}

test('ambient parent after a wake from another request', async () => {
  const parent = await wokenByAnother('ambient')
  console.log('ambient parent:', parent)
  expect(parent).toBeDefined()
})

test('explicit parent after a wake from another request', async () => {
  expect(await wokenByAnother('explicit')).toBe('own-request')
})
